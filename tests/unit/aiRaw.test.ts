import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_RAW_FILE, DEFAULT_AI_RAW_RETENTION_DAYS, listAiRaw, markAiRawParse, openRawReader, purgeAiRawDir, rawRetentionDays, recordAiRaw, startAiRawSweep, type AiRawEntry } from '../../src/observability/aiRaw.js';
import { replayRecord, summarizeReplay } from '../../src/observability/aiReplay.js';
import { networkErrorCause } from '../../src/ai/chatClient.js';
import { hasParseColumns, recordAiParse, recordAiUsage, safeParseCode, usageParseSummary, type AiUsageRecord } from '../../src/observability/aiUsage.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-ai-raw-')); });
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

const SYSTEM = '只提取图片中可见的学习材料……'.repeat(40);
const entry = (fields: Partial<AiRawEntry> = {}): AiRawEntry => ({
  id: crypto.randomUUID(), startedAt: new Date().toISOString(), operation: 'material_extract', model: 'qwen3.8-27b',
  request: { model: 'qwen3.8-27b', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: [{ type: 'text', text: '{"operation":"locate"}' }, { type: 'image_url', image: { mime: 'image/jpeg', bytes: 10, sha256: 'ab' } }] }] },
  responseRaw: JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"candidates":[]}' } }] }), httpStatus: 200, errorCode: null, ...fields,
});
const usage = (fields: Partial<AiUsageRecord> = {}): AiUsageRecord => ({ id: crypto.randomUUID(), startedAt: '2026-11-20T02:00:00.000Z', operation: 'material_verify', model: 'm',
  provider: 'bailian', source: 'live', status: 'succeeded', inputTokens: 1, outputTokens: 1, durationMs: 10, httpStatus: 200, errorCode: null, ...fields });

