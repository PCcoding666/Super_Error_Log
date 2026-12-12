"""publish.sh 固定分类输出（#312）离线回归。

用 PATH 上的假 gh/ssh/sha256sum/timeout/sleep 驱动真实脚本，绝不连 SSH/网络。
覆盖接替、已部署、已回退、未上线分类与退出码，以及无 GITHUB_OUTPUT 的向后兼容。
失败/超时分支的接线用静态断言（避免真实等待 1050 秒）。
"""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

PUBLISH = Path(__file__).resolve().parents[2] / 'deploy/ci/publish.sh'
ENUM = {'superseded', 'deployed', 'rolled_back', 'failed', 'rollback_failed', 'timeout', 'unknown'}
SHA = 'a' * 40
RUN_ID = '123'
ATTEMPT = '1'


def write_fake_bin(directory):
    """创建假命令：gh 返回指定 head；ssh 记录调用并按 submit/status 回应。"""
    scripts = {
        'gh': '#!/bin/sh\nprintf \'%s\\n\' "$FAKE_HEAD_SHA"\n',
        'ssh': ('#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$SSH_LOG"\n'
                'case "$*" in\n'
                '  *submit*) exit 0 ;;\n'
                '  *status*) cat "$FAKE_STATUS" ;;\n'
                '  *) exit 1 ;;\n'
                'esac\n'),
        'sha256sum': '#!/bin/sh\nprintf \'%s  %s\\n\' deadbeef "$1"\n',
        'timeout': '#!/bin/sh\nshift\nexec "$@"\n',
        'sleep': '#!/bin/sh\nexit 0\n',
    }
    for name, text in scripts.items():
        path = directory / name
        path.write_text(text)
        path.chmod(0o755)


class PublishStateExecution(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.bin = self.base / 'bin'
        self.bin.mkdir()
        write_fake_bin(self.bin)
        self.runner_temp = self.base / 'runner'
        self.runner_temp.mkdir()
        self.cwd = self.base / 'work'
        (self.cwd / 'releases').mkdir(parents=True)
        (self.cwd / 'releases' / ('super-error-log-ci-%s-%s.tar.gz' % (RUN_ID, ATTEMPT))).write_bytes(b'archive')
        self.summary = self.base / 'summary.md'
        self.summary.write_text('')
        self.output = self.base / 'output.txt'
        self.output.write_text('')
        self.status_file = self.base / 'status.json'
        self.ssh_log = self.base / 'ssh.log'

    def run_publish(self, head_sha, status_json=None, with_output=True):
        payload = {'run': '123-1', 'commit': SHA, **json.loads(status_json or '{}')}
        self.status_file.write_text(json.dumps(payload))
        env = dict(os.environ)
        env.update({
            'PATH': '%s:%s' % (self.bin, os.environ.get('PATH', '')),
            'SEL_DEPLOY_HOST': 'example.invalid',
            'SEL_DEPLOY_KEY': 'dummy-key',
            'SEL_DEPLOY_KNOWN_HOSTS': 'dummy-known-hosts',
            'GITHUB_SHA': SHA,
            'GITHUB_REPOSITORY': 'owner/repo',
            'GITHUB_RUN_ID': RUN_ID,
            'GITHUB_RUN_ATTEMPT': ATTEMPT,
            'RUNNER_TEMP': str(self.runner_temp),
            'GITHUB_STEP_SUMMARY': str(self.summary),
            'FAKE_HEAD_SHA': head_sha,
            'FAKE_STATUS': str(self.status_file),
            'SSH_LOG': str(self.ssh_log),
        })
        if with_output:
            env['GITHUB_OUTPUT'] = str(self.output)
        else:
            env.pop('GITHUB_OUTPUT', None)
        return subprocess.run(['bash', str(PUBLISH)], cwd=str(self.cwd), env=env,
                              capture_output=True, text=True, timeout=60)

    def output_states(self):
        lines = [line for line in self.output.read_text().splitlines() if line.startswith('sel_publish_state=')]
        return [line.split('=', 1)[1] for line in lines]

    def test_superseded_exit0_no_ssh(self):
        proc = self.run_publish(head_sha='b' * 40)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.output_states(), ['superseded'])
        self.assertFalse(self.ssh_log.exists())  # 接替不提交、不连 SSH
        self.assertIn('Skipped', self.summary.read_text())

    def test_superseded_without_github_output_is_compatible(self):
        proc = self.run_publish(head_sha='b' * 40, with_output=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn('superseded', proc.stdout.lower() + self.summary.read_text().lower())

    def test_deployed_exit0(self):
        proc = self.run_publish(head_sha=SHA, status_json='{"phase":"succeeded"}')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.output_states(), ['deployed'])
        self.assertIn('Production deployed', self.summary.read_text())

    def test_rolled_back_exit1(self):
        proc = self.run_publish(head_sha=SHA,
                                status_json='{"phase":"failed","rollback":"succeeded"}')
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(self.output_states(), ['rolled_back'])

    def test_failed_not_needed_exit1(self):
        proc = self.run_publish(head_sha=SHA,
                                status_json='{"phase":"failed","rollback":"not_needed"}')
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(self.output_states(), ['failed'])

    def test_failed_rollback_failed_exit1(self):
        proc = self.run_publish(head_sha=SHA,
                                status_json='{"phase":"failed","rollback":"failed"}')
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(self.output_states(), ['rollback_failed'])

    def test_foreign_run_or_commit_cannot_report_success(self):
        for field, value in [('run', '124-1'), ('commit', 'b' * 40)]:
            self.output.write_text('')
            proc = self.run_publish(SHA, json.dumps({'phase': 'succeeded', field: value}))
            self.assertNotEqual(proc.returncode, 0)
            self.assertEqual(self.output_states(), ['unknown'])

    def test_unknown_status_fields_never_enter_logs(self):
        for status in [{'phase': 'failed', 'rollback': 'x\\n::error::PRIVATE'},
                       {'phase': 'failed'}, {'phase': 'x\\n::error::PRIVATE'}]:
            self.output.write_text('')
            proc = self.run_publish(SHA, json.dumps(status))
            self.assertNotEqual(proc.returncode, 0)
            self.assertEqual(self.output_states(), ['unknown'])
            self.assertNotIn('PRIVATE', proc.stdout + proc.stderr + self.summary.read_text() + self.output.read_text())

    def test_output_only_fixed_enum(self):
        self.run_publish(head_sha=SHA, status_json='{"phase":"succeeded"}')
        for line in self.output.read_text().splitlines():
            self.assertRegex(line, r'^sel_publish_state=(superseded|deployed|rolled_back|failed|rollback_failed|timeout|unknown)$')


