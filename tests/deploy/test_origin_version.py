"""固定源站版本核对（#319）离线回归：全部合成数据与假连接，绝不触网、不读令牌。

覆盖三层：
  1. 共享读取器 deploy/ci/origin_version.py：固定证书摘要、仅信任固定证书、叶子 DER 与
     IP SAN 校验、固定目标/路径、无代理/重定向、限量、慢响应也受限的总时长、各类失败原因码。
  2. 迁移预检：仅域名传输失败才兜底、证书/HTTP/正文异常不兜底、前后两次同一来源、
     baselineSource 与域名失败单列、reviewKey 不变、PR 导出路径不获得读取器。
  3. 发布跟进：域名版本传输失败才补充独立 origin 字段、两次一致才 verified、状态/退出码/
     已知观测不被擦掉、证书失败不触发、技术依据折叠、不声称学生已可用、不泄露 IP/正文。
另含工作流稀疏检出与隔离调用的安全约束。
"""
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import ssl
import tempfile
import time
import unittest
import urllib.error
from contextlib import redirect_stdout
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ov = _load('origin_version_under_test', REPO / 'deploy/ci/origin_version.py')
preflight = _load('preflight_for_origin', REPO / 'scripts/ci-migration-preflight.py')
ev = _load('verify_release_for_origin', REPO / 'deploy/ci/verify_release.py')
# 复用既有离线测试的合成夹具（不运行其用例）。
mp = _load('mp_helpers', REPO / 'tests/deploy/test_migration_preflight.py')
re_helpers = _load('re_helpers', REPO / 'tests/deploy/test_release_evidence.py')

COMMIT = 'a' * 40
RUN = '123-1'
OTHER_COMMIT = 'b' * 40
OTHER_RUN = '999-1'
IDENTITY = {'commit': COMMIT, 'run': RUN}
REPO_NAME = 'PCcoding666/Super_Error_Log'
SYNTHETIC_DER = b'synthetic-leaf-der-for-offline-test'


# ---------------------------------------------------------------------------
# 共享读取器：假 TLS 连接（绝不发起真实网络）。
# ---------------------------------------------------------------------------
class FakeSock:
    def __init__(self, peer_der, san_ip):
        self._peer_der = peer_der
        self._san = (('IP Address', san_ip),) if san_ip else ()
        self.timeouts = []

    def getpeercert(self, binary_form=False):
        if binary_form:
            return self._peer_der
        return {'subjectAltName': self._san}

    def settimeout(self, value):
        self.timeouts.append(value)


class FakeResponse:
    def __init__(self, status, chunks):
        self.status = status
        self._chunks = list(chunks)

    def read1(self, _n):
        return self._chunks.pop(0) if self._chunks else b''


class SlowResponse:
    """持续少量返回的慢响应：每次 read1 睡一小段再吐 1 字节，永不主动结束。"""
    status = 200

    def __init__(self, delay):
        self._delay = delay

    def read1(self, _n):
        time.sleep(self._delay)
        return b'x'


class FakeConn:
    # 测试用类级配置；read_pinned_version 内部构造实例时读取。
    peer_der = SYNTHETIC_DER
    san_ip = ov.FIXED_IP
    response = None
    connect_error = None
    last = None

    def __init__(self, host, port, context=None, timeout=None):
        self.host, self.port, self.context, self.timeout = host, port, context, timeout
        self.sock, self.requests, self.closed = None, [], False
        FakeConn.last = self

    def connect(self):
        if FakeConn.connect_error is not None:
            raise FakeConn.connect_error
        self.sock = FakeSock(FakeConn.peer_der, FakeConn.san_ip)

    def request(self, method, path, headers=None):
        self.requests.append((method, path, headers))

    def getresponse(self):
        return FakeConn.response

    def close(self):
        self.closed = True


def reset_conn(**config):
    FakeConn.peer_der = config.get('peer_der', SYNTHETIC_DER)
    FakeConn.san_ip = config.get('san_ip', ov.FIXED_IP)
    FakeConn.response = config.get('response')
    FakeConn.connect_error = config.get('connect_error')
    FakeConn.last = None


