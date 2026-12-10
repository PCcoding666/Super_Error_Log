/**
 * 全链路追踪索引（每学生独立 ai-trace.db，权限 0600，自动滚动清理）+ journald 纯元数据事件 sel_ai_trace。
 * 只存编号、阶段、耗时、状态码、规则码、关联 ID；模型请求与原始输出留在 ai-raw.db，按 usageId 关联。
 * 绝不向公共日志写入学生题目、照片、手写或个人身份信息。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { traceRetentionDays } from './debugMode.js';
import { logEvent, requestIdOf } from './log.js';

export const AI_TRACE_FILE = 'ai-trace.db';
export const MAX_TRACES_PER_STUDENT = 500;
const PURGE_INTERVAL_MS = 60 * 60 * 1000;
const TRACE_ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const TRACE_ID_RE = /^tr_[a-z0-9]{8,16}$/;

export type TraceOutcome = 'succeeded' | 'model_failed' | 'rule_failed' | 'degraded' | 'blocked';
export type TraceKind =
  | 'material_extract'
  | 'material_answer'
  | 'material_grade'
  | 'insight'
  | 'explainer'
  | 'correction'
  | 'answer_read'
  | 'ai_call';

export interface TraceStep {
  stage: string;
  stageKey?: string | null;
  usageId?: string | null;
  upstreamRid?: string | null;
  model?: string | null;
  provider?: string | null;
  durationMs?: number | null;
  httpStatus?: number | null;
  outcome: TraceOutcome;
  errorCode?: string | null;
  ruleCode?: string | null;
  ruleDetail?: string | null;
  parseSite?: string | null;
}

export interface TraceEntry {
  id?: string;
  startedAt: string;
  finishedAt?: string;
  durationMs: number;
  kind: TraceKind;
  outcome: TraceOutcome;
  rid?: string | null;
  jobId?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  stage?: string | null;
  model?: string | null;
  provider?: string | null;
  usageId?: string | null;
  upstreamRid?: string | null;
  errorCode?: string | null;
  ruleCode?: string | null;
  ruleDetail?: string | null;
  httpStatus?: number | null;
  steps?: TraceStep[];
}

export interface TraceRecord {
  id: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  kind: TraceKind;
  outcome: TraceOutcome;
  rid: string | null;
  jobId: string | null;
  entityType: string | null;
  entityId: string | null;
  stage: string | null;
  model: string | null;
  provider: string | null;
  usageId: string | null;
  upstreamRid: string | null;
  errorCode: string | null;
  ruleCode: string | null;
  ruleDetail: string | null;
  httpStatus: number | null;
  steps: TraceStep[];
}

export interface DebugTraceBadge {
  traceId: string;
  outcome: TraceOutcome;
  ruleCode?: string | null;
  ruleDetail?: string | null;
  errorCode?: string | null;
  lastFailureRule?: string | null;
}

export interface TraceQuery {
  q?: string;
  outcome?: string;
  kind?: string;
  limit?: number;
  offset?: number;
}

export function newTraceId(): string {
  const bytes = crypto.randomBytes(8);
  let suffix = '';
  for (let i = 0; i < 8; i += 1) suffix += TRACE_ID_ALPHABET[bytes[i]! % TRACE_ID_ALPHABET.length];
  return `tr_${suffix}`;
}

export function traceIdOf(value: unknown): string | null {
  return typeof value === 'string' && TRACE_ID_RE.test(value) ? value : null;
}

export function safeUpstreamRid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return null;
  return /^[A-Za-z0-9._:/-]+$/.test(trimmed) ? trimmed : null;
}

function safeRuleCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120) return null;
  return /^[A-Za-z0-9_.:-]+$/.test(trimmed) ? trimmed : null;
}

function safeDetail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  if (!trimmed) return null;
  return trimmed.length > 240 ? `${trimmed.slice(0, 240)}…` : trimmed;
}

function open(dataDir: string): DatabaseSync {
  const filename = path.join(dataDir, AI_TRACE_FILE);
  const db = new DatabaseSync(filename);
  fs.chmodSync(filename, 0o600);
  db.exec(`PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS ai_trace (
      id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      kind TEXT NOT NULL,
      outcome TEXT NOT NULL,
      rid TEXT,
      job_id TEXT,
      entity_type TEXT,
      entity_id TEXT,
      stage TEXT,
      model TEXT,
      provider TEXT,
      usage_id TEXT,
      upstream_rid TEXT,
      error_code TEXT,
      rule_code TEXT,
      rule_detail TEXT,
      http_status INTEGER,
      steps_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ai_trace_time ON ai_trace(started_at DESC);
    CREATE INDEX IF NOT EXISTS ai_trace_outcome ON ai_trace(outcome, started_at DESC);
    CREATE INDEX IF NOT EXISTS ai_trace_entity ON ai_trace(entity_type, entity_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS ai_trace_usage ON ai_trace(usage_id);
    CREATE INDEX IF NOT EXISTS ai_trace_rid ON ai_trace(rid);
    CREATE INDEX IF NOT EXISTS ai_trace_job ON ai_trace(job_id);
    CREATE INDEX IF NOT EXISTS ai_trace_upstream ON ai_trace(upstream_rid);
    CREATE TABLE IF NOT EXISTS rate_limit_reset (
      scope TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      reset_at TEXT NOT NULL,
      PRIMARY KEY(scope, entity_id)
    );
  `);
  return db;
}

function sealSidecars(dataDir: string): void {
  const filename = path.join(dataDir, AI_TRACE_FILE);
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${filename}${suffix}`;
    if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  }
}

const lastPurge = new Map<string, number>();

export function purgeAiTraces(db: DatabaseSync, beforeIso: string, maxRows = MAX_TRACES_PER_STUDENT): number {
  const byAge = Number(db.prepare('DELETE FROM ai_trace WHERE started_at < ?').run(beforeIso).changes);
  const byCap = Number(db.prepare(`DELETE FROM ai_trace WHERE id NOT IN (
    SELECT id FROM ai_trace ORDER BY started_at DESC, rowid DESC LIMIT ?
  )`).run(maxRows).changes);
  return byAge + byCap;
}

export function purgeAiTraceDir(dataDir: string, now = Date.now()): number {
  if (!fs.existsSync(path.join(dataDir, AI_TRACE_FILE))) return 0;
  let db: DatabaseSync | undefined;
  try {
    db = open(dataDir);
    const days = traceRetentionDays();
    const removed = days === 0
      ? Number(db.prepare('DELETE FROM ai_trace').run().changes)
      : purgeAiTraces(db, new Date(now - days * 86_400_000).toISOString());
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    lastPurge.set(dataDir, now);
    sealSidecars(dataDir);
    return removed;
  } catch {
    return 0;
  } finally {
    db?.close();
  }
}

function studentPrefix(dataDir?: string): string | undefined {
  const raw = process.env.SEL_STUDENT_ID?.trim() || (dataDir ? path.basename(dataDir) : '');
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8);
  return clean || undefined;
}

function defaultTraceDataDir(): string | undefined {
  return process.env.SEL_STUDENT_DATA_DIR || process.env.SEL_DATA_DIR || undefined;
}

/** 写入一条 trace，并同步向 stderr/journald 输出纯元数据事件 sel_ai_trace。永不抛异常影响业务。 */
export function recordAiTrace(
  entry: TraceEntry,
  dataDir = defaultTraceDataDir(),
  nowMs = Date.now(),
): string {
  const id = traceIdOf(entry.id) ?? newTraceId();
  const finishedAt = entry.finishedAt ?? new Date(nowMs).toISOString();
  const durationMs = Number.isFinite(entry.durationMs) && entry.durationMs >= 0 ? Math.round(entry.durationMs) : 0;
  const rid = requestIdOf(entry.rid) ?? currentRequestRid();
  const steps = (entry.steps ?? []).slice(0, 80);
  const ruleCode = safeRuleCode(entry.ruleCode);
  const ruleDetail = safeDetail(entry.ruleDetail);
  const errorCode = safeRuleCode(entry.errorCode);
  const upstreamRid = safeUpstreamRid(entry.upstreamRid);
  const level = entry.outcome === 'succeeded' ? 'info' : entry.outcome === 'degraded' || entry.outcome === 'blocked' ? 'warn' : 'error';

  logEvent('sel_ai_trace', level, {
    traceId: id,
    student: studentPrefix(dataDir),
    kind: entry.kind,
    stage: entry.stage ?? undefined,
    model: entry.model ?? undefined,
    provider: entry.provider ?? undefined,
    outcome: entry.outcome,
    errorCode: errorCode ?? undefined,
    ruleCode: ruleCode ?? undefined,
    ms: durationMs,
    usageId: entry.usageId ?? undefined,
    upstreamRid: upstreamRid ?? undefined,
    rid: rid ?? undefined,
  });

  const days = traceRetentionDays();
  if (!dataDir || days === 0) return id;
  let db: DatabaseSync | undefined;
  try {
    db = open(dataDir);
    db.prepare(`INSERT OR REPLACE INTO ai_trace
      (id, started_at, finished_at, duration_ms, kind, outcome, rid, job_id, entity_type, entity_id,
       stage, model, provider, usage_id, upstream_rid, error_code, rule_code, rule_detail, http_status, steps_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id,
      entry.startedAt,
      finishedAt,
      durationMs,
      entry.kind,
      entry.outcome,
      rid,
      entry.jobId ?? null,
      entry.entityType ?? null,
      entry.entityId ?? null,
      entry.stage ?? null,
      entry.model ?? null,
      entry.provider ?? null,
      entry.usageId ?? null,
      upstreamRid,
      errorCode,
      ruleCode,
      ruleDetail,
      entry.httpStatus ?? null,
      JSON.stringify(steps),
    );
    if (nowMs - (lastPurge.get(dataDir) ?? 0) >= PURGE_INTERVAL_MS) {
      lastPurge.set(dataDir, nowMs);
      purgeAiTraces(db, new Date(nowMs - days * 86_400_000).toISOString());
    }
    sealSidecars(dataDir);
  } catch {
    try { fs.writeFileSync(path.join(dataDir, 'ai-trace-warning'), new Date(nowMs).toISOString(), { mode: 0o600 }); } catch { /* directory unavailable */ }
  } finally {
    db?.close();
  }
  return id;
}

export function openTraceReader(dataDir: string): DatabaseSync | null {
  const filename = path.join(dataDir, AI_TRACE_FILE);
  if (!fs.existsSync(filename)) return null;
  try {
    return new DatabaseSync(filename, { readOnly: true, timeout: 5000 });
  } catch {
    return null;
  }
}

function rowToRecord(row: Record<string, unknown>): TraceRecord {
  let steps: TraceStep[] = [];
  if (typeof row.steps_json === 'string') {
    try {
      const parsed = JSON.parse(row.steps_json) as unknown;
      if (Array.isArray(parsed)) steps = parsed as TraceStep[];
    } catch { steps = []; }
  }
  return {
    id: String(row.id),
    startedAt: String(row.started_at),
    finishedAt: String(row.finished_at),
    durationMs: Number(row.duration_ms ?? 0),
    kind: String(row.kind) as TraceKind,
    outcome: String(row.outcome) as TraceOutcome,
    rid: typeof row.rid === 'string' ? row.rid : null,
    jobId: typeof row.job_id === 'string' ? row.job_id : null,
    entityType: typeof row.entity_type === 'string' ? row.entity_type : null,
    entityId: typeof row.entity_id === 'string' ? row.entity_id : null,
    stage: typeof row.stage === 'string' ? row.stage : null,
    model: typeof row.model === 'string' ? row.model : null,
    provider: typeof row.provider === 'string' ? row.provider : null,
    usageId: typeof row.usage_id === 'string' ? row.usage_id : null,
    upstreamRid: typeof row.upstream_rid === 'string' ? row.upstream_rid : null,
    errorCode: typeof row.error_code === 'string' ? row.error_code : null,
    ruleCode: typeof row.rule_code === 'string' ? row.rule_code : null,
    ruleDetail: typeof row.rule_detail === 'string' ? row.rule_detail : null,
    httpStatus: typeof row.http_status === 'number' ? row.http_status : null,
    steps,
  };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export function listTraces(dataDir: string, query: TraceQuery = {}): TraceRecord[] {
  const db = openTraceReader(dataDir);
  if (!db) return [];
  try {
    const clauses = ['1 = 1'];
    const params: Array<string | number> = [];
    if (query.outcome) { clauses.push('outcome = ?'); params.push(query.outcome); }
    if (query.kind) { clauses.push('kind = ?'); params.push(query.kind); }
    const q = query.q?.trim();
    if (q) {
      clauses.push(`(id = ? OR rid = ? OR job_id = ? OR entity_id = ? OR usage_id = ? OR upstream_rid = ? OR steps_json LIKE ? ESCAPE '\\')`);
      params.push(q, q, q, q, q, q, `%${escapeLike(q)}%`);
    }
    const limit = Math.max(1, Math.min(2000, query.limit ?? 200));
    const offset = Math.max(0, query.offset ?? 0);
    const rows = db.prepare(`SELECT * FROM ai_trace WHERE ${clauses.join(' AND ')} ORDER BY started_at DESC, rowid DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<Record<string, unknown>>;
    return rows.map(rowToRecord);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

export function findTrace(dataDir: string, query: string): TraceRecord | null {
  const q = query.trim();
  if (!q) return null;
  const db = openTraceReader(dataDir);
  if (!db) return null;
  try {
    const direct = db.prepare(`SELECT * FROM ai_trace
      WHERE id = ? OR rid = ? OR job_id = ? OR usage_id = ? OR upstream_rid = ?
      ORDER BY started_at DESC, rowid DESC LIMIT 1`).get(q, q, q, q, q) as Record<string, unknown> | undefined;
    if (direct) return rowToRecord(direct);
    const safeLike = `%${escapeLike(q)}%`;
    const inSteps = db.prepare(`SELECT * FROM ai_trace WHERE steps_json LIKE ? ESCAPE '\\' ORDER BY started_at DESC, rowid DESC LIMIT 20`).all(safeLike) as Array<Record<string, unknown>>;
    for (const row of inSteps) {
      const record = rowToRecord(row);
      if (record.steps.some(step => step.usageId === q || step.upstreamRid === q)) return record;
    }
    return null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export function relatedEntityTraces(dataDir: string, entityType: string, entityId: string, excludeId?: string, limit = 10): TraceRecord[] {
  const db = openTraceReader(dataDir);
  if (!db) return [];
  try {
    const rows = (excludeId
      ? db.prepare(`SELECT * FROM ai_trace WHERE entity_type = ? AND entity_id = ? AND id != ? ORDER BY started_at DESC, rowid DESC LIMIT ?`).all(entityType, entityId, excludeId, limit)
      : db.prepare(`SELECT * FROM ai_trace WHERE entity_type = ? AND entity_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`).all(entityType, entityId, limit)
    ) as Array<Record<string, unknown>>;
    return rows.map(rowToRecord);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

export function latestTraceForEntity(
  dataDir: string | undefined,
  entityType: string,
  entityId: string,
  kinds?: TraceKind[],
): DebugTraceBadge | null {
  if (!dataDir) return null;
  const db = openTraceReader(dataDir);
  if (!db) return null;
  try {
    const kindClause = kinds?.length ? ` AND kind IN (${kinds.map(() => '?').join(',')})` : '';
    const params = kinds?.length ? [entityType, entityId, ...kinds] : [entityType, entityId];
    const latest = db.prepare(`SELECT id, outcome, rule_code, rule_detail, error_code
      FROM ai_trace WHERE entity_type = ? AND entity_id = ?${kindClause}
      ORDER BY started_at DESC, rowid DESC LIMIT 1`).get(...params) as
      { id: string; outcome: TraceOutcome; rule_code: string | null; rule_detail: string | null; error_code: string | null } | undefined;
    if (!latest) return null;
    let lastFailureRule: string | null = null;
    if (latest.outcome === 'blocked') {
      const prev = db.prepare(`SELECT rule_code, error_code
        FROM ai_trace WHERE entity_type = ? AND entity_id = ?${kindClause} AND outcome IN ('model_failed', 'rule_failed')
        ORDER BY started_at DESC, rowid DESC LIMIT 1`).get(...params) as { rule_code: string | null; error_code: string | null } | undefined;
      lastFailureRule = prev?.rule_code ?? prev?.error_code ?? null;
    }
    return {
      traceId: latest.id,
      outcome: latest.outcome,
      ...(latest.rule_code ? { ruleCode: latest.rule_code } : {}),
      ...(latest.rule_detail ? { ruleDetail: latest.rule_detail } : {}),
      ...(latest.error_code ? { errorCode: latest.error_code } : {}),
      ...(lastFailureRule ? { lastFailureRule } : {}),
    };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export function writeRateLimitReset(
  scopes: string[],
  entityId: string,
  dataDir = defaultTraceDataDir(),
  at = new Date().toISOString(),
): boolean {
  if (!dataDir || !scopes.length) return false;
  let db: DatabaseSync | undefined;
  try {
    db = open(dataDir);
    const stmt = db.prepare('INSERT OR REPLACE INTO rate_limit_reset (scope, entity_id, reset_at) VALUES (?, ?, ?)');
    for (const scope of scopes) stmt.run(scope, entityId, at);
    sealSidecars(dataDir);
    return true;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

export function readRateLimitReset(
  scope: string,
  entityId: string,
  dataDir = defaultTraceDataDir(),
): string | null {
  if (!dataDir) return null;
  const db = openTraceReader(dataDir);
  if (!db) return null;
  try {
    const row = db.prepare('SELECT reset_at FROM rate_limit_reset WHERE scope = ? AND entity_id = ?').get(scope, entityId) as { reset_at: string } | undefined;
    return row?.reset_at ?? null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

// ---------- AsyncLocalStorage 上下文串联 ----------

const requestRidStorage = new AsyncLocalStorage<string>();

export function runWithRequestRid<T>(rid: string | null | undefined, fn: () => T): T {
  const clean = requestIdOf(rid);
  return clean ? requestRidStorage.run(clean, fn) : fn();
}

export function currentRequestRid(): string | null {
  return requestRidStorage.getStore() ?? null;
}

interface TraceContext {
  id: string;
  startedAtMs: number;
  startedAt: string;
  kind: TraceKind;
  rid: string | null;
  jobId: string | null;
  entityType: string | null;
  entityId: string | null;
  outcome: TraceOutcome | null;
  stage: string | null;
  model: string | null;
  provider: string | null;
  usageId: string | null;
  upstreamRid: string | null;
  errorCode: string | null;
  ruleCode: string | null;
  ruleDetail: string | null;
  httpStatus: number | null;
  steps: TraceStep[];
  skipped: boolean;
  dataDir?: string;
}

const traceStorage = new AsyncLocalStorage<TraceContext>();

export interface TraceMeta {
  id?: string;
  kind: TraceKind;
  rid?: string | null;
  jobId?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  dataDir?: string;
}

export function currentTraceId(): string | null {
  return traceStorage.getStore()?.id ?? null;
}

export function skipCurrentTrace(): void {
  const ctx = traceStorage.getStore();
  if (ctx) ctx.skipped = true;
}

export function setTraceOutcome(patch: {
  outcome?: TraceOutcome;
  errorCode?: string | null;
  ruleCode?: string | null;
  ruleDetail?: string | null;
  stage?: string | null;
  model?: string | null;
  provider?: string | null;
  jobId?: string | null;
  entityType?: string | null;
  entityId?: string | null;
}): void {
  const ctx = traceStorage.getStore();
  if (!ctx) return;
  if (patch.outcome !== undefined) ctx.outcome = patch.outcome;
  if (patch.errorCode !== undefined) ctx.errorCode = patch.errorCode;
  if (patch.ruleCode !== undefined) ctx.ruleCode = patch.ruleCode;
  if (patch.ruleDetail !== undefined) ctx.ruleDetail = patch.ruleDetail;
  if (patch.stage !== undefined) ctx.stage = patch.stage;
  if (patch.model !== undefined) ctx.model = patch.model;
  if (patch.provider !== undefined) ctx.provider = patch.provider;
  if (patch.jobId !== undefined) ctx.jobId = patch.jobId;
  if (patch.entityType !== undefined) ctx.entityType = patch.entityType;
  if (patch.entityId !== undefined) ctx.entityId = patch.entityId;
}

export function addTraceStep(step: TraceStep): void {
  const ctx = traceStorage.getStore();
  if (!ctx) return;
  ctx.steps.push(step);
  ctx.stage = step.stage;
  if (step.model) ctx.model = step.model;
  if (step.provider) ctx.provider = step.provider;
  if (step.usageId) ctx.usageId = step.usageId;
  if (step.upstreamRid) ctx.upstreamRid = step.upstreamRid;
  if (step.httpStatus !== undefined) ctx.httpStatus = step.httpStatus;
}

export function markTraceStepParse(
  usageId: string | undefined,
  status: 'ok' | 'rejected',
  code: string | null = null,
  site: string | null = null,
  ruleCode?: string | null,
): void {
  const ctx = traceStorage.getStore();
  if (!ctx || !usageId) return;
  const step = [...ctx.steps].reverse().find(item => item.usageId === usageId);
  if (!step) return;
  if (status === 'rejected') {
    step.outcome = 'rule_failed';
    step.errorCode = code ?? 'invalid_output';
    step.ruleCode = ruleCode ?? code ?? 'invalid_output';
    if (site) step.parseSite = site;
    if (!ctx.ruleCode) ctx.ruleCode = step.ruleCode;
    if (!ctx.errorCode) ctx.errorCode = step.errorCode;
  } else if (step.outcome !== 'model_failed') {
    step.outcome = 'succeeded';
  }
}

function fallbackBlockedPatch(error: unknown): { outcome: 'blocked'; errorCode: string; ruleCode: string; ruleDetail: string } | null {
  if (!(error instanceof Error) || error.name !== 'BackgroundFallbackBlockedError') return null;
  const reason = (error as { reason?: unknown }).reason;
  return {
    outcome: 'blocked',
    errorCode: 'rate_limited',
    ruleCode: 'fallback.daily_budget_exceeded',
    ruleDetail: typeof reason === 'string' ? reason : error.message,
  };
}

export function setTraceErrorOutcome(caught: unknown, fallback: {
  outcome: TraceOutcome;
  errorCode?: string | null;
  ruleCode?: string | null;
  ruleDetail?: string | null;
}): void {
  const ctx = traceStorage.getStore();
  if (!ctx) return;
  if (ctx.outcome === 'blocked') return;
  const blocked = fallbackBlockedPatch(caught);
  if (blocked) {
    setTraceOutcome(blocked);
    return;
  }
  setTraceOutcome(fallback);
}

function classifyErrorForTrace(error: unknown): { outcome: TraceOutcome; errorCode: string; ruleCode: string | null; ruleDetail: string | null } {
  const blocked = fallbackBlockedPatch(error);
  if (blocked) return blocked;
  const candidate = error as { code?: unknown; kind?: unknown; ruleCode?: unknown; message?: unknown } | null;
  const code = typeof candidate?.code === 'string'
    ? candidate.code
    : typeof candidate?.kind === 'string'
      ? candidate.kind
      : 'internal';
  const ruleCode = typeof candidate?.ruleCode === 'string' ? candidate.ruleCode : null;
  const isRule = code === 'invalid_output' || code === 'invalid_json' || Boolean(ruleCode);
  return {
    outcome: isRule ? 'rule_failed' : 'model_failed',
    errorCode: code,
    ruleCode: ruleCode ?? (isRule ? code : null),
    ruleDetail: typeof candidate?.message === 'string' ? candidate.message : null,
  };
}

export async function runWithTrace<T>(meta: TraceMeta, fn: () => Promise<T>): Promise<T> {
  const startedAtMs = Date.now();
  const ctx: TraceContext = {
    id: traceIdOf(meta.id) ?? newTraceId(),
    startedAtMs,
    startedAt: new Date(startedAtMs).toISOString(),
    kind: meta.kind,
    rid: requestIdOf(meta.rid) ?? currentRequestRid(),
    jobId: meta.jobId ?? null,
    entityType: meta.entityType ?? null,
    entityId: meta.entityId ?? null,
    outcome: null,
    stage: null,
    model: null,
    provider: null,
    usageId: null,
    upstreamRid: null,
    errorCode: null,
    ruleCode: null,
    ruleDetail: null,
    httpStatus: null,
    steps: [],
    skipped: false,
    dataDir: meta.dataDir,
  };
  return traceStorage.run(ctx, async () => {
    try {
      const result = await fn();
      if (!ctx.outcome) ctx.outcome = 'succeeded';
      return result;
    } catch (error) {
      if (!ctx.outcome) {
        const classified = classifyErrorForTrace(error);
        ctx.outcome = classified.outcome;
        ctx.errorCode ??= classified.errorCode;
        ctx.ruleCode ??= classified.ruleCode;
        ctx.ruleDetail ??= classified.ruleDetail;
      }
      throw error;
    } finally {
      if (!ctx.skipped) {
        recordAiTrace({
          id: ctx.id,
          startedAt: ctx.startedAt,
          durationMs: Date.now() - ctx.startedAtMs,
          kind: ctx.kind,
          outcome: ctx.outcome ?? 'model_failed',
          rid: ctx.rid,
          jobId: ctx.jobId,
          entityType: ctx.entityType,
          entityId: ctx.entityId,
          stage: ctx.stage,
          model: ctx.model,
          provider: ctx.provider,
          usageId: ctx.usageId,
          upstreamRid: ctx.upstreamRid,
          errorCode: ctx.errorCode,
          ruleCode: ctx.ruleCode,
          ruleDetail: ctx.ruleDetail,
          httpStatus: ctx.httpStatus,
          steps: ctx.steps,
        }, ctx.dataDir ?? defaultTraceDataDir());
      }
    }
  });
}
