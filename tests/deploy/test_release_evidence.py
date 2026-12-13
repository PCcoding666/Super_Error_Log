"""发布后证据核对（#312）离线回归：全部用内存假 HTTP 响应，绝不连真实网络。

覆盖：版本/run 不符、正常/异常登录内容、资源缺失、未授权意外放行、超时、非法响应、
接替与失败状态、两次版本漂移、重定向拒绝，以及响应正文与任意字符串无法进入日志。
"""
import importlib.util
import io
import http.client
import socket
import threading
import time
import json
import os
from pathlib import Path
import re
import ssl
import tempfile
import unittest
import urllib.request
from contextlib import contextmanager, redirect_stdout
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[2] / 'deploy/ci/verify_release.py'
WORKFLOW = Path(__file__).resolve().parents[2] / '.github/workflows/deploy.yml'
spec = importlib.util.spec_from_file_location('verify_release', str(SOURCE))
ev = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ev)

COMMIT = 'a' * 40
RUN = '123-1'
OTHER_COMMIT = 'b' * 40
OTHER_RUN = '999-1'
# 哨兵：模拟学生隐私/邀请码/密钥/任意标签，绝不允许出现在任何输出里。
SENTINELS = ['SYNTHETIC_PRIVATE_TEXT', 'SYNTHETIC_INVITE_FIELD', 'DUMMY_PRIVATE_FIELD',
             'secret-token-xyz', '任意标签<script>alert(1)</script>']
LOGIN_HTML = ('<!doctype html><html><head>'
              '<link rel="stylesheet" href="/s/assets/app.0123456789.css">'
              '<script src="/s/assets/app.0123456789.js"></script>'
              '</head><body><h1>输入邀请码</h1>'
              '<form method="post" action="/s/login" id="login-form"></form>'
              '</body></html>').encode('utf-8')
JS_BODY = b'console.log("app");'
CSS_BODY = b'.x{color:red}'
MANIFEST = json.dumps({'start_url': '/s/', 'scope': '/s/', 'display': 'standalone',
                       'icons': [{'src': '/s/assets/icon-192.png'}]}).encode('utf-8')
HELP_HTML = '<!doctype html><html><head><title>超级错题本</title></head><body>超级错题本</body></html>'.encode('utf-8')


def version_body(commit=COMMIT, run=RUN, **extra):
    payload = {'commit': commit, 'run': run, 'createdAt': '2026-01-01T00:00:00.000Z'}
    payload.update(extra)
    return json.dumps(payload).encode('utf-8')


def good_routes():
    """一整套符合合同的假响应；/s/version 用列表支持两次读取。"""
    return {
        '/s/version': [ev.Response(200, 'application/json', version_body()),
                       ev.Response(200, 'application/json', version_body())],
        '/s/': ev.Response(200, 'text/html; charset=utf-8', LOGIN_HTML),
        '/s/assets/app.0123456789.js': ev.Response(200, 'application/javascript', JS_BODY),
        '/s/assets/app.0123456789.css': ev.Response(200, 'text/css', CSS_BODY),
        '/s/new': ev.Response(200, 'text/html', LOGIN_HTML),
        '/s/me': ev.Response(200, 'text/html', LOGIN_HTML),
        '/s/api/notebook': ev.Response(200, 'text/html', LOGIN_HTML),
        'android_manifest': ev.Response(200, 'application/manifest+json', MANIFEST.replace(b'standalone', b'browser')),
        '/s/manifest.webmanifest': ev.Response(200, 'application/manifest+json', MANIFEST),
        '/help/': ev.Response(200, 'text/html', HELP_HTML),
        '/v1/health': ev.Response(401, '', b''),
        '/v2/week': ev.Response(401, '', b''),
    }


class FakeFetcher:
    """记录请求路径；按路由表返回假响应或传输错误；绝不发起真实网络。"""

    def __init__(self, routes):
        self.routes = routes
        self.paths = []

    def __call__(self, path):
        self.paths.append(path)
        if path not in self.routes:
            return None, 'probe_network'
        value = self.routes[path]
        if isinstance(value, list):
            if not value:
                return None, 'probe_network'
            item = value.pop(0)
            if isinstance(item, tuple):  # 列表里也可放传输错误
                return item
            return item, None
        if isinstance(value, tuple):  # (None, 原因码) 传输错误
            return value
        return value, None


def run_collect(routes, publish='deployed', outcome='success',
                commit=COMMIT, run=RUN):
    fetcher = FakeFetcher(routes)
    result = ev.collect(publish, outcome, commit, run, fetcher, sleep=lambda _s: None)
    return result, fetcher