def reader_patches():
    return (patch.object(ov, '_HTTPSConnection', FakeConn),
            patch.object(ov, '_pinned_cert', lambda: ('synthetic-pem', SYNTHETIC_DER)),
            patch.object(ov, '_build_context', lambda _pem: object()))


def run_reader():
    patches = reader_patches()
    for p in patches:
        p.start()
    try:
        return ov.read_pinned_version()
    finally:
        for p in patches:
            p.stop()


class PinnedReaderHardening(unittest.TestCase):
    def test_real_repo_cert_matches_reviewed_digest(self):
        pem, der = ov._pinned_cert()
        self.assertEqual(ov.hashlib.sha256(der).hexdigest(), ov.PINNED_DER_SHA256)
        self.assertNotIn('PRIVATE KEY', pem)

    def test_tampered_cert_digest_is_rejected(self):
        with patch.object(ov, 'PINNED_DER_SHA256', '0' * 64):
            with self.assertRaises(ov.PinnedVersionError) as caught:
                ov._pinned_cert()
        self.assertEqual(caught.exception.reason, 'pin')

    def test_private_key_material_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / 'cert.pem'
            bad.write_text('-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n')
            with patch.object(ov, '_CERT_PATH', bad):
                with self.assertRaises(ov.PinnedVersionError) as caught:
                    ov._pinned_cert()
        self.assertEqual(caught.exception.reason, 'pin')

    def test_context_requires_cert_and_hostname_trusts_only_pinned(self):
        pem, _ = ov._pinned_cert()
        context = ov._build_context(pem)
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(context.check_hostname)
        # 只加载固定证书作为信任根，不加载系统默认根证书。
        self.assertEqual(context.cert_store_stats()['x509'], 1)

    def test_success_returns_validated_identity_and_fixed_target(self):
        body = json.dumps({'commit': COMMIT, 'run': RUN, 'createdAt': 'x'}).encode()
        reset_conn(response=FakeResponse(200, [body]))
        with patch.dict(os.environ, {'SEL_PROBE_HOST': 'evil.example', 'https_proxy': 'http://evil:1'}, clear=False):
            result = run_reader()
        self.assertEqual(result, IDENTITY)
        conn = FakeConn.last
        self.assertEqual((conn.host, conn.port), (ov.FIXED_IP, ov.FIXED_PORT))
        self.assertEqual(conn.requests[0][0], 'GET')
        self.assertEqual(conn.requests[0][1], '/s/version')
        self.assertTrue(conn.closed)

    def test_no_url_or_cert_parameters_from_caller(self):
        # read_pinned_version 无参数；目标与证书路径都是常量。
        import inspect
        self.assertEqual(list(inspect.signature(ov.read_pinned_version).parameters), [])
        self.assertEqual(ov.VERSION_PATH, '/s/version')
        self.assertEqual(ov.FIXED_IP, '8.163.96.197')

    def test_wrong_leaf_der_is_rejected_before_get(self):
        reset_conn(peer_der=b'different-leaf', response=FakeResponse(200, [b'{}']))
        with self.assertRaises(ov.PinnedVersionError) as caught:
            run_reader()
        self.assertEqual(caught.exception.reason, 'leaf')
        self.assertEqual(FakeConn.last.requests, [])  # 未发 GET

    def test_missing_ip_san_is_rejected(self):
        reset_conn(san_ip=None, response=FakeResponse(200, [b'{}']))
        with self.assertRaises(ov.PinnedVersionError) as caught:
            run_reader()
        self.assertEqual(caught.exception.reason, 'san')
        self.assertEqual(FakeConn.last.requests, [])

    def test_wrong_ip_san_is_rejected(self):
        reset_conn(san_ip='9.9.9.9', response=FakeResponse(200, [b'{}']))
        with self.assertRaises(ov.PinnedVersionError) as caught:
            run_reader()
        self.assertEqual(caught.exception.reason, 'san')

    def test_non_200_and_redirect_are_rejected_not_followed(self):
        for status in (301, 302, 404, 500):
            reset_conn(response=FakeResponse(status, []))
            with self.subTest(status=status), self.assertRaises(ov.PinnedVersionError) as caught:
                run_reader()
            self.assertEqual(caught.exception.reason, 'http')
            self.assertEqual(len(FakeConn.last.requests), 1)  # 只发一次，不跟随

    def test_oversized_body_is_rejected(self):
        reset_conn(response=FakeResponse(200, [b'x' * (ov.MAX_BODY + 1)]))
        with self.assertRaises(ov.PinnedVersionError) as caught:
            run_reader()
        self.assertEqual(caught.exception.reason, 'size')

    def test_invalid_version_payloads_are_rejected(self):
        for body in (b'null', b'<html>', b'{}',
                     json.dumps({'commit': 'xyz', 'run': RUN}).encode(),
                     json.dumps({'commit': COMMIT, 'run': '123'}).encode(),
                     json.dumps({'commit': None, 'run': RUN}).encode()):
            reset_conn(response=FakeResponse(200, [body]))
            with self.subTest(body=body[:20]), self.assertRaises(ov.PinnedVersionError) as caught:
                run_reader()
            self.assertEqual(caught.exception.reason, 'version')

    def test_network_error_maps_to_network(self):
        reset_conn(connect_error=OSError('connection reset'))
        with self.assertRaises(ov.PinnedVersionError) as caught:
            run_reader()
        self.assertEqual(caught.exception.reason, 'network')

    def test_tls_verification_error_maps_to_tls(self):
        reset_conn(connect_error=ssl.SSLCertVerificationError('unknown ca'))
        with self.assertRaises(ov.PinnedVersionError) as caught:
            run_reader()
        self.assertEqual(caught.exception.reason, 'tls')

    def test_tls_handshake_eof_maps_to_tls(self):
        reset_conn(connect_error=ssl.SSLError('eof occurred'))
        with self.assertRaises(ov.PinnedVersionError) as caught:
            run_reader()
        self.assertEqual(caught.exception.reason, 'tls')

    def test_connect_timeout_maps_to_timeout(self):
        reset_conn(connect_error=TimeoutError('slow handshake'))
        with self.assertRaises(ov.PinnedVersionError) as caught:
            run_reader()
        self.assertEqual(caught.exception.reason, 'timeout')

    def test_slow_drip_response_still_hits_total_deadline(self):
        reset_conn(response=SlowResponse(0.03))
        with patch.object(ov, 'TOTAL_BUDGET', 0.2):
            start = time.monotonic()
            with self.assertRaises(ov.PinnedVersionError) as caught:
                run_reader()
            elapsed = time.monotonic() - start
        self.assertEqual(caught.exception.reason, 'timeout')
        self.assertLess(elapsed, 1.5)
        # 每次读取的超时都被收紧到不超过总预算。
        self.assertTrue(all(t <= 0.2 + 1e-6 for t in FakeConn.last.sock.timeouts))

    def test_connect_timeout_is_capped_by_budget(self):
        reset_conn(response=FakeResponse(200, [json.dumps(IDENTITY).encode()]))
        with patch.object(ov, 'TOTAL_BUDGET', 2.0), patch.object(ov, 'CONNECT_TIMEOUT', 5.0):
            result = run_reader()
        self.assertEqual(result, IDENTITY)
        # 连接/握手超时取「单次上限」与「剩余总预算」的较小值，绝不超总预算。
        self.assertLessEqual(FakeConn.last.timeout, 2.0)

    def test_exhausted_budget_raises_timeout_before_reading(self):
        reset_conn(response=FakeResponse(200, [json.dumps(IDENTITY).encode()]))
        clock = iter([0.0, 0.0, 100.0, 100.0, 100.0, 100.0])
        with patch.object(ov, 'TOTAL_BUDGET', 8.0), \
                patch.object(ov.time, 'monotonic', lambda: next(clock)):
            with self.assertRaises(ov.PinnedVersionError) as caught:
                run_reader()
        self.assertEqual(caught.exception.reason, 'timeout')


