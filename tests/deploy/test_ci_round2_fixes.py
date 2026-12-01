"""Round-2 review fixes for #196: job budget, aborted-receive status, version diagnosis.

Synthetic only: subprocess, run, paths and time are mocked like test_ci_deploy.
No SSH, systemd, network, student data or root is involved.

Requirement map:
  1  Actions release job timeout covers build + submit wait + status wait + margin.
  2  `status <run>` on a job dir without status.json reports receiving (young, by
     mtime) or failed/not_needed (old); a missing job dir keeps the old error.
     publish.sh prints receiving as a phase and exits non-zero promptly on failed.
  3  A post-switch /s/version mismatch names expected and actual commit/run in
     failure.log; ordinary health failures keep the old message.
  4  README documents the version step, the slow-upload duration and reinstall.
  5a Basic login/assets/401 checks still run when expected is set and matches.
"""
import contextlib
import importlib.util
import io
import json
import math
import os
from pathlib import Path
import re
import tarfile
import tempfile
import time
import types
import unittest
from unittest.mock import patch

BASE = Path(__file__).resolve().parents[2]
SOURCE = BASE / 'deploy/ci/sel-ci-deploy.py'
PUBLISH = BASE / 'deploy/ci/publish.sh'
README = BASE / 'deploy/ci/README.md'
WORKFLOW = BASE / '.github/workflows/deploy.yml'
spec = importlib.util.spec_from_file_location('deploy_round2', str(SOURCE))
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


def fake_live_backup(backup, log):
    """Stand-in for the live tar: since #174 the deploy tool checks files.tar is a real archive before stopping."""
    with tarfile.open(str(backup / 'files.tar'), 'w') as archive:
        info = tarfile.TarInfo('var/lib/super-error-log')
        info.type = tarfile.DIRTYPE
        archive.addfile(info)

LOGIN_PAGE = '请输入邀请码 <script src="/s/assets/app.js"></script>'.encode('utf-8')
COMMIT = 'ab' * 20
RUN_ID = '196200-1'
OTHER_RUN = '196200-2'
OTHER_COMMIT = 'cd' * 20


class FakeCurl:
    """Models the curl invocations healthy() makes, keyed by requested URL."""

    def __init__(self, version_body=b'', login=LOGIN_PAGE, route_status=b'401'):
        self.version_body = version_body
        self.login = login
        self.route_status = route_status
        self.urls = []

    def check_output(self, args, timeout=None):
        url = args[-1]
        self.urls.append(url)
        if url.endswith('/s/version'):
            return self.version_body
        if url.endswith('/s/'):
            return self.login
        if url.endswith('/v1/health') or url.endswith('/v2/week'):
            return self.route_status
        raise AssertionError('unexpected curl target %r' % (url,))


class FlakyCurl(FakeCurl):
    """First `good_probes` login probes succeed, later ones return a broken page."""

    def __init__(self, good_probes=1, **kwargs):
        super().__init__(**kwargs)
        self.good_probes = good_probes
        self.probes = 0

    def check_output(self, args, timeout=None):
        if args[-1].endswith('/s/'):
            self.probes += 1
            if self.probes > self.good_probes:
                return b'<html>maintenance</html>'
        return super().check_output(args, timeout=timeout)


class FakeClock:
    """Monotonic/time advance only via sleep, so 45 s waits run instantly."""

    def __init__(self):
        self.now = 1000.0

    def monotonic(self):
        return self.now

    def time(self):
        return self.now

    def sleep(self, seconds):
        self.now += max(0.0, seconds)

    def namespace(self):
        return types.SimpleNamespace(monotonic=self.monotonic, time=self.time,
                                     sleep=self.sleep, strftime=time.strftime,
                                     gmtime=time.gmtime)


def matching_body():
    return json.dumps({'commit': COMMIT, 'run': RUN_ID}).encode()