class VerifiedHappyPath(unittest.TestCase):
    def test_all_ok_is_verified_exit0(self):
        result, fetcher = run_collect(good_routes())
        self.assertEqual(result['state'], 'verified')
        self.assertEqual(result['exit_code'], 0)
        self.assertEqual(result['online'], {'commit': COMMIT, 'run': RUN})
        self.assertIn('version_match', result['reasons'])
        # 版本恰好读两次；探测项齐全。
        self.assertEqual(fetcher.paths.count('/s/version'), 2)
        for name in ('login', 'assets', 'entry_new', 'entry_me', 'notebook',
                     'manifest', 'help', 'guard_health', 'guard_week'):
            self.assertIn(name, [n for n, _ in result['checks']])
        self.assertTrue(all(code == 'ok' for _, code in result['checks']))

    def test_notebook_401_also_passes(self):
        routes = good_routes()
        routes['/s/api/notebook'] = ev.Response(401, 'application/json', b'{}')
        result, _ = run_collect(routes)
        self.assertEqual(result['state'], 'verified')


class VersionJudgment(unittest.TestCase):
    def test_commit_mismatch_is_drift_exit1(self):
        routes = good_routes()
        routes['/s/version'] = [ev.Response(200, 'application/json', version_body(commit=OTHER_COMMIT)),
                                ev.Response(200, 'application/json', version_body(commit=OTHER_COMMIT))]
        result, _ = run_collect(routes)
        self.assertEqual(result['state'], 'drift')
        self.assertEqual(result['exit_code'], 1)
        self.assertEqual(result['online']['commit'], OTHER_COMMIT)

    def test_run_mismatch_is_drift(self):
        routes = good_routes()
        routes['/s/version'] = [ev.Response(200, 'application/json', version_body(run=OTHER_RUN)),
                                ev.Response(200, 'application/json', version_body(run=OTHER_RUN))]
        result, _ = run_collect(routes)
        self.assertEqual(result['state'], 'drift')
        self.assertIn('version_mismatch', result['reasons'])

    def test_two_reads_differ_is_unstable_unknown_exit0(self):
        routes = good_routes()
        routes['/s/version'] = [ev.Response(200, 'application/json', version_body()),
                                ev.Response(200, 'application/json', version_body(run=OTHER_RUN))]
        result, _ = run_collect(routes)
        self.assertEqual(result['state'], 'unknown')
        self.assertEqual(result['exit_code'], 0)
        self.assertIn('version_unstable', result['reasons'])

    def test_invalid_json_version_is_unknown(self):
        routes = good_routes()
        routes['/s/version'] = [ev.Response(200, 'application/json', b'<html>not json</html>'),
                                ev.Response(200, 'application/json', b'<html>not json</html>')]
        result, _ = run_collect(routes)
        self.assertEqual(result['state'], 'unknown')
        self.assertIn('version_invalid', result['reasons'])

    def test_null_version_fields_are_unknown(self):
        routes = good_routes()
        routes['/s/version'] = [ev.Response(200, 'application/json', version_body(commit=None, run=None)),
                                ev.Response(200, 'application/json', version_body(commit=None, run=None))]
        result, _ = run_collect(routes)
        self.assertEqual(result['state'], 'unknown')
        self.assertEqual(result['online'], {'commit': None, 'run': None})

    def test_version_unavailable_surface_ok_is_unknown(self):
        routes = good_routes()
        routes['/s/version'] = [(None, 'probe_timeout'), (None, 'probe_timeout')]
        result, _ = run_collect(routes)
        self.assertEqual(result['state'], 'unknown')
        self.assertEqual(result['exit_code'], 0)
        self.assertIn('version_unavailable', result['reasons'])

    def test_extra_version_fields_are_dropped(self):
        routes = good_routes()
        body = version_body(label=SENTINELS[4], student=SENTINELS[0])
        routes['/s/version'] = [ev.Response(200, 'application/json', body),
                                ev.Response(200, 'application/json', body)]
        result, _ = run_collect(routes)
        self.assertEqual(result['state'], 'verified')
        self.assertEqual(set(result['online']), {'commit', 'run'})


