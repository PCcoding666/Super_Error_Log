#!/usr/bin/env python3
"""发布后证据核对（#312）：学生入口与线上版本。

独立、无凭证、只读、限时的后续步骤：复用 publish.sh 的固定分类输出，对固定公网域名
做匿名 GET 探测，区分已上线、已接替、已回退、等待核实、未上线与线上探测异常。

边界（务必保持）：
- 学生入口只查固定域名。两次版本请求均在 HTTP 前中断时，可补查固定证书源站的版本。只发 GET。
- 不跟随重定向、不带 cookie/凭证/Authorization；严格校验证书。
- 限制单请求时长、总时长与响应读取大小。
- 日志与摘要只出现固定原因码和校验过的 commit/run；响应正文、任意字符串、异常消息
  一律不进入输出。探测不可用记为「等待核实」，绝不解释为发布失败或服务宕机。
- 发布失败/超时保留原始发布结论（工作流仍失败）；接替不误报。

真实识别、登录后操作与真机体验不在本探测范围内，单列为未测。
"""
from contextlib import nullcontext
import http.client
import importlib.util
import json
import os
from pathlib import Path
import re
import ssl
import sys
import time
import urllib.error
import urllib.request


def _load_shared_origin():
    # Both CI jobs run with -I. Load only the adjacent, trusted script, without
    # modifying sys.path or executing any archive or PR data.
    path = Path(__file__).resolve().parent / 'origin_version.py'
    spec = importlib.util.spec_from_file_location('sel_origin_version', str(path))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_ORIGIN = _load_shared_origin()
wall_limit = _ORIGIN.wall_limit

PUBLIC_ORIGIN = 'https://study.pccoding666.com'
REQUEST_TIMEOUT = 10      # 单请求秒数上限
PROBE_DEADLINE = 90       # 整个探测的秒数上限（步骤另有 timeout-minutes 兜底）
VERSION_GAP = 2           # 两次 /s/version 读取的间隔秒数
MAX_BODY = 1024 * 1024    # 每个响应最多读取的字节数

COMMIT_RE = re.compile(r'^[0-9a-f]{40}$')
RUN_RE = re.compile(r'^[0-9]{1,16}-[0-9]{1,4}$')
# 登录页引用的同源静态资源白名单：只认 /s/assets/ 或 /s/app/assets/ 下的 js/css，
# 拒绝查询串、编码字符与穿越；数量上限与固定发布器一致（1–4 个）。
ASSET_RE = re.compile(rb'(?:src|href)="(/s/[^"?]+\.(?:js|css))"')
ASSET_PATH_RE = re.compile(r'^/s/(?:app/)?assets/[A-Za-z0-9][A-Za-z0-9._-]*\.(js|css)$')

# 传输层失败原因码（拿不到任何 HTTP 响应）。
TRANSPORT_CODES = frozenset({'probe_timeout', 'probe_network', 'probe_tls'})
# 内容层异常原因码（拿到了响应但不符合合同）——这些才构成「线上探测异常」。
CONTENT_FAIL_CODES = frozenset({
    'login_bad', 'entry_bad', 'asset_missing', 'asset_bad', 'asset_html',
    'notebook_leak', 'notebook_bad', 'manifest_bad', 'help_bad',
    'guard_open', 'guard_bad', 'redirect_blocked', 'response_too_large',
})
# 允许出现在输出里的全部固定原因码（白名单之外的字符串一律不进日志）。
REASON_CODES = TRANSPORT_CODES | CONTENT_FAIL_CODES | frozenset({
    'version_match', 'version_mismatch', 'version_unstable', 'version_invalid',
    'version_unavailable', 'probe_unavailable', 'identity_invalid', 'collector_error',
    'publish_superseded', 'publish_deployed', 'publish_failed',
    'publish_rolled_back', 'publish_rollback_failed', 'publish_timeout', 'publish_unknown',
})