describe('ai-raw.db: raw model exchanges in the student directory', () => {
  it('keeps the request and body, stores the system prompt once, and restores it on read', () => {
    const one = entry(); const two = entry({ startedAt: new Date(Date.now() + 1000).toISOString() });
    expect(recordAiRaw(one, dir)).toBe(true);
    expect(recordAiRaw(two, dir)).toBe(true);
    const filename = path.join(dir, AI_RAW_FILE);
    expect(fs.statSync(filename).mode & 0o777).toBe(0o600);
    const raw = new DatabaseSync(filename, { readOnly: true });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM ai_prompt').get()).toEqual({ n: 1 });
    expect(String((raw.prepare('SELECT request_json FROM ai_raw LIMIT 1').get() as { request_json: string }).request_json)).not.toContain('只提取图片');
    raw.close();
    const db = openRawReader(dir)!;
    const rows = listAiRaw(db);
    db.close();
    expect(rows.map(row => row.id)).toEqual([one.id, two.id]);
    expect(rows[0]!.request).toEqual(one.request);
    expect(rows[0]!.responseRaw).toBe(one.responseRaw);
    expect(rows[0]!.parseStatus).toBeNull();
  });

  it('reads archived traces without migrating a read-only database', () => {
    const call = entry();
    recordAiRaw(call, dir);
    const writer = new DatabaseSync(path.join(dir, AI_RAW_FILE));
    writer.exec('ALTER TABLE ai_raw DROP COLUMN error_cause');
    writer.close();
    const reader = openRawReader(dir)!;
    try {
      expect(listAiRaw(reader)[0]).toMatchObject({ id: call.id, errorCause: null });
      expect(reader.prepare("SELECT name FROM pragma_table_info('ai_raw') WHERE name='error_cause'").get()).toBeUndefined();
    } finally { reader.close(); }
  });

  it('distinguishes truncated storage and provider errors from rejected model output on replay', () => {
    const long = entry({ responseRaw: JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify('x'.repeat(520_000)) } }] }) });
    const unavailable = entry({ httpStatus: 503, errorCode: 'provider_error', responseRaw: '<html>Unavailable</html>' });
    const malformed = entry({ responseRaw: '{}', errorCode: 'invalid_json' });
    for (const call of [long, unavailable, malformed]) recordAiRaw(call, dir);
    markAiRawParse(long.id, 'ok', null, null, dir);
    const reader = openRawReader(dir)!;
    try {
      const outcomes = listAiRaw(reader).map(replayRecord);
      expect(outcomes.find(row => row.id === long.id)).toMatchObject({ now: 'no_output', code: 'response_truncated' });
      expect(outcomes.find(row => row.id === unavailable.id)).toMatchObject({ now: 'no_output', code: 'provider_error' });
      expect(outcomes.find(row => row.id === malformed.id)).toMatchObject({ now: 'rejected', code: 'invalid_json' });
      expect(summarizeReplay(outcomes)[0]).toMatchObject({ noOutput: 2, rejected: 1, nowRejected: 0 });
    } finally { reader.close(); }
  });

  it('marks an unparseable body as rejected and records a validator verdict with its site', () => {
    const bad = entry({ errorCode: 'invalid_json', responseRaw: 'not json' });
    const good = entry();
    recordAiRaw(bad, dir); recordAiRaw(good, dir);
    expect(markAiRawParse(good.id, 'rejected', 'invalid_output', 'inventory@provider.ts:140', dir)).toBe(true);
    const db = openRawReader(dir)!;
    const rows = listAiRaw(db);
    db.close();
    expect(rows.find(row => row.id === bad.id)).toMatchObject({ parseStatus: 'rejected', parseCode: 'invalid_json' });
    expect(rows.find(row => row.id === good.id)).toMatchObject({ parseStatus: 'rejected', parseCode: 'invalid_output', parseSite: 'inventory@provider.ts:140' });
  });

  it('is off at retention 0, defaults to 14 days, and purges rows and unused prompts past retention', () => {
    expect(rawRetentionDays(undefined)).toBe(DEFAULT_AI_RAW_RETENTION_DAYS);
    expect(rawRetentionDays('nonsense')).toBe(DEFAULT_AI_RAW_RETENTION_DAYS);
    expect(rawRetentionDays('3')).toBe(3);
    vi.stubEnv('SEL_AI_RAW_RETENTION_DAYS', '0');
    expect(recordAiRaw(entry(), dir)).toBe(false);
    expect(fs.existsSync(path.join(dir, AI_RAW_FILE))).toBe(false);
    vi.stubEnv('SEL_AI_RAW_RETENTION_DAYS', '2');
    const now = Date.parse('2026-11-20T00:00:00.000Z');
    const old = entry({ startedAt: '2026-11-10T00:00:00.000Z', request: { messages: [{ role: 'system', content: 'old prompt' }] } });
    // The first write to a directory purges against its own time; the next purge runs an hour later.
    recordAiRaw(old, dir, Date.parse('2026-11-10T00:00:00.000Z'));
    recordAiRaw(entry({ startedAt: '2026-11-19T23:00:00.000Z' }), dir, now + 2 * 60 * 60 * 1000);
    const db = openRawReader(dir)!;
    const rows = listAiRaw(db);
    const prompts = db.prepare('SELECT COUNT(*) AS n FROM ai_prompt').get();
    db.close();
    expect(rows.map(row => row.startedAt)).toEqual(['2026-11-19T23:00:00.000Z']);
    expect(prompts).toEqual({ n: 1 });
  });

  it('never throws when the directory cannot be written', () => {
    expect(recordAiRaw(entry(), path.join(dir, 'missing', 'deeper'))).toBe(false);
  });
});

describe('ai-usage.db parse outcome columns', () => {
  it('adds the columns to an older table and summarizes checked and rejected answers per operation', () => {
    const filename = path.join(dir, 'ai-usage.db');
    const old = new DatabaseSync(filename);
    old.exec(`CREATE TABLE ai_usage (id TEXT PRIMARY KEY, started_at TEXT NOT NULL, operation TEXT NOT NULL, model TEXT NOT NULL,
      provider TEXT NOT NULL, status TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, duration_ms INTEGER, http_status INTEGER, error_code TEXT)`);
    old.close();
    const reader = new DatabaseSync(filename, { readOnly: true });
    expect(hasParseColumns(reader)).toBe(false);
    expect(usageParseSummary(reader, {})).toEqual([]);
    reader.close();

    const ok = usage(); const rejected = usage(); const unreported = usage(); const broken = usage({ status: 'failed', errorCode: 'invalid_json' });
    for (const row of [ok, rejected, unreported, broken]) recordAiUsage(row, dir);
    expect(recordAiParse(ok.id, 'ok', null, null, dir)).toBe(true);
    expect(recordAiParse(rejected.id, 'rejected', 'invalid_output', 'x@y.ts:1', dir)).toBe(true);
    const db = new DatabaseSync(filename, { readOnly: true });
    expect(usageParseSummary(db, {})).toEqual([{ operation: 'material_verify', checked: 3, rejected: 2, codes: expect.arrayContaining([{ code: 'invalid_output', count: 1 }, { code: 'invalid_json', count: 1 }]) }]);
    db.close();
  });

  it('keeps codes to identifiers and ignores calls without a usage id', () => {
    expect(safeParseCode('invalid_output')).toBe('invalid_output');
    expect(safeParseCode('题干：x+1')).toBe('unknown');
    expect(safeParseCode('Invalid Output')).toBe('unknown');
    expect(recordAiParse(undefined, 'ok', null, null, dir)).toBe(false);
  });
});