class SurfaceFailures(unittest.TestCase):
    def assert_probe_failed(self, routes, code):
        result, _ = run_collect(routes)
        self.assertEqual(result['state'], 'probe_failed')
        self.assertEqual(result['exit_code'], 1)
        self.assertIn(code, result['reasons'])

    def test_login_json_not_html_fails(self):
        routes = good_routes()
        routes['/s/'] = ev.Response(200, 'application/json', b'{"leak":true}')
        self.assert_probe_failed(routes, 'login_bad')

    def test_login_missing_marker_fails(self):
        routes = good_routes()
        routes['/s/'] = ev.Response(200, 'text/html', b'<html>welcome</html>')
        self.assert_probe_failed(routes, 'login_bad')

    def test_asset_missing_fails(self):
        routes = good_routes()
        routes['/s/assets/app.0123456789.js'] = ev.Response(404, '', b'')
        self.assert_probe_failed(routes, 'asset_missing')

    def test_asset_served_as_login_html_fails(self):
        routes = good_routes()
        routes['/s/assets/app.0123456789.js'] = ev.Response(200, 'text/html', LOGIN_HTML)
        self.assert_probe_failed(routes, 'asset_html')

    def test_asset_wrong_content_type_fails(self):
        routes = good_routes()
        routes['/s/assets/app.0123456789.css'] = ev.Response(200, 'text/plain', CSS_BODY)
        self.assert_probe_failed(routes, 'asset_bad')

    def test_no_assets_in_login_fails(self):
        routes = good_routes()
        routes['/s/'] = ev.Response(200, 'text/html',
                                    '邀请码 <form action="/s/login"></form>'.encode('utf-8'))
        self.assert_probe_failed(routes, 'asset_missing')

    def test_notebook_json_200_is_leak(self):
        routes = good_routes()
        routes['/s/api/notebook'] = ev.Response(200, 'application/json',
                                              json.dumps({'items': [SENTINELS[0]]}).encode('utf-8'))
        self.assert_probe_failed(routes, 'notebook_leak')

    def test_entry_not_login_fails(self):
        routes = good_routes()
        routes['/s/me'] = ev.Response(200, 'text/html', b'<html>dashboard</html>')
        self.assert_probe_failed(routes, 'entry_bad')

    def test_guard_open_200_fails(self):
        routes = good_routes()
        routes['/v1/health'] = ev.Response(200, 'application/json', b'{"ok":true}')
        self.assert_probe_failed(routes, 'guard_open')

    def test_guard_week_open_fails(self):
        routes = good_routes()
        routes['/v2/week'] = ev.Response(200, '', b'')
        self.assert_probe_failed(routes, 'guard_open')

    def test_wrong_android_manifest_breaks_file_picker_contract(self):
        routes = good_routes()
        routes['android_manifest'] = routes['/s/manifest.webmanifest']
        self.assert_probe_failed(routes, 'manifest_bad')

    def test_both_agents_hit_exact_same_manifest_path(self):
        class Recorder:
            def __init__(self):
                self.requests = []

            def open(self, request, timeout):
                self.requests.append(request)
                raise TimeoutError()

        opener = Recorder()
        for path in ('/s/manifest.webmanifest', 'android_manifest'):
            ev.fetch(opener, path, ev.time.monotonic() + 20)
        ios, android = opener.requests
        self.assertEqual(ios.full_url, android.full_url)
        self.assertEqual(ios.full_url, ev.PUBLIC_ORIGIN + '/s/manifest.webmanifest')
        self.assertIn('iPhone', ios.get_header('User-agent'))
        self.assertIn('Android', android.get_header('User-agent'))

    def test_manifest_bad_fails(self):
        routes = good_routes()
        routes['/s/manifest.webmanifest'] = ev.Response(200, 'application/manifest+json',
                                                        json.dumps({'start_url': '/other/'}).encode())
        self.assert_probe_failed(routes, 'manifest_bad')

    def test_help_bad_fails(self):
        routes = good_routes()
        routes['/help/'] = ev.Response(200, 'text/html', b'<html>nothing</html>')
        self.assert_probe_failed(routes, 'help_bad')

    def test_redirect_is_blocked_not_followed(self):
        routes = good_routes()
        routes['/s/'] = ev.Response(302, '', b'')
        result, fetcher = run_collect(routes)
        self.assertEqual(result['state'], 'probe_failed')
        self.assertIn('redirect_blocked', result['reasons'])
        # 绝不跟随重定向目标。
        self.assertNotIn('/evil', fetcher.paths)

    def test_oversized_body_fails(self):
        routes = good_routes()
        routes['/s/'] = (None, 'response_too_large')
        self.assert_probe_failed(routes, 'response_too_large')


