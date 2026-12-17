import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatClient, checkStageResult } from '../../src/ai/chatClient.js';
import { BackgroundFallbackBlockedError } from '../../src/ai/fallbackBudget.js';
import {
  AI_TRACE_FILE, findTrace, latestTraceForEntity, listTraces, newTraceId, openTraceReader,
  purgeAiTraceDir, readRateLimitReset, recordAiTrace, relatedEntityTraces, runWithRequestRid,
  runWithTrace, setTraceErrorOutcome, setTraceOutcome, traceIdOf, writeRateLimitReset,
} from '../../src/observability/aiTrace.js';
import { isDebugStudent, isTracePayloadEnabled, parseDebugStudentIds, traceRetentionDays } from '../../src/observability/debugMode.js';
import { setLogSink } from '../../src/observability/log.js';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-ai-trace-'));
  vi.stubEnv('SEL_STUDENT_DATA_DIR', dir);
  vi.stubEnv('SEL_STUDENT_ID', '11111111-2222-3333-4444-555555555555');
});

afterEach(() => {
  setLogSink(null);
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('debugMode switches', () => {
  it('parses debug student allowlist, payload flag, and retention days safely', () => {
    expect([...parseDebugStudentIds('AAA, bbb\nccc')]).toEqual(['aaa', 'bbb', 'ccc']);
    expect(isDebugStudent('BBB', 'aaa, bbb')).toBe(true);
    expect(isDebugStudent('zzz', 'aaa, bbb')).toBe(false);
    expect(isDebugStudent('', 'aaa')).toBe(false);
    expect(isTracePayloadEnabled(undefined)).toBe(false);
    expect(isTracePayloadEnabled('0')).toBe(false);
    expect(isTracePayloadEnabled('1')).toBe(true);
    expect(traceRetentionDays(undefined)).toBe(7);
    expect(traceRetentionDays('bad')).toBe(7);
    expect(traceRetentionDays('0')).toBe(0);
    expect(traceRetentionDays('14')).toBe(14);
  });
});

describe('ai-trace.db & sel_ai_trace', () => {
  it('generates short traceIds and validates format strictly', () => {
    const id = newTraceId();
    expect(id).toMatch(/^tr_[a-z0-9]{8}$/);
    expect(traceIdOf(id)).toBe(id);
    expect(traceIdOf('bad-id')).toBeNull();
    expect(traceIdOf(null)).toBeNull();
  });

  it('writes ai-trace.db with 0600 permissions and emits metadata-only sel_ai_trace logs', () => {
    const lines: string[] = [];
    setLogSink(line => lines.push(line));
    const traceId = recordAiTrace({
      startedAt: '2026-12-08T10:00:00.000Z',
      durationMs: 420,
      kind: 'insight',
      outcome: 'rule_failed',
      rid: 'abc123def456',
      entityType: 'item',
      entityId: 'itm_1234567890abcdef',
      stage: 'explain',
      model: 'qwen3.8-max',
      provider: 'bailian-token-plan',
      usageId: 'u-1',
      upstreamRid: 'req-up-1',
      ruleCode: 'explain.invalid_figure',
      ruleDetail: '坐标越界',
      errorCode: 'invalid_json',
      httpStatus: 200,
    }, dir, Date.parse('2026-12-08T10:10:00.000Z'));

    expect(traceIdOf(traceId)).toBe(traceId);
    const filename = path.join(dir, AI_TRACE_FILE);
    expect(fs.statSync(filename).mode & 0o777).toBe(0o600);
    expect(lines).toHaveLength(1);
    const log = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(log).toMatchObject({
      event: 'sel_ai_trace',
      level: 'error',
      traceId,
      student: '11111111',
      kind: 'insight',
      outcome: 'rule_failed',
      ruleCode: 'explain.invalid_figure',
      upstreamRid: 'req-up-1',
      rid: 'abc123def456',
    });
    expect(lines[0]).not.toContain('坐标越界');

    const loaded = findTrace(dir, 'req-up-1');
    expect(loaded).toMatchObject({
      id: traceId,
      outcome: 'rule_failed',
      ruleCode: 'explain.invalid_figure',
      upstreamRid: 'req-up-1',
    });
  });

  it('turns off DB writes at retention=0 and purges expired or excess rows', () => {
    vi.stubEnv('SEL_TRACE_RETENTION_DAYS', '0');
    const idOff = recordAiTrace({ startedAt: '2026-12-08T00:00:00.000Z', durationMs: 1, kind: 'insight', outcome: 'succeeded' }, dir);
    expect(traceIdOf(idOff)).toBe(idOff);
    expect(fs.existsSync(path.join(dir, AI_TRACE_FILE))).toBe(false);

    vi.stubEnv('SEL_TRACE_RETENTION_DAYS', '2');
    const oldAt = Date.parse('2026-12-01T00:00:00.000Z');
    recordAiTrace({ id: 'tr_old00001', startedAt: '2026-12-01T00:00:00.000Z', durationMs: 1, kind: 'insight', outcome: 'succeeded' }, dir, oldAt);
    recordAiTrace({ id: 'tr_new00001', startedAt: '2026-12-08T12:00:00.000Z', durationMs: 1, kind: 'insight', outcome: 'succeeded' }, dir, Date.parse('2026-12-08T12:00:00.000Z') + 3_700_000);
    const rows = listTraces(dir);
    expect(rows.map(r => r.id)).toEqual(['tr_new00001']);

    purgeAiTraceDir(dir, Date.parse('2026-12-20T00:00:00.000Z'));
    expect(listTraces(dir)).toEqual([]);
  });

  it('tracks latestTraceForEntity with lastFailureRule when blocked and supports rate_limit_reset', () => {
    recordAiTrace({
      id: 'tr_fail0001',
      startedAt: '2026-12-08T10:00:00.000Z',
      durationMs: 100,
      kind: 'insight',
      outcome: 'rule_failed',
      entityType: 'item',
      entityId: 'itm_aaaa1111bbbb2222',
      ruleCode: 'explain.invalid_figure',
    }, dir, Date.parse('2026-12-08T10:10:00.000Z'));
    recordAiTrace({
      id: 'tr_blk00002',
      startedAt: '2026-12-08T10:05:00.000Z',
      durationMs: 0,
      kind: 'insight',
      outcome: 'blocked',
      entityType: 'item',
      entityId: 'itm_aaaa1111bbbb2222',
      ruleCode: 'insight.hourly_rate_limited',
      ruleDetail: '6/6 in 60m',
    }, dir, Date.parse('2026-12-08T10:10:00.000Z'));

    const badge = latestTraceForEntity(dir, 'item', 'itm_aaaa1111bbbb2222', ['insight']);
    expect(badge).toEqual({
      traceId: 'tr_blk00002',
      outcome: 'blocked',
      ruleCode: 'insight.hourly_rate_limited',
      ruleDetail: '6/6 in 60m',
      lastFailureRule: 'explain.invalid_figure',
    });
    expect(relatedEntityTraces(dir, 'item', 'itm_aaaa1111bbbb2222', 'tr_blk00002').map(r => r.id)).toEqual(['tr_fail0001']);

    expect(readRateLimitReset('insight', 'itm_aaaa1111bbbb2222', dir)).toBeNull();
    expect(writeRateLimitReset(['insight', 'explainer'], 'itm_aaaa1111bbbb2222', dir, '2026-12-08T10:10:00.000Z')).toBe(true);
    expect(readRateLimitReset('insight', 'itm_aaaa1111bbbb2222', dir)).toBe('2026-12-08T10:10:00.000Z');
    expect(readRateLimitReset('explainer', 'itm_aaaa1111bbbb2222', dir)).toBe('2026-12-08T10:10:00.000Z');
    const reader = openTraceReader(dir);
    expect(reader).not.toBeNull();
    reader?.close();
  });

  it('captures upstreamRid and validator rejections inside runWithTrace + ChatClient', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'bailian-req-xyz99' });
      res.end(JSON.stringify({
        id: 'chatcmpl-123',
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ wrong: true }) } }],
        usage: { prompt_tokens: 12, completion_tokens: 8 },
      }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const client = new ChatClient({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-secret',
        models: { explain: 'qwen3.8-max' },
        timeoutMs: 5000,
        bailianOnly: false,
      });
      await expect(runWithRequestRid('reqrid1234', () => runWithTrace({ kind: 'insight', entityType: 'item', entityId: 'itm_test' }, async () => {
        const res = await client.call('explain', [{ role: 'user', content: 'hi' }]);
        expect(res.upstreamRid).toBe('bailian-req-xyz99');
        checkStageResult(res, () => {
          const err = new Error('bad shape') as Error & { code?: string; ruleCode?: string };
          err.code = 'invalid_output';
          err.ruleCode = 'explain.missing_answer';
          throw err;
        });
      }))).rejects.toThrow('bad shape');

      const traces = listTraces(dir);
      expect(traces).toHaveLength(1);
      const t = traces[0]!;
      expect(t.outcome).toBe('rule_failed');
      expect(t.rid).toBe('reqrid1234');
      expect(t.upstreamRid).toBe('bailian-req-xyz99');
      expect(t.ruleCode).toBe('explain.missing_answer');
      expect(t.steps).toHaveLength(1);
      expect(t.steps[0]).toMatchObject({
        stage: 'explain',
        outcome: 'rule_failed',
        upstreamRid: 'bailian-req-xyz99',
        ruleCode: 'explain.missing_answer',
      });
      // ai-raw.db also persists upstream_rid
      const rawDb = new DatabaseSync(path.join(dir, 'ai-raw.db'), { readOnly: true });
      const rawRow = rawDb.prepare('SELECT upstream_rid, parse_status, parse_code FROM ai_raw WHERE id = ?').get(t.usageId!) as { upstream_rid: string; parse_status: string; parse_code: string };
      rawDb.close();
      expect(rawRow).toEqual({ upstream_rid: 'bailian-req-xyz99', parse_status: 'rejected', parse_code: 'invalid_output' });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('preserves blocked outcome and classifies BackgroundFallbackBlockedError via setTraceErrorOutcome and runWithTrace', async () => {
    await runWithTrace({ kind: 'insight', entityType: 'item', entityId: 'itm_blocked_preserve' }, async () => {
      try {
        setTraceOutcome({
          outcome: 'blocked',
          ruleCode: 'fallback.daily_budget_exceeded',
          errorCode: 'rate_limited',
          ruleDetail: 'calls',
        });
        throw new Error('generic wrapper error');
      } catch (caught) {
        setTraceErrorOutcome(caught, {
          outcome: 'model_failed',
          errorCode: 'internal',
          ruleCode: null,
          ruleDetail: 'should not overwrite blocked',
        });
      }
    });

    await runWithTrace({ kind: 'insight', entityType: 'item', entityId: 'itm_blocked_caught' }, async () => {
      try {
        throw new BackgroundFallbackBlockedError('disabled');
      } catch (caught) {
        setTraceErrorOutcome(caught, {
          outcome: 'model_failed',
          errorCode: 'internal',
          ruleCode: null,
          ruleDetail: 'fallback catch',
        });
      }
    });

    await expect(runWithTrace({ kind: 'insight', entityType: 'item', entityId: 'itm_blocked_thrown' }, async () => {
      throw new BackgroundFallbackBlockedError('tokens');
    })).rejects.toThrow(BackgroundFallbackBlockedError);

    const traces = listTraces(dir);
    expect(traces).toHaveLength(3);
    expect(traces.find(t => t.entityId === 'itm_blocked_preserve')).toMatchObject({
      outcome: 'blocked',
      ruleCode: 'fallback.daily_budget_exceeded',
      errorCode: 'rate_limited',
      ruleDetail: 'calls',
    });
    expect(traces.find(t => t.entityId === 'itm_blocked_caught')).toMatchObject({
      outcome: 'blocked',
      ruleCode: 'fallback.daily_budget_exceeded',
      errorCode: 'rate_limited',
      ruleDetail: 'disabled',
    });
    expect(traces.find(t => t.entityId === 'itm_blocked_thrown')).toMatchObject({
      outcome: 'blocked',
      ruleCode: 'fallback.daily_budget_exceeded',
      errorCode: 'rate_limited',
      ruleDetail: 'tokens',
    });
  });

  it('preserves underscores via LIKE ESCAPE when searching prior step usageId and upstreamRid', () => {
    const firstId = recordAiTrace({
      id: 'tr_steps001',
      startedAt: '2026-12-09T09:00:00.000Z',
      durationMs: 120,
      kind: 'insight',
      outcome: 'succeeded',
      usageId: 'usage_final',
      upstreamRid: 'req_final',
      steps: [
        { stage: 'explain', model: 'm1', durationMs: 60, outcome: 'model_failed', usageId: 'usage_first', upstreamRid: 'req_first' },
        { stage: 'explain', model: 'm2', durationMs: 60, outcome: 'succeeded', usageId: 'usage_final', upstreamRid: 'req_final' },
      ],
    }, dir, Date.parse('2026-12-09T09:10:00.000Z'));
    recordAiTrace({
      id: 'tr_steps002',
      startedAt: '2026-12-09T09:01:00.000Z',
      durationMs: 50,
      kind: 'insight',
      outcome: 'succeeded',
      usageId: 'usageXfirst',
      upstreamRid: 'reqXfirst',
      steps: [
        { stage: 'explain', model: 'm1', durationMs: 50, outcome: 'succeeded', usageId: 'usageXfirst', upstreamRid: 'reqXfirst' },
      ],
    }, dir, Date.parse('2026-12-09T09:10:00.000Z'));

    expect(listTraces(dir, { q: 'req_first' }).map(r => r.id)).toEqual([firstId]);
    expect(listTraces(dir, { q: 'usage_first' }).map(r => r.id)).toEqual([firstId]);
    expect(findTrace(dir, 'req_first')?.id).toBe(firstId);
    expect(findTrace(dir, 'req_final')?.id).toBe(firstId);
  });
});
