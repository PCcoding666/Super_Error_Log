"""Offline regression for issue 319: deployment identity evidence (fully synthetic).

Preflight prefers the student domain; only a pre-response TLS EOF, reset, DNS or timeout may
sample deploy/ci/origin_version.read_pinned_version() twice, and the samples must agree.
Certificate/SSL failures never fall back; successful fallback carries baselineSource ==
'pinned-origin' and still checks run/artifact/package. Release evidence may mention pinned
origin but never turns a dead domain into 'verified'.
"""
import io
import json
import socket
import threading
import time
import ssl
import tempfile
import unittest
import urllib.error
import urllib.response
from contextlib import contextmanager
from email.message import Message
from pathlib import Path
from unittest.mock import Mock, patch

import test_migration_preflight as legacy
import test_release_evidence as release

COMMIT, RUN, REPO_NAME = legacy.COMMIT, legacy.RUN, legacy.REPO_NAME
IDENTITY = {'commit': COMMIT, 'run': RUN}
OTHER = {'commit': 'b' * 40, 'run': '999-1'}


class Reader:
    def __init__(self, values=IDENTITY, error=None):
        self.values = list(values) if isinstance(values, (list, tuple)) else [values]
        self.error, self.calls = error, 0

    def __call__(self, *args, **kwargs):
        self.calls += 1
        if self.error is not None:
            raise self.error
        return dict(self.values[min(self.calls - 1, len(self.values) - 1)])


class Body:
    def __init__(self, body=b'', eof=False, status=200, length=0):
        self.status, self.length = status, length
        self.body, self.eof = body, eof

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self, limit):
        if self.eof:
            raise ssl.SSLEOFError('EOF while reading a 200 body')
        return self.body[:limit]


class Probe:
    def __init__(self, *items):
        self.items, self.calls = list(items), 0

    def __call__(self, url, timeout=None):
        if url != legacy.preflight.PUBLIC_VERSION_URL:
            raise AssertionError('domain probe must stay on the fixed public URL')
        self.calls += 1
        item = self.items[min(self.calls - 1, len(self.items) - 1)]
        if isinstance(item, BaseException):
            raise item
        return Body(item) if isinstance(item, bytes) else item


def http_error(status=503):
    return urllib.error.HTTPError(legacy.preflight.PUBLIC_VERSION_URL, status, 'synthetic',
                                  Message(), io.BytesIO(b''))


def domain_body(identity=IDENTITY):
    return legacy.version_body(identity['commit'], identity['run'])


def chunked_responses():
    body = domain_body()
    header = b'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n'
    chunk = b'%X\r\n' % len(body) + body
    return [
        ('valid', header + chunk + b'\r\n0\r\n\r\n', True),
        ('mid-chunk', header + b'%X\r\n' % (len(body) + 1) + body, False),
        ('no terminator', header + chunk + b'\r\n', False),
        ('missing final blank', header + chunk + b'\r\n0\r\n', False),
        ('half final blank', header + chunk + b'\r\n0\r\n\r', False),
    ]


def read_pinned_packet(packet):
    # Replace only the TLS boundary. Use the real pinned HTTPResponse and
    # socket reads, then let the production code decide if the body completed.
    origin = legacy.preflight._ORIGIN
    client, peer = socket.socketpair()
    with client, peer:
        peer.sendall(packet)
        peer.shutdown(socket.SHUT_WR)

        def connect(connection):
            connection.sock = client

        with patch.object(origin._HTTPSConnection, 'connect', connect), \
                patch.object(origin, '_verify_peer'):
            return origin.read_pinned_version()


@contextmanager
def alarm_during_exit(_seconds, timeout):
    """Force exactly the instant after response close but before timer disarm."""
    try:
        yield
    finally:
        raise timeout()