class TransportAndTimeout(unittest.TestCase):
    def test_all_transport_fail_is_unknown_not_failed(self):
        routes = {path: (None, 'probe_network') for path in good_routes()}
        result, _ = run_collect(routes)
        self.assertEqual(result['state'], 'unknown')
        self.assertEqual(result['exit_code'], 0)
        self.assertIn('probe_unavailable', result['reasons'])

    def test_partial_timeout_is_unknown_exit0(self):
        routes = good_routes()
        routes['/help/'] = (None, 'probe_timeout')
        result, _ = run_collect(routes)
        self.assertEqual(result['state'], 'unknown')
        self.assertEqual(result['exit_code'], 0)
        self.assertIn('probe_timeout', result['reasons'])

    def test_tls_failure_is_unknown(self):
        routes = {path: (None, 'probe_tls') for path in good_routes()}
        result, _ = run_collect(routes)
        self.assertEqual(result['state'], 'unknown')
        self.assertIn('probe_tls', result['reasons'])


class PublishStateSemantics(unittest.TestCase):
    def test_superseded_collects_online_evidence_exit0(self):
        result, fetcher = run_collect(good_routes(), publish='superseded')
        self.assertEqual(result['state'], 'superseded')
        self.assertEqual(result['exit_code'], 0)
        self.assertEqual(fetcher.paths.count('/s/version'), 2)
        self.assertIn('publish_superseded', result['reasons'])

    def test_failed_preserves_failure_exit1(self):
        result, _ = run_collect(good_routes(), publish='failed', outcome='failure')
        self.assertEqual(result['state'], 'failed')
        self.assertEqual(result['exit_code'], 1)
        self.assertIn('publish_failed', result['reasons'])

    def test_failed_stays_failed_even_if_probe_verified(self):
        result, _ = run_collect(good_routes(), publish='failed', outcome='failure')
        self.assertEqual(result['exit_code'], 1)
        self.assertIn('version_match', result['reasons'])  # 探测证据保留，但结论不变

    def test_rolled_back_exit1(self):
        result, _ = run_collect(good_routes(), publish='rolled_back', outcome='failure')
        self.assertEqual(result['state'], 'rolled_back')
        self.assertEqual(result['exit_code'], 1)

    def test_rollback_summary_is_explicit(self):
        for publish, expected in [('failed', 'not_needed'), ('rolled_back', 'succeeded'),
                                  ('rollback_failed', 'failed'), ('timeout', 'unknown')]:
            result, _ = run_collect(good_routes(), publish=publish, outcome='failure')
            line, *_ = ev.render(result, COMMIT, RUN)
            payload = json.loads(line.split(' ', 1)[1])
            self.assertEqual(payload['rollback'], expected)
            self.assertEqual(payload['publish'], publish)
            self.assertEqual(result['exit_code'], 1)

    def test_failure_cannot_become_verified(self):
        result, _ = run_collect(good_routes(), publish='deployed', outcome='failure')
        self.assertEqual(result['state'], 'unknown')
        self.assertEqual(result['exit_code'], 1)

    def test_follow_up_requires_online_ancestry_and_healthy_surface(self):
        self.assertEqual(ev.follow_up('behind', 'failure', 'ok'), 'action_required')
        self.assertEqual(ev.follow_up('ahead', 'failure', 'ok'), 'covered')
        self.assertEqual(ev.follow_up('identical', 'success', 'ok'), 'covered')
        self.assertEqual(ev.follow_up('ahead', 'success', 'bad'), 'action_required')
        self.assertEqual(ev.follow_up('ahead', 'success', 'unknown'), 'pending')
        self.assertEqual(ev.follow_up('behind', 'success', 'ok'), 'pending')
        self.assertEqual(ev.follow_up('unknown', 'failure', 'ok'), 'pending')

    def test_transient_retry_is_bounded_and_never_retries_bad_content(self):
        for problem, calls, state in [
            ([(None, 'probe_network'), ev.Response(200, 'text/html', LOGIN_HTML)], 2, 'verified'),
            ((None, 'probe_network'), 2, 'unknown'),
            (ev.Response(200, 'text/html', b'bad'), 1, 'probe_failed'),
        ]:
            routes = good_routes()
            routes['/s/new'] = problem
            result, fetcher = run_collect(routes)
            self.assertEqual(fetcher.paths.count('/s/new'), calls)
            self.assertEqual(result['state'], state)

    def test_missing_login_script_and_non_standalone_are_not_verified(self):
        for path, resp in [
            ('/s/', ev.Response(200, 'text/html', LOGIN_HTML.replace(b'.js"', b'.txt"'))),
            ('/s/manifest.webmanifest', ev.Response(200, 'application/manifest+json', MANIFEST.replace(b'standalone', b'browser'))),
        ]:
            routes = good_routes()
            routes[path] = resp
            result, _ = run_collect(routes)
            self.assertEqual(result['state'], 'probe_failed')

    def test_timeout_publish_exit1_even_if_version_matches(self):
        result, _ = run_collect(good_routes(), publish='timeout', outcome='failure')
        self.assertEqual(result['state'], 'timeout')
        self.assertEqual(result['exit_code'], 1)
        self.assertIn('publish_timeout', result['reasons'])

    def test_unknown_publish_keeps_public_checks(self):
        result, fetcher = run_collect(good_routes(), publish='', outcome='failure')
        self.assertEqual(result['state'], 'unknown')
        self.assertEqual(result['exit_code'], 1)
        self.assertEqual(fetcher.paths.count('/s/version'), 2)

    def test_invalid_identity_is_unknown_exit1(self):
        result, fetcher = run_collect(good_routes(), commit='short', run='bad')
        self.assertEqual(result['state'], 'unknown')
        self.assertEqual(result['exit_code'], 1)
        self.assertIn('identity_invalid', result['reasons'])
        self.assertEqual(fetcher.paths, [])


