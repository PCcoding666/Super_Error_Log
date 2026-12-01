"""Independent regression tests for the #196 post-switch /s/version check.

Synthetic only: subprocess, run, paths and time are mocked the same way as
test_ci_deploy. No SSH, systemd, network, student data or root is involved.

Requirement map:
  1  receive alarm uses RECEIVE_TIMEOUT_SECONDS == 300; publish.sh submit
     timeout is strictly greater.
  2  healthy() without expected keeps the pre-#196 behaviour and never
     requests /s/version.
  3  healthy(expected=...) is true only for the exact commit AND run JSON.
  4  deploy() passes expected only to the post-switch wait, and only when the
     new release ships dist/studentHost/releaseManifest.js.
  5  The pre-switch old-service check, the rollback wait and recover() never
     pass expected.
  6  A version mismatch after the switch ends failed / rollback succeeded with
     current pointing back at the previous release.
"""
import contextlib
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile
import types
import unittest
from unittest.mock import call, patch

SOURCE = Path(__file__).resolve().parents[2] / 'deploy/ci/sel-ci-deploy.py'
PUBLISH = Path(__file__).resolve().parents[2] / 'deploy/ci/publish.sh'
spec = importlib.util.spec_from_file_location('deploy_regression', str(SOURCE))
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


def fake_live_backup(backup, log):
    """Stand-in for the live tar: since #174 the deploy tool checks files.tar is a real archive before stopping."""
    with tarfile.open(str(backup / 'files.tar'), 'w') as archive:
        info = tarfile.TarInfo('var/lib/super-error-log')
        info.type = tarfile.DIRTYPE
        archive.addfile(info)

LOGIN_PAGE = '请输入邀请码 <script src="/s/assets/app.js"></script>'.encode('utf-8')
VERSION_PATH = '/s/version'


class FakeCurl:
    """Models the curl invocations healthy() makes, keyed by requested URL."""

    def __init__(self, version_body=b'', version_error=None,
                 login=LOGIN_PAGE, route_status=b'401'):
        self.version_body = version_body
        self.version_error = version_error
        self.login = login
        self.route_status = route_status
        self.urls = []

    def check_output(self, args, timeout=None):
        url = args[-1]
        self.urls.append(url)
        if url.endswith(VERSION_PATH):
            if self.version_error is not None:
                raise self.version_error
            return self.version_body
        if url.endswith('/s/'):
            return self.login
        if url.endswith('/v1/health') or url.endswith('/v2/week'):
            return self.route_status
        raise AssertionError('unexpected curl target %r' % (url,))

    def version_requests(self):
        return [url for url in self.urls if url.endswith(VERSION_PATH)]


def run_healthy(expected, fake, explicit_none=False):
    with patch.object(deploy, 'run'), \
            patch.object(deploy.subprocess, 'check_output', side_effect=fake.check_output):
        if explicit_none:
            return deploy.healthy(None)
        return deploy.healthy(expected=expected)


class HealthyWithoutExpectedTests(unittest.TestCase):
    """Requirement 2: the legacy call shapes stay untouched."""

    def test_default_call_is_healthy_and_skips_version(self):
        fake = FakeCurl()
        self.assertIs(run_healthy(None, fake), True)
        self.assertIs(run_healthy(None, fake, explicit_none=True), True)
        self.assertEqual(fake.version_requests(), [])

    def test_missing_invitation_marker_is_unhealthy_without_version_probe(self):
        fake = FakeCurl(login=b'<html>maintenance</html>')
        self.assertIs(run_healthy(None, fake), False)
        self.assertEqual(fake.version_requests(), [])

    def test_protected_route_status_other_than_401_is_unhealthy(self):
        fake = FakeCurl(route_status=b'200')
        self.assertIs(run_healthy(None, fake), False)
        self.assertEqual(fake.version_requests(), [])