# 固定分类 → 中文结论 / 学生影响 / 行动建议。全部是常量，绝不拼接响应内容。
STATE_TEXT = {
    'rollback_failed': ('发布和回退均失败',
                        '学生入口存在中断风险，请优先核实。',
                        '立即检查当前服务、备份和私有发布记录。禁止重复提交或覆盖新写入。'),
    'verified': ('已上线，核对通过',
                 '公网入口已返回本次版本，登录页和静态资源可达。',
                 '无需处理。真实识别、登录后操作与真机体验仍属未测。'),
    'superseded': ('已接替（本次未发布）',
                   '当前提供的版本见下方。本次改动是否上线取决于后继版本。',
                   '跟进后继运行，30 分钟后核对线上提交包含关系。无需单独重发。'),
    'rolled_back': ('已回退，发布失败',
                    '发布器报告程序已回退。请核对实际版本和入口。',
                    '需处理。查看服务器私有 failure.log，修复后重新提交；不要自动重发或回滚数据。'),
    'failed': ('本次未切换版本',
               '切换前停止，当前版本和入口状态见下方。',
               '需处理。按 README「失败与恢复」排查；先查询服务器状态，再决定是否重跑。'),
    'timeout': ('等待核实（发布等待超时）',
                '服务器任务独立运行，可能已完成；学生入口以探测证据为准。',
                '待核实。先查询 status RUN，再决定是否 Re-run；不要连续重启或反复上传。'),
    'unknown': ('等待核实（证据不足）',
                '无法确认线上版本或入口；探测不可用不等于服务宕机。',
                '待核实。交由机器人 30 分钟复查或人工打开学生入口确认。'),
    'drift': ('线上版本与本次不符',
              '线上正在服务的是另一版本；本次发布是否生效无法确认。',
              '需处理。先对照最新 main 运行回执确认是否被后续成功发布接替；若不是，按线上故障处理。'),
    'probe_failed': ('线上探测异常',
                     '学生入口或匿名拒绝合同出现异常，可能影响登录/录入或暴露受保护接口。',
                     '需处理。按异常项检查登录页、静态资源与匿名拒绝；不得把探测失败直接解释为服务宕机。'),
}
# 探测项 → 中文名（用于摘要证据列表）。
CHECK_LABELS = {
    'version': '线上版本 /s/version（两次）',
    'login': '学生登录页 /s/',
    'assets': '登录页静态资源（JS/CSS）',
    'entry_new': '录入入口 /s/new（未登录）',
    'entry_me': '个人入口 /s/me（未登录）',
    'notebook': '错题本接口 /s/api/notebook（匿名）',
    'manifest': 'iPhone 主屏幕清单（standalone）',
    'manifest_android': 'Android 桌面快捷方式清单（browser）',
    'help': '帮助页 /help/',
    'guard_health': '受保护接口 /v1/health（匿名须 401）',
    'guard_week': '受保护接口 /v2/week（匿名须 401）',
}
CODE_LABELS = {
    'ok': '通过',
    'version_match': 'commit 与 run 均与本次一致',
    'version_mismatch': 'commit/run 与本次不符',
    'version_unstable': '两次读取不一致',
    'version_invalid': '响应非法或字段缺失',
    'version_unavailable': '请求失败',
    'probe_timeout': '超时', 'probe_network': '网络不可达', 'probe_tls': '证书校验失败',
    'response_too_large': '响应超出大小上限', 'redirect_blocked': '出现重定向（已拒绝跟随）',
    'login_bad': '登录页内容异常', 'entry_bad': '入口未显示登录页',
    'asset_missing': '资源缺失', 'asset_bad': '资源类型/内容异常', 'asset_html': '资源被登录页顶替',
    'notebook_leak': '匿名 200 非登录页（疑似泄露）', 'notebook_bad': '匿名响应异常',
    'manifest_bad': '安装清单异常', 'help_bad': '帮助页异常',
    'guard_open': '匿名意外放行（须 401）', 'guard_bad': '匿名拒绝异常',
}