class WallTimeAndFailureFallback(unittest.TestCase):
    def test_real_slow_drip_cannot_extend_the_deadline(self):
        # 本地 socket 对模拟一段始终有数据、从不触发空闲超时的 HTTP 响应。
        for per_request, total in ((0.15, 5), (5, 0.15)):
            with self.subTest(per_request=per_request), self.offline_response() as opener:
                with patch.object(ev, 'REQUEST_TIMEOUT', per_request):
                    start = time.monotonic()
                    response, error = ev.fetch(opener, '/s/', start + total)
                    self.assertIsNone(response)
                    self.assertEqual(error, 'probe_timeout')
                    self.assertLess(time.monotonic() - start, 1.5)

    @contextmanager
    def offline_response(self):
        left, right = socket.socketpair()
        finished = threading.Event()

        class LocalOpener:
            def open(self, request, timeout):
                left.settimeout(timeout)
                reply = http.client.HTTPResponse(left)
                reply.begin()
                return reply

        def drip():
            try:
                for _ in range(100):
                    if finished.wait(0.025):
                        return
                    right.sendall(b'.')
            except OSError:
                pass

        with left, right:
            right.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n')
            feeder = threading.Thread(target=drip, daemon=True)
            feeder.start()
            try:
                yield LocalOpener()
            finally:
                finished.set()
                feeder.join(timeout=1)

    def invoke(self, state, outcome, collector):
        env = {'SEL_PUBLISH_STATE': state, 'SEL_PUBLISH_OUTCOME': outcome,
               'GITHUB_SHA': COMMIT, 'GITHUB_RUN_ID': '123', 'GITHUB_RUN_ATTEMPT': '1'}
        buffer = io.StringIO()
        with patch.dict(os.environ, env, clear=True), patch.object(ev, 'build_opener', return_value=None), \
                patch.object(ev, 'collect', side_effect=collector), redirect_stdout(buffer):
            with self.assertRaises(SystemExit) as caught:
                ev.main()
        text = buffer.getvalue()
        self.assertNotIn('PRIVATE_FAILURE_MESSAGE', text)
        self.assertEqual(caught.exception.code, int(outcome == 'failure'))
        return json.loads(text.splitlines()[0].split(' ', 1)[1]), text

    def test_all_publish_outcomes_survive_a_collector_exception(self):
        for state in ('deployed', 'superseded', 'rolled_back', 'rollback_failed', 'failed', 'timeout', 'unknown', ''):
            for outcome in ('success', 'failure'):
                with self.subTest(state=state, outcome=outcome):
                    data, log = self.invoke(state, outcome, ValueError('PRIVATE_FAILURE_MESSAGE'))
                    valid = state in ('deployed', 'superseded') if outcome == 'success' else state in (
                        'failed', 'rolled_back', 'rollback_failed', 'timeout')
                    expected = state if valid and state != 'deployed' else 'unknown'
                    self.assertEqual(data['publish'], state if valid else 'unknown')
                    self.assertEqual(data['state'], expected)
                    self.assertEqual(data['surface'], 'unknown')
                    if expected == 'rollback_failed':
                        self.assertIn('发布和回退均失败', log)
                        self.assertEqual(data['rollback'], 'failed')

    def test_wall_time_limit_also_covers_non_http_collection(self):
        with patch.object(ev, 'PROBE_DEADLINE', 0.15):
            def slow(*args, **kwargs):
                time.sleep(2.0)
                raise ValueError('PRIVATE_FAILURE_MESSAGE')
            start = time.monotonic()
            result, _ = self.invoke('deployed', 'success', slow)
            self.assertLess(time.monotonic() - start, 1.5)
            self.assertIn('probe_timeout', result['reasons'])
            self.assertEqual(result['state'], 'unknown')