class HealthyExpectedTests(unittest.TestCase):
    """Requirement 3: commit AND run must match the JSON body exactly."""

    def assert_version_result(self, expected, body, healthy, requests):
        fake = FakeCurl(version_body=body)
        self.assertIs(run_healthy(expected, fake), healthy)
        self.assertEqual(len(fake.version_requests()), requests)
        return fake

    def test_exact_commit_and_run_is_healthy(self):
        expected = {'commit': '11' * 20, 'run': '196001-1'}
        body = json.dumps({'commit': '11' * 20, 'run': '196001-1',
                           'createdAt': '2026-11-01T00:00:00Z'}).encode()
        self.assert_version_result(expected, body, True, 1)

    def test_other_commit_is_unhealthy(self):
        expected = {'commit': '22' * 20, 'run': '196002-1'}
        body = json.dumps({'commit': '33' * 20, 'run': '196002-1'}).encode()
        self.assert_version_result(expected, body, False, 1)

    def test_other_run_is_unhealthy(self):
        expected = {'commit': '44' * 20, 'run': '196003-1'}
        body = json.dumps({'commit': '44' * 20, 'run': '196003-2'}).encode()
        self.assert_version_result(expected, body, False, 1)

    def test_null_commit_or_run_is_unhealthy(self):
        expected = {'commit': '55' * 20, 'run': '196004-1'}
        for fields in ({'commit': None, 'run': None},
                       {'commit': None, 'run': '196004-1'},
                       {'commit': '55' * 20, 'run': None}):
            with self.subTest(fields=fields):
                self.assert_version_result(expected, json.dumps(fields).encode(), False, 1)

    def test_missing_commit_or_run_key_is_unhealthy(self):
        expected = {'commit': '66' * 20, 'run': '196005-1'}
        for fields in ({'run': '196005-1'}, {'commit': '66' * 20}, {}):
            with self.subTest(fields=fields):
                self.assert_version_result(expected, json.dumps(fields).encode(), False, 1)

    def test_json_array_is_unhealthy(self):
        expected = {'commit': '77' * 20, 'run': '196006-1'}
        body = json.dumps([{'commit': '77' * 20, 'run': '196006-1'}]).encode()
        self.assert_version_result(expected, body, False, 1)

    def test_non_json_body_is_unhealthy(self):
        expected = {'commit': '88' * 20, 'run': '196007-1'}
        self.assert_version_result(expected, b'<html>proxy error</html>', False, 1)

    def test_failing_version_request_is_unhealthy(self):
        expected = {'commit': '99' * 20, 'run': '196008-1'}
        for error in (subprocess.CalledProcessError(22, '/usr/bin/curl'),
                      FileNotFoundError('curl missing')):
            with self.subTest(error=type(error).__name__):
                fake = FakeCurl(version_error=error)
                self.assertIs(run_healthy(expected, fake), False)
                self.assertEqual(len(fake.version_requests()), 1)


COMMIT = 'ab' * 20
RUN_ID = '196100-1'


def build_archive(path, manifest):
    files = {
        'dist/main.js': 'export {};',
        'dist/db/schema.js': 'schema-v1',
        'dist/studentHost/registry.js': 'registry-v1',
        'package.json': '{}',
        'package-lock.json': '{"packages": {}}',
        'deploy/ci-release.json': json.dumps({'commit': COMMIT, 'run': RUN_ID}),
    }
    if manifest:
        files['dist/studentHost/releaseManifest.js'] = 'export const release = {};'
    with tarfile.open(str(path), 'w:gz') as tar:
        for name, text in files.items():
            data = text.encode()
            info = tarfile.TarInfo('super-error-log/' + name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))