class BasicChecksStillRunTests(unittest.TestCase):
    """5(a): a matching /s/version must never short-circuit login/assets/401 checks."""

    def probe(self, fake, expected):
        fetched = []

        def run(args, **kwargs):
            fetched.append(args[-1])

        with patch.object(deploy, 'run', side_effect=run), \
                patch.object(deploy.subprocess, 'check_output', side_effect=fake.check_output):
            result = deploy.healthy(expected=expected)
        return result, fake.urls, fetched

    def expected(self):
        return {'commit': COMMIT, 'run': RUN_ID}

    def test_matching_version_still_requires_login_marker(self):
        fake = FakeCurl(version_body=matching_body(), login=b'<html>maintenance</html>')
        result, urls, _ = self.probe(fake, self.expected())
        self.assertIs(result, False)
        self.assertIn(deploy.PUBLIC + '/s/', urls)
        self.assertNotIn(deploy.PUBLIC + '/s/version', urls)

    def test_matching_version_still_requires_assets(self):
        fake = FakeCurl(version_body=matching_body(),
                        login='请输入邀请码 <b>no assets</b>'.encode('utf-8'))
        result, urls, fetched = self.probe(fake, self.expected())
        self.assertIs(result, False)
        self.assertFalse([target for target in fetched if '/s/assets/' in target])
        self.assertNotIn(deploy.PUBLIC + '/s/version', urls)

    def test_matching_version_still_requires_401_on_protected_routes(self):
        fake = FakeCurl(version_body=matching_body(), route_status=b'200')
        result, urls, _ = self.probe(fake, self.expected())
        self.assertIs(result, False)
        self.assertIn(deploy.PUBLIC + '/v1/health', urls)
        self.assertNotIn(deploy.PUBLIC + '/s/version', urls)

    def test_all_basic_checks_run_before_version_when_healthy(self):
        fake = FakeCurl(version_body=matching_body())
        result, urls, fetched = self.probe(fake, self.expected())
        self.assertIs(result, True)
        self.assertEqual(urls, [deploy.PUBLIC + '/s/', deploy.PUBLIC + '/v1/health',
                                deploy.PUBLIC + '/v2/week', deploy.PUBLIC + '/s/version'])
        self.assertIn(deploy.PUBLIC + '/s/assets/app.js', fetched)