class InterruptedCollection(unittest.TestCase):
    """A late network exception must never erase evidence from an earlier request."""

    def invoke(self, routes, stop, *, publish='deployed', error=ev.ProbeDeadline, nth=1):
        outcome = 'success' if publish in ('deployed', 'superseded') else 'failure'
        env = {'SEL_PUBLISH_STATE': publish, 'SEL_PUBLISH_OUTCOME': outcome,
               'GITHUB_SHA': COMMIT, 'GITHUB_RUN_ID': '123', 'GITHUB_RUN_ATTEMPT': '1'}
        calls, fake, stdout = [], FakeFetcher(routes), io.StringIO()

        def fetch(_opener, path, _deadline):
            calls.append(path)
            if path == stop and calls.count(path) == nth:
                raise error('PRIVATE_FAILURE_MESSAGE')
            return fake(path)

        with patch.dict(os.environ, env, clear=True), patch.object(ev, 'build_opener', return_value=None), \
                patch.object(ev, 'VERSION_GAP', 0), patch.object(ev, 'fetch', side_effect=fetch), \
                redirect_stdout(stdout), self.assertRaises(SystemExit) as caught:
            ev.main()
        self.assertEqual(calls[-1], stop)
        self.assertEqual(calls.count(stop), nth)
        log = stdout.getvalue()
        self.assertNotIn('PRIVATE_FAILURE_MESSAGE', log)
        self.assertNotIn('SYNTHETIC_PRIVATE_TEXT', log)
        receipt = json.loads(log.splitlines()[0].split(' ', 1)[1])
        self.assertIn('probe_timeout' if error is ev.ProbeDeadline else 'collector_error', receipt['reasons'])
        return caught.exception.code, receipt

    def test_login_fault_survives_last_probe_deadline_or_exception(self):
        for error in (ev.ProbeDeadline, ValueError):
            with self.subTest(error=error):
                routes = good_routes()
                routes['/s/'] = ev.Response(503, 'text/html', b'SYNTHETIC_PRIVATE_TEXT')
                code, row = self.invoke(routes, '/v2/week', error=error)
                self.assertEqual((code, row['state'], row['surface']), (1, 'probe_failed', 'bad'))
                self.assertEqual((row['online_commit'], row['online_run']), (COMMIT, RUN))
                self.assertEqual(row['checks']['version'], 'ok')
                self.assertEqual(row['checks']['login'], 'login_bad')
                self.assertEqual(row['checks']['guard_health'], 'ok')
                self.assertNotEqual(row['checks'].get('guard_week'), 'ok')
                self.assertIn('login_bad', row['reasons'])

    def test_failure_in_anonymous_guard_and_rollback_are_both_visible(self):
        for publish in ('deployed', 'superseded', 'rolled_back', 'rollback_failed'):
            with self.subTest(publish=publish):
                routes = good_routes()
                routes['/s/api/notebook'] = ev.Response(200, 'application/json', b'SYNTHETIC_PRIVATE_TEXT')
                code, row = self.invoke(routes, '/help/', publish=publish)
                self.assertEqual(row['publish'], publish)
                self.assertEqual(row['surface'], 'bad')
                self.assertEqual(row['state'], 'probe_failed' if publish == 'deployed' else publish)
                self.assertEqual(row['checks']['notebook'], 'notebook_leak')
                self.assertIn('notebook_leak', row['reasons'])
                self.assertEqual(code, int(publish != 'superseded'))

    def test_confirmed_version_mismatch_is_not_lost_on_surface_failure(self):
        routes = good_routes()
        routes['/s/version'] = [ev.Response(200, 'application/json', version_body(OTHER_COMMIT, OTHER_RUN))] * 2
        code, row = self.invoke(routes, '/s/')
        self.assertEqual((code, row['state'], row['surface']), (1, 'drift', 'unknown'))
        self.assertEqual((row['online_commit'], row['online_run']), (OTHER_COMMIT, OTHER_RUN))
        self.assertEqual(row['checks']['version'], 'version_mismatch')

    def test_one_version_read_is_visible_but_cannot_verify_a_release(self):
        code, row = self.invoke(good_routes(), '/s/version', nth=2)
        self.assertEqual((code, row['state'], row['surface']), (0, 'unknown', 'unknown'))
        self.assertEqual((row['online_commit'], row['online_run']), (COMMIT, RUN))
        self.assertNotEqual(row['checks'].get('version'), 'ok')
        self.assertNotIn('version_match', row['reasons'])

    def test_partial_healthy_checks_remain_visible_without_claiming_success(self):
        code, row = self.invoke(good_routes(), '/s/me')
        self.assertEqual((code, row['state'], row['surface']), (0, 'unknown', 'unknown'))
        self.assertEqual((row['online_commit'], row['online_run']), (COMMIT, RUN))
        self.assertEqual(row['checks']['entry_new'], 'ok')
        self.assertNotEqual(row['checks'].get('entry_me'), 'ok')



