"""Post-switch /s/version checks and receive-timeout consistency (issue #196).

Synthetic only: run/subprocess/paths are mocked like test_ci_deploy; no SSH,
systemd, network, student data, or root required.
"""
import importlib.util
import io
import json
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import call, patch

SOURCE = Path(__file__).resolve().parents[2] / 'deploy/ci/sel-ci-deploy.py'
PUBLISH = Path(__file__).resolve().parents[2] / 'deploy/ci/publish.sh'
spec = importlib.util.spec_from_file_location('deploy_version', str(SOURCE))
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


def fake_live_backup(backup, log):
    """Stand-in for the live tar: since #174 the deploy tool checks files.tar is a real archive before stopping."""
    with tarfile.open(str(backup / 'files.tar'), 'w') as archive:
        info = tarfile.TarInfo('var/lib/super-error-log')
        info.type = tarfile.DIRTYPE
        archive.addfile(info)

LOGIN_PAGE = '邀请码 <script src="/s/assets/app-1.js"></script>'.encode('utf-8')


class VersionEndpointChecks(unittest.TestCase):
    """healthy(expected=...) must compare commit AND run; anything else is unhealthy."""

    def check(self, expected, body=None, fail_version=False):
        requests = []

        def output(args, timeout=None):
            url = args[-1]
            if url.endswith('/s/version'):
                requests.append(args)
                if fail_version:
                    raise subprocess.CalledProcessError(22, args[0])
                return body
            if url.endswith('/s/'):
                return LOGIN_PAGE
            return b'401'

        with patch.object(deploy, 'run'), \
                patch.object(deploy.subprocess, 'check_output', side_effect=output):
            result = deploy.healthy(expected=expected)
        return result, requests

    def test_matching_commit_and_run_is_healthy(self):
        expected = {'commit': '1a' * 20, 'run': '101-1'}
        body = json.dumps({'commit': '1a' * 20, 'run': '101-1',
                           'createdAt': '2026-01-01T00:00:00Z'}).encode()
        result, requests = self.check(expected, body=body)
        self.assertIs(result, True)
        self.assertEqual(len(requests), 1)

    def test_different_commit_is_unhealthy(self):
        expected = {'commit': '2b' * 20, 'run': '102-1'}
        body = json.dumps({'commit': '3c' * 20, 'run': '102-1', 'createdAt': None}).encode()
        self.assertIs(self.check(expected, body=body)[0], False)

    def test_different_run_is_unhealthy(self):
        expected = {'commit': '4d' * 20, 'run': '103-1'}
        body = json.dumps({'commit': '4d' * 20, 'run': '103-2', 'createdAt': None}).encode()
        self.assertIs(self.check(expected, body=body)[0], False)

    def test_null_version_is_unhealthy(self):
        expected = {'commit': '5e' * 20, 'run': '104-1'}
        body = json.dumps({'commit': None, 'run': None, 'createdAt': None}).encode()
        self.assertIs(self.check(expected, body=body)[0], False)

    def test_non_json_version_is_unhealthy(self):
        expected = {'commit': '6f' * 20, 'run': '105-1'}
        self.assertIs(self.check(expected, body=b'<html>not json</html>')[0], False)

    def test_bare_json_null_is_unhealthy(self):
        expected = {'commit': '7b' * 20, 'run': '108-1'}
        self.assertIs(self.check(expected, body=b'null')[0], False)

    def test_version_request_failure_is_unhealthy(self):
        expected = {'commit': '7a' * 20, 'run': '106-1'}
        self.assertIs(self.check(expected, fail_version=True)[0], False)

    def test_without_expected_never_requests_version(self):
        result, requests = self.check(None)
        self.assertIs(result, True)
        self.assertEqual(requests, [])

    def test_version_request_reuses_loopback_curl_with_fail(self):
        expected = {'commit': '8b' * 20, 'run': '107-1'}
        body = json.dumps({'commit': '8b' * 20, 'run': '107-1'}).encode()
        _, requests = self.check(expected, body=body)
        self.assertEqual(len(requests), 1)
        args = requests[0]
        self.assertEqual(args[0], '/usr/bin/curl')
        self.assertIn('--noproxy', args)
        self.assertIn('study.pccoding666.com:443:127.0.0.1', args)
        self.assertIn('--fail', args)
        self.assertEqual(args[-1], deploy.PUBLIC + '/s/version')


def make_archive(path, with_manifest):
    files = {'dist/main.js': 'export {};', 'dist/db/schema.js': 'schema-v1',
             'dist/studentHost/registry.js': 'registry-v1', 'package.json': '{}',
             'package-lock.json': '{"packages": {}}',
             'deploy/ci-release.json': json.dumps({'commit': 'a' * 40, 'run': '123-1'})}
    if with_manifest:
        files['dist/studentHost/releaseManifest.js'] = 'export const release = {};'
    with tarfile.open(str(path), 'w:gz') as tar:
        for name, text in files.items():
            data = text.encode()
            info = tarfile.TarInfo('super-error-log/' + name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))


