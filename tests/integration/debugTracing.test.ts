import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiError } from '../../src/ai/errors.js';
import { BackgroundFallbackBlockedError } from '../../src/ai/fallbackBudget.js';
import type { Insight } from '../../src/ai/evidence.js';
import { MockAiProvider } from '../../src/ai/mockProvider.js';
import type { CorrectionProvider, ExplainerProvider, InsightProvider } from '../../src/ai/provider.js';
import { AdminAuth } from '../../src/admin/auth.js';
import { createAdminRouter } from '../../src/admin/router.js';
import { getDb, now } from '../../src/db/connection.js';
import type { ExplainerScript } from '../../src/explainer/script.js';
import { validateFastPage } from '../../src/materials/fastExtract.js';
import { MaterialProviderError } from '../../src/materials/provider.js';
import { MobileRecognitionService } from '../../src/mobile/service.js';
import { MobileRecognitionStore } from '../../src/mobile/store.js';
import { recordAiRaw } from '../../src/observability/aiRaw.js';
import { listTraces, recordAiTrace, setTraceOutcome } from '../../src/observability/aiTrace.js';
import { ensureStudentProfile } from '../../src/services/studentService.js';
import { StudentRegistry } from '../../src/studentHost/registry.js';
import { proposeCorrection } from '../../src/v2/correctionService.js';
import { drainExplainerQueue, requestExplainer, resetExplainerQueueForTest, startExplainerQueue } from '../../src/v2/explainerService.js';
import { drainInsightQueue, INSIGHT_RATE_LIMIT, insightState, requestInsight, resetInsightQueueForTest, startInsightQueue } from '../../src/v2/insightService.js';
import { createStudentApi } from '../../src/web/api.js';
import { clearPracticeFixtures, seedPracticeItems } from '../helpers/practiceTask.js';

let root: string;
let registry: StudentRegistry;
let auth: AdminAuth;
let server: Server;
let base: string;
let studentId: string;
let studentDir: string;

function seedItem(questionText = '已知 $x + 1 = 3$，求 $x$。'): string {
  const [itemId] = seedPracticeItems(1);
  getDb().prepare('INSERT INTO evidence_record (item_id, content_json, confidence_badge, updated_at) VALUES (?,?,?,?)').run(
    itemId!,
    JSON.stringify({
      version: 1,
      questionNumber: '1',
      questionText,
      subject: '数学',
      chapter: '',
      knowledgeTags: ['方程'],
      questionType: '解答',
      questionRegion: { x: 0, y: 0, width: 1, height: 1 },
      requiresDiagram: false,
      regions: [],
      observations: [{ id: 'o1', kind: 'student_work', text: 'x = 4', regionId: null, confidence: 0.9 }],
      uncertainties: [],
    }),
    'ok',
    now(),
  );
  return itemId!;
}