class OutputSanitization(unittest.TestCase):
    def _render_with_sentinels(self, routes):
        result, _ = run_collect(routes)
        line, log_text, summary = ev.render(result, COMMIT, RUN)
        return line, log_text, summary

    def test_bodies_and_arbitrary_strings_never_leak(self):
        routes = good_routes()
        # 在各类响应里塞入哨兵（学生姓名、邀请码、密钥、任意标签）。
        routes['/s/'] = ev.Response(200, 'text/html',
                                    LOGIN_HTML + ('<!--%s-->' % '|'.join(SENTINELS)).encode('utf-8'))
        routes['/s/api/notebook'] = ev.Response(200, 'application/json',
                                                json.dumps({'x': SENTINELS}).encode('utf-8'))
        routes['/s/version'] = [ev.Response(200, 'application/json', version_body(note='|'.join(SENTINELS))),
                                ev.Response(200, 'application/json', version_body(note='|'.join(SENTINELS)))]
        routes['/help/'] = ev.Response(200, 'text/html', HELP_HTML + '|'.join(SENTINELS).encode('utf-8'))
        line, log_text, summary = self._render_with_sentinels(routes)
        for blob in (line, log_text, summary):
            for sentinel in SENTINELS:
                self.assertNotIn(sentinel, blob)
        # 只允许固定原因码与校验过的版本标识。
        self.assertTrue(line.startswith('SEL_RELEASE_EVIDENCE '))
        payload = json.loads(line.split(' ', 1)[1])
        self.assertEqual(payload['schema'], 1)
        self.assertEqual(payload['commit'], COMMIT)
        self.assertEqual(payload['online_commit'], COMMIT)
        self.assertEqual(payload['checks']['notebook'], 'notebook_leak')
        self.assertEqual(set(payload['checks']), set(ev.CHECK_LABELS))

    def test_reason_codes_are_whitelisted(self):
        routes = good_routes()
        routes['/v1/health'] = ev.Response(200, '', b'')
        result, _ = run_collect(routes)
        line, _, _ = ev.render(result, COMMIT, RUN)
        reasons = json.loads(line.split(' ', 1)[1])['reasons']
        for code in reasons:
            self.assertIn(code, ev.REASON_CODES)

    def test_arbitrary_publish_and_identity_strings_are_sanitized(self):
        result, _ = run_collect(good_routes(), publish='<script>alert(1)</script>',
                                outcome='success', commit='evil"; rm -rf', run='bad')
        line, log_text, summary = ev.render(result, 'evil"; rm -rf', 'bad')
        self.assertEqual(result['state'], 'unknown')
        for blob in (line, log_text, summary):
            self.assertNotIn('<script>', blob)
            self.assertNotIn('rm -rf', blob)
        self.assertEqual(json.loads(line.split(' ', 1)[1])['publish'], 'unknown')
        self.assertEqual(json.loads(line.split(' ', 1)[1])['commit'], 'none')
        self.assertEqual(json.loads(line.split(' ', 1)[1])['run'], 'none')

    def test_main_writes_sanitized_log_summary_output(self):
        routes = good_routes()
        routes['/s/api/notebook'] = ev.Response(200, 'application/json',
                                                json.dumps({'leak': SENTINELS}).encode('utf-8'))
        fetcher = FakeFetcher(routes)
        with tempfile.TemporaryDirectory() as tmp:
            summary_path = os.path.join(tmp, 'summary.md')
            output_path = os.path.join(tmp, 'output.txt')
            env = {'SEL_PUBLISH_STATE': 'deployed', 'SEL_PUBLISH_OUTCOME': 'success',
                   'GITHUB_SHA': COMMIT, 'GITHUB_RUN_ID': '123', 'GITHUB_RUN_ATTEMPT': '1',
                   'GITHUB_STEP_SUMMARY': summary_path, 'GITHUB_OUTPUT': output_path}
            buffer = io.StringIO()
            with patch.dict(os.environ, env, clear=True), \
                    patch.object(ev, 'build_opener', return_value=object()), \
                    patch.object(ev, 'fetch', side_effect=lambda opener, path, deadline: fetcher(path)), \
                    redirect_stdout(buffer):
                with self.assertRaises(SystemExit) as caught:
                    ev.main()
            self.assertEqual(caught.exception.code, 1)  # notebook 泄露 → probe_failed
            stdout = buffer.getvalue()
            summary = Path(summary_path).read_text(encoding='utf-8')
            output = Path(output_path).read_text(encoding='utf-8')
            for blob in (stdout, summary, output):
                for sentinel in SENTINELS:
                    self.assertNotIn(sentinel, blob)
            self.assertEqual(json.loads(stdout.splitlines()[0].split(' ', 1)[1])['state'], 'probe_failed')
            self.assertIn('学生影响', stdout)
            self.assertIn('行动建议', stdout)
            self.assertIn('sel_release_state=probe_failed', output)
            self.assertIn('未测', summary)