class PublishStateStatic(unittest.TestCase):
    def setUp(self):
        self.text = PUBLISH.read_text(encoding='utf-8')

    def test_timeout_branch_writes_timeout_before_exit1(self):
        tail = self.text.split('Timed out waiting.')[1]
        self.assertRegex(tail, r'publish_state timeout\s*\nexit 1')

    def test_all_publish_state_calls_use_fixed_enum(self):
        calls = re.findall(r'^\s*publish_state (\w+)\s*$', self.text, re.M)
        self.assertTrue(calls)
        for value in calls:
            self.assertIn(value, ENUM)
        self.assertEqual(set(calls), ENUM)

    def test_helper_is_backward_compatible_and_non_fatal(self):
        self.assertIn('if [[ -n "${GITHUB_OUTPUT:-}" ]]; then', self.text)
        self.assertIn('>> "$GITHUB_OUTPUT" || true', self.text)

    def test_guards_and_exit_statuses_unchanged(self):
        self.assertIn('set -euo pipefail', self.text)
        self.assertNotIn('set -x', self.text)
        for guard in (': "${SEL_DEPLOY_HOST:?', ': "${SEL_DEPLOY_KEY:?',
                      ': "${SEL_DEPLOY_KNOWN_HOSTS:?', '[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]',
                      '[[ "$SEL_DEPLOY_HOST" =~ ^[a-zA-Z0-9.-]+$ ]]'):
            self.assertIn(guard, self.text)
        # 提交超时仍大于服务器接收超时（与既有回归一致）。
        match = re.search(r'^if ! timeout\s+(\d+)\s+ssh\b[^\n]*\bsubmit\b', self.text, re.M)
        self.assertIsNotNone(match)
        self.assertGreater(int(match.group(1)), 300)
        # 原始退出码保留：接替/成功 0，失败/超时 1。
        self.assertEqual(len(re.findall(r'^\s*exit 0\s*$', self.text, re.M)), 2)
        self.assertGreaterEqual(len(re.findall(r'^\s*exit 1\s*$', self.text, re.M)), 2)

    def test_no_arbitrary_strings_written_to_output(self):
        # publish_state 只接受字面量参数；printf 只写固定键与 %s 占位（由调用方传固定分类）。
        self.assertIn("printf 'sel_publish_state=%s\\n' \"$1\"", self.text)
        for value in re.findall(r'publish_state (\w+)', self.text):
            self.assertIn(value, ENUM)


if __name__ == '__main__':
    unittest.main()
