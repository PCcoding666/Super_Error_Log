"""Exercise the existing notification workflow with fake gh/curl. No network or real waits."""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import textwrap
import unittest


WORKFLOW = Path(__file__).resolve().parents[2] / '.github/workflows/deploy-notify.yml'
REPO = 'PCcoding666/Super_Error_Log'
COMMIT = 'a' * 40
RUN = '49016972551'
FAKE = 'synthetic-only-auth-marker'
STUB = """#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
argv = sys.argv[1:]
if Path(sys.argv[0]).name == 'gh':
    print(os.environ.get('LOOKUP_RESULT', '301'))
    raise SystemExit(int(os.environ.get('LOOKUP_EXIT', '0')))
if '--location' in argv or '-L' in argv:
    raise SystemExit(21)
if 'https://example.invalid/receiver' not in argv or 'Authorization: ' + os.environ['WEBHOOK_AUTH'] not in argv:
    raise SystemExit(22)
payload = argv[argv.index('--data')+1]
with open(os.environ['CAPTURE'], 'a') as f:
    f.write(json.dumps(payload) + '\\n')
print(os.environ.get('STATUS', '204'), end='')
raise SystemExit(int(os.environ.get('CURL_EXIT', '0')))
"""


class ReleaseNotification(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.workflow = re.sub(r'(?m)^[ \t]*#.*$', '', WORKFLOW.read_text(encoding='utf-8'))
        cls.header, *cls.steps = cls.workflow.split('\n      - name: ')

    def test_same_trusted_event_only_and_no_code_execution(self):
        for expected in ("workflow_run:", "workflows: [CI]", "branches: [main]", 'types: [completed]',
                         "github.event.workflow_run.event == 'push'", "github.event.workflow_run.head_branch == 'main'",
                         "github.event.workflow_run.head_repository.full_name == github.repository",
                         "github.repository == 'PCcoding666/Super_Error_Log'",
                         "github.event.workflow_run.path == '.github/workflows/ci.yml'"):
            self.assertIn(expected, self.header)
        self.assertIn('contents: read', self.header)
        self.assertIn('pull-requests: read', self.header)
        self.assertNotRegex(self.workflow, r'(?m)^\s*(?:- )?(?:uses|schedule|concurrency):|:\s+write\b')
        self.assertNotIn('SEL_DEPLOY_', self.workflow)
        self.assertEqual(re.findall(r'(?m)^  (\w+):', self.workflow.split('jobs:', 1)[1]), ['notify'])

    def test_delay_is_separate_from_release_and_contains_no_credentials(self):
        self.assertEqual(len(self.steps), 3)
        initial, delay, followup = self.steps
        self.assertNotIn('sleep ', initial)
        self.assertRegex(delay, r'\bsleep 1800\b')
        self.assertNotRegex(delay, r'(?i)env:|secrets\.|WEBHOOK|GH_TOKEN|github\.token|curl\s')
        self.assertNotIn('GH_TOKEN', followup)
        self.assertNotIn('github.token', followup)
        self.assertRegex(self.header, r'timeout-minutes:\s*(3[6-9]|40)\b')
        for part in (initial, followup):
            self.assertIn('timeout-minutes: 3', part)
            self.assertIn('GROKBOT_ISSUE_WEBHOOK_URL', part)
            self.assertIn('GROKBOT_ISSUE_WEBHOOK_AUTH', part)
            self.assertIn('--output /dev/null', part)
            self.assertIn('--max-time 20', part)
            self.assertIn("--proto '=https'", part)
            self.assertNotRegex(part, r'\s(?:-L|--location)(?:\s|$)')
        for part in (delay, followup):
            self.assertIn("steps.first.outputs.payload != ''", part)
            for conclusion in ('success', 'failure', 'timed_out'):
                self.assertIn(f"github.event.workflow_run.conclusion == '{conclusion}'", part)
            self.assertNotIn("== 'cancelled'", part)
            self.assertNotIn('always()', part)

    def invoke(self, step=0, **extra):
        with tempfile.TemporaryDirectory() as d:
            home = Path(d)
            for cmd in ('gh', 'curl', 'sleep'):
                p = home / cmd
                p.write_text(STUB if cmd != 'sleep' else '#!/bin/sh\nexit 21\n', encoding='utf-8')
                p.chmod(0o700)
            env = dict(PATH=d+os.pathsep+os.environ['PATH'], HOME=d, GITHUB_OUTPUT=str(home / 'out'),
                       CAPTURE=str(home / 'events'), WEBHOOK_URL='https://example.invalid/receiver',
                       WEBHOOK_AUTH=FAKE, REPO=REPO, SHA=COMMIT, RUN_ID=RUN, RUN_ATTEMPT='2',
                       RUN_URL=f'https://github.com/{REPO}/actions/runs/{RUN}', CONCLUSION='success')
            env.update(extra)
            script = textwrap.dedent(self.steps[step].split('run: |', 1)[1])
            self.assertNotIn('\x24{{', script)
            r = subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', script], env=env, cwd=home,
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=6)
            out = (home/'out').read_text() if (home/'out').exists() else ''
            self.assertNotIn(FAKE, r.stdout+out)
            self.assertNotIn('example.invalid', r.stdout+out)
            events = [json.loads(r) for r in (home/'events').read_text().splitlines()] if (home/'events').exists() else []
            return r.returncode, events, dict(s.split('=', 1) for s in out.splitlines() if '=' in s)

    def test_delayed_check_uses_the_same_public_identity_and_event_shape(self):
        self.assertEqual(len(self.steps), 3)
        code, events, outputs = self.invoke()
        self.assertEqual((code, len(events)), (0, 1))
        self.assertEqual(json.loads(events[0]), {
            'event':'deploy', 'repo':REPO, 'sha':COMMIT, 'run_id':int(RUN), 'run_attempt':2,
            'conclusion':'success', 'pr_number':301, 'run_url':f'https://github.com/{REPO}/actions/runs/{RUN}'})
        self.assertIn(events[0], outputs.values())
        replay = self.invoke(2, PAYLOAD=events[0])
        self.assertEqual(replay[:2], (0, events))

    def test_invalid_identity_and_unconfigured_receivers_cannot_schedule_work(self):
        for key, data in [('WEBHOOK_AUTH',''), ('WEBHOOK_URL',''), ('REPO','another/project'), ('RUN_ATTEMPT','2\nbad=1'), ('RUN_ID','42.5'),
                          ('SHA','z'*40), ('CONCLUSION','anything')]:
            with self.subTest(key=key):
                code, events, outputs = self.invoke(**{key:data})
                self.assertEqual((events, outputs), ([], {}))
                if not key.startswith('WEBHOOK_'):
                    self.assertNotEqual(code, 0)

    def test_rejected_or_unreachable_receiver_does_not_mark_delivery(self):
        for fail in ({'STATUS':'302'}, {'STATUS':'403'}, {'STATUS':'500'}, {'CURL_EXIT':'28'}):
            with self.subTest(fail=fail):
                code, events, outputs = self.invoke(**fail)
                self.assertNotEqual(code, 0)
                self.assertEqual(len(events), 1)
                self.assertEqual(outputs, {})

    def test_delayed_step_rejects_missing_or_multiline_payload_and_http_errors(self):
        self.assertEqual(len(self.steps), 3)
        for data in ('', 'broken\ncontinuation', 'broken\rcontinuation'):
            with self.subTest(data=data):
                code, events, outputs = self.invoke(2, PAYLOAD=data)
                self.assertNotEqual(code, 0)
                self.assertEqual((events, outputs), ([], {}))
        for status in ('301', '503'):
            with self.subTest(status=status):
                code, events, _ = self.invoke(2, PAYLOAD='{}', STATUS=status)
                self.assertNotEqual(code, 0)
                self.assertEqual(events, ['{}'])

    def test_untrusted_lookup_cannot_add_a_field_or_change_the_receiver(self):
        for data in ({'LOOKUP_EXIT':'1'}, {'LOOKUP_RESULT':'21\npr_number=50'}):
            with self.subTest(data=data):
                code, events, _ = self.invoke(**data)
                self.assertEqual((code, len(events)), (0, 1))
                self.assertIsNone(json.loads(events[0])['pr_number'])