async function adminCookie(): Promise<string> {
  const password = auth.rotatePassword();
  const res = await fetch(`${base}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: base, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password }),
  });
  expect(res.status).toBe(303);
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

beforeEach(async () => {
  const db = getDb();
  for (const table of ['correction', 'correction_proposal', 'item_explainer_audio', 'item_explainer_attempt', 'item_explainer', 'item_answer_photo', 'item_note', 'item_insight']) {
    try { db.prepare(`DELETE FROM ${table}`).run(); } catch { /* table may not exist */ }
  }
  clearPracticeFixtures();
  resetInsightQueueForTest();
  resetExplainerQueueForTest();
  ensureStudentProfile();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-debug-tracing-'));
  registry = StudentRegistry.open(root);
  const created = registry.createStudent();
  studentId = created.studentId;
  studentDir = created.studentDir;
  vi.stubEnv('SEL_STUDENT_ID', studentId);
  vi.stubEnv('SEL_STUDENT_DATA_DIR', studentDir);
  auth = AdminAuth.open(root);
  const app = express();
  app.use('/admin', createAdminRouter({ registry, auth, originScheme: 'http:', ipOf: req => req.socket.remoteAddress ?? 'unknown' }));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  server?.closeAllConnections();
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  auth?.close();
  registry?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('debug tracing across pipelines + SEL_DEBUG_STUDENT_IDS + /admin/traces', () => {
  it('traces insight failures and rate limits, allows debug allowlist bypass, and resets via /admin/traces', async () => {
    const itemId = seedItem();
    const failProvider: InsightProvider = {
      async explainItem() { throw new AiError('invalid_json', 'JSON 格式损坏'); },
      async readAnswerPhoto() { return { value: { found: false, text: null }, run: { stage: 'answer_read', model: 'm', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 100, thinking: false, promptVersion: 'p' } }; },
    };
    const stop = startInsightQueue({ busy: () => false, provider: failProvider, intervalMs: 0, backfillDays: 0 });
    try {
      // Exhaust AUTO_ATTEMPTS=2 cleanly, then push recent attempts to INSIGHT_RATE_LIMIT
      requestInsight(itemId);
      await drainInsightQueue();
      getDb().prepare("UPDATE item_insight SET created_at = '2020-01-01T00:00:00.000Z' WHERE item_id = ?").run(itemId);
      resetInsightQueueForTest();
      await drainInsightQueue();
      for (let i = 0; i < INSIGHT_RATE_LIMIT - 1; i += 1) {
        getDb().prepare('INSERT INTO item_insight (id, item_id, basis_hash, content_json, error, created_at) VALUES (?,?,?,?,?,?)')
          .run(`ins_pre_${i}`, itemId, 'h', null, 'invalid_json', now());
      }
      // Allowlisted debug student can bypass the hourly lock and run again
      vi.stubEnv('SEL_DEBUG_STUDENT_IDS', studentId);
      expect(requestInsight(itemId, { retry: true })).toEqual({ state: 'queued' });
      await drainInsightQueue();

      // Disable allowlist: student is blocked by hourly rate limit
      vi.stubEnv('SEL_DEBUG_STUDENT_IDS', '');
      const blocked = requestInsight(itemId, { retry: true });
      expect(blocked).toEqual({ state: 'failed', rateLimited: true });

      const traces = listTraces(studentDir);
      const blockedTrace = traces.find(t => t.outcome === 'blocked');
      const ruleTrace = traces.find(t => t.outcome === 'rule_failed');
      expect(blockedTrace).toBeTruthy();
      expect(blockedTrace?.ruleCode).toBe('insight.hourly_rate_limited');
      expect(ruleTrace).toBeTruthy();
      expect(ruleTrace?.ruleCode).toBe('explain.invalid_output');

      // /admin/traces lists, searches, and links related failure; reset-limit unlocks the item
      const cookie = await adminCookie();
      const listRes = await fetch(`${base}/admin/traces?q=${encodeURIComponent(blockedTrace!.id)}`, { headers: { cookie } });
      expect(listRes.status).toBe(200);
      expect(await listRes.text()).toContain(blockedTrace!.id);

      const detailRes = await fetch(`${base}/admin/traces/${blockedTrace!.id}`, { headers: { cookie } });
      const detailHtml = await detailRes.text();
      expect(detailHtml).toContain('insight.hourly_rate_limited');
      expect(detailHtml).toContain(ruleTrace!.id);
      expect(detailHtml).toContain('同一对象的最近运行');

      const resetRes = await fetch(`${base}/admin/traces/${blockedTrace!.id}/reset-limit`, {
        method: 'POST',
        redirect: 'manual',
        headers: { cookie, origin: base },
      });
      expect(resetRes.status).toBe(303);
      expect(insightState(itemId)).not.toEqual({ state: 'failed', rateLimited: true });
    } finally {
      stop();
    }
  });

  it('traces explainer answer gate blocks', async () => {
    const itemId = seedItem();
    const readyInsight: Insight = { answer: 'A', solution: '1. 分析\n2. 选 A', uncertain: null, figure: null };
    const okInsightProvider: InsightProvider = {
      async explainItem() { return { value: readyInsight, run: { stage: 'explain', model: 'm', durationMs: 1, promptTokens: 1, completionTokens: 1, maxTokens: 100, thinking: false, promptVersion: 'p' } }; },
      async readAnswerPhoto() { return { value: { found: false, text: null }, run: { stage: 'answer_read', model: 'm', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 100, thinking: false, promptVersion: 'p' } }; },
    };
    const stopInsight = startInsightQueue({ busy: () => false, provider: okInsightProvider, intervalMs: 0, backfillDays: 0 });
    requestInsight(itemId);
    await drainInsightQueue();
    stopInsight();

    const mock = new MockAiProvider();
    const validScript = (await mock.writeExplainerScript({
      context: {
        questionNumber: '1', questionText: '已知 $x + 1 = 3$，求 $x$。', subject: '数学', chapter: '',
        knowledgeTags: ['方程'], questionType: '解答', requiresDiagram: false, observations: [], uncertainties: [],
      },
      insight: { answer: 'A', solution: '选 A' },
      background: true,
      stage: '初中',
    })).value as ExplainerScript;

    const mismatchScript: ExplainerScript = {
      ...validScript,
      answer: 'B',
      lines: validScript.lines.map((line, idx) => idx === validScript.lines.length - 1 ? { ...line, say: '所以答案选 B。' } : line),
    };
    const mismatchProvider: ExplainerProvider = {
      async writeExplainerScript() {
        return {
          value: mismatchScript,
          run: { stage: 'explainer', model: 'qwen4-max', durationMs: 5, promptTokens: 10, completionTokens: 10, maxTokens: 1000, thinking: false, promptVersion: 'p' },
        };
      },
    };
    const stopExp = startExplainerQueue({
      busy: () => false,
      provider: mismatchProvider,
      tts: async () => ({ mime: 'audio/wav', audio: Buffer.from('RIFF') }),
      intervalMs: 0,
    });
    try {
      requestExplainer(itemId);
      await drainExplainerQueue();
      const traces = listTraces(studentDir, { kind: 'explainer' });
      expect(traces[0]).toMatchObject({ outcome: 'blocked', ruleCode: 'explainer.answer_gate_rejected' });
    } finally {
      stopExp();
    }
  });

  it('traces correction rate limit and respects SEL_DEBUG_STUDENT_IDS + SEL_DEBUG_TRACE_PAYLOAD', async () => {
    const itemId = seedItem();
    for (let i = 0; i < 6; i += 1) {
      getDb().prepare(`INSERT INTO correction_proposal (id, item_id, base_revision, client_request_id, instruction, method, changes_json, clarify, created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(`crp_${i}`, itemId, 1, crypto.randomUUID(), '改错', 'keyboard', '[]', null, now());
    }
    const stubCorrection: CorrectionProvider = {
      async proposeCorrection() { return { changes: [], clarify: '需要再确认', rejected: [] }; },
    };
    const blocked = await proposeCorrection(itemId, {
      instruction: '把 4 改成 2',
      method: 'keyboard',
      revision: 1,
      clientRequestId: crypto.randomUUID(),
    }, stubCorrection);
    expect(blocked).toMatchObject({ ok: false, httpStatus: 429 });
    const blockedTrace = listTraces(studentDir, { kind: 'correction' })[0];
    expect(blockedTrace).toMatchObject({ outcome: 'blocked', ruleCode: 'correction.hourly_rate_limited' });

    vi.stubEnv('SEL_DEBUG_STUDENT_IDS', studentId);
    const allowed = await proposeCorrection(itemId, {
      instruction: '把 4 改成 2',
      method: 'keyboard',
      revision: 1,
      clientRequestId: crypto.randomUUID(),
    }, stubCorrection);
    expect(allowed.ok).toBe(true);

    // Payload toggle in /admin/traces
    const usageId = crypto.randomUUID();
    recordAiRaw({
      id: usageId,
      startedAt: new Date().toISOString(),
      operation: 'explain',
      model: 'qwen3.8-max',
      request: { model: 'qwen3.8-max', messages: [{ role: 'user', content: 'secret-student-stem' }] },
      responseRaw: '{"choices":[{"finish_reason":"stop","message":{"content":"secret-model-answer"}}]}',
      httpStatus: 200,
      errorCode: null,
    }, studentDir);
    const traceId = recordAiTrace({
      startedAt: new Date().toISOString(),
      durationMs: 20,
      kind: 'insight',
      outcome: 'rule_failed',
      entityType: 'item',
      entityId: itemId,
      usageId,
      ruleCode: 'explain.invalid_figure',
    }, studentDir);

    const cookie = await adminCookie();
    vi.stubEnv('SEL_DEBUG_TRACE_PAYLOAD', '0');
    const hiddenHtml = await (await fetch(`${base}/admin/traces/${traceId}`, { headers: { cookie } })).text();
    expect(hiddenHtml).not.toContain('secret-model-answer');
    expect(hiddenHtml).toContain('SEL_DEBUG_TRACE_PAYLOAD');

    vi.stubEnv('SEL_DEBUG_TRACE_PAYLOAD', '1');
    const shownHtml = await (await fetch(`${base}/admin/traces/${traceId}`, { headers: { cookie } })).text();
    expect(shownHtml).toContain('secret-model-answer');
    expect(shownHtml).toContain('secret-student-stem');
  });

  it('exposes debugEligible in /s/api/settings and assigns ruleCode on fastExtract failures', async () => {
    const scheduler = new MobileRecognitionService(await MobileRecognitionStore.open(studentDir), {
      inventory: async () => ({ candidates: [], warnings: [], capacityReached: false }),
      recognizeQuestion: async () => { throw new Error('unused'); },
    });
    const apiApp = express();
    apiApp.use('/s/api', createStudentApi(
      { mobileDataDir: studentDir, service: scheduler, timeZone: 'Asia/Singapore', now: () => new Date() },
      { studentHostWorker: true, service: scheduler, accountRoleOf: () => 'student', inviteExpiresOf: () => null },
    ));
    const apiServer = apiApp.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => apiServer.once('listening', resolve));
    const apiBase = `http://127.0.0.1:${(apiServer.address() as { port: number }).port}`;
    try {
      vi.stubEnv('SEL_DEBUG_STUDENT_IDS', '');
      const s1 = await (await fetch(`${apiBase}/s/api/settings`)).json() as { debugEligible?: boolean };
      expect(s1.debugEligible).toBe(false);

      vi.stubEnv('SEL_DEBUG_STUDENT_IDS', studentId);
      const s2 = await (await fetch(`${apiBase}/s/api/settings`)).json() as { debugEligible?: boolean };
      expect(s2.debugEligible).toBe(true);
    } finally {
      await scheduler.stop();
      apiServer.closeAllConnections();
      await new Promise<void>(resolve => apiServer.close(() => resolve()));
    }

    try {
      validateFastPage({
        page: { subject: '数学', title: null, printedPage: 1, printedCode: null },
        questions: [{ number: '1', box: { x: 0, y: 0, width: 2, height: 0.5 }, text: 'abc', figures: [], chapter: null, knowledgePoints: [], work: [], redMarks: [], printedAnswer: null }],
        warnings: [],
      });
      expect.unreachable('should fail');
    } catch (error) {
      expect(error).toBeInstanceOf(MaterialProviderError);
      expect((error as MaterialProviderError).code).toBe('invalid_output');
      expect((error as MaterialProviderError).ruleCode).toBe('fast.box_out_of_range');
    }
  });

  it('preserves fallback.daily_budget_exceeded blocked classification across insight, answer_read, explainer, and correction catches', async () => {
    const itemId = seedItem();
    const blockedInsightProvider: InsightProvider = {
      async explainItem() {
        setTraceOutcome({ outcome: 'blocked', ruleCode: 'fallback.daily_budget_exceeded', errorCode: 'rate_limited', ruleDetail: 'calls' });
        throw new BackgroundFallbackBlockedError('calls');
      },
      async readAnswerPhoto() {
        setTraceOutcome({ outcome: 'blocked', ruleCode: 'fallback.daily_budget_exceeded', errorCode: 'rate_limited', ruleDetail: 'calls' });
        throw new BackgroundFallbackBlockedError('calls');
      },
    };
    const stopInsight = startInsightQueue({ busy: () => false, provider: blockedInsightProvider, intervalMs: 0, backfillDays: 0 });
    try {
      getDb().prepare("INSERT INTO item_answer_photo (id, item_id, image, status, created_at, updated_at) VALUES (?,?,?,'reading',?,?)")
        .run('ans_fallback_1', itemId, Buffer.from('fake-jpeg'), now(), now());
      requestInsight(itemId);
      await drainInsightQueue();
    } finally {
      stopInsight();
    }

    // Seed ready insight on a fresh item so explainer queue picks it up and hits BackgroundFallbackBlockedError
    const explainerItemId = seedItem();
    const okInsightProvider: InsightProvider = {
      async explainItem() { return { value: { answer: 'A', solution: '1. 分析\n2. 选 A', uncertain: null, figure: null }, run: { stage: 'explain', model: 'm', durationMs: 1, promptTokens: 1, completionTokens: 1, maxTokens: 100, thinking: false, promptVersion: 'p' } }; },
      async readAnswerPhoto() { return { value: { found: false, text: null }, run: { stage: 'answer_read', model: 'm', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 100, thinking: false, promptVersion: 'p' } }; },
    };
    const stopSeedInsight = startInsightQueue({ busy: () => false, provider: okInsightProvider, intervalMs: 0, backfillDays: 0 });
    requestInsight(explainerItemId);
    await drainInsightQueue();
    stopSeedInsight();

    const blockedExplainerProvider: ExplainerProvider = {
      async writeExplainerScript() {
        setTraceOutcome({ outcome: 'blocked', ruleCode: 'fallback.daily_budget_exceeded', errorCode: 'rate_limited', ruleDetail: 'calls' });
        throw new BackgroundFallbackBlockedError('calls');
      },
    };
    const stopExp = startExplainerQueue({
      busy: () => false,
      provider: blockedExplainerProvider,
      tts: async () => ({ mime: 'audio/wav', audio: Buffer.from('RIFF') }),
      intervalMs: 0,
    });
    try {
      requestExplainer(explainerItemId);
      await drainExplainerQueue();
    } finally {
      stopExp();
    }

    const blockedCorrectionProvider: CorrectionProvider = {
      async proposeCorrection() {
        setTraceOutcome({ outcome: 'blocked', ruleCode: 'fallback.daily_budget_exceeded', errorCode: 'rate_limited', ruleDetail: 'calls' });
        throw new AiError('rate_limited', '备用 AI 今日额度已达上限');
      },
    };
    await proposeCorrection(itemId, {
      instruction: '把 4 改成 2',
      method: 'keyboard',
      revision: 1,
      clientRequestId: crypto.randomUUID(),
    }, blockedCorrectionProvider);

    const blocked = listTraces(studentDir, { outcome: 'blocked' });
    expect(blocked.find(t => t.kind === 'insight')).toMatchObject({
      outcome: 'blocked',
      ruleCode: 'fallback.daily_budget_exceeded',
      errorCode: 'rate_limited',
      ruleDetail: 'calls',
    });
    expect(blocked.find(t => t.kind === 'answer_read')).toMatchObject({
      outcome: 'blocked',
      ruleCode: 'fallback.daily_budget_exceeded',
      errorCode: 'rate_limited',
      ruleDetail: 'calls',
    });
    expect(blocked.find(t => t.kind === 'explainer')).toMatchObject({
      outcome: 'blocked',
      ruleCode: 'fallback.daily_budget_exceeded',
      errorCode: 'rate_limited',
      ruleDetail: 'calls',
    });
    expect(blocked.find(t => t.kind === 'correction')).toMatchObject({
      outcome: 'blocked',
      ruleCode: 'fallback.daily_budget_exceeded',
      errorCode: 'rate_limited',
      ruleDetail: 'calls',
    });
  });
});
