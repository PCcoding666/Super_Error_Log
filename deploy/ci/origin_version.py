#!/usr/bin/env python3
"""固定源站版本只读核对（#319）。Python 3 标准库，无第三方依赖。

用途：当正常学生域名因网络原因（DNS/超时/握手中断/EOF）拿不到任何可信 HTTP 响应时，
迁移预检与发布跟进可以额外用「仓库里早已固定的那张公开 IP 证书」直连同一个服务的固定
入口，只读 `GET /s/version`，作为「服务端是否切到这个包」的补充证据。它回答的是源站
版本，绝不回答「学生能否通过正常域名访问」——后者仍以域名探测为准，单列待核实。

安全边界（务必保持，与部署手册 §9 的 IP 直连入口同一口径）：
- 目标主机、端口、路径全部是常量，不接受环境变量或调用方传入的 URL/证书参数。
- 只信任仓库内固定的公开证书 `iOS/StudentApp/Resources/cloud-ip-cert.pem`：先核对其
  DER 的 SHA-256 等于已复核的固定摘要，再用它（且仅用它）作为唯一信任根建立 TLS。
- `verify_mode=CERT_REQUIRED` + 主机名校验；按 IP 连接不发 SNI，靠证书里的 IP SAN 校验。
- 握手后、发 GET 前，逐字节核对服务端出示的叶子证书 DER 与固定证书一致，并校验 IP SAN。
- 不走代理、不跟随重定向（非 200 一律失败）、只读 `/s/version`、不发送任何凭证。
- 限制响应体积与总时长：即便对端持续少量返回（慢响应），也用「剩余预算」收紧每次读取
  的超时，保证整次核对不超过墙钟上限。
- 任何异常都收敛为带固定原因码的 PinnedVersionError，绝不外泄响应正文或异常消息。

本模块不做任何 I/O 于导入期；证书与网络都只在 read_pinned_version() 内按需读取。
两个调用脚本都用「绝对 __file__ 路径 + importlib」加载本模块，不注入 sys.path。
"""
import hashlib
import http.client
import json
from pathlib import Path
import re
import socket
import ssl
import time

# 固定入口（与部署手册 §9 / Caddyfile 的 IP 站点一致）；不从环境或调用方读取。
FIXED_IP = '8.163.96.197'
FIXED_PORT = 443
VERSION_PATH = '/s/version'
USER_AGENT = 'sel-origin-version/1'

# 已复核的固定公开证书 DER 摘要（openssl x509 -fingerprint -sha256 去掉冒号小写）。
# 仓库证书若被替换/篡改，摘要不符即拒绝，绝不改用系统信任或放宽校验。
PINNED_DER_SHA256 = 'a7cc76b1c1f38427b86120cf146a5cbdc4384fdf41315930915645f7ae853af0'
# 证书路径相对本模块固定推算（deploy/ci/ → 仓库根 → iOS/StudentApp/Resources）。
_CERT_PATH = Path(__file__).resolve().parents[2] / 'iOS/StudentApp/Resources/cloud-ip-cert.pem'

TOTAL_BUDGET = 8.0        # 整次只读核对的墙钟上限（秒），慢响应也受限
CONNECT_TIMEOUT = 5.0     # 连接/握手单次上限（仍受总预算收紧）
MAX_BODY = 64 * 1024      # /s/version 响应体积上限
_READ_CHUNK = 64 * 1024

COMMIT_RE = re.compile(r'[0-9a-f]{40}\Z')
RUN_RE = re.compile(r'[0-9]{1,16}-[0-9]{1,4}\Z')

# 固定原因码：只输出这些词，不输出原始响应/错误文本。
REASONS = frozenset({'pin', 'timeout', 'network', 'tls', 'leaf', 'san', 'http', 'size', 'version'})

# 便于离线测试替换的连接类（默认即标准库 HTTPSConnection，不走代理）。
_HTTPSConnection = http.client.HTTPSConnection


class PinnedVersionError(Exception):
    """固定源站核对失败；reason 为固定原因码，绝不携带响应正文或原始异常消息。"""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason if reason in REASONS else 'network'


