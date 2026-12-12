#!/usr/bin/env node
/**
 * 账号注册表迁移合成演练（issue #313，仅本地操作者使用，Node >= 24）。
 *
 * 用法：node scripts/rehearse-registry-migration.mjs --old <旧版发布目录> --new <新版发布目录>
 * 两个目录都必须含真实构建产物 dist/studentHost/registry.js（--old 为 #277 之前、
 * --new 为待发布版本）。全程只在现场新建的 mkdtemp 合成目录里建库：用旧版代码合成
 * 账号、邀请码与会话，再用新版升级，核对：
 *   - 既有数据逐行不变、结构差异精确等于预期的增量（wechat_bindings 表 + 索引）；
 *   - 重复打开幂等；integrity_check / foreign_key_check 通过；
 *   - 旧版重开兼容（不改动已迁移库），旧会话与旧邀请码仍可用；
 *   - 有绑定账号用旧版删除被外键拒绝、无绑定账号正常；新版删除会先清理绑定。
 * 只输出一行 JSON；任何断言失败退出码 1。不读取真实数据、不访问网络、不打开生产库。
 * 演练通过只是证据，不构成发布授权（见 docs/quality/migration-preflight.md）。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const EXPECTED_ADDITIONS = ['idx_wechat_bindings_student', 'wechat_bindings'].sort();
// 生产目录一律拒绝：演练只允许本地明确复核过的两个发布根目录。
const FORBIDDEN_ROOTS = ['/opt/super-error-log', '/var/lib/super-error-log', '/var/lib/sel-ci'];

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--old', '--new'].includes(argv[i]) || argv[i + 1] === undefined) {
      throw new Error('usage: rehearse-registry-migration.mjs --old <releaseRoot> --new <releaseRoot>');
    }
    args[argv[i].slice(2)] = argv[i + 1];
  }
  if (!args.old || !args.new) throw new Error('usage: --old and --new are both required');
  return args;
}

function registryModule(root) {
  const real = fs.realpathSync(root);
  if (FORBIDDEN_ROOTS.some((prefix) => real === prefix || real.startsWith(prefix + path.sep))) {
    throw new Error('refusing production root: ' + root);
  }
  const file = path.join(real, 'dist/studentHost/registry.js');
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('missing dist/studentHost/registry.js in ' + root);
  if (fs.realpathSync(file) !== file) throw new Error('registry.js outside trusted release or symlink');
  return import(pathToFileURL(file).href);
}

const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
const cell = (value) => (value instanceof Uint8Array ? 'blob:' + sha(value) : typeof value === 'bigint' ? value.toString() : value);

/** 通用快照：结构对象 + 每表列/行数/行内容摘要 + 完整性与外键检查。只读打开。 */
function snapshot(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check), ['ok']);
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
    const objects = db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
      .all()
      .map((object) => [object.type, object.name, object.tbl_name, object.sql]);
    const tables = {};
    for (const [, name] of objects.filter((object) => object[0] === 'table')) {
      const columns = db.prepare(`PRAGMA table_info("${name}")`).all().map((column) => column.name);
      const select = `SELECT ${columns.map((column) => `"${column}"`).join(',')} FROM "${name}"`;
      let rows;
      try { rows = db.prepare(select + ' ORDER BY rowid').all(); } catch { rows = db.prepare(select).all(); }
      tables[name] = { columns, count: rows.length, hash: sha(JSON.stringify(rows.map((row) => columns.map((column) => cell(row[column]))))) };
    }
    return { objects, tables };
  } finally {
    db.close();
  }
}

function tableExists(filename, name) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    return db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name) !== undefined;
  } finally {
    db.close();
  }
}

