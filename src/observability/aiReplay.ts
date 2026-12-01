import { parseErrorCode, rejectionSite } from '../ai/chatClient.js';
import { validateAnswerReading, validateCoaching, validateFollowupSummarize, validateInsight, validateLayout } from '../ai/evidence.js';
import { materialReplayValidator } from '../materials/provider.js';
import type { AiRawRecord, ParseStatus } from './aiRaw.js';

/**
 * Re-runs today's validators on model answers stored in ai-raw.db. No model is called. Use it after changing a
 * validator or a tolerance rule to see which old outputs it now accepts or rejects, and to read why one was
 * rejected (the rejecting frame in our code).
 */
export type ReplayVerdict = ParseStatus | 'no_output' | 'no_validator';
export interface ReplayOutcome {
  id: string;
  startedAt: string;
  stage: string;
  /** The material operation (locate, locate-set, read, verify, answer, grade) when the request names one. */
  op: string | null;
  model: string;
  stored: ParseStatus | null;
  storedCode: string | null;
  now: ReplayVerdict;
  code: string | null;
  site: string | null;
}

/** The JSON the user message carried as its first text part (our payloads), or null. */
export function requestPayload(request: Record<string, unknown>): Record<string, unknown> | null {
  const messages = Array.isArray(request.messages) ? request.messages as Array<{ role?: unknown; content?: unknown }> : [];
  const user = messages.find(message => message?.role === 'user');
  if (!user) return null;
  const text = typeof user.content === 'string' ? user.content
    : Array.isArray(user.content) ? (user.content as Array<{ type?: unknown; text?: unknown }>).find(part => part?.type === 'text' && typeof part.text === 'string')?.text as string | undefined : undefined;
  if (typeof text !== 'string') return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

/** Mirrors ChatClient: only a stopped choice with JSON content is an answer a validator would see. */
export function modelContent(responseRaw: string | null): { ok: true; value: unknown } | { ok: false; code: 'no_output' | 'invalid_json' } {
  if (responseRaw === null) return { ok: false, code: 'no_output' };
  let body: { choices?: Array<{ finish_reason?: string; message?: { content?: unknown } }> };
  try { body = JSON.parse(responseRaw) as typeof body; } catch { return { ok: false, code: 'invalid_json' }; }
  const choice = body?.choices?.[0];
  if (choice?.finish_reason !== 'stop' || typeof choice.message?.content !== 'string') return { ok: false, code: 'invalid_json' };
  try { return { ok: true, value: JSON.parse(choice.message.content) as unknown }; } catch { return { ok: false, code: 'invalid_json' }; }
}

/** Stages whose validator needs only the stored request. Others (mobile_*, diagnose, correct, …) report no_validator. */
export function replayValidator(stage: string, payload: Record<string, unknown> | null): ((value: unknown) => unknown) | null {
  if (stage.startsWith('material_')) return payload ? materialReplayValidator(payload) : null;
  switch (stage) {
    case 'explain': return validateInsight;
    case 'answer_read': return validateAnswerReading;
    case 'layout': return value => validateLayout(Array.isArray(value) ? { questions: value } : value);
    case 'coach': return validateCoaching;
    case 'followup': return payload && Array.isArray(payload.turns) ? validateFollowupSummarize : null;
    default: return null;
  }
}

export function replayRecord(record: AiRawRecord): ReplayOutcome {
  const payload = requestPayload(record.request);
  const base = { id: record.id, startedAt: record.startedAt, stage: record.operation, op: typeof payload?.operation === 'string' ? payload.operation : null,
    model: record.model, stored: record.parseStatus, storedCode: record.parseCode };
  if (record.httpStatus === null || record.httpStatus < 200 || record.httpStatus >= 300)
    return { ...base, now: 'no_output', code: record.errorCode, site: null };
  if (record.responseTruncated)
    return { ...base, now: 'no_output', code: 'response_truncated', site: null };
  const content = modelContent(record.responseRaw);
  if (!content.ok) return { ...base, now: content.code === 'no_output' ? 'no_output' : 'rejected', code: content.code === 'no_output' ? null : content.code, site: null };
  const validate = replayValidator(record.operation, payload);
  if (!validate) return { ...base, now: 'no_validator', code: null, site: null };
  try { validate(content.value); return { ...base, now: 'ok', code: null, site: null }; }
  catch (error) { return { ...base, now: 'rejected', code: parseErrorCode(error), site: rejectionSite(error) }; }
}

export interface ReplayGroup { stage: string; op: string | null; total: number; ok: number; rejected: number; noOutput: number; noValidator: number; nowAccepted: number; nowRejected: number }

/** Per stage/operation; nowAccepted / nowRejected count answers whose recorded verdict differs from today's. */
export function summarizeReplay(outcomes: ReplayOutcome[]): ReplayGroup[] {
  const groups = new Map<string, ReplayGroup>();
  for (const item of outcomes) {
    const key = `${item.stage}\u0000${item.op ?? ''}`;
    const group = groups.get(key) ?? { stage: item.stage, op: item.op, total: 0, ok: 0, rejected: 0, noOutput: 0, noValidator: 0, nowAccepted: 0, nowRejected: 0 };
    group.total++;
    if (item.now === 'ok') group.ok++;
    else if (item.now === 'rejected') group.rejected++;
    else if (item.now === 'no_output') group.noOutput++;
    else group.noValidator++;
    if (item.stored === 'rejected' && item.now === 'ok') group.nowAccepted++;
    if (item.stored === 'ok' && item.now === 'rejected') group.nowRejected++;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => a.stage.localeCompare(b.stage) || (a.op ?? '').localeCompare(b.op ?? ''));
}