def _pinned_cert():
    """读取仓库固定公开证书并核对 DER 摘要；返回 (PEM 文本, DER 字节)。"""
    try:
        pem_text = _CERT_PATH.read_text(encoding='utf-8')
    except OSError:
        raise PinnedVersionError('pin')
    if 'PRIVATE KEY' in pem_text:
        raise PinnedVersionError('pin')
    try:
        der = ssl.PEM_cert_to_DER_cert(pem_text)
    except (ValueError, ssl.SSLError):
        raise PinnedVersionError('pin')
    if hashlib.sha256(der).hexdigest() != PINNED_DER_SHA256:
        raise PinnedVersionError('pin')
    return pem_text, der


def _build_context(pem_text):
    """只信任固定证书的 TLS 客户端上下文：CERT_REQUIRED + 主机名校验，不加载系统根。"""
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.verify_mode = ssl.CERT_REQUIRED
    context.check_hostname = True
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    # cadata 只加入这张固定证书作为唯一信任根；不调用 load_default_certs。
    context.load_verify_locations(cadata=pem_text)
    return context


def _verify_peer(sock, pinned_der):
    """握手后、发 GET 前：叶子证书 DER 逐字节一致 + 证书含固定 IP 的 IP SAN。"""
    peer_der = sock.getpeercert(binary_form=True)
    if not peer_der or hashlib.sha256(peer_der).hexdigest() != hashlib.sha256(pinned_der).hexdigest():
        raise PinnedVersionError('leaf')
    peer = sock.getpeercert()
    san = peer.get('subjectAltName', ()) if isinstance(peer, dict) else ()
    if ('IP Address', FIXED_IP) not in san:
        raise PinnedVersionError('san')


def _read_limited(response, sock, remaining):
    """限量读取正文；每次读取前把超时收紧到剩余预算，慢响应也不能突破总时长。"""
    chunks, total = [], 0
    while True:
        sock.settimeout(remaining())
        chunk = response.read1(_READ_CHUNK)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_BODY:
            raise PinnedVersionError('size')
        chunks.append(chunk)
    return b''.join(chunks)


def _parse_version(body):
    """严格解析 /s/version：只保留校验过的 commit/run，丢弃其余一切字段。"""
    try:
        data = json.loads(body.decode('utf-8'))
    except (ValueError, UnicodeDecodeError):
        raise PinnedVersionError('version')
    if not isinstance(data, dict):
        raise PinnedVersionError('version')
    commit, run = data.get('commit'), data.get('run')
    if not isinstance(commit, str) or not COMMIT_RE.fullmatch(commit):
        raise PinnedVersionError('version')
    if not isinstance(run, str) or not RUN_RE.fullmatch(run):
        raise PinnedVersionError('version')
    return {'commit': commit, 'run': run}


def read_pinned_version():
    """只读固定源站 /s/version，返回 {'commit': 40hex, 'run': '<digits>-<digits>'}。

    无参数：目标与证书全部固定。任何失败抛 PinnedVersionError（带固定原因码）。
    """
    deadline = time.monotonic() + TOTAL_BUDGET

    def remaining():
        left = deadline - time.monotonic()
        if left <= 0:
            raise PinnedVersionError('timeout')
        return left

    pem_text, pinned_der = _pinned_cert()
    context = _build_context(pem_text)
    conn = _HTTPSConnection(FIXED_IP, FIXED_PORT, context=context,
                            timeout=min(CONNECT_TIMEOUT, remaining()))
    try:
        conn.connect()
        # 先核对叶子证书与 IP SAN，再发任何 HTTP 请求。
        _verify_peer(conn.sock, pinned_der)
        conn.sock.settimeout(remaining())
        conn.request('GET', VERSION_PATH,
                     headers={'User-Agent': USER_AGENT, 'Accept': 'application/json'})
        conn.sock.settimeout(remaining())
        response = conn.getresponse()
        # 非 200（含 3xx 重定向）一律失败，绝不跟随重定向、不读错误页正文。
        if response.status != 200:
            raise PinnedVersionError('http')
        body = _read_limited(response, conn.sock, remaining)
    except PinnedVersionError:
        raise
    except ssl.SSLCertVerificationError:
        raise PinnedVersionError('tls')
    except ssl.SSLError:
        raise PinnedVersionError('tls')
    except (TimeoutError, socket.timeout):
        raise PinnedVersionError('timeout')
    except OSError:
        raise PinnedVersionError('network')
    except (http.client.HTTPException, ValueError):
        raise PinnedVersionError('network')
    finally:
        conn.close()
    return _parse_version(body)
