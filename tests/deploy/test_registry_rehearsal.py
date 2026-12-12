"""账号注册表迁移合成演练（#313）离线回归。

- 合成替身模块（纯 JS，不需要 tsc/git 历史）验证演练脚本的全部核对项与破坏捕获；
- 本地有 tsc 与完整 git 历史时，另用 #277 前后的真实源码现场编译出真实构建产物复演，
  并验证故意破坏升级（删行/删表）会被捕获。浅克隆 CI 里真实产物用例自动跳过。
全部数据为临时目录里的合成数据：不触网、不读 GH 令牌、不打开任何生产库。
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / 'scripts/rehearse-registry-migration.mjs'
TSC = REPO / 'node_modules/.bin/tsc'
# #277（微信小程序绑定表）合并提交；其父提交即「旧版」。
ISSUE_277_COMMIT = '09e1452ebbde52fb3d6f7879a66965b9f0057a75'
MODULES = ('registry', 'accountRole', 'workerLock')
NODE = shutil.which('node')


def run_rehearsal(old_root, new_root):
    result = subprocess.run([NODE, str(SCRIPT), '--old', str(old_root), '--new', str(new_root)],
                            capture_output=True, timeout=180, cwd=REPO)
    lines = [line for line in result.stdout.decode('utf-8', 'replace').splitlines() if line.strip()]
    payload = json.loads(lines[-1]) if lines else {}
    return result.returncode, payload


# 合成替身：与真实注册表同构的最小 schema/API，仅用于离线验证演练脚本本身的核对逻辑。
# __WECHAT__ 区分旧版（无绑定表）与新版（有绑定表且删除前清理）；__SABOTAGE__ 注入破坏性 SQL。
STANDIN = """
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
const WECHAT = __WECHAT__;
const SABOTAGE = __SABOTAGE__;
export class StudentRegistry {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(path.join(dir, 'students'), { recursive: true });
    this.db = new DatabaseSync(path.join(dir, 'registry.db'));
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS students (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, disabled_at TEXT);
      CREATE TABLE IF NOT EXISTS invitations (
        code_hash TEXT PRIMARY KEY, student_id TEXT NOT NULL REFERENCES students(id),
        created_at TEXT NOT NULL, expires_at TEXT NOT NULL, redeemed_at TEXT, reusable INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY, student_id TEXT NOT NULL REFERENCES students(id),
        created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
    `);
    if (WECHAT) this.db.exec(`
      CREATE TABLE IF NOT EXISTS wechat_bindings (
        openid_hash TEXT PRIMARY KEY, student_id TEXT NOT NULL REFERENCES students(id), bound_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_wechat_bindings_student ON wechat_bindings(student_id);
    `);
    if (SABOTAGE) this.db.exec(SABOTAGE);
  }
  static open(dir) { return new StudentRegistry(dir); }
  createStudent() {
    const id = crypto.randomUUID();
    fs.mkdirSync(path.join(this.dir, 'students', id));
    this.db.prepare('INSERT INTO students (id, created_at) VALUES (?, ?)').run(id, new Date().toISOString());
    return { studentId: id };
  }
  issueInvitation(id) {
    const code = crypto.randomBytes(9).toString('hex').toUpperCase().slice(0, 12);
    const now = new Date();
    this.db.prepare('INSERT INTO invitations (code_hash, student_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(sha(code), id, now.toISOString(), new Date(now.getTime() + 86400000).toISOString());
    return { code };
  }
  redeem(code) {
    const row = this.db.prepare('SELECT student_id FROM invitations WHERE code_hash = ?').get(sha(code));
    if (!row) throw new Error('invalid_code');
    const token = crypto.randomBytes(16).toString('hex');
    const now = new Date();
    this.db.prepare('INSERT INTO sessions (token_hash, student_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(sha(token), row.student_id, now.toISOString(), new Date(now.getTime() + 86400000).toISOString());
    return { studentId: row.student_id, sessionToken: token };
  }
  authenticate(token) {
    const row = this.db.prepare('SELECT student_id, revoked FROM sessions WHERE token_hash = ?').get(sha(token));
    return row && row.revoked === 0 ? { studentId: row.student_id } : null;
  }
  disableStudent(id) {
    this.db.prepare('UPDATE students SET disabled_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  }
  deleteStudent(id) {
    const row = this.db.prepare('SELECT disabled_at FROM students WHERE id = ?').get(id);
    if (!row || row.disabled_at === null) throw new Error('student_active');
    if (WECHAT) this.db.prepare('DELETE FROM wechat_bindings WHERE student_id = ?').run(id);
    this.db.prepare('DELETE FROM sessions WHERE student_id = ?').run(id);
    this.db.prepare('DELETE FROM invitations WHERE student_id = ?').run(id);
    this.db.prepare('DELETE FROM students WHERE id = ?').run(id);
    fs.rmSync(path.join(this.dir, 'students', id), { recursive: true, force: true });
    return { removedDirectory: true };
  }
  bindWechatToStudent(id, openid) {
    this.db.prepare('INSERT INTO wechat_bindings (openid_hash, student_id, bound_at) VALUES (?, ?, ?)')
      .run(sha(openid), id, new Date().toISOString());
  }
  loginByWechatOpenid(openid) {
    const row = this.db.prepare('SELECT student_id FROM wechat_bindings WHERE openid_hash = ?').get(sha(openid));
    if (!row) return null;
    const token = crypto.randomBytes(16).toString('hex');
    const now = new Date();
    this.db.prepare('INSERT INTO sessions (token_hash, student_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(sha(token), row.student_id, now.toISOString(), new Date(now.getTime() + 86400000).toISOString());
    return { studentId: row.student_id, sessionToken: token };
  }
  close() { this.db.close(); }
}
"""


def write_standin(root, wechat, sabotage=None):
    target = root / 'dist/studentHost'
    target.mkdir(parents=True)
    text = STANDIN.replace('__WECHAT__', 'true' if wechat else 'false')
    text = text.replace('__SABOTAGE__', json.dumps(sabotage) if sabotage else 'null')
    (target / 'registry.js').write_text(text)
    return root


@unittest.skipUnless(NODE, 'node not available')
class SyntheticRehearsalChecks(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name).resolve()
        self.old = write_standin(self.base / 'old', wechat=False)
        self.new = write_standin(self.base / 'new', wechat=True)

    def test_compatible_upgrade_passes_all_checks(self):
        code, payload = run_rehearsal(self.old, self.new)
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload['ok'])
        self.assertTrue(payload['synthetic'])
        self.assertEqual(payload['added'], ['idx_wechat_bindings_student', 'wechat_bindings'])
        for check in ('old-rows-unchanged', 'idempotent-reopen', 'old-version-reopen-compatible',
                      'old-delete-unbound-ok', 'old-delete-bound-rejected-by-fk', 'new-delete-bound-ok'):
            self.assertIn(check, payload['checks'])

    def test_correct_object_names_cannot_hide_wrong_schema(self):
        for number, change in enumerate([
            'DROP INDEX idx_wechat_bindings_student; CREATE INDEX idx_wechat_bindings_student ON wechat_bindings(bound_at)',
            'ALTER TABLE wechat_bindings ADD COLUMN unexpected_field INTEGER',
        ]):
            with self.subTest(number=number):
                root = write_standin(self.base / ('wrong%d' % number), wechat=True, sabotage=change)
                code, payload = run_rehearsal(self.old, root)
                self.assertEqual(code, 1)
                self.assertFalse(payload['ok'])
                self.assertIn('unexpected definition', payload['error'])

    def test_registry_cannot_resolve_outside_trusted_root(self):
        file = self.new / 'dist/studentHost/registry.js'
        target = self.base / 'outside.mjs'
        file.rename(target)
        file.symlink_to(target)
        code, payload = run_rehearsal(self.old, self.new)
        self.assertEqual(code, 1)
        self.assertIn('outside', payload['error'])

    def test_sabotage_deleting_rows_is_caught(self):
        sabotaged = write_standin(self.base / 'sabotaged', wechat=True, sabotage='DELETE FROM sessions')
        code, payload = run_rehearsal(self.old, sabotaged)
        self.assertEqual(code, 1)
        self.assertFalse(payload['ok'])
        self.assertIn('old table changed', payload['error'])

    def test_sabotage_dropping_table_is_caught(self):
        sabotaged = write_standin(self.base / 'sabotaged', wechat=True, sabotage='DROP TABLE invitations')
        code, payload = run_rehearsal(self.old, sabotaged)
        self.assertEqual(code, 1)
        self.assertFalse(payload['ok'])

    def test_old_root_already_migrated_is_rejected(self):
        other_new = write_standin(self.base / 'other-new', wechat=True)
        code, payload = run_rehearsal(other_new, self.new)
        self.assertEqual(code, 1)
        self.assertFalse(payload['ok'])
        self.assertIn('wechat_bindings', payload['error'])

    def test_same_root_rejected(self):
        code, payload = run_rehearsal(self.old, self.old)
        self.assertEqual(code, 1)
        self.assertIn('must differ', payload['error'])

    def test_missing_registry_is_rejected(self):
        empty = self.base / 'empty'
        empty.mkdir()
        code, payload = run_rehearsal(empty, self.new)
        self.assertEqual(code, 1)
        self.assertIn('missing dist/studentHost/registry.js', payload['error'])


def git_output(*args):
    # 去掉环境注入的 GIT_CONFIG_*（测试不需要任何 git 配置），其余环境原样。
    env = {key: value for key, value in os.environ.items() if not key.startswith('GIT_CONFIG_')}
    return subprocess.run(['git', *args], cwd=REPO, capture_output=True, timeout=60, env=env)


def real_artifacts_available():
    if not NODE or not TSC.is_file():
        return False
    if git_output('cat-file', '-e', ISSUE_277_COMMIT + '^{commit}').returncode != 0:
        return False
    return git_output('rev-parse', '--verify', ISSUE_277_COMMIT + '^').returncode == 0


def compile_release(rev, dest):
    """把指定版本（rev=None 为工作区）的三个注册表模块现场编译成真实构建产物。"""
    src = dest / 'src'
    src.mkdir(parents=True)
    for name in MODULES:
        if rev is None:
            text = (REPO / 'src/studentHost' / (name + '.ts')).read_text()
        else:
            result = git_output('show', '%s:src/studentHost/%s.ts' % (rev, name))
            if result.returncode != 0:
                raise RuntimeError('git show failed')
            text = result.stdout.decode('utf-8')
        (src / (name + '.ts')).write_text(text)
    out = dest / 'dist/studentHost'
    subprocess.run([str(TSC), '--target', 'ES2023', '--module', 'NodeNext', '--moduleResolution', 'NodeNext',
                    '--strict', '--skipLibCheck', '--types', 'node', '--rootDir', str(src), '--outDir', str(out),
                    *[str(src / (name + '.ts')) for name in MODULES]],
                   cwd=REPO, check=True, capture_output=True, timeout=300)
    return dest


@unittest.skipUnless(real_artifacts_available(), 'needs tsc and full git history (skipped on shallow CI)')
class RealArtifactRehearsalChecks(unittest.TestCase):
    """#277 前后真实构建产物 + 合成数据的兼容复演（本地证据；浅克隆 CI 自动跳过）。"""

    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.base = Path(cls.temp.name).resolve()
        cls.old = compile_release(ISSUE_277_COMMIT + '^', cls.base / 'old')
        cls.new = compile_release(None, cls.base / 'new')

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def test_real_277_upgrade_is_compatible(self):
        code, payload = run_rehearsal(self.old, self.new)
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload['ok'])
        self.assertEqual(payload['added'], ['idx_wechat_bindings_student', 'wechat_bindings'])
        self.assertIn('old-delete-bound-rejected-by-fk', payload['checks'])
        self.assertIn('new-delete-bound-ok', payload['checks'])

    def test_sabotaged_real_upgrade_is_caught(self):
        sabotaged = self.base / 'sabotaged'
        shutil.copytree(self.new, sabotaged)
        registry = sabotaged / 'dist/studentHost/registry.js'
        text = registry.read_text()
        needle = 'this.migrateWechatBindings();'
        self.assertIn(needle, text)
        registry.write_text(text.replace(needle, needle + "\n        this.db.exec('DELETE FROM sessions');", 1))
        code, payload = run_rehearsal(self.old, sabotaged)
        self.assertEqual(code, 1)
        self.assertFalse(payload['ok'])
        self.assertIn('old table changed', payload['error'])


if __name__ == '__main__':
    unittest.main()