describe('calls that got no HTTP answer', () => {
  it('keeps the runtime code, never the message, and adds the column to an older ai-raw.db', () => {
    const socket = Object.assign(new Error('other side closed: https://example.invalid?key=secret'), { code: 'UND_ERR_SOCKET' });
    expect(networkErrorCause(new TypeError('fetch failed', { cause: socket }))).toBe('UND_ERR_SOCKET');
    expect(networkErrorCause(new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND x') }))).toBe('TypeError');
    expect(networkErrorCause(Object.assign(new Error('x'), { code: 'not a code; key=secret' }))).toBeNull();
    const older = new DatabaseSync(path.join(dir, AI_RAW_FILE));
    older.exec(`CREATE TABLE ai_raw (id TEXT PRIMARY KEY, started_at TEXT NOT NULL, operation TEXT NOT NULL, model TEXT NOT NULL,
      prompt_sha256 TEXT, request_json TEXT NOT NULL, request_truncated INTEGER NOT NULL DEFAULT 0, response_raw TEXT, response_truncated INTEGER NOT NULL DEFAULT 0,
      http_status INTEGER, error_code TEXT, parse_status TEXT, parse_code TEXT, parse_site TEXT)`);
    older.close();
    const failed = entry({ responseRaw: null, httpStatus: null, errorCode: 'provider_error', errorCause: 'ECONNRESET' });
    expect(recordAiRaw(failed, dir)).toBe(true);
    const db = openRawReader(dir)!;
    expect(listAiRaw(db, { id: failed.id })[0]).toMatchObject({ errorCode: 'provider_error', errorCause: 'ECONNRESET', responseRaw: null });
    db.close();
  });
});

describe('expiry without a new model call', () => {
  const DAY = 86_400_000;
  const rows = (studentDir: string): number => {
    const db = new DatabaseSync(path.join(studentDir, AI_RAW_FILE), { readOnly: true });
    try { return (db.prepare('SELECT COUNT(*) AS n FROM ai_raw').get() as { n: number }).n; } finally { db.close(); }
  };
  /** One row from today, then one written 20 days ago (its own write does not purge it). */
  const seed = (studentDir: string): void => {
    fs.mkdirSync(studentDir, { recursive: true });
    expect(recordAiRaw(entry(), studentDir)).toBe(true);
    const old = Date.now() - 20 * DAY;
    expect(recordAiRaw(entry({ startedAt: new Date(old).toISOString() }), studentDir, old)).toBe(true);
    expect(rows(studentDir)).toBe(2);
  };

  it('purges an idle student directory, empties it at retention 0, and never creates a missing file', () => {
    const student = path.join(dir, 'idle');
    seed(student);
    expect(purgeAiRawDir(student)).toBe(1);
    expect(rows(student)).toBe(1);
    vi.stubEnv('SEL_AI_RAW_RETENTION_DAYS', '0');
    expect(purgeAiRawDir(student)).toBe(1);
    expect(rows(student)).toBe(0);
    const empty = path.join(dir, 'never-called');
    fs.mkdirSync(empty);
    expect(purgeAiRawDir(empty)).toBe(0);
    expect(fs.existsSync(path.join(empty, AI_RAW_FILE))).toBe(false);
  });

  it('sweeps every student directory on a timer until stopped', async () => {
    const students = path.join(dir, 'students');
    seed(path.join(students, 'a'));
    seed(path.join(students, 'b'));
    fs.writeFileSync(path.join(students, 'not-a-directory'), 'x');
    const stop = startAiRawSweep(students, { firstDelayMs: 0, intervalMs: 60_000 });
    try {
      await vi.waitFor(() => { expect(rows(path.join(students, 'a'))).toBe(1); expect(rows(path.join(students, 'b'))).toBe(1); });
    } finally { stop(); }
  });
});
