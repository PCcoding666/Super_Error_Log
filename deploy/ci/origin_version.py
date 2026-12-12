"""Version evidence shared by the trusted CI scripts (#319).

The public hostname is authoritative for student access. Only a failure before
the first HTTP bytes may justify a separate, pinned origin identity check.
The latter sends no credentials and never grants deployment permission.
"""
from contextlib import contextmanager
from contextvars import ContextVar
import errno
import hashlib
import http.client
import json
from pathlib import Path
import queue
import re
import signal
import socket
import ssl
import threading
import time
import urllib.error
import urllib.request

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

class PinnedVersionError(Exception):
    """固定源站核对失败；reason 为固定原因码，绝不携带响应正文或原始异常消息。"""

    def __init__(self, reason):
        self.reason = reason if reason in REASONS else 'network'
        super().__init__(self.reason)


def _pinned_cert():
    """读取仓库固定公开证书并核对 DER 摘要；返回 (PEM 文本, DER 字节)。"""
    try:
        pem_text = _CERT_PATH.read_text(encoding='utf-8')
    except (OSError, UnicodeError):
        raise PinnedVersionError('pin')
    if 'PRIVATE KEY' in pem_text or pem_text.count('-----BEGIN ') != 1:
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
    if not peer_der or peer_der != pinned_der:
        raise PinnedVersionError('leaf')
    peer = sock.getpeercert()
    san = peer.get('subjectAltName', ()) if isinstance(peer, dict) else ()
    if ('IP Address', FIXED_IP) not in san:
        raise PinnedVersionError('san')


@contextmanager
def wall_limit(seconds, error):
    """在 Ubuntu runner 的主线程上计墙钟时间。内层请求永远不能延长外层预算。"""
    previous, interval = signal.getitimer(signal.ITIMER_REAL)
    if 0 < previous <= seconds:
        yield  # 保持更早的外层闹钟和它的异常类型。
        return

    def expire(*_):
        raise error()

    start = time.monotonic()
    handler = signal.signal(signal.SIGALRM, expire)
    try:
        signal.setitimer(signal.ITIMER_REAL, seconds)
        yield
    finally:
        try:
            signal.setitimer(signal.ITIMER_REAL, 0)
        finally:
            # A late alarm during disarm must not discard the outer deadline.
            signal.signal(signal.SIGALRM, handler)
            if previous:
                remaining = previous - (time.monotonic() - start)
                signal.setitimer(signal.ITIMER_REAL, max(remaining, 0.000001), interval)


class IncompleteResponse(http.client.HTTPException):
    """HTTP data arrived. Do not turn a partial response into a connection failure."""


_http_started = ContextVar('version_http_started', default=False)


class _VersionDeadline(TimeoutError):
    """Single request budget, distinct from the enclosing probe deadline."""


@contextmanager
def _version_limit(timeout):
    # A SIGALRM at disarm must not change a completed response, HTTP status
    # or certificate error into a pre-response transport failure.
    finished = False
    failure = None
    try:
        with wall_limit(timeout, _VersionDeadline):
            try:
                yield
            except Exception as error:
                failure = error
                raise
            finished = True
    except _VersionDeadline as deadline:
        if failure is not None and failure is not deadline:
            raise failure from None
        if not finished:
            raise


@contextmanager
def open_version(opener, target, timeout):
    """Guard header parsing, handoff from urllib, body and context exit together."""
    token = _http_started.set(False)
    try:
        # Keep the first-byte latch until the single-request clock is off.
        with _version_limit(timeout):
            response = opener(target, timeout=timeout)
            _http_started.set(True)
            with response as opened:
                yield opened
    except urllib.error.HTTPError:
        raise  # Keep the real status for the consumer.
    except OSError as error:
        if _http_started.get():
            raise IncompleteResponse() from error
        raise
    finally:
        _http_started.reset(token)


class _FramedVersion(http.client.HTTPResponse):
    """A version identity must reach the end of the wire message."""
    chunk_end_seen = False

    def _read_and_discard_trailer(self):
        # http.client accepts EOF after "0\r\n" in place of a final blank line.
        # /s/version has no trailers. Require the terminating CRLF on both
        # paths, even when a complete-looking JSON body has already arrived.
        if self.fp.read(2) != b'\r\n':
            raise IncompleteResponse()
        self.chunk_end_seen = True


class _HTTPSConnection(http.client.HTTPSConnection):
    response_class = _FramedVersion


class _Response(_FramedVersion):
    def begin(self):
        # urllib.open() includes waiting for headers. An interrupted 503 header
        # must not look like a timeout before the first byte. peek() consumes none.
        if not self.fp.peek(1):
            raise ConnectionResetError('empty response')
        _http_started.set(True)
        try:
            super().begin()
        except http.client.HTTPException as error:
            raise IncompleteResponse() from error