# ---------------------------------------------------------------------------
# 迁移预检：兜底来源与证据链。
# ---------------------------------------------------------------------------
def fake_pinned(identity=None, error=None, calls=None):
    def reader():
        if calls is not None:
            calls.append(1)
        if error is not None:
            raise error
        return dict(identity if identity is not None else IDENTITY)
    return reader


def seq_pinned(values):
    iterator = iter(values)

    def reader():
        value = next(iterator)
        if isinstance(value, Exception):
            raise value
        return value
    return reader


def transport_urlopen(error):
    return mp.fake_urlopen(error=error)


class PreflightFallback(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name).resolve()
        self.dist = mp.make_dist(self.base / 'local', {'schema.js': 'schema-v1'}, 'registry-v1')

    def report(self, urlopen, pinned_reader=None, runner=None):
        return preflight.run_preflight(
            self.dist, REPO_NAME, 'pull_request', '319', '',
            runner if runner is not None else mp.FakeRunner(), urlopen, pinned_reader)

    def test_healthy_domain_uses_domain_and_never_calls_pinned(self):
        calls = []
        report = self.report(mp.fake_urlopen(mp.version_body()), fake_pinned(calls=calls))
        self.assertEqual(report['status'], 'unchanged')
        self.assertEqual(report['baselineSource'], 'public-domain')
        self.assertNotIn('domainVersion', report)
        self.assertEqual(calls, [])

    def test_transport_failure_falls_back_to_pinned_with_traceable_source(self):
        report = self.report(transport_urlopen(socket.gaierror('dns down')), fake_pinned())
        self.assertEqual(report['status'], 'unchanged')
        self.assertEqual(report['baselineSource'], 'pinned-origin')
        self.assertEqual(report['domainVersion'], 'unavailable')
        self.assertEqual(report['baseline'], {'commit': COMMIT, 'run': RUN, 'verified': True})
        summary = preflight.render_summary(report)
        self.assertIn('固定源站入口', summary)
        self.assertIn('仍待核实', summary)

    def test_timeout_and_eof_transport_failures_also_fall_back(self):
        for error in (TimeoutError('slow'), urllib.error.URLError(TimeoutError('slow')),
                      urllib.error.URLError(ConnectionResetError('reset')), ConnectionResetError('eof')):
            with self.subTest(error=type(error).__name__):
                report = self.report(transport_urlopen(error), fake_pinned())
                self.assertEqual(report['baselineSource'], 'pinned-origin')

    def test_cert_validation_failure_does_not_fall_back(self):
        calls = []
        error = urllib.error.URLError(ssl.SSLCertVerificationError('unknown ca'))
        report = self.report(transport_urlopen(error), fake_pinned(calls=calls))
        self.assertEqual((report['status'], report['reason']), ('unknown', 'version-unavailable'))
        self.assertEqual(calls, [])
        self.assertIsNone(report['baseline'])

    def test_http_error_does_not_fall_back(self):
        calls = []
        error = urllib.error.HTTPError(preflight.PUBLIC_VERSION_URL, 503, 'down', {}, None)
        report = self.report(transport_urlopen(error), fake_pinned(calls=calls))
        self.assertEqual((report['status'], report['reason']), ('unknown', 'version-unavailable'))
        self.assertEqual(calls, [])

    def test_invalid_domain_payload_does_not_fall_back(self):
        calls = []
        report = self.report(mp.fake_urlopen(b'<html>not json</html>'), fake_pinned(calls=calls))
        self.assertEqual((report['status'], report['reason']), ('unknown', 'version-unavailable'))
        self.assertEqual(calls, [])

    def test_pinned_failure_keeps_unknown(self):
        report = self.report(transport_urlopen(ConnectionResetError('down')), fake_pinned(error=ov.PinnedVersionError('network')))
        self.assertEqual((report['status'], report['reason']), ('unknown', 'version-unavailable'))

    def test_no_reader_means_domain_only_offline(self):
        # 未注入读取器（既有离线测试口径）：传输失败仍未知，绝不触网。
        report = self.report(transport_urlopen(ConnectionResetError('down')), None)
        self.assertEqual((report['status'], report['reason']), ('unknown', 'version-unavailable'))

    def test_second_read_uses_same_pinned_source_and_mismatch_is_unknown(self):
        reader = seq_pinned([IDENTITY, {'commit': OTHER_COMMIT, 'run': RUN}])
        report = self.report(transport_urlopen(ConnectionResetError('down')), reader)
        self.assertEqual((report['status'], report['reason']), ('unknown', 'version-unavailable'))

    def test_second_pinned_failure_is_unknown_not_switched_to_domain(self):
        # 域名第二次本可成功；若中途换来源会误判成功。正确行为是沿用固定源站并未知。
        responses = iter([ConnectionResetError('down'), mp.version_body()])

        def urlopen(url, timeout=None):
            value = next(responses)
            if isinstance(value, Exception):
                raise value
            return mp.fake_urlopen(value)(url, timeout=timeout)

        reader = seq_pinned([IDENTITY, OSError('second read down')])
        report = self.report(urlopen, reader)
        self.assertEqual((report['status'], report['reason']), ('unknown', 'version-unavailable'))

    def test_review_key_is_stable_across_sources(self):
        changed = mp.make_dist(self.base / 'changed', {'schema.js': 'schema-v1'}, 'registry-v2')
        domain = preflight.run_preflight(changed, REPO_NAME, 'pull_request', '319', '',
                                         mp.FakeRunner(), mp.fake_urlopen(mp.version_body()))
        pinned = preflight.run_preflight(changed, REPO_NAME, 'pull_request', '319', '',
                                         mp.FakeRunner(), transport_urlopen(ConnectionResetError('down')), fake_pinned())
        self.assertEqual(domain['protected']['reviewKey'], pinned['protected']['reviewKey'])
        self.assertEqual(domain['status'], pinned['status'])
        self.assertNotEqual(domain['baselineSource'], pinned['baselineSource'])

    def test_pinned_fallback_preserves_protected_changed_routing(self):
        changed = mp.make_dist(self.base / 'changed', {'schema.js': 'schema-v2'}, 'registry-v2')
        report = preflight.run_preflight(changed, REPO_NAME, 'pull_request', '319', '',
                                         mp.FakeRunner(), transport_urlopen(ConnectionResetError('down')), fake_pinned())
        self.assertEqual(report['status'], 'protected-changed')
        self.assertEqual(report['protected']['categories'], ['account-registry', 'business-db'])
        self.assertEqual(report['baselineSource'], 'pinned-origin')

    def test_raw_errors_and_ip_never_leak_in_fallback_report(self):
        report = self.report(transport_urlopen(ConnectionResetError('SECRET_RAW_ERROR')), fake_pinned())
        text = json.dumps(report, ensure_ascii=False) + preflight.render_summary(report)
        self.assertNotIn('SECRET_RAW_ERROR', text)
        self.assertNotIn(ov.FIXED_IP, text)
        self.assertNotIn('GH_TOKEN', text)

    def test_main_push_path_uses_pinned_reader_offline(self):
        env = {'GITHUB_REPOSITORY': REPO_NAME, 'GITHUB_EVENT_NAME': 'push',
               'SEL_PREFLIGHT_PR': '', 'SEL_PREFLIGHT_BEFORE': 'd' * 40}
        fake_origin = fake_pinned()
        out, summary = self.base / 'report.json', self.base / 'summary.md'
        with patch.dict(os.environ, env, clear=True), \
                patch.object(preflight._ORIGIN, 'read_pinned_version', fake_origin), \
                patch.object(preflight.subprocess, 'run', mp.FakeRunner(diff=['client/src/App.tsx'])), \
                patch.object(preflight, 'public_get', transport_urlopen(ConnectionResetError('down'))), \
                patch('sys.stdout', new_callable=io.StringIO):
            code = preflight.main(['--dist', str(self.dist), '--output', str(out), '--summary', str(summary)])
        self.assertEqual(code, 0)
        report = json.loads(out.read_text())
        self.assertEqual(report['baselineSource'], 'pinned-origin')
        self.assertEqual(report['domainVersion'], 'unavailable')

    def test_pr_export_path_never_gets_pinned_reader_or_network(self):
        out = self.base / 'fingerprints.json'
        env = {'GITHUB_EVENT_NAME': 'pull_request', 'GITHUB_REPOSITORY': REPO_NAME,
               'SEL_PREFLIGHT_PR': '12', 'SEL_CANDIDATE_RUN': '867-2', 'SEL_CANDIDATE_HEAD': 'c' * 40}

        def boom():
            raise AssertionError('PR 导出路径不应调用固定源站读取器')

        fake_origin = boom
        with patch.dict(os.environ, env, clear=True), \
                patch.object(preflight._ORIGIN, 'read_pinned_version', fake_origin), \
                patch.object(preflight.subprocess, 'run', mp.FakeRunner()), \
                patch.object(preflight, 'public_get', side_effect=AssertionError('no network')), \
                patch('sys.stdout', new_callable=io.StringIO):
            code = preflight.main(['--dist', str(self.dist), '--export-candidate', str(out)])
        self.assertEqual(code, 0)
        self.assertIn('protected', json.loads(out.read_text()))