class AbortedReceiveStatusTests(unittest.TestCase):
    """Point 2: a job dir left by an aborted receive must not raise on `status`."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name).resolve()

    def query(self, run_id):
        out = io.StringIO()
        with patch.object(deploy, 'STATE', self.state), \
                patch.object(deploy.os, 'geteuid', return_value=0), \
                patch.object(deploy.os, 'umask'), \
                patch.object(deploy.sys, 'argv', ['sel-ci-deploy', 'status ' + run_id]), \
                contextlib.redirect_stdout(out):
            deploy.main()
        return json.loads(out.getvalue())

    def age_dir(self, job, seconds):
        stamp = time.time() - seconds
        os.utime(str(job), (stamp, stamp))

    def test_young_dir_without_status_reports_receiving(self):
        job = self.state / RUN_ID
        job.mkdir()
        (job / 'release.tar.gz').write_bytes(b'partial archive')
        self.age_dir(job, 5)
        self.assertEqual(self.query(RUN_ID), {'run': RUN_ID, 'phase': 'receiving'})

    def test_empty_young_dir_reports_receiving(self):
        job = self.state / RUN_ID
        job.mkdir()
        self.age_dir(job, 0)
        self.assertEqual(self.query(RUN_ID), {'run': RUN_ID, 'phase': 'receiving'})

    def test_old_dir_without_status_reports_failed_without_rollback(self):
        job = self.state / RUN_ID
        job.mkdir()
        (job / 'release.tar.gz').write_bytes(b'partial archive')
        self.age_dir(job, deploy.RECEIVE_TIMEOUT_SECONDS + 31)
        self.assertEqual(self.query(RUN_ID),
                         {'run': RUN_ID, 'phase': 'failed', 'rollback': 'not_needed',
                          'reason': 'Archive was not fully received'})

    def test_threshold_is_receive_timeout_plus_thirty_seconds(self):
        job = self.state / RUN_ID
        job.mkdir()
        for age, phase in ((deploy.RECEIVE_TIMEOUT_SECONDS + 29, 'receiving'),
                           (deploy.RECEIVE_TIMEOUT_SECONDS + 30, 'failed')):
            with self.subTest(age=age):
                self.age_dir(job, age)
                self.assertEqual(self.query(RUN_ID)['phase'], phase)

    def test_missing_job_dir_keeps_original_error(self):
        with self.assertRaises(FileNotFoundError):
            self.query(RUN_ID)

    def test_existing_status_json_is_returned_unchanged(self):
        job = self.state / RUN_ID
        job.mkdir()
        deploy.write_json(job / 'status.json',
                          {'run': RUN_ID, 'commit': COMMIT, 'phase': 'submitted'})
        self.assertEqual(self.query(RUN_ID),
                         {'run': RUN_ID, 'commit': COMMIT, 'phase': 'submitted'})


class PublishPhaseHandlingTests(unittest.TestCase):
    """Point 2 (client side): receiving keeps polling; failed exits non-zero promptly."""

    def test_failed_phase_exits_nonzero_promptly(self):
        text = PUBLISH.read_text()
        block = re.search(r'if \[\[ "\$phase" == failed \]\]; then\n(.*?)\n    fi', text, re.S)
        self.assertIsNotNone(block)
        self.assertIn('exit 1', block.group(1))

    def test_receiving_is_printed_as_a_phase_and_not_terminal(self):
        text = PUBLISH.read_text()
        self.assertIn('echo "Production: $phase"', text)
        terminals = re.findall(r'if \[\[ "\$phase" == (\w+) \]\]; then', text)
        self.assertEqual(sorted(terminals), ['failed', 'succeeded'])


def build_archive(path, manifest=True):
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


class VersionFailureDiagnosisTests(unittest.TestCase):
    """Point 3 / 5(d): failure.log names the version problem, ordinary failures unchanged."""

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
        for name, value in (('ROOT', self.root), ('STATE', self.state),
                            ('BACKUPS', self.backups), ('DATA', self.data),
                            ('UNIT', str(self.unit.relative_to('/')))):
            item = patch.object(deploy, name, value)
            item.start()
            self.addCleanup(item.stop)

    def run_deploy(self, fake):
        build_archive(self.job / 'release.tar.gz')
        clock = FakeClock()
        disk = types.SimpleNamespace(free=10 * 1024 ** 3)
        with patch.object(deploy, 'run'), \
                patch.object(deploy, 'backup_files_live', side_effect=fake_live_backup), \
                patch.object(deploy, 'busy', return_value=0), \
                patch.object(deploy.subprocess, 'check_output', side_effect=fake.check_output), \
                patch.object(deploy.shutil, 'disk_usage', return_value=disk), \
                patch.object(deploy, 'time', clock.namespace()):
            try:
                deploy.deploy(self.job)
            except SystemExit:
                pass
        return (self.job / 'failure.log').read_text()

    def test_run_mismatch_failure_log_names_expected_and_actual_run(self):
        fake = FakeCurl(version_body=json.dumps({'commit': COMMIT, 'run': OTHER_RUN}).encode())
        line = self.run_deploy(fake)
        self.assertEqual(line, 'RuntimeError: Health checks failed (version: expected run %s, got %s)\n'
                         % (RUN_ID, OTHER_RUN))
        self.assertEqual(deploy.read_status(self.job)['rollback'], 'succeeded')

    def test_commit_mismatch_failure_log_names_expected_and_actual_commit(self):
        fake = FakeCurl(version_body=json.dumps({'commit': OTHER_COMMIT, 'run': RUN_ID}).encode())
        line = self.run_deploy(fake)
        self.assertEqual(line, 'RuntimeError: Health checks failed (version: expected commit %s, got %s)\n'
                         % (COMMIT, OTHER_COMMIT))

    def test_ordinary_health_failure_keeps_old_message(self):
        # Old service passes the pre-switch probe; the new one fails the login page.
        line = self.run_deploy(FlakyCurl(good_probes=1))
        self.assertEqual(line, 'RuntimeError: Health checks failed\n')

    def test_mismatch_records_only_commit_and_run_values(self):
        problems = {}
        fake = FakeCurl(version_body=json.dumps({'commit': COMMIT, 'run': OTHER_RUN}).encode())
        with patch.object(deploy, 'run'), \
                patch.object(deploy.subprocess, 'check_output', side_effect=fake.check_output):
            result = deploy.healthy(expected={'commit': COMMIT, 'run': RUN_ID}, problems=problems)
        self.assertIs(result, False)
        self.assertEqual(problems, {'version': 'expected run %s, got %s' % (RUN_ID, OTHER_RUN)})


class ActionsJobBudgetTests(unittest.TestCase):
    """Point 1 / 5(e): the Actions job must outlive build + submit wait + status wait."""

    def test_job_timeout_covers_build_submit_and_status_waits(self):
        publish = PUBLISH.read_text()
        submit = re.search(r'^if ! timeout\s+(\d+)\s+ssh\b[^\n]*\bsubmit\b', publish, re.M)
        self.assertIsNotNone(submit)
        status_wait = re.search(r'deploy_deadline=\$\(\(SECONDS \+ (\d+)\)\)', publish)
        self.assertIsNotNone(status_wait)
        build_seconds = 300  # npm ci + build + archive estimate for the release job
        required = math.ceil((int(submit.group(1)) + int(status_wait.group(1)) + build_seconds) / 60)
        budget = re.search(r'^\s*timeout-minutes:\s*(\d+)\s*$', WORKFLOW.read_text(), re.M)
        self.assertIsNotNone(budget)
        self.assertGreaterEqual(int(budget.group(1)), required)


class ReadmeTests(unittest.TestCase):
    """Point 4: the README documents the new step, duration and reinstall requirement."""

    def test_order_list_includes_the_version_check_step(self):
        order = next(line for line in README.read_text().splitlines() if line.startswith('顺序：'))
        self.assertIn('/s/version', order)
        self.assertIn('回退', order)

    def test_duration_mentions_slow_upload_up_to_six_minutes(self):
        text = README.read_text()
        self.assertIn('1–3 分钟', text)
        self.assertIn('6 分钟', text)

    def test_reinstall_is_required_for_the_new_timeout_and_check(self):
        self.assertIn('重新安装', README.read_text())


if __name__ == '__main__':
    unittest.main()