class Response:
    """只保留判定所需的最小字段；正文仅在进程内用于校验，绝不外泄。"""

    def __init__(self, status, content_type, body):
        self.status = status
        self.content_type = content_type or ''
        self.body = body or b''


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """拒绝一切重定向：返回 None 让 urllib 把 3xx 当作 HTTPError 抛出，绝不跟随。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def build_opener():
    """无凭证只读 opener：严格证书校验、无 cookie 处理器、无重定向、固定 UA。"""
    context = ssl.create_default_context()  # 默认 check_hostname=True、CERT_REQUIRED
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}), _ORIGIN.PublicHTTPSHandler(context=context), _NoRedirect())
    opener.addheaders = [('User-Agent', 'sel-release-evidence/1')]
    return opener


class ProbeDeadline(Exception):
    """整个核对任务耗尽预算。"""


class RequestDeadline(TimeoutError):
    """单次连接或读取耗尽预算。"""


def fetch(opener, path, deadline):
    """GET 固定路径，返回 (Response, None) 或 (None, 固定原因码)。

    只取状态码/内容类型/受限正文；任何异常都映射成固定原因码，异常消息不外泄。
    """
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return None, 'budget_exhausted' if path == '/s/version' else 'probe_timeout'
    # Android 桌面快捷方式必须保留浏览器文件选择器。两个请求只改变 UA。
    headers = {}
    if path in ('/s/manifest.webmanifest', 'android_manifest'):
        platform = 'Android' if path == 'android_manifest' else 'iPhone'
        headers['User-Agent'] = 'Mozilla/5.0 (%s) sel-release-evidence/1' % platform
        path = '/s/manifest.webmanifest'
    request = urllib.request.Request(PUBLIC_ORIGIN + path, headers=headers, method='GET')
    version = path == '/s/version'
    budget = min(REQUEST_TIMEOUT, remaining)
    try:
        with (nullcontext() if version else wall_limit(budget, RequestDeadline)), (
                _ORIGIN.open_version(opener.open, request, budget) if version
                else opener.open(request, timeout=budget)) as resp:
            body = resp.read(MAX_BODY + 1)
            if version and not _ORIGIN.complete(resp):
                return None, 'incomplete_version'
            status = resp.status
            content_type = resp.headers.get('Content-Type', '')
    except urllib.error.HTTPError as error:
        # 4xx/5xx/3xx：只读状态码，不读正文（避免把错误页内容带进进程）。
        error.close()
        return Response(error.code, '', b''), None
    except (OSError, http.client.HTTPException) as error:
        # urllib.error.URLError derives from OSError. Keep regular endpoint
        # classifications, but only an explicit pre-response outage can be
        # used for secondary version evidence. Incomplete headers/bodies
        # and ambiguous exceptions are never retried as connection failures.
        reason = error.reason if isinstance(error, urllib.error.URLError) else error
        if version:
            if isinstance(error, _ORIGIN.IncompleteResponse):
                return None, 'incomplete_version'
            if _ORIGIN.transport_failure(error):
                if isinstance(reason, ssl.SSLEOFError):
                    return None, 'version_tls_eof'
                return None, 'probe_timeout' if isinstance(reason, TimeoutError) else 'probe_network'
            return None, 'probe_tls' if isinstance(reason, ssl.SSLError) else 'unknown_version_error'
        if isinstance(reason, ssl.SSLError):
            return None, 'probe_tls'
        return None, 'probe_timeout' if isinstance(reason, TimeoutError) else 'probe_network'
    if len(body) > MAX_BODY:
        return None, 'response_too_large'
    return Response(status, content_type, body), None


def is_login_html(resp):
    """登录页合同：200 + text/html + 邀请码文案 + 登录表单。任意 200 不算通过。"""
    if resp is None or resp.status != 200:
        return False
    if 'text/html' not in resp.content_type.lower():
        return False
    text = resp.body.decode('utf-8', 'replace')
    return '邀请码' in text and 'action="/s/login"' in text


def looks_html(body):
    head = body[:512].lstrip().lower()
    return head.startswith(b'<!doctype') or head.startswith(b'<html') or b'<html' in head


def login_assets(body):
    """从登录页提取白名单内的同源 JS/CSS 路径（去重、限量）；只返回校验过的路径。"""
    paths = []
    for raw in ASSET_RE.findall(body)[:8]:
        path = raw.decode('ascii', 'replace')
        if ASSET_PATH_RE.fullmatch(path) and path not in paths:
            paths.append(path)
    if not (1 <= len(paths) <= 4 and all(any(p.endswith(ext) for p in paths) for ext in ('.js', '.css'))):
        return []
    return paths


def asset_ok(path, resp):
    """资源必须是真实的 JS/CSS：200、内容类型匹配、非空、且不是被登录页顶替的 HTML。"""
    if resp is None or resp.status != 200 or not resp.body:
        return False
    ctype = resp.content_type.lower()
    if path.endswith('.js'):
        if 'javascript' not in ctype:
            return False
    elif 'text/css' not in ctype:
        return False
    return not looks_html(resp.body)


def parse_version(resp):
    if resp is not None and resp.status == 200:
        return _ORIGIN.decode(resp.body)
    return None


# 固定源站证据的稳定状态：两次一致才算 verified；其余都不构成「学生已可用」。
ORIGIN_STATUSES = frozenset({'verified', 'unstable', 'invalid', 'unavailable'})


def collect_origin(origin_reader, sleep=time.sleep):
    """两次固定源站只读核对，返回稳定状态的源站证据（绝不声称学生域名已可用）。

    仅在域名版本传输失败后作为补充证据调用；任何失败都收敛为固定状态，不外泄异常。
    两次读取一致才给 verified 并附校验过的 commit/run；总时长受读取器自身预算与外层
    墙钟闹钟双重约束。
    """
    try:
        first = _ORIGIN.identity(origin_reader())
        if first is None:
            return {'status': 'invalid'}
        sleep(VERSION_GAP)
        second = _ORIGIN.identity(origin_reader())
        if second is None:
            return {'status': 'invalid'}
    except ProbeDeadline:
        raise
    except Exception:
        return {'status': 'unavailable'}
    if first != second:
        return {'status': 'unstable'}
    return {'status': 'verified', 'commit': first['commit'], 'run': first['run']}


def manifest_ok(resp, display):
    if resp is None or resp.status != 200:
        return False
    if 'manifest+json' not in resp.content_type.lower() and 'json' not in resp.content_type.lower():
        return False
    try:
        data = json.loads(resp.body.decode('utf-8'))
    except (ValueError, UnicodeDecodeError):
        return False
    return (isinstance(data, dict) and data.get('start_url') == '/s/' and data.get('display') == display
            and data.get('scope') == '/s/'
            and isinstance(data.get('icons'), list) and len(data['icons']) > 0)


def help_ok(resp):
    if resp is None or resp.status != 200 or 'text/html' not in resp.content_type.lower():
        return False
    return '超级错题本'.encode('utf-8') in resp.body


def _status_code(resp, err, bad_code):
    """把一次请求映射成固定原因码：传输失败原样保留；3xx 记重定向；其余按合同判定。"""
    if err is not None:
        return err
    if 300 <= resp.status < 400:
        return 'redirect_blocked'
    return bad_code


def probe_surface(fetcher, checks):
    """逐项追加固定原因码。即使后续超时，已完成的探测也能进入回执。"""
    # 登录页 + 其引用的真实静态资源。
    login_resp, login_err = fetcher('/s/')
    if login_err is not None:
        # 传输失败：登录页与资源都不可用，记传输码，不算内容缺失。
        checks.append(('login', login_err))
        checks.append(('assets', login_err))
    elif is_login_html(login_resp):
        checks.append(('login', 'ok'))
        paths = login_assets(login_resp.body)
        if not paths:
            checks.append(('assets', 'asset_missing'))
        else:
            asset_code = 'ok'
            for path in paths:
                resp, err = fetcher(path)
                if err is not None:
                    asset_code = err
                    break
                if resp.status != 200:
                    asset_code = 'asset_missing'
                    break
                if not asset_ok(path, resp):
                    asset_code = 'asset_html' if looks_html(resp.body) else 'asset_bad'
                    break
            checks.append(('assets', asset_code))
    else:
        checks.append(('login', _status_code(login_resp, None, 'login_bad')))
        checks.append(('assets', 'asset_missing'))
    # 录入与个人入口：未登录都应看到登录页。
    for name, path in (('entry_new', '/s/new'), ('entry_me', '/s/me')):
        resp, err = fetcher(path)
        if err is None and is_login_html(resp):
            checks.append((name, 'ok'))
        else:
            checks.append((name, _status_code(resp, err, 'entry_bad')))
    # 错题本接口：真实合同是匿名 200 登录页（或 401）；任意 200（如 JSON）算疑似泄露。
    resp, err = fetcher('/s/api/notebook')
    if err is None and (resp.status == 401 or is_login_html(resp)):
        checks.append(('notebook', 'ok'))
    elif err is None and resp.status == 200:
        checks.append(('notebook', 'notebook_leak'))
    else:
        checks.append(('notebook', _status_code(resp, err, 'notebook_bad')))
    # 安装清单与帮助页。
    for name, path, display in (('manifest', '/s/manifest.webmanifest', 'standalone'),
                                ('manifest_android', 'android_manifest', 'browser')):
        resp, err = fetcher(path)
        checks.append((name, 'ok' if err is None and manifest_ok(resp, display)
                       else _status_code(resp, err, 'manifest_bad')))
    resp, err = fetcher('/help/')
    checks.append(('help', 'ok' if err is None and help_ok(resp)
                   else _status_code(resp, err, 'help_bad')))
    # 受保护接口：匿名必须 401；200 是意外放行。
    for name, path in (('guard_health', '/v1/health'), ('guard_week', '/v2/week')):
        resp, err = fetcher(path)
        if err is None and resp.status == 401:
            checks.append((name, 'ok'))
        elif err is None and resp.status == 200:
            checks.append((name, 'guard_open'))
        else:
            checks.append((name, _status_code(resp, err, 'guard_bad')))


def validated_publish(state, outcome):
    if outcome == 'success' and state in ('deployed', 'superseded'):
        return state
    if outcome == 'failure' and state in ('failed', 'rolled_back', 'rollback_failed', 'timeout'):
        return state
    return 'unknown'


def _new_progress():
    """一次核对的可恢复局部状态（绝不使用全局可变状态）。每完成一项即时写入。"""
    return {'online': {'commit': None, 'run': None}, 'checks': [], 'reasons': [],
            'version': 'skipped', 'version_http': False, 'identity_invalid': False, 'origin': None}


def _classify(progress, publish_state, publish_outcome, interrupt_code=None):
    """按固定优先级把（可能不完整的）证据归类。正常完成与采集中断共用同一套判定。

    interrupt_code 为 'probe_timeout'/'collector_error' 时表示采集被异常打断：此时证据
    不完整，绝不算已验证；但已确认的内容异常/版本不符/发布结论仍按原优先级保留。
    """
    published = validated_publish(publish_state, publish_outcome)
    online = progress['online']
    checks = progress['checks']
    reasons = list(progress['reasons'])
    version_verdict = progress['version']
    http_seen = progress['version_http'] or any(
        name != 'version' and code not in TRANSPORT_CODES for name, code in checks)
    identity_invalid = progress['identity_invalid']
    if interrupt_code is not None:
        reasons.append(interrupt_code)
    codes = [code for _, code in checks]

    def finish(state):
        if publish_outcome == 'failure':
            code = 1
        elif state in ('drift', 'probe_failed') or identity_invalid:
            code = 1
        else:
            code = 0
        return {'state': state, 'publish': published, 'outcome': publish_outcome,
                'online': online, 'checks': checks, 'reasons': reasons,
                'version': version_verdict, 'exit_code': code, 'origin': progress.get('origin')}

    if identity_invalid:
        return finish('unknown')
    if published != 'deployed':
        # 失败/回退/超时/接替：保留原始发布结论（工作流仍失败）；探测只作补充证据。
        reasons.append('publish_' + published)
        reasons.extend(code for code in codes if code != 'ok')
        return finish(published)

    # deployed：综合版本与入口判定最终分类。
    reasons.extend(code for code in codes if code != 'ok' and code not in reasons)
    if not http_seen:
        reasons.append('probe_unavailable')
        return finish('unknown')  # 探测整体不可用：等待核实，绝非发布失败
    if any(code in CONTENT_FAIL_CODES for code in codes):
        return finish('probe_failed')
    if version_verdict == 'mismatch':
        return finish('drift')
    # 采集中断（证据不完整）、版本未确认一致、或仍有传输失败：都不能声称已验证。
    if interrupt_code is not None or version_verdict != 'match' or any(
            code in TRANSPORT_CODES for code in codes):
        return finish('unknown')
    return finish('verified')


def collect(publish_state, publish_outcome, expected_commit, expected_run, fetcher,
            sleep=time.sleep, progress=None, origin_reader=None):
    """纯判定逻辑（便于离线测试）：返回固定分类结果，不做任何 I/O 输出。

    fetcher(path) -> (Response|None, 原因码|None)。sleep 可注入以免测试等待。
    progress 为可选的可恢复局部状态：每完成一项即时写入，供上层在采集异常时恢复证据。
    origin_reader 为可选的固定源站读取器：仅当域名版本两次都传输失败（网络/超时）时，
    才补充独立的源站证据；绝不改变状态、退出码与已知观测，也不声称学生域名已可用。
    """
    if progress is None:
        progress = _new_progress()
    single_get = fetcher

    def fetcher(path):
        response, error = single_get(path)
        if error in ('probe_network', 'probe_timeout'):
            sleep(0.4)
            return single_get(path)
        return response, error

    reasons = progress['reasons']
    if not (COMMIT_RE.fullmatch(expected_commit or '') and RUN_RE.fullmatch(expected_run or '')):
        progress['identity_invalid'] = True
        reasons.append('identity_invalid')
        return _classify(progress, publish_state, publish_outcome)

    # 版本核对：两次读取，区分一致/不符/漂移/非法/不可用。与 HTTP 健康分开判定。
    # 第一次读到校验过的版本就即时落入可恢复状态；但只有两次一致才谈得上 match/verified。
    resp1, err1 = fetcher('/s/version')
    if err1 is None:
        progress['version_http'] = True
    ver1 = parse_version(resp1) if err1 is None else None
    if ver1 is not None:
        progress['online'] = ver1
    sleep(VERSION_GAP)
    resp2, err2 = fetcher('/s/version')
    if err2 is None:
        progress['version_http'] = True
    ver2 = parse_version(resp2) if err2 is None else None
    if err1 is not None and err2 is not None:
        version_verdict = 'unavailable'
        reasons.append('version_unavailable')
    elif ver1 is None and ver2 is None:
        version_verdict = 'invalid'
        reasons.append('version_invalid')
    elif ver1 is None or ver2 is None or ver1 != ver2:
        version_verdict = 'unstable'
        reasons.append('version_unstable')
        progress['online'] = ver1 or ver2 or progress['online']
    else:
        progress['online'] = ver1
        if ver1['commit'] == expected_commit and ver1['run'] == expected_run:
            version_verdict = 'match'
            reasons.append('version_match')
        else:
            version_verdict = 'mismatch'
            reasons.append('version_mismatch')
    progress['version'] = version_verdict
    progress['checks'].append(('version', 'ok' if version_verdict == 'match'
                               else 'version_' + version_verdict))

    # 域名版本两次都因网络/超时拿不到响应时，补充独立固定源站证据（证书失败不触发）。
    # 这只是「服务端是否切到这个包」的旁证；学生域名可访问性仍单列待核实，状态不变。
    eligible = {'probe_network', 'probe_timeout', 'version_tls_eof'}
    if origin_reader is not None and err1 in eligible and err2 in eligible:
        progress['origin'] = collect_origin(origin_reader, sleep)
    # Preserve identity even when later student-entry checks exhaust the budget.
    probe_surface(fetcher, progress['checks'])
    return _classify(progress, publish_state, publish_outcome)


def follow_up(relation, successor, surface):
    """30 分钟复查的只读判定。relation 来自 GitHub compare 目标提交...线上提交。"""
    if surface == 'bad':
        return 'action_required'
    if relation in ('ahead', 'identical') and surface == 'ok':
        return 'covered'
    if relation == 'behind' and successor == 'failure':
        return 'action_required'
    return 'pending'


def _clean_reasons(reasons):
    """只保留白名单内的固定原因码，去重保序；任何意外字符串都被丢弃。"""
    seen = []
    for code in reasons:
        if code in REASON_CODES and code not in seen:
            seen.append(code)
    return seen


def render(result, expected_commit, expected_run):
    """生成机器可读单行状态 + 中文结论（日志）+ 中文摘要（Markdown）。

    只使用固定常量与校验过的 commit/run；绝不拼接响应正文或任意字符串。
    """
    state = result['state']
    reasons = _clean_reasons(result['reasons'])
    online = result['online']
    # 只输出校验过的版本标识；任何意外字符串（含环境注入）都降级为 none。
    commit = expected_commit if COMMIT_RE.fullmatch(expected_commit or '') else 'none'
    run = expected_run if RUN_RE.fullmatch(expected_run or '') else 'none'
    online_commit = online['commit'] if COMMIT_RE.fullmatch(online['commit'] or '') else 'none'
    online_run = online['run'] if RUN_RE.fullmatch(online['run'] or '') else 'none'
    publish = result['publish'] if result['publish'] in (
        'superseded', 'deployed', 'rolled_back', 'failed', 'rollback_failed', 'timeout') else 'unknown'
    rollback = {'rolled_back': 'succeeded', 'failed': 'not_needed', 'deployed': 'not_needed',
                'rollback_failed': 'failed'}.get(publish, 'unknown')
    checks = {name: code if code in CODE_LABELS else 'unknown'
              for name, code in result['checks'] if name in CHECK_LABELS}
    surface_codes = [checks.get(name) for name in CHECK_LABELS if name != 'version']
    surface = ('bad' if any(code in CONTENT_FAIL_CODES for code in surface_codes) else
               'ok' if all(code == 'ok' for code in surface_codes) else 'unknown')
    # 源站旁证单独成字段：只保留固定状态与校验过的 commit/run，绝不混入域名结论。
    origin = result.get('origin')
    origin_payload = None
    if isinstance(origin, dict) and origin.get('status') in ORIGIN_STATUSES:
        origin_payload = {'status': origin['status']}
        if origin['status'] == 'verified':
            oc, orun = origin.get('commit'), origin.get('run')
            if isinstance(oc, str) and COMMIT_RE.fullmatch(oc) and isinstance(orun, str) and RUN_RE.fullmatch(orun):
                origin_payload['commit'], origin_payload['run'] = oc, orun
            else:
                origin_payload = {'status': 'invalid'}
    payload = dict(schema=1, state=state, publish=publish, rollback=rollback,
                   commit=commit, run=run, online_commit=online_commit, online_run=online_run,
                   checks=checks, surface=surface, reasons=reasons)
    if origin_payload is not None:
        payload['origin'] = origin_payload
    line = 'SEL_RELEASE_EVIDENCE ' + json.dumps(payload, separators=(',', ':'), sort_keys=True)
    title, impact, action = STATE_TEXT[state]
    # Keep transport evidence separate from the public domain. Describe the
    # observed batch in plain language without changing classification.
    version_line = ('- 学生域名版本：本轮未核实。' if online_commit == 'none'
                    else '- 学生域名版本：commit `%s`，run `%s`' % (online_commit, online_run))
    if (state == 'unknown' and publish == 'deployed' and surface != 'bad'
            and origin_payload and origin_payload['status'] == 'verified'):
        same_batch = (origin_payload['commit'], origin_payload['run']) == (commit, run)
        title = '等待核实（学生域名版本）'
        impact = '源站与本次发布一致。' if same_batch else '源站返回了另一批次。'
        impact += '匿名入口检查通过，域名版本仍待核实。' if surface == 'ok' else '学生入口仍待核实。'
        action = ('等机器人在 30 分钟后复查，当前无需重发。' if same_batch
                  else '先核对后续发布批次和提交包含关系，避免重复发布。')
    if surface == 'bad' and state not in ('rollback_failed', 'probe_failed'):
        impact += ' 匿名入口核对异常。'
        action = '请优先检查异常入口，再处理发布。' + action
    log_lines = [line,
                 '结论：%s' % title,
                 '学生影响：%s' % impact,
                 '行动建议：%s' % action]
    if origin_payload is not None:
        if origin_payload['status'] == 'verified':
            log_lines.append('源站旁证：固定入口两次一致 commit `%s`，run `%s`；公开域名版本仍待核实，入口见各项检查。'
                             % (origin_payload['commit'], origin_payload['run']))
        else:
            log_lines.append('源站旁证：固定入口本次未取得一致版本（%s）；公开域名版本仍待核实。' % origin_payload['status'])
    summary = ['### 发布后核对：学生入口与线上版本', '',
               '- 结论：**%s**' % title,
               '- 本次发布：commit `%s`，run `%s`' % (commit, run),
               version_line,
               '- 学生影响：%s' % impact,
               '- 行动建议：%s' % action, '', '| 探测项 | 结果 |', '| --- | --- |']
    for name, code in checks.items():
        label = CHECK_LABELS.get(name, name)
        summary.append('| %s | %s（%s） |' % (label, CODE_LABELS.get(code, code), code))
    if not checks:
        summary.append('| （未探测） | %s |' % '证据不足')
    if origin_payload is not None:
        summary.extend(['', '<details><summary>源站版本旁证（固定入口只读核对，技术依据）</summary>', ''])
        if origin_payload['status'] == 'verified':
            summary.append('- 固定源站入口两次读取一致：commit `%s`，run `%s`。'
                           % (origin_payload['commit'], origin_payload['run']))
            summary.append('- 仅证明源站服务返回该版本（服务端是否切到这个包）。本次未读到域名版本，'
                           '其他入口分别报告。源站一致不代表学生已可用，也不据此重复要求人工发布。')
        else:
            summary.append('- 固定源站入口本次未能给出一致版本（状态：`%s`）。公开域名版本仍待核实。'
                           % origin_payload['status'])
        summary.extend(['', '</details>'])
    summary.extend(['', '原因码：`%s`' % ('`, `'.join(reasons) or 'none'), '',
                    '未测：真实识别、登录后操作、真机体验。探测不可用不代表服务宕机；'
                    '本步骤不重新提交归档、不访问数据、不迁移、不重启、不回滚。'])
    return line, '\n'.join(log_lines), '\n'.join(summary) + '\n'


def main():
    publish_state = os.environ.get('SEL_PUBLISH_STATE', '')
    publish_outcome = os.environ.get('SEL_PUBLISH_OUTCOME', '')
    expected_commit = os.environ.get('GITHUB_SHA', '')
    expected_run = '%s-%s' % (os.environ.get('GITHUB_RUN_ID', ''),
                              os.environ.get('GITHUB_RUN_ATTEMPT', ''))
    # 可恢复局部状态：collect 每完成一项即时写入；即便中途异常也能保留已确认的证据。
    progress = _new_progress()
    try:
        with wall_limit(PROBE_DEADLINE, ProbeDeadline):
            deadline = time.monotonic() + PROBE_DEADLINE
            opener = build_opener()

            def fetcher(path):
                return fetch(opener, path, deadline)

            result = collect(publish_state, publish_outcome, expected_commit, expected_run,
                             fetcher, progress=progress, origin_reader=_ORIGIN.read_pinned_version)
    except Exception as error:
        # 公网采集异常不能掩盖回退失败等已知结论，也不凭成功退出码声称线上已验证。
        # 用同一套判定优先级恢复已完成的 checks 与校验过的版本身份；只输出固定原因码。
        reason = 'probe_timeout' if isinstance(error, ProbeDeadline) else 'collector_error'
        result = _classify(progress, publish_state, publish_outcome, interrupt_code=reason)
    line, log_text, summary = render(result, expected_commit, expected_run)
    print(log_text)
    summary_path = os.environ.get('GITHUB_STEP_SUMMARY')
    if summary_path:
        try:
            with open(summary_path, 'a', encoding='utf-8') as handle:
                handle.write(summary)
        except OSError:
            pass
    output_path = os.environ.get('GITHUB_OUTPUT')
    if output_path:
        try:
            with open(output_path, 'a', encoding='utf-8') as handle:
                handle.write('sel_release_state=%s\n' % result['state'])
        except OSError:
            pass
    sys.exit(result['exit_code'])


if __name__ == '__main__':
    main()