# ---------------------------------------------------------------------------
# 发布跟进：独立 origin 字段，绝不擦掉原判。
# ---------------------------------------------------------------------------
def fake_origin_reader(identity=None, error=None, calls=None):
    def reader():
        if calls is not None:
            calls.append(1)
        if error is not None:
            raise error
        return dict(identity if identity is not None else IDENTITY)
    return reader


def seq_origin(values):
    iterator = iter(values)

    def reader():
        value = next(iterator)
        if isinstance(value, Exception):
            raise value
        return value
    return reader


def collect_routes(routes, origin_reader=None, publish='deployed', outcome='success'):
    fetcher = re_helpers.FakeFetcher(routes)
    result = ev.collect(publish, outcome, COMMIT, RUN, fetcher,
                        sleep=lambda _s: None, origin_reader=origin_reader)
    return result, fetcher


def version_transport_routes(code='probe_network'):
    routes = re_helpers.good_routes()
    routes['/s/version'] = [(None, code), (None, code)]
    return routes


class ReleaseOriginEvidence(unittest.TestCase):
    def test_transport_failure_adds_verified_origin_without_changing_state(self):
        result, _ = collect_routes(version_transport_routes(), fake_origin_reader())
        self.assertEqual(result['state'], 'unknown')
        self.assertEqual(result['exit_code'], 0)
        self.assertIn('version_unavailable', result['reasons'])
        self.assertEqual(result['origin'], {'status': 'verified', 'commit': COMMIT, 'run': RUN})
        # 域名版本仍不可用；绝不因源站一致而声称已验证。
        self.assertNotIn('version_match', result['reasons'])
        self.assertEqual(result['checks'][0], ('version', 'version_unavailable'))

    def test_origin_matching_release_does_not_claim_web_success(self):
        result, _ = collect_routes(version_transport_routes(), fake_origin_reader())
        self.assertNotEqual(result['state'], 'verified')
        self.assertEqual(result['online'], {'commit': None, 'run': None})

    def test_two_origin_reads_differ_is_unstable(self):
        reader = seq_origin([IDENTITY, {'commit': OTHER_COMMIT, 'run': RUN}])
        result, _ = collect_routes(version_transport_routes(), reader)
        self.assertEqual(result['origin'], {'status': 'unstable'})
        self.assertEqual(result['state'], 'unknown')

    def test_origin_reader_failure_is_unavailable(self):
        reader = fake_origin_reader(error=ov.PinnedVersionError('network'))
        result, _ = collect_routes(version_transport_routes(), reader)
        self.assertEqual(result['origin'], {'status': 'unavailable'})

    def test_origin_invalid_shape_is_invalid(self):
        reader = fake_origin_reader(identity={'commit': 'bad', 'run': RUN})
        result, _ = collect_routes(version_transport_routes(), reader)
        self.assertEqual(result['origin'], {'status': 'invalid'})

    def test_tls_failure_does_not_trigger_origin(self):
        calls = []
        result, _ = collect_routes(version_transport_routes('probe_tls'), fake_origin_reader(calls=calls))
        self.assertEqual(calls, [])
        self.assertIsNone(result['origin'])

    def test_healthy_domain_does_not_trigger_origin(self):
        calls = []
        result, _ = collect_routes(re_helpers.good_routes(), fake_origin_reader(calls=calls))
        self.assertEqual(calls, [])
        self.assertIsNone(result['origin'])
        self.assertEqual(result['state'], 'verified')

    def test_no_reader_means_no_origin_field(self):
        result, _ = collect_routes(version_transport_routes(), None)
        self.assertIsNone(result['origin'])
        self.assertEqual(result['state'], 'unknown')

    def test_failure_and_rollback_states_are_preserved_with_origin(self):
        for publish, outcome, exit_code in [('failed', 'failure', 1), ('rolled_back', 'failure', 1),
                                            ('rollback_failed', 'failure', 1), ('timeout', 'failure', 1),
                                            ('superseded', 'success', 0)]:
            with self.subTest(publish=publish):
                result, _ = collect_routes(version_transport_routes(), fake_origin_reader(),
                                           publish=publish, outcome=outcome)
                self.assertEqual(result['state'], publish)
                self.assertEqual(result['exit_code'], exit_code)
                self.assertEqual(result['origin']['status'], 'verified')

    def test_surface_failure_is_not_masked_by_origin(self):
        routes = version_transport_routes()
        routes['/s/'] = ev.Response(200, 'application/json', b'{"leak":true}')
        result, _ = collect_routes(routes, fake_origin_reader())
        self.assertEqual(result['state'], 'probe_failed')
        self.assertEqual(result['exit_code'], 1)
        self.assertIn('login_bad', result['reasons'])
        self.assertEqual(result['origin']['status'], 'verified')

    def test_collect_origin_uses_injected_sleep_and_two_reads(self):
        calls, sleeps = [], []
        reader = fake_origin_reader(calls=calls)
        origin = ev.collect_origin(reader, sleep=lambda s: sleeps.append(s))
        self.assertEqual(origin['status'], 'verified')
        self.assertEqual(len(calls), 2)
        self.assertEqual(sleeps, [ev.VERSION_GAP])

    def test_render_payload_and_collapsed_summary_sanitized(self):
        result, _ = collect_routes(version_transport_routes(), fake_origin_reader())
        line, log_text, summary = ev.render(result, COMMIT, RUN)
        payload = json.loads(line.split(' ', 1)[1])
        self.assertEqual(payload['origin'], {'status': 'verified', 'commit': COMMIT, 'run': RUN})
        self.assertEqual(payload['state'], 'unknown')
        self.assertIn('<details>', summary)
        self.assertIn('源站版本旁证', summary)
        self.assertIn('不代表学生已可用', summary)
        self.assertNotIn('域名本次不可达', summary)
        self.assertIn('本次未读到域名版本', summary)
        for blob in (line, log_text, summary):
            self.assertNotIn(ov.FIXED_IP, blob)

    def test_summary_distinguishes_the_student_domain_from_the_serving_origin(self):
        for identity, wording in [(IDENTITY, '源站与本次发布一致'), (
                dict(commit=COMMIT, run=OTHER_RUN), '源站返回了另一批次')]:
            with self.subTest(identity=identity):
                result, _ = collect_routes(version_transport_routes(), fake_origin_reader(identity))
                line, log, summary = ev.render(result, COMMIT, RUN)
                public = summary.split('<details>')[0]
                self.assertIn('学生域名版本：本轮未核实', public)
                self.assertNotIn('commit `none`', public)
                self.assertIn(wording, public)
                self.assertIn(wording, log)
                self.assertNotIn('已上线，核对通过', public)
                self.assertEqual(json.loads(line.split(' ', 1)[1])['online_commit'], 'none')

    def test_summary_does_not_hide_a_known_failure_behind_an_origin_match(self):
        for publish, outcome, wording in [('deployed', 'success', '线上探测异常'),
                                           ('rollback_failed', 'failure', '发布和回退均失败')]:
            with self.subTest(publish=publish):
                routes = version_transport_routes()
                routes['/s/'] = ev.Response(503, '', b'')
                result, _ = collect_routes(routes, fake_origin_reader(), publish, outcome)
                _, _, summary = ev.render(result, COMMIT, RUN)
                public = summary.split('<details>')[0]
                self.assertIn(wording, public)
                self.assertNotIn('无需重发', public)
                self.assertNotIn('无需处理', public)

    def test_render_omits_origin_when_absent(self):
        result, _ = collect_routes(re_helpers.good_routes(), None)
        line, _, summary = ev.render(result, COMMIT, RUN)
        self.assertNotIn('origin', json.loads(line.split(' ', 1)[1]))
        self.assertNotIn('<details>', summary)

    def test_render_drops_untrusted_origin_strings(self):
        result, _ = collect_routes(version_transport_routes(), fake_origin_reader())
        result['origin'] = {'status': 'verified', 'commit': '<script>alert(1)</script>', 'run': 'bad'}
        line, _, _ = ev.render(result, COMMIT, RUN)
        payload = json.loads(line.split(' ', 1)[1])
        self.assertEqual(payload['origin'], {'status': 'invalid'})
        self.assertNotIn('<script>', line)

    def test_main_emits_origin_receipt_offline(self):
        routes = version_transport_routes()
        fetcher = re_helpers.FakeFetcher(routes)
        fake_origin = fake_origin_reader()
        env = {'SEL_PUBLISH_STATE': 'deployed', 'SEL_PUBLISH_OUTCOME': 'success',
               'GITHUB_SHA': COMMIT, 'GITHUB_RUN_ID': '123', 'GITHUB_RUN_ATTEMPT': '1'}
        buffer = io.StringIO()
        with patch.dict(os.environ, env, clear=True), \
                patch.object(ev._ORIGIN, 'read_pinned_version', fake_origin), \
                patch.object(ev, 'build_opener', return_value=object()), \
                patch.object(ev, 'VERSION_GAP', 0), \
                patch.object(ev, 'fetch', side_effect=lambda opener, path, deadline: fetcher(path)), \
                redirect_stdout(buffer):
            with self.assertRaises(SystemExit) as caught:
                ev.main()
        self.assertEqual(caught.exception.code, 0)
        receipt = json.loads(buffer.getvalue().splitlines()[0].split(' ', 1)[1])
        self.assertEqual(receipt['state'], 'unknown')
        self.assertEqual(receipt['origin'], {'status': 'verified', 'commit': COMMIT, 'run': RUN})
        self.assertNotIn(ov.FIXED_IP, buffer.getvalue())


