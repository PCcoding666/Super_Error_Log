import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StudentRecord, StudentRegistry } from '../studentHost/registry.js';
import {
  AI_TRACE_FILE, findTrace, listTraces, relatedEntityTraces, writeRateLimitReset,
  type TraceKind, type TraceOutcome, type TraceRecord,
} from '../observability/aiTrace.js';
import { readAiRawById, type AiRawRecord } from '../observability/aiRaw.js';
import { isTracePayloadEnabled } from '../observability/debugMode.js';
import { regularPath } from './legacyUsage.js';
import { accountLabel, FilterError } from './report.js';

export const TRACE_PAGE_SIZE = 50;
const OUTCOMES = new Set<string>(['succeeded', 'model_failed', 'rule_failed', 'degraded', 'blocked']);
const KINDS = new Set<string>(['material_extract', 'material_answer', 'material_grade', 'insight', 'explainer', 'correction', 'answer_read', 'ai_call']);

export interface AdminTraceFilters {
  q: string;
  outcome: string;
  kind: string;
  studentId: string;
  page: number;
}

export interface AdminTraceRow extends TraceRecord {
  studentId: string;
  accountLabel: string;
}

export interface AdminTraceListResult {
  filters: AdminTraceFilters;
  accountOptions: Array<{ studentId: string; label: string }>;
  rows: AdminTraceRow[];
  total: number;
  pages: number;
}

export interface AdminTraceDetailResult {
  trace: AdminTraceRow;
  related: AdminTraceRow[];
  payloadEnabled: boolean;
  raws: AiRawRecord[];
  resetDone: boolean;
}

export function parseTraceFilters(query: Record<string, unknown>): AdminTraceFilters {
  const text = (key: string): string => {
    const value = query[key];
    if (value === undefined) return '';
    if (typeof value !== 'string' || value.length > 200) throw new FilterError('筛选条件不正确。');
    return value.trim();
  };
  const q = text('q');
  const outcome = text('outcome');
  if (outcome && !OUTCOMES.has(outcome)) throw new FilterError('状态筛选不正确。');
  const kind = text('kind');
  if (kind && !KINDS.has(kind)) throw new FilterError('类型筛选不正确。');
  const studentId = text('studentId');
  if (studentId && !/^[a-f0-9-]{36}$/i.test(studentId)) throw new FilterError('账号筛选不正确。');
  const page = text('page') || '1';
  if (!/^[1-9]\d{0,5}$/.test(page)) throw new FilterError('页码不正确。');
  return { q, outcome, kind, studentId, page: Number(page) };
}

function readNickname(dataDir: string): string | null {
  const filename = path.join(dataDir, 'app.db');
  if (!fs.existsSync(filename) || !regularPath(filename, 'file')) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(filename, { readOnly: true, timeout: 3000 });
    return (db.prepare('SELECT nickname FROM student_profile LIMIT 1').get() as { nickname?: string } | undefined)?.nickname?.slice(0, 100) || null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function studentDisplayLabel(student: StudentRecord, dataDir: string): string {
  return accountLabel(student, readNickname(dataDir));
}

function safeTraceDir(registry: StudentRegistry, studentId: string): string | null {
  const dir = registry.studentDir(studentId);
  if (!regularPath(dir, 'directory')) return null;
  const dbFile = path.join(dir, AI_TRACE_FILE);
  if (!fs.existsSync(dbFile) || !regularPath(dbFile, 'file')) return null;
  return dir;
}

export function readAdminTraces(registry: StudentRegistry, filters: AdminTraceFilters): AdminTraceListResult {
  const students = registry.listStudents();
  const accountOptions: Array<{ studentId: string; label: string }> = [];
  const allRows: AdminTraceRow[] = [];
  for (const student of students) {
    const dir = registry.studentDir(student.studentId);
    const label = regularPath(dir, 'directory') ? studentDisplayLabel(student, dir) : accountLabel(student, null);
    accountOptions.push({ studentId: student.studentId, label });
    if (filters.studentId && filters.studentId !== student.studentId) continue;
    const traceDir = safeTraceDir(registry, student.studentId);
    if (!traceDir) continue;
    const rows = listTraces(traceDir, {
      ...(filters.q ? { q: filters.q } : {}),
      ...(filters.outcome ? { outcome: filters.outcome } : {}),
      ...(filters.kind ? { kind: filters.kind } : {}),
      limit: 500,
    });
    for (const row of rows) allRows.push({ ...row, studentId: student.studentId, accountLabel: label });
  }
  allRows.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
  const total = allRows.length;
  const pages = Math.max(1, Math.ceil(total / TRACE_PAGE_SIZE));
  const page = Math.min(filters.page, pages);
  const start = (page - 1) * TRACE_PAGE_SIZE;
  return {
    filters: { ...filters, page },
    accountOptions,
    rows: allRows.slice(start, start + TRACE_PAGE_SIZE),
    total,
    pages,
  };
}

export function readAdminTraceDetail(registry: StudentRegistry, queryId: string, resetDone = false): AdminTraceDetailResult | null {
  const cleanId = queryId.trim();
  if (!cleanId) return null;
  for (const student of registry.listStudents()) {
    const traceDir = safeTraceDir(registry, student.studentId);
    if (!traceDir) continue;
    const found = findTrace(traceDir, cleanId);
    if (!found) continue;
    const label = studentDisplayLabel(student, traceDir);
    const trace: AdminTraceRow = { ...found, studentId: student.studentId, accountLabel: label };
    const related = found.entityType && found.entityId
      ? relatedEntityTraces(traceDir, found.entityType, found.entityId, found.id, 10)
          .map(row => ({ ...row, studentId: student.studentId, accountLabel: label }))
      : [];
    const payloadEnabled = isTracePayloadEnabled();
    const raws: AiRawRecord[] = [];
    if (payloadEnabled) {
      const usageIds = [...new Set([found.usageId, ...found.steps.map(step => step.usageId)].filter((id): id is string => typeof id === 'string' && id.length > 0))];
      for (const usageId of usageIds) {
        const raw = readAiRawById(traceDir, usageId);
        if (raw) raws.push(raw);
      }
    }
    return { trace, related, payloadEnabled, raws, resetDone };
  }
  return null;
}

export function resetAdminEntityRateLimit(registry: StudentRegistry, traceId: string): boolean {
  const cleanId = traceId.trim();
  if (!cleanId) return false;
  for (const student of registry.listStudents()) {
    const traceDir = safeTraceDir(registry, student.studentId);
    if (!traceDir) continue;
    const found = findTrace(traceDir, cleanId);
    if (!found) continue;
    if (found.entityType !== 'item' || !found.entityId) return false;
    return writeRateLimitReset(['insight', 'explainer', 'correction'], found.entityId, traceDir);
  }
  return false;
}

export type { TraceKind, TraceOutcome };