async function rehearse(oldRoot, newRoot) {
  const oldModule = await registryModule(oldRoot);
  const newModule = await registryModule(newRoot);
  if (fs.realpathSync(oldRoot) === fs.realpathSync(newRoot)) throw new Error('--old and --new must differ');
  // 现场新建的合成目录：所有库文件只在这里产生，演练结束整体删除。
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-registry-rehearsal-'));
  const hostDir = path.join(scratch, 'host');
  const filename = path.join(hostDir, 'registry.db');
  const checks = [];
  try {
    // 1) 用旧版代码合成账号、邀请码与会话（全部合成数据，不含任何真实凭证）。
    const seed = oldModule.StudentRegistry.open(hostDir);
    const bound = seed.createStudent();
    const unbound = seed.createStudent();
    const boundCode = seed.issueInvitation(bound.studentId);
    const boundSession = seed.redeem(boundCode.code);
    const unboundCode = seed.issueInvitation(unbound.studentId);
    seed.close();
    assert.equal(tableExists(filename, 'wechat_bindings'), false, '--old 已含 wechat_bindings：必须是 #277 之前的版本');
    checks.push('seeded-with-old-code');
    const before = snapshot(filename);

    // 2) 新版升级：既有数据逐行不变，结构差异精确等于预期增量。
    const upgraded = newModule.StudentRegistry.open(hostDir);
    upgraded.close();
    const after = snapshot(filename);
    for (const [name, table] of Object.entries(before.tables)) {
      assert.deepEqual(after.tables[name], table, 'old table changed: ' + name);
    }
    const added = after.objects.filter((object) => !before.objects.some((existing) => existing[1] === object[1]))
      .map((object) => object[1]).sort();
    assert.deepEqual(added, EXPECTED_ADDITIONS, 'unexpected set of added objects');
    // 只比较对象名无法发现错列索引、额外列或错误约束。固定 #277 的两条定义，仅忽略空白。
    const expected = {
      wechat_bindings: 'CREATE TABLE wechat_bindings(openid_hash TEXT PRIMARY KEY,student_id TEXT NOT NULL REFERENCES students(id),bound_at TEXT NOT NULL)',
      idx_wechat_bindings_student: 'CREATE INDEX idx_wechat_bindings_student ON wechat_bindings(student_id)',
    };
    const canonical = (sql) => sql.trim().replace(/\s+/g, ' ').replace(/\s*([(),])\s*/g, '$1');
    for (const name of EXPECTED_ADDITIONS) {
      const definition = after.objects.find((object) => object[1] === name);
      assert.equal(canonical(definition[3]), canonical(expected[name]), 'unexpected definition: ' + name);
    }
    assert.deepEqual(after.objects.filter((object) => !added.includes(object[1])), before.objects, 'existing objects changed');
    checks.push('additive-migration-exact', 'old-rows-unchanged', 'integrity-and-foreign-keys');

    // 3) 重复打开幂等。
    const again = newModule.StudentRegistry.open(hostDir);
    again.close();
    assert.deepEqual(snapshot(filename), after, 'second open changed the database');
    checks.push('idempotent-reopen');

    // 4) 新版绑定合成 openid：一键登录可用，旧会话与可重复邀请码仍可用。
    const openid = 'synthetic-openid-' + crypto.randomUUID();
    const bind = newModule.StudentRegistry.open(hostDir);
    bind.bindWechatToStudent(bound.studentId, openid);
    assert.equal(bind.loginByWechatOpenid(openid)?.studentId, bound.studentId);
    assert.equal(bind.authenticate(boundSession.sessionToken)?.studentId, bound.studentId);
    assert.equal(bind.redeem(boundCode.code).studentId, bound.studentId);
    bind.close();
    const boundSnapshot = snapshot(filename);
    checks.push('wechat-bind-and-legacy-credentials');

    // 5) 旧版重开兼容：不改动已迁移库；旧会话、旧邀请码在旧版下仍可用。
    const reopen = oldModule.StudentRegistry.open(hostDir);
    reopen.close();
    assert.deepEqual(snapshot(filename), boundSnapshot, 'old release changed the migrated database');
    const legacy = oldModule.StudentRegistry.open(hostDir);
    assert.equal(legacy.authenticate(boundSession.sessionToken)?.studentId, bound.studentId);
    assert.equal(legacy.redeem(unboundCode.code).studentId, unbound.studentId);
    legacy.close();
    checks.push('old-version-reopen-compatible');

    // 6) 旧版删除：无绑定账号正常；有绑定账号必须被外键拒绝（旧版不清理绑定）。
    const oldDelete = oldModule.StudentRegistry.open(hostDir);
    oldDelete.disableStudent(unbound.studentId);
    oldDelete.deleteStudent(unbound.studentId);
    oldDelete.disableStudent(bound.studentId);
    assert.throws(() => oldDelete.deleteStudent(bound.studentId), /FOREIGN KEY|constraint/i);
    oldDelete.close();
    assert.equal(snapshot(filename).tables.students.count, 1, 'bound account must survive rejected delete');
    checks.push('old-delete-unbound-ok', 'old-delete-bound-rejected-by-fk');

    // 7) 新版删除有绑定账号：先清理绑定再删，成功且绑定表清空。
    const newDelete = newModule.StudentRegistry.open(hostDir);
    newDelete.deleteStudent(bound.studentId);
    newDelete.close();
    const final = snapshot(filename);
    assert.equal(final.tables.students.count, 0);
    assert.equal(final.tables.wechat_bindings.count, 0);
    checks.push('new-delete-bound-ok');

    return { ok: true, synthetic: true, added, checks };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

try {
  const args = parseArgs(process.argv.slice(2));
  const result = await rehearse(args.old, args.new);
  console.log(JSON.stringify(result));
} catch (error) {
  // 只输出截断后的断言信息（全部为合成数据），不输出其他内容。
  console.log(JSON.stringify({ ok: false, synthetic: true, error: String(error?.message ?? error).slice(0, 300) }));
  process.exitCode = 1;
}