class Preflight(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.dist = legacy.make_dist(Path(self.temp.name).resolve() / 'local',
                                     {'schema.js': 'schema-v1'}, 'registry-v1')

    def report(self, probe, reader=None, runner=None):
        reader = reader if reader is not None else Reader()
        return legacy.preflight.run_preflight(
            self.dist, REPO_NAME, 'pull_request', '319', '',
            runner if runner is not None else legacy.FakeRunner(), probe, pinned_reader=reader)

    def test_chunked_origin_requires_a_complete_last_chunk_in_both_consumers(self):
        for label, packet, valid in chunked_responses():
            with self.subTest(label=label):
                def reader():
                    return read_pinned_packet(packet)

                report = self.report(Probe(TimeoutError()), reader)
                routes = {path: (None, 'probe_network') for path in release.good_routes()}
                result = collect_evidence(routes, reader)
                self.assertEqual(result['state'], 'unknown')
                if valid:
                    self.assertEqual(report['status'], 'unchanged')
                    self.assertEqual(report['baseline']['commit'], COMMIT)
                    self.assertEqual(result['origin']['status'], 'verified')
                else:
                    self.assertIsNone(report['baseline'])
                    self.assertEqual(report['status'], 'unknown')
                    self.assertNotEqual(result['origin']['status'], 'verified')

    def test_preflight_timer_exit_cannot_select_a_different_baseline(self):
        cases = [(domain_body(), 'unchanged'), (http_error(), 'unknown'),
                 (ssl.SSLCertVerificationError(), 'unknown')]
        for item, status in cases:
            with self.subTest(status=status, input=type(item).__name__):
                reader = Reader(OTHER)
                with patch.object(legacy.preflight._ORIGIN, 'wall_limit', alarm_during_exit):
                    report = self.report(Probe(item, item), reader)
                self.assertEqual(reader.calls, 0)
                self.assertEqual(report['status'], status)
                if status == 'unchanged':
                    self.assertEqual(report['baselineSource'], 'public-domain')
                    self.assertEqual(report['baseline']['commit'], COMMIT)
                else:
                    self.assertIsNone(report['baseline'])

    def assert_unknown_without_pinned(self, *items):
        reader = Reader()
        report = self.report(Probe(*items), reader)
        self.assertEqual(report['status'], 'unknown')
        self.assertIsNone(report['baseline'])
        self.assertEqual(reader.calls, 0)

    def test_healthy_domain_is_unchanged_and_never_reads_pinned(self):
        reader = Reader(error=AssertionError('pinned reader must not be used'))
        report = self.report(Probe(domain_body()), reader)
        self.assertEqual(report['status'], 'unchanged')
        self.assertTrue(report['baseline']['verified'])
        self.assertEqual(reader.calls, 0)

    def test_pre_response_transport_failures_fall_back_to_two_agreeing_samples(self):
        failures = [ssl.SSLEOFError('EOF'), urllib.error.URLError(ssl.SSLEOFError('EOF')),
                    ConnectionResetError(104, 'reset'), socket.gaierror(-3, 'dns'),
                    TimeoutError('timed out'), urllib.error.URLError(TimeoutError('timed out'))]
        for failure in failures:
            reader = Reader()
            report = self.report(Probe(failure), reader)
            self.assertEqual(report['status'], 'unchanged')
            self.assertEqual(report.get('baselineSource'), 'pinned-origin')
            self.assertEqual((report['baseline']['commit'], report['baseline']['run']), (COMMIT, RUN))
            self.assertEqual(reader.calls, 2)

    def test_tls_validation_http_and_response_shape_failures_never_fall_back(self):
        cert = ssl.SSLCertVerificationError(1, 'certificate verify failed')
        duplicate_commit = ('{"commit":"%s","commit":"%s","run":"%s"}'
                            % (OTHER['commit'], COMMIT, RUN)).encode()
        duplicate_run = ('{"commit":"%s","run":"%s","run":"%s"}'
                         % (COMMIT, OTHER['run'], RUN)).encode()
        cases = [(cert,), (urllib.error.URLError(cert),), (ssl.CertificateError('certificate verify failed'),),
                 (ssl.SSLError('handshake failed'),), (ssl.SSLError(1, 'tlsv1 alert unknown ca'),),
                 (ssl.SSLError(ssl.SSL_ERROR_SSL, 'unexpected error checking certificate'),),
                 (http_error(503),), (http_error(503), TimeoutError('timed out')), (Body(eof=True),),
                 (OSError('unclassified'),), (Body(domain_body(), status=201),),
                 (Body(domain_body(), length=12),), (Body(b'{}', status=302),),
                 (b'not json',), (b'null',), (legacy.version_body('xyz', RUN),),
                 (legacy.version_body(COMMIT, '123'),), (duplicate_commit,), (duplicate_run,)]
        for index, items in enumerate(cases):
            with self.subTest(case=index):
                self.assert_unknown_without_pinned(*items)

    def test_preflight_never_changes_source_after_http_starts(self):
        preflight = legacy.preflight
        service = preflight._ORIGIN
        body = domain_body()
        for data, partial in [
            (b'HTTP/1.1 503 Service Unavailable\r\nX-Header: ', True),
            (b'HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n' % (len(body) + 1) + body, False),
        ]:
            client, peer = socket.socketpair()
            with self.subTest(partial=partial), client, peer:
                peer.sendall(data)
                if not partial:
                    peer.shutdown(socket.SHUT_WR)
                client.settimeout(0.2)

                def connect(connection):
                    connection.sock = client

                reader = Reader()
                with patch.object(service._PublicConnection, 'connect', connect):
                    report = self.report(preflight.public_get, reader)
                self.assertEqual(report['status'], 'unknown')
                self.assertEqual(reader.calls, 0)

    def test_response_context_handoff_is_post_http(self):
        class Interrupted(Body):
            def __enter__(self):
                raise TimeoutError()

        self.assert_unknown_without_pinned(Interrupted())

    def test_matching_last_key_does_not_rescue_a_conflicting_archive_manifest(self):
        manifest = '{"commit":"%s","commit":"%s","run":"%s"}' % (OTHER['commit'], COMMIT, RUN)
        with patch.object(legacy.json, 'dumps', return_value=manifest):
            archive = legacy.baseline_archive()
        report = self.report(Probe(ssl.SSLEOFError()), runner=legacy.FakeRunner(archive=archive))
        self.assertEqual(report['status'], 'unknown')
        self.assertIsNone(report['baseline'])

    def test_pinned_evidence_needs_agreement_identity_and_unconflicted_domain(self):
        for reader, runner in [
                (Reader([IDENTITY, OTHER]), None), (Reader(error=RuntimeError('offline')), None),
                (Reader(), legacy.FakeRunner(meta=legacy.run_meta(head_sha=OTHER['commit']))),
                (Reader(), legacy.FakeRunner(archive=legacy.baseline_archive(
                    manifest={'commit': OTHER['commit'], 'run': RUN})))]:
            report = self.report(Probe(ssl.SSLEOFError('EOF')), reader, runner)
            self.assertEqual(report['status'], 'unknown')
            self.assertIsNone(report['baseline'])
        for items in ((domain_body(), TimeoutError('timed out')), (domain_body(), domain_body(OTHER))):
            reader = Reader()
            report = self.report(Probe(*items), reader)
            self.assertEqual(report['status'], 'unknown')
            self.assertIsNone(report['baseline'])
            self.assertEqual(reader.calls, 0)


def collect_evidence(routes, reader, publish='deployed', outcome='success'):
    fetcher = release.FakeFetcher(routes)
    return release.ev.collect(publish, outcome, COMMIT, RUN, fetcher, sleep=lambda _s: None,
                              origin_reader=reader)


class ReleaseEvidenceSafety(unittest.TestCase):
    def test_pinned_match_cannot_verify_an_unreachable_domain(self):
        routes = {path: (None, 'probe_tls') for path in release.good_routes()}
        for reader in (Reader(), Reader(error=RuntimeError('offline'))):
            result = collect_evidence(routes, reader)
            self.assertEqual((result['state'], result['exit_code']), ('unknown', 0))
            self.assertEqual(result['online'], {'commit': None, 'run': None})
            line, log, _summary = release.ev.render(result, COMMIT, RUN)
            payload = json.loads(line.split(' ', 1)[1])
            self.assertEqual((payload['state'], payload['online_commit']), ('unknown', 'none'))
            self.assertIn('等待核实', log)

    def test_confirmed_findings_are_not_erased(self):
        routes = release.good_routes()
        routes['/s/version'] = release.ev.Response(503, '', b'')
        routes['/s/'] = release.ev.Response(503, 'text/html', b'')
        reader = Reader()
        result = collect_evidence(routes, reader)
        self.assertEqual((result['state'], result['exit_code']), ('probe_failed', 1))
        self.assertEqual(reader.calls, 0)
        routes = release.good_routes()
        routes['/s/version'] = [
            release.ev.Response(200, 'application/json', release.version_body()),
            release.ev.Response(200, 'application/json', release.version_body(commit=OTHER['commit']))]
        reader = Reader()
        result = collect_evidence(routes, reader)
        self.assertEqual(result['state'], 'unknown')
        self.assertIn('version_unstable', result['reasons'])
        self.assertEqual(reader.calls, 0)
        down = {path: (None, 'probe_tls') for path in release.good_routes()}
        for publish, outcome, state in (('rollback_failed', 'failure', 'rollback_failed'),
                                        ('timeout', 'failure', 'timeout')):
            result = collect_evidence(down, Reader(), publish, outcome)
            self.assertEqual((result['state'], result['exit_code']), (state, 1))


class PublicTransport(unittest.TestCase):
    """Exercise real HTTP framing through an offline socket pair, including retries."""

    def fetch(self, raw, *, partial=False):
        ev = release.ev
        opener = ev.build_opener()
        client, peer = socket.socketpair()
        with client, peer:
            if raw:
                peer.sendall(raw)
            if not partial:
                peer.shutdown(socket.SHUT_WR)

            def connect(connection):
                connection.sock = client

            with patch.object(ev._ORIGIN._PublicConnection, 'connect', connect), \
                    patch.object(ev, 'REQUEST_TIMEOUT', 0.15):
                return ev.fetch(opener, '/s/version', time.monotonic() + 2)

    def test_dns_stall_is_bounded_without_starting_a_late_connection(self):
        ev = release.ev
        service = ev._ORIGIN
        resolver_entered = threading.Event()
        release_dns = threading.Event()
        resolved = threading.Event()

        def stalled_resolver(*_args, **_kwargs):
            resolver_entered.set()
            release_dns.wait(1.5)
            resolved.set()
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('127.0.0.1', 443))]

        # A resolver blocked in libc may not return to Python when SIGALRM
        # fires. Test the DNS limit independently of the outer wall timer.
        with patch.object(service.socket, 'getaddrinfo', stalled_resolver), \
                patch.object(service.socket, 'socket', side_effect=AssertionError('late TCP')) as connect:
            begin = time.monotonic()
            try:
                with self.assertRaises(TimeoutError):
                    service._bounded_connect(('example.invalid', 443), 0.1)
                self.assertTrue(resolver_entered.is_set())
                self.assertLess(time.monotonic() - begin, 1.0)
            finally:
                release_dns.set()
            self.assertTrue(resolved.wait(1.0))
            connect.assert_not_called()

    def test_bounded_dns_preserves_the_tls_name_when_an_address_fails(self):
        service = release.ev._ORIGIN
        first, second, context = Mock(), Mock(), Mock()
        first.connect.side_effect = ConnectionRefusedError()
        addresses = [(socket.AF_INET, socket.SOCK_STREAM, 6, '', (ip, 443))
                     for ip in ['192.0.2.1', '192.0.2.2']]
        with patch.object(service.socket, 'getaddrinfo', return_value=addresses), \
                patch.object(service.socket, 'socket', side_effect=[first, second]):
            connection = service._VersionConnection('example.invalid', timeout=2, context=context)
            connection.connect()
            first.close.assert_called_once()
            second.connect.assert_called_once_with(('192.0.2.2', 443))
            context.wrap_socket.assert_called_once_with(second, server_hostname='example.invalid')
            connection.close()

    def test_early_identity_evidence_survives_a_later_deadline(self):
        ev = release.ev
        progress = ev._new_progress()
        reader = Reader()

        def stalled(path):
            if path == '/s/version':
                return None, 'probe_timeout'
            raise ev.ProbeDeadline()

        with self.assertRaises(ev.ProbeDeadline):
            ev.collect('deployed', 'success', COMMIT, RUN, stalled, sleep=lambda _s: None,
                       origin_reader=reader, progress=progress)
        self.assertEqual(reader.calls, 2)
        self.assertEqual(progress['origin'], dict(IDENTITY, status='verified'))
        receipt = ev._classify(progress, 'deployed', 'success', interrupt_code='probe_timeout')
        self.assertEqual(receipt['state'], 'unknown')
        self.assertIn('probe_timeout', receipt['reasons'])
        line, _, summary = ev.render(receipt, COMMIT, RUN)
        payload = json.loads(line.split(' ', 1)[1])
        self.assertEqual(payload['origin'], dict(IDENTITY, status='verified'))
        self.assertEqual(payload['surface'], 'unknown')
        self.assertEqual(payload['online_commit'], 'none')
        before, _, after = summary.partition('<details>')
        self.assertIn('源站与本次发布一致', before)
        self.assertIn('学生入口仍待核实', before)
        self.assertIn(COMMIT, after)
        self.assertIn(RUN, after)

    def test_late_signal_cannot_remove_the_outer_probe_budget(self):
        origin = release.ev._ORIGIN
        signal = origin.signal
        original = Mock()
        with patch.object(signal, 'signal', return_value=original) as handler, \
                patch.object(signal, 'getitimer', return_value=(50.0, 0.0)), \
                patch.object(signal, 'setitimer', side_effect=[None, origin._RequestDeadline(), None]) as timer, \
                patch.object(origin.time, 'monotonic', side_effect=[100.0, 102.0]):
            with origin.request_limit(10):
                pass
            handler.assert_called_with(signal.SIGALRM, original)
            timer.assert_called_with(signal.ITIMER_REAL, 48.0, 0.0)

    def test_late_alarm_cannot_erase_entry_failures_or_certificate_errors(self):
        ev = release.ev
        for path in ('/s/', '/s/new', '/s/me', '/s/assets/app.0123456789.js'):
            for kind, state, surface, code in [('ok', 'verified', 'ok', 0),
                                               ('503', 'probe_failed', 'bad', 1),
                                               ('cert', 'unknown', 'unknown', 0)]:
                with self.subTest(path=path, kind=kind):
                    routes = release.good_routes()
                    ref = routes[path]
                    reply = Body(ref.body)
                    reply.headers = Message()
                    reply.headers['Content-Type'] = ref.content_type
                    opener = Mock()
                    opener.open.side_effect = [{'ok': reply, '503': http_error(),
                                                'cert': ssl.SSLCertVerificationError()}[kind]]
                    with patch.object(ev._ORIGIN, 'wall_limit', alarm_during_exit), \
                            patch.object(ev, 'wall_limit', alarm_during_exit):
                        observed = ev.fetch(opener, path, time.monotonic() + 3)
                    if kind == 'cert':
                        self.assertEqual(observed, (None, 'probe_tls'))
                    else:
                        self.assertEqual(observed[0].status if observed[0] else None,
                                         503 if kind == '503' else 200)
                    routes[path] = observed
                    result = collect_evidence(routes, Reader())
                    self.assertEqual((result['state'], result['exit_code']), (state, code))
                    line, _, _ = ev.render(result, COMMIT, RUN)
                    payload = json.loads(line.split(' ', 1)[1])
                    self.assertEqual((payload['surface'], payload['state']), (surface, state))

    def test_release_timer_exit_preserves_the_first_http_result(self):
        ev = release.ev
        for status in (200, 503):
            with self.subTest(status=status):
                reply = Body(domain_body())
                reply.headers = Message()
                opener = Mock()
                opener.open.side_effect = [reply if status == 200 else http_error(status)]
                with patch.object(ev._ORIGIN, 'wall_limit', alarm_during_exit), \
                        patch.object(ev, 'wall_limit', alarm_during_exit):
                    result = ev.fetch(opener, '/s/version', time.monotonic() + 3)
                reader = Reader(OTHER)
                collect_evidence({'/s/version': result}, reader)
                self.assertEqual(reader.calls, 0)
                response, reason = result
                self.assertIsNone(reason)
                self.assertEqual(response.status, status)
                if status == 200:
                    self.assertEqual(ev.parse_version(response), IDENTITY)

    def test_valid_complete_http_body_keeps_the_domain_authoritative(self):
        body = domain_body()
        raw = b'HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n' % len(body) + body
        response, error = self.fetch(raw)
        self.assertIsNone(error)
        self.assertEqual(release.ev.parse_version(response), IDENTITY)

    def test_chunked_domain_cannot_accept_a_truncated_chunk_as_a_version(self):
        for label, packet, valid in chunked_responses():
            with self.subTest(label=label):
                response, reason = self.fetch(packet)
                if valid:
                    self.assertIsNone(reason)
                    self.assertEqual(release.ev.parse_version(response), IDENTITY)
                else:
                    self.assertIsNone(response)
                    reader = Reader()
                    collect_evidence({'/s/version': (response, reason)}, reader)
                    self.assertEqual(reader.calls, 0)

    def test_response_wrappers_must_not_hide_ambiguous_framing(self):
        body = domain_body()
        check = release.ev._ORIGIN.complete
        for sizes, encodings, allowed in [
            (['7'], [], True), ([], ['chunked'], True),
            (['7', '7'], [], False), (['7'], ['chunked'], False),
            (['7'], [''], False), ([], ['chunked', 'chunked'], False),
            ([], ['identity'], False),
        ]:
            with self.subTest(sizes=sizes, encodings=encodings):
                headers = Message()
                for value in sizes:
                    headers['Content-Length'] = value
                for value in encodings:
                    headers['Transfer-Encoding'] = value
                # Use urllib's own wrapper as well as the direct socketpair path.
                with urllib.response.addinfourl(io.BytesIO(body), headers,
                                                legacy.preflight.PUBLIC_VERSION_URL, 200) as response:
                    self.assertEqual(check(response), allowed)

    def test_no_response_differs_from_partial_status_headers_or_body(self):
        self.assertEqual(self.fetch(b'', partial=True), (None, 'probe_timeout'))
        self.assertEqual(self.fetch(b''), (None, 'probe_network'))
        body = domain_body()
        for data, partial in [
            (b'HTTP/1.1 503 Service Unavailable\r\nX-Header: ', True),
            (b'HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n' % (len(body) + 1) + body, False),
            (b'HTTP/1.1 200 OK\r\nContent-Length: %d\r\nContent-Length: 5\r\n\r\n' % len(body) + body, False),
        ]:
            with self.subTest(partial=partial):
                result = self.fetch(data, partial=partial)
                self.assertEqual(result, (None, 'incomplete_version'))
                reader = Reader()
                receipt = collect_evidence({'/s/version': result}, reader)
                self.assertEqual(reader.calls, 0)
                self.assertEqual(receipt['state'], 'unknown')

    def test_tls_eof_and_generic_ssl_errors_are_distinct_in_both_readers(self):
        class Fails:
            def __init__(self, error):
                self.error = error

            def open(self, *_args, **_kwargs):
                raise urllib.error.URLError(self.error)

        for error, calls in [(ssl.SSLEOFError(), 2), (ssl.SSLCertVerificationError(), 0),
                             (ssl.SSLError(), 0), (OSError('unclassified'), 0)]:
            with self.subTest(error=type(error).__name__):
                observed = release.ev.fetch(Fails(error), '/s/version', time.monotonic() + 5)
                reader = Reader()
                receipt = collect_evidence({'/s/version': observed}, reader)
                self.assertEqual(reader.calls, calls)
                self.assertEqual(receipt['state'], 'unknown')
                self.assertIsNone(receipt['online']['commit'])

    def test_interrupted_body_and_duplicate_keys_cannot_claim_a_match(self):
        duplicate = b'{"run":"1-1",' + domain_body()[1:]
        self.assertIsNone(release.ev.parse_version(release.ev.Response(200, 'application/json', duplicate)))
        response = Body(eof=True)
        opener = type('Opener', (), {'open': lambda *_args, **_kwargs: response})()
        observed = release.ev.fetch(opener, '/s/version', time.monotonic() + 5)
        self.assertEqual(observed, (None, 'incomplete_version'))
        reader = Reader()
        result = collect_evidence({'/s/version': observed}, reader)
        self.assertIsNone(result['origin'])
        self.assertEqual(reader.calls, 0)


if __name__ == '__main__':
    unittest.main()