class SwitchFlowTests(unittest.TestCase):
    """Requirements 4, 5 and 6, driven through deploy()."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.root = self.base / 'app'
        self.old = self.root / 'releases/previous'
        (self.old / 'dist/db').mkdir(parents=True)
        (self.old / 'dist/db/schema.js').write_text('schema-v1')
        (self.old / 'dist/studentHost').mkdir()
        (self.old / 'dist/studentHost/registry.js').write_text('registry-v1')
        (self.root / 'current').symlink_to(self.old)
        self.state = self.base / 'state'
        self.job = self.state / RUN_ID
        self.job.mkdir(parents=True)
        self.backups = self.base / 'backups'
        self.backups.mkdir()
        self.data = self.base / 'data'
        self.data.mkdir()
        self.unit = self.base / 'unit.service'
        deploy.write_json(self.job / 'status.json',
                          {'commit': COMMIT, 'run': RUN_ID, 'phase': 'submitted'})
        patches = [patch.object(deploy, name, value) for name, value in
                   (('ROOT', self.root), ('STATE', self.state), ('BACKUPS', self.backups),
                    ('DATA', self.data), ('UNIT', str(self.unit.relative_to('/'))))]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)

    def switch(self, manifest, wait_behavior):
        build_archive(self.job / 'release.tar.gz', manifest)
        waits = []

        def wait_healthy(expected=None):
            waits.append(expected)
            return wait_behavior(expected)

        disk = types.SimpleNamespace(free=10 * 1024 ** 3)
        with patch.object(deploy, 'run'), \
                patch.object(deploy, 'backup_files_live', side_effect=fake_live_backup), \
                patch.object(deploy, 'busy', return_value=0), \
                patch.object(deploy, 'healthy', return_value=True) as health, \
                patch.object(deploy, 'wait_healthy', side_effect=wait_healthy), \
                patch.object(deploy.shutil, 'disk_usage', return_value=disk):
            try:
                deploy.deploy(self.job)
            except SystemExit:
                pass
        return waits, health

    def test_manifest_release_checks_its_own_identity_after_switch(self):
        waits, health = self.switch(True, lambda expected: None)
        self.assertEqual(deploy.read_status(self.job)['phase'], 'succeeded')
        self.assertEqual(waits, [{'commit': COMMIT, 'run': RUN_ID}])
        self.assertEqual((self.root / 'current').resolve().name, 'ci-' + RUN_ID)
        # Requirement 5: the pre-switch old-service probe gets no expected.
        self.assertEqual(health.call_args_list, [call()])

    def test_release_without_manifest_waits_without_expected(self):
        waits, health = self.switch(False, lambda expected: None)
        self.assertEqual(deploy.read_status(self.job)['phase'], 'succeeded')
        self.assertEqual(waits, [None])
        self.assertEqual(health.call_args_list, [call()])

    def test_rollback_wait_does_not_check_the_new_release(self):
        def reject_expected(expected):
            if expected is not None:
                raise RuntimeError('release reports a different version')

        waits, _ = self.switch(True, reject_expected)
        self.assertEqual(waits, [{'commit': COMMIT, 'run': RUN_ID}, None])

    def test_version_mismatch_after_switch_restores_previous_release(self):
        def reject_expected(expected):
            if expected is not None:
                raise RuntimeError('release reports a different version')

        self.switch(True, reject_expected)
        status = deploy.read_status(self.job)
        self.assertEqual(status['phase'], 'failed')
        self.assertEqual(status['rollback'], 'succeeded')
        self.assertEqual((self.root / 'current').resolve(), self.old)


class RecoverWaitTests(unittest.TestCase):
    """Requirement 5: recover() runs the previous release and never checks versions."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.root = self.base / 'app'
        self.old = self.root / 'releases/previous'
        self.old.mkdir(parents=True)
        (self.root / 'current').symlink_to(self.old)
        self.new = self.root / ('releases/ci-' + RUN_ID)
        (self.new / 'dist/studentHost').mkdir(parents=True)
        (self.new / 'dist/studentHost/releaseManifest.js').write_text('export {};')
        self.state = self.base / 'state'
        self.job = self.state / RUN_ID
        self.job.mkdir(parents=True)
        deploy.write_json(self.job / 'status.json',
                          {'commit': COMMIT, 'run': RUN_ID, 'phase': 'submitted'})
        for name, value in (('ROOT', self.root), ('STATE', self.state)):
            item = patch.object(deploy, name, value)
            item.start()
            self.addCleanup(item.stop)

    def test_recover_restarts_previous_without_expected(self):
        deploy.point_to(self.new)
        deploy.state(self.job, 'starting', previous=self.old.name)
        calls = []

        def wait_healthy(*args, **kwargs):
            calls.append((args, kwargs))

        with patch.object(deploy, 'run'), \
                patch.object(deploy, 'wait_healthy', side_effect=wait_healthy):
            deploy.recover(self.job)
        status = deploy.read_status(self.job)
        self.assertEqual((status['phase'], status['rollback']), ('failed', 'succeeded'))
        self.assertEqual((self.root / 'current').resolve(), self.old)
        self.assertEqual(calls, [((), {})])


class ReceiveTimeoutTests(unittest.TestCase):
    """Requirement 1: alarm and client submit timeout straddle 300 seconds."""

    def test_receive_timeout_constant_is_300(self):
        self.assertEqual(deploy.RECEIVE_TIMEOUT_SECONDS, 300)

    def test_submit_arms_then_clears_the_named_alarm(self):
        payload = b'synthetic release archive bytes'
        checksum = hashlib.sha256(payload).hexdigest()
        command = 'submit %s %s %s' % (COMMIT, checksum, RUN_ID)
        state = self.base()
        with patch.object(deploy, 'STATE', state), \
                patch.object(deploy.os, 'geteuid', return_value=0), \
                patch.object(deploy.os, 'umask'), \
                patch.object(deploy.sys, 'argv', ['sel-ci-deploy', command]), \
                patch.object(deploy.sys, 'stdin',
                             types.SimpleNamespace(buffer=io.BytesIO(payload))), \
                patch.object(deploy, 'run'), \
                patch.object(deploy.signal, 'signal'), \
                patch.object(deploy.signal, 'alarm') as alarm, \
                contextlib.redirect_stdout(io.StringIO()):
            deploy.main()
        self.assertEqual(alarm.call_args_list, [call(300), call(0)])
        job = state / RUN_ID
        self.assertEqual((job / 'release.tar.gz').read_bytes(), payload)
        self.assertEqual(deploy.read_status(job)['phase'], 'submitted')

    def base(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        return Path(temp.name).resolve()

    def test_publish_submit_timeout_exceeds_receive_timeout(self):
        text = PUBLISH.read_text()
        matches = re.findall(r'timeout\s+(\d+)\s+ssh\b[^\n]*\bsubmit\b', text)
        self.assertEqual(len(matches), 1)
        self.assertGreater(int(matches[0]), deploy.RECEIVE_TIMEOUT_SECONDS)


if __name__ == '__main__':
    unittest.main()