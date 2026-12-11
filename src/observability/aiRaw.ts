import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Raw model exchanges, kept in the student's own directory so a rejected output can be read and replayed
 * instead of reconstructed. Unlike ai-usage.db (metadata only, read by the admin dashboard), this file holds
 * student material: prompts, transcribed questions and handwriting, model answers. Images are never stored,
 * only their size and sha256. Nothing here goes to logs, the admin page or the browser.
 */
export const AI_RAW_FILE = 'ai-raw.db';
export const DEFAULT_AI_RAW_RETENTION_DAYS = 14;
const MAX_RETENTION_DAYS = 90;
/** A request is prompt text plus JSON payload (images are hashes); anything longer is cut and marked. */
const MAX_REQUEST_CHARS = 256_000;
/** An explain answer with a figure is the longest legitimate body (16k tokens); the client caps bodies at 2 MB. */
const MAX_RESPONSE_CHARS = 512_000;
const PURGE_INTERVAL_MS = 60 * 60 * 1000;

export type ParseStatus = 'ok' | 'rejected';

export interface AiRawEntry {
  id: string;
  startedAt: string;
  operation: string;
  model: string;
  /** The request as sent, with images replaced by { mime, bytes, sha256 }. */
  request: Record<string, unknown>;
  responseRaw: string | null;
  httpStatus: number | null;
  errorCode: string | null;
  /** For a call that never got an HTTP answer: the runtime's error code (ECONNRESET, UND_ERR_SOCKET, …), never its message. */
  errorCause?: string | null;
  upstreamRid?: string | null;
}

export interface AiRawRecord {
  id: string;
  startedAt: string;
  operation: string;
  model: string;
  request: Record<string, unknown>;
  requestTruncated: boolean;
  responseRaw: string | null;
  responseTruncated: boolean;
  httpStatus: number | null;
  errorCode: string | null;
  errorCause: string | null;
  upstreamRid: string | null;
  parseStatus: ParseStatus | null;
  parseCode: string | null;
  parseSite: string | null;
}

/** SEL_AI_RAW_RETENTION_DAYS: whole days, 0 turns the store off; missing or unusable means the default. */
export function rawRetentionDays(value = process.env.SEL_AI_RAW_RETENTION_DAYS): number {
  if (value === undefined || value.trim() === '') return DEFAULT_AI_RAW_RETENTION_DAYS;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_RETENTION_DAYS ? parsed : DEFAULT_AI_RAW_RETENTION_DAYS;
}

const lastPurge = new Map<string, number>();

function open(dataDir: string): DatabaseSync {
  const filename = path.join(dataDir, AI_RAW_FILE);
  const db = new DatabaseSync(filename);
  fs.chmodSync(filename, 0o600);
  // secure_delete: a purged row's text is overwritten, not left in free pages of the file.
  db.exec(`PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS ai_prompt (sha256 TEXT PRIMARY KEY, text TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ai_raw (
      id TEXT PRIMARY KEY, started_at TEXT NOT NULL, operation TEXT NOT NULL, model TEXT NOT NULL,
      prompt_sha256 TEXT, request_json TEXT NOT NULL, request_truncated INTEGER NOT NULL DEFAULT 0,
      response_raw TEXT, response_truncated INTEGER NOT NULL DEFAULT 0,
      http_status INTEGER, error_code TEXT, error_cause TEXT, upstream_rid TEXT, parse_status TEXT, parse_code TEXT, parse_site TEXT
    );
    CREATE INDEX IF NOT EXISTS ai_raw_time ON ai_raw(started_at);
  `);
  const columns = db.prepare('PRAGMA table_info(ai_raw)').all() as Array<{ name: string }>;
  if (!columns.some(column => column.name === 'error_cause')) db.exec('ALTER TABLE ai_raw ADD COLUMN error_cause TEXT');
  if (!columns.some(column => column.name === 'upstream_rid')) db.exec('ALTER TABLE ai_raw ADD COLUMN upstream_rid TEXT');
  return db;
}

function sealSidecars(dataDir: string): void {
  const filename = path.join(dataDir, AI_RAW_FILE);
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${filename}${suffix}`;
    if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  }
}

/** The system prompt is the same long text on every call of a stage; keep it once and point at it. */
function splitSystemPrompt(request: Record<string, unknown>): { request: Record<string, unknown>; prompt: { sha256: string; text: string } | null } {
  const messages = request.messages;
  if (!Array.isArray(messages)) return { request, prompt: null };
  const index = messages.findIndex(message => !!message && typeof message === 'object' && (message as { role?: unknown }).role === 'system'
    && typeof (message as { content?: unknown }).content === 'string');
  if (index < 0) return { request, prompt: null };
  const text = (messages[index] as { content: string }).content;
  const sha256 = crypto.createHash('sha256').update(text).digest('hex');
  const copy = messages.slice();
  copy[index] = { role: 'system', content: { promptSha256: sha256, chars: text.length } };
  return { request: { ...request, messages: copy }, prompt: { sha256, text } };
}

/** Each student process owns its directory. A failed write never changes the provider result. */
export function recordAiRaw(entry: AiRawEntry, dataDir = process.env.SEL_STUDENT_DATA_DIR, now = Date.now()): boolean {
  const days = rawRetentionDays();
  if (!dataDir || days === 0) return false;
  let db: DatabaseSync | undefined;
  try {
    db = open(dataDir);
    const { request, prompt } = splitSystemPrompt(entry.request);
    if (prompt) db.prepare('INSERT OR IGNORE INTO ai_prompt (sha256, text) VALUES (?, ?)').run(prompt.sha256, prompt.text);
    let requestJson = JSON.stringify(request);
    const requestTruncated = requestJson.length > MAX_REQUEST_CHARS;
    if (requestTruncated) requestJson = JSON.stringify({ truncated: requestJson.slice(0, MAX_REQUEST_CHARS) });
    const responseTruncated = entry.responseRaw !== null && entry.responseRaw.length > MAX_RESPONSE_CHARS;
    db.prepare(`INSERT OR IGNORE INTO ai_raw
      (id, started_at, operation, model, prompt_sha256, request_json, request_truncated, response_raw, response_truncated, http_status, error_code, error_cause, upstream_rid)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      entry.id, entry.startedAt, entry.operation.slice(0, 100), entry.model.slice(0, 200), prompt?.sha256 ?? null,
      requestJson, requestTruncated ? 1 : 0,
      entry.responseRaw === null ? null : entry.responseRaw.slice(0, MAX_RESPONSE_CHARS), responseTruncated ? 1 : 0,
      entry.httpStatus, entry.errorCode, entry.errorCause ?? null, entry.upstreamRid ?? null,
    );
    // An invalid JSON body is already known to be unusable; the caller's validator never sees it.
    if (entry.errorCode === 'invalid_json') db.prepare("UPDATE ai_raw SET parse_status = 'rejected', parse_code = 'invalid_json' WHERE id = ?").run(entry.id);
    if (now - (lastPurge.get(dataDir) ?? 0) >= PURGE_INTERVAL_MS) {
      lastPurge.set(dataDir, now);
      purgeAiRaw(db, new Date(now - days * 86_400_000).toISOString());
    }
    sealSidecars(dataDir);
    return true;
  } catch {
    try { fs.writeFileSync(path.join(dataDir, 'ai-raw-warning'), new Date(now).toISOString(), { mode: 0o600 }); } catch { /* directory itself unavailable */ }
    return false;
  } finally { db?.close(); }
}

export function purgeAiRaw(db: DatabaseSync, before: string): number {
  const removed = db.prepare('DELETE FROM ai_raw WHERE started_at < ?').run(before).changes;
  db.exec('DELETE FROM ai_prompt WHERE sha256 NOT IN (SELECT prompt_sha256 FROM ai_raw WHERE prompt_sha256 IS NOT NULL)');
  return Number(removed);
}

/**
 * Past-retention rows in one student directory, without waiting for that student's next model call
 * (an idle student has no worker and makes no calls). Retention 0 empties the store. A missing file stays missing.
 */
export function purgeAiRawDir(dataDir: string, now = Date.now()): number {
  if (!fs.existsSync(path.join(dataDir, AI_RAW_FILE))) return 0;
  let db: DatabaseSync | undefined;
  try {
    db = open(dataDir);
    const removed = purgeAiRaw(db, new Date(now - rawRetentionDays() * 86_400_000).toISOString());
    // Leave nothing of the removed rows in the write-ahead log either.
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    lastPurge.set(dataDir, now);
    sealSidecars(dataDir);
    return removed;
  } catch { return 0; } finally { db?.close(); }
}

/**
 * Run by the always-on gateway: every directory under `studentsDir`, after `firstDelayMs` and then every
 * `intervalMs`. Returns a stop function. Timers never keep the process alive; a failing directory is skipped.
 */
export function startAiRawSweep(studentsDir: string, options: { firstDelayMs?: number; intervalMs?: number; now?: () => number } = {}): () => void {
  const sweep = (): void => {
    let dirs: string[];
    try { dirs = fs.readdirSync(studentsDir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => path.join(studentsDir, entry.name)); }
    catch { return; }
    for (const dir of dirs) purgeAiRawDir(dir, (options.now ?? Date.now)());
  };
  const first = setTimeout(sweep, options.firstDelayMs ?? 60_000); first.unref();
  const timer = setInterval(sweep, options.intervalMs ?? PURGE_INTERVAL_MS); timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}

/** Follows recordAiRaw for the same call. Missing rows (store off, write failed) are ignored. */
export function markAiRawParse(id: string, status: ParseStatus, code: string | null, site: string | null, dataDir = process.env.SEL_STUDENT_DATA_DIR): boolean {
  if (!dataDir || rawRetentionDays() === 0 || !fs.existsSync(path.join(dataDir, AI_RAW_FILE))) return false;
  let db: DatabaseSync | undefined;
  try {
    db = open(dataDir);
    db.prepare('UPDATE ai_raw SET parse_status = ?, parse_code = ?, parse_site = ? WHERE id = ?').run(status, code, site, id);
    return true;
  } catch { return false; }
  finally { db?.close(); }
}

export function openRawReader(dataDir: string): DatabaseSync | null {
  const filename = path.join(dataDir, AI_RAW_FILE);
  if (!fs.existsSync(filename)) return null;
  return new DatabaseSync(filename, { readOnly: true, timeout: 5000 });
}

export interface RawQuery { id?: string; operation?: string; since?: string; until?: string; limit?: number }

export function listAiRaw(db: DatabaseSync, query: RawQuery = {}): AiRawRecord[] {
  return Array.from(iterateAiRaw(db, { ...query, limit: query.limit ?? 100_000 }));
}

/** Iterate one exchange at a time; raw bodies can reach half a megabyte each. */
export function* iterateAiRaw(db: DatabaseSync, query: RawQuery = {}): Generator<AiRawRecord> {
  const clauses = ['1 = 1']; const params: (string | number)[] = [];
  if (query.id) { clauses.push('r.id = ?'); params.push(query.id); }
  if (query.operation) { clauses.push('r.operation = ?'); params.push(query.operation); }
  if (query.since) { clauses.push('r.started_at >= ?'); params.push(query.since); }
  if (query.until) { clauses.push('r.started_at < ?'); params.push(query.until); }
  params.push(query.limit ?? -1);
  // Archived databases can predate optional columns such as error_cause.
  const rows = db.prepare(`SELECT r.*, p.text AS prompt
    FROM ai_raw r LEFT JOIN ai_prompt p ON p.sha256 = r.prompt_sha256
    WHERE ${clauses.join(' AND ')} ORDER BY r.started_at, r.id LIMIT ?`).iterate(...params);
  for (const row of rows) {
    let request: Record<string, unknown>;
    try { request = JSON.parse(String(row.request_json)) as Record<string, unknown>; } catch { request = {}; }
    if (typeof row.prompt === 'string' && Array.isArray(request.messages)) {
      request = { ...request, messages: request.messages.map(message => message && typeof message === 'object' && (message as { role?: unknown }).role === 'system'
        ? { role: 'system', content: row.prompt } : message) };
    }
    yield {
      id: String(row.id), startedAt: String(row.started_at), operation: String(row.operation), model: String(row.model),
      request, requestTruncated: row.request_truncated === 1,
      responseRaw: typeof row.response_raw === 'string' ? row.response_raw : null, responseTruncated: row.response_truncated === 1,
      httpStatus: typeof row.http_status === 'number' ? row.http_status : null, errorCode: typeof row.error_code === 'string' ? row.error_code : null,
      errorCause: typeof row.error_cause === 'string' ? row.error_cause : null,
      upstreamRid: typeof row.upstream_rid === 'string' ? row.upstream_rid : null,
      parseStatus: row.parse_status === 'ok' || row.parse_status === 'rejected' ? row.parse_status : null,
      parseCode: typeof row.parse_code === 'string' ? row.parse_code : null, parseSite: typeof row.parse_site === 'string' ? row.parse_site : null,
    };
  }
}

export function readAiRawById(dataDir: string, id: string): AiRawRecord | null {
  const db = openRawReader(dataDir);
  if (!db) return null;
  try {
    for (const item of iterateAiRaw(db, { id, limit: 1 })) return item;
    return null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}