class OpenerHardening(unittest.TestCase):
    def test_opener_has_no_cookies_no_redirect_strict_tls(self):
        opener = ev.build_opener()
        handlers = opener.handlers
        self.assertFalse(any(isinstance(h, urllib.request.HTTPCookieProcessor) for h in handlers))
        redirect = [h for h in handlers if isinstance(h, ev._NoRedirect)]
        self.assertEqual(len(redirect), 1)
        self.assertIsNone(redirect[0].redirect_request(None, None, 302, '', {}, 'https://evil.example'))
        https = [h for h in handlers if isinstance(h, urllib.request.HTTPSHandler)]
        self.assertEqual(len(https), 1)
        context = https[0]._context
        self.assertTrue(context.check_hostname)
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)

    def test_fixed_origin_not_overridable(self):
        self.assertEqual(ev.PUBLIC_ORIGIN, 'https://study.pccoding666.com')
        source = SOURCE.read_text(encoding='utf-8')
        # 主机是常量，不从环境读取主机覆盖。
        self.assertNotIn('SEL_DEPLOY_HOST', source)
        self.assertNotIn("environ.get('SEL_PROBE_HOST'", source)


class WorkflowWiring(unittest.TestCase):
    def setUp(self):
        self.text = WORKFLOW.read_text(encoding='utf-8')

    def test_publish_step_has_id(self):
        self.assertRegex(self.text, r'- name: Publish and check production\s*\n\s*id: publish')

    def test_evidence_step_runs_always_after_publish_not_skipped(self):
        self.assertIn('id: evidence', self.text)
        self.assertIn("always() && !cancelled() && (steps.publish.outcome == 'success' || steps.publish.outcome == 'failure')", self.text)
        self.assertIn('timeout-minutes: 3', self.text)
        self.assertIn('run: python3 -I deploy/ci/verify_release.py', self.text)

    def test_evidence_step_uses_publish_outputs_and_no_secrets(self):
        self.assertIn('SEL_PUBLISH_STATE: ${{ steps.publish.outputs.sel_publish_state }}', self.text)
        self.assertIn('SEL_PUBLISH_OUTCOME: ${{ steps.publish.outcome }}', self.text)
        evidence_block = self.text.split('id: evidence')[1]
        self.assertNotIn('secrets.', evidence_block)
        self.assertNotIn('SEL_DEPLOY_KEY', evidence_block)
        self.assertNotIn('SEL_DEPLOY_SSH_KEY', evidence_block)

    def test_trigger_and_permissions_unchanged(self):
        self.assertIn('workflow_call:', self.text)
        self.assertNotIn('pull_request:', self.text)
        self.assertRegex(self.text, r'permissions:\s*\n\s*contents: read')
        self.assertIn("if: github.event_name == 'push' && github.ref == 'refs/heads/main'", self.text)


if __name__ == '__main__':
    unittest.main()