class DeployFlowVersionChecks(unittest.TestCase):
    """Only the post-switch wait checks the version; rollback/recover run the old release."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name).resolve()
        self.root = self.base / 'app'
        self.old = self.root / 'releases/previous'
        self.old.mkdir(parents=True)
        (self.old / 'dist/db').mkdir(parents=True)
        (self.old / 'dist/db/schema.js').write_text('schema-v1')
        (self.old / 'dist/studentHost').mkdir()
        (self.old / 'dist/studentHost/registry.js').write_text('registry-v1')
        (self.root / 'current').symlink_to(self.old)
        self.state = self.base / 'state'
        self.job = self.state / '123-1'
        self.job.mkdir(parents=True)
        self.backups = self.base / 'backups'
        self.backups.mkdir()
        self.data = self.base / 'data'
        self.data.mkdir()
        deploy.write_json(self.job / 'status.json',
                          {'commit': 'a' * 40, 'run': '123-1', 'phase': 'submitted'})
        for name, value in [('ROOT', self.root), ('STATE', self.state),
                            ('BACKUPS', self.backups), ('DATA', self.data)]:
            p = patch.object(deploy, name, value)
            p.start()
            self.addCleanup(p.stop)

    def perform(self, with_manifest, wait_side_effect):
        waits = []

        def wait(expected=None):
            waits.append(expected)
            return wait_side_effect(expected)

        make_archive(self.job / 'release.tar.gz', with_manifest)
        with patch.object(deploy, 'run'), \
                patch.object(deploy, 'backup_files_live', side_effect=fake_live_backup), \
                patch.object(deploy, 'busy', return_value=0), \
                patch.object(deploy, 'healthy', return_value=True) as health, \
                patch.object(deploy, 'wait_healthy', side_effect=wait), \
                patch.object(deploy.shutil, 'disk_usage',
                             return_value=type('Disk', (), {'free': 10 * 1024 ** 3})()):
            try:
                deploy.deploy(self.job)
            except SystemExit:
                pass
        return waits, health

    def test_post_switch_wait_gets_expected_and_old_check_does_not(self):
        waits, health = self.perform(True, lambda expected: None)
        self.assertEqual(deploy.read_status(self.job)['phase'], 'succeeded')
        self.assertEqual(waits, [{'commit': 'a' * 40, 'run': '123-1'}])
        # The pre-switch "old service healthy" probe must not check the new version.
        self.assertEqual(health.call_args_list, [call()])

    def test_version_mismatch_after_switch_rolls_back(self):
        def wait(expected):
            if expected is not None:
                raise RuntimeError('version mismatch')

        waits, _ = self.perform(True, wait)
        status = deploy.read_status(self.job)
        self.assertEqual((status['phase'], status['rollback']), ('failed', 'succeeded'))
        self.assertEqual((self.root / 'current').resolve(), self.old)
        # The rollback wait runs the previous release: it must not check the new version.
        self.assertEqual(waits, [{'commit': 'a' * 40, 'run': '123-1'}, None])

    def test_release_without_manifest_deploys_without_version_check(self):
        waits, health = self.perform(False, lambda expected: None)
        self.assertEqual(deploy.read_status(self.job)['phase'], 'succeeded')
        self.assertEqual(waits, [None])
        self.assertEqual(health.call_args_list, [call()])

    def test_recover_wait_does_not_check_version(self):
        new = self.root / 'releases/ci-123-1'
        (new / 'dist/studentHost').mkdir(parents=True)
        (new / 'dist/studentHost/releaseManifest.js').write_text('export {};')
        deploy.point_to(new)
        deploy.state(self.job, 'starting', previous=self.old.name)
        waits = []
        with patch.object(deploy, 'run'), \
                patch.object(deploy, 'wait_healthy',
                             side_effect=lambda expected=None: waits.append(expected)):
            deploy.recover(self.job)
        self.assertEqual(deploy.read_status(self.job)['rollback'], 'succeeded')
        self.assertEqual((self.root / 'current').resolve(), self.old)
        self.assertEqual(waits, [None])


class TimeoutConsistencyChecks(unittest.TestCase):
    def test_submit_timeout_exceeds_receive_timeout(self):
        self.assertEqual(deploy.RECEIVE_TIMEOUT_SECONDS, 300)
        publish = PUBLISH.read_text()
        # Anchor to the real `if ! timeout … ssh … submit` command line: a comment
        # mentioning some other timeout must not be able to satisfy this check.
        match = re.search(r'^if ! timeout\s+(\d+)\s+ssh\b[^\n]*\bsubmit\b', publish, re.M)
        self.assertIsNotNone(match)
        self.assertGreater(int(match.group(1)), deploy.RECEIVE_TIMEOUT_SECONDS)

    def test_receive_alarm_uses_the_named_constant(self):
        source = SOURCE.read_text()
        alarms = re.findall(r'signal\.alarm\(([^)]*)\)', source)
        self.assertIn('RECEIVE_TIMEOUT_SECONDS', alarms)
        # Only the cancel call may use a literal; the receive window must use the constant.
        self.assertEqual(sorted(alarms), ['0', 'RECEIVE_TIMEOUT_SECONDS'])


if __name__ == '__main__':
    unittest.main()
