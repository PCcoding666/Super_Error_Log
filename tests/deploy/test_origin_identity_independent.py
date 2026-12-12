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
import ssl
import tempfile
import unittest
import urllib.error
from email.message import Message
from pathlib import Path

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
    def __enter__(self): return self
    def __exit__(self, *_args): return False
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

if __name__ == '__main__':
    unittest.main()