def _bounded_connect(address, timeout, source_address=None):
    """Keep DNS within the request budget even if the OS resolver ignores alarms.

    The daemon can only resolve a name. Only the caller may connect, authenticate
    the original hostname or send a request. No DNS result survives this call.
    """
    host, port = address
    limit = time.monotonic() + timeout
    resolved = queue.SimpleQueue()

    def resolve():
        try:
            resolved.put(socket.getaddrinfo(host, port, type=socket.SOCK_STREAM))
        except OSError as error:
            resolved.put(error)

    threading.Thread(target=resolve, daemon=True).start()
    try:
        addresses = resolved.get(timeout=max(0, limit - time.monotonic()))
    except queue.Empty:
        raise TimeoutError() from None
    if isinstance(addresses, OSError):
        raise addresses
    last_error = OSError('no address')
    for family, kind, proto, _, remote in addresses:
        remaining = limit - time.monotonic()
        if remaining <= 0:
            raise TimeoutError()
        sock = socket.socket(family, kind, proto)
        try:
            sock.settimeout(remaining)
            if source_address:
                sock.bind(source_address)
            sock.connect(remote)
            return sock
        except OSError as error:
            sock.close()
            last_error = error
        except BaseException:
            sock.close()
            raise
    raise last_error


class _PublicConnection(http.client.HTTPSConnection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        # Retain stdlib HTTPSConnection's normal TLS handshake and hostname.
        # Only the plain TCP dialer changes.
        self._create_connection = _bounded_connect


class _VersionConnection(_PublicConnection):
    response_class = _Response


class PublicHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        connection = _VersionConnection if req.selector == VERSION_PATH else _PublicConnection
        return self.do_open(connection, req, context=self._context)


def transport_failure(exc):
    """Use exception types and specific errno values, never message text."""
    if isinstance(exc, urllib.error.HTTPError):
        return False
    cause = exc.reason if isinstance(exc, urllib.error.URLError) else exc
    if isinstance(cause, ssl.SSLError):
        return isinstance(cause, ssl.SSLEOFError)
    if isinstance(cause, (socket.gaierror, TimeoutError, ConnectionError)):
        return True
    return isinstance(cause, OSError) and cause.errno in {
        errno.ENETUNREACH, errno.EHOSTUNREACH, errno.ENETDOWN, errno.ETIMEDOUT,
        errno.ECONNRESET, errno.ECONNREFUSED, errno.ECONNABORTED, errno.EPIPE,
    }


def complete(response):
    # HTTPResponse.read(n) / read1(n) can return a valid JSON prefix even
    # though the Content-Length has not been satisfied.
    if getattr(response, 'length', None) not in (None, 0):
        return False
    if getattr(response, 'chunked', False) is True and not getattr(response, 'chunk_end_seen', False):
        return False
    # urllib handlers may wrap a response. Check its header interface,
    # independent of the concrete class or whether the body has been read.
    headers = getattr(response, 'headers', None)
    if headers is not None:
        sizes = headers.get_all('Content-Length', [])
        transfers = headers.get_all('Transfer-Encoding', [])
        if transfers and (len(transfers) != 1 or transfers[0].strip().lower() != 'chunked'):
            return False
        if sizes and (len(sizes) != 1 or not sizes[0].strip().isascii()
                      or not sizes[0].strip().isdigit() or transfers):
            return False
    return True


def _unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('duplicate field')
    return result


def _invalid_number(_value):
    raise ValueError('non-JSON number')


def identity(value):
    if isinstance(value, dict):
        commit, run = value.get('commit'), value.get('run')
        if (isinstance(commit, str) and COMMIT_RE.fullmatch(commit)
                and isinstance(run, str) and RUN_RE.fullmatch(run)):
            return {'commit': commit, 'run': run}
    return None


def decode(body):
    if not isinstance(body, bytes) or len(body) > MAX_BODY:
        return None
    try:
        return identity(json.loads(body.decode('utf-8'), object_pairs_hook=_unique_fields,
                                   parse_constant=_invalid_number))
    except (ValueError, RecursionError):
        return None


def _read_limited(response, sock, remaining):
    chunks, total = [], 0
    while True:
        # HTTP/1.0 or Connection: close can detach the socket from the
        # connection. The outer alarm still protects the entire response.
        if sock is not None:
            sock.settimeout(remaining())
        chunk = response.read1(_READ_CHUNK)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_BODY:
            raise PinnedVersionError('size')
        chunks.append(chunk)
    if not complete(response):
        raise PinnedVersionError('http')
    return b''.join(chunks)


def read_pinned_version():
    """One bounded, non-redirecting GET with a fixed leaf certificate and IP."""
    with wall_limit(TOTAL_BUDGET, lambda: PinnedVersionError('timeout')):
        return _read_pinned()


def _read_pinned():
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
    version = decode(body)
    if not version:
        raise PinnedVersionError('version')
    return version