# ---------------------------------------------------------------------------
# 工作流：稀疏检出仅可信文件、隔离调用、不暴露 PR 代码/令牌/部署凭证。
# ---------------------------------------------------------------------------
class WorkflowIsolation(unittest.TestCase):
    def setUp(self):
        self.advisory = (REPO / '.github/workflows/migration-advisory.yml').read_text()
        self.deploy = (REPO / '.github/workflows/deploy.yml').read_text()

    def test_advisory_sparse_checkout_includes_exact_trusted_files(self):
        for trusted in ('scripts/ci-migration-preflight.py', 'deploy/ci/origin_version.py',
                        'iOS/StudentApp/Resources/cloud-ip-cert.pem'):
            self.assertIn(trusted, self.advisory)
        self.assertIn('sparse-checkout-cone-mode: false', self.advisory)
        self.assertIn('ref: ${{ github.sha }}', self.advisory)
        self.assertIn('persist-credentials: false', self.advisory)

    def test_advisory_exposes_no_pr_code_token_or_deploy_secret(self):
        for forbidden in ('secrets.', ': write', 'pull_request_target', 'SEL_DEPLOY',
                          'ref: ${{ github.event.pull_request', 'npm ', 'cache:'):
            self.assertNotIn(forbidden, self.advisory)
        self.assertIn('python3 -I', self.advisory)
        self.assertIn('actions: read', self.advisory)
        self.assertIn('contents: read', self.advisory)

    def test_deploy_evidence_runs_isolated_without_secrets(self):
        self.assertIn('run: python3 -I deploy/ci/verify_release.py', self.deploy)
        evidence = self.deploy.split('id: evidence')[1]
        for forbidden in ('secrets.', 'SEL_DEPLOY_KEY', 'SEL_DEPLOY_SSH_KEY'):
            self.assertNotIn(forbidden, evidence)

    def test_shared_module_loaded_by_absolute_path_not_sys_path(self):
        for source in (REPO / 'scripts/ci-migration-preflight.py', REPO / 'deploy/ci/verify_release.py'):
            text = source.read_text()
            self.assertIn('spec_from_file_location', text)
            self.assertIn('Path(__file__).resolve()', text)
            self.assertNotIn('sys.path.insert', text)
            self.assertNotIn('sys.path.append', text)


if __name__ == '__main__':
    unittest.main()
