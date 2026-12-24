import { config } from '../../src/config.js';
/**
 * 学生端详情页：讲解短视频脚本/配音在后台排队生成、按解答指纹缓存、北京自然日限额、逐句音频对应、HTTP 音频路由。
 * 合成学习记录 + 确定性模型/配音桩（统计调用次数），不调真实模型、不连网络、不读 .env 与 data/。
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateInsight, type Evidence, type Insight } from '../../src/ai/evidence.js';
import type { AnswerPhotoRequest, ExplainerProvider, ExplainerRequest, InsightProvider, InsightRequest } from '../../src/ai/provider.js';
import { MockAiProvider } from '../../src/ai/mockProvider.js';
import { getDb, now } from '../../src/db/connection.js';
import { categoryForItem, editItemCategory } from '../../src/classification/itemCategories.js';
import { listTraces } from '../../src/observability/aiTrace.js';
import { ensureStudentProfile } from '../../src/services/studentService.js';
import { MobileRecognitionService } from '../../src/mobile/service.js';
import { MobileRecognitionStore } from '../../src/mobile/store.js';
import { createStudentApi } from '../../src/web/api.js';
import { drainInsightQueue, insightState, resetInsightQueueForTest, startInsightQueue } from '../../src/v2/insightService.js';
import {
  drainExplainerQueue, explainerAudio, explainerState, requestExplainer, resetExplainerQueueForTest, startExplainerQueue,
} from '../../src/v2/explainerService.js';
import type { ExplainerScript } from '../../src/explainer/script.js';
import { clearPracticeFixtures, seedPracticeItems } from '../helpers/practiceTask.js';

const INSIGHT: Insight = { answer: '13', solution: '1. 列式\n2. 求解', uncertain: null, figures: [] };
const QUESTION = '有 n 家公司，每两家公司握一次手，一共握了 78 次手，求 n。';

function evidence(questionText = QUESTION): Evidence {
  return {
    version: 1, questionNumber: '1', questionText, subject: '数学', chapter: '', knowledgeTags: ['方程'], questionType: '计算',
    questionRegion: { x: 0, y: 0, width: 1, height: 1 }, requiresDiagram: false, regions: [],
    observations: [{ id: 'o1', kind: 'student_work', text: 'n=13', regionId: null, confidence: 0.9 }], uncertainties: [],
  };
}
function seed(questionText = QUESTION): string {
  const [item] = seedPracticeItems(1);
  getDb().prepare('INSERT INTO evidence_record (item_id, content_json, confidence_badge, updated_at) VALUES (?,?,?,?)').run(item!, JSON.stringify(evidence(questionText)), 'ok', now());
  return item!;
}
function seedMany(n: number): string[] {
  const items = seedPracticeItems(n);
  for (const item of items) getDb().prepare('INSERT INTO evidence_record (item_id, content_json, confidence_badge, updated_at) VALUES (?,?,?,?)').run(item, JSON.stringify(evidence()), 'ok', now());
  return items;
}
function countRows(table: string, itemId?: string): number {
  const stmt = itemId ? getDb().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE item_id = ?`) : getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`);
  return ((itemId ? stmt.get(itemId) : stmt.get()) as { n: number }).n;
}
const beijingToday = (): string => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
const cloneScript = (s: unknown): ExplainerScript => JSON.parse(JSON.stringify(s)) as ExplainerScript;

class StubInsight implements InsightProvider {
  explains: InsightRequest[] = [];
  insight: Insight = INSIGHT;
  async explainItem(request: InsightRequest) {
    this.explains.push(request);
    return { value: this.insight, run: { stage: 'explain' as const, model: 'stub', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 0, thinking: false as const, promptVersion: 'stub' } };
  }
  async readAnswerPhoto(request: AnswerPhotoRequest) {
    return { value: { found: true, text: 'x' }, run: { stage: 'answer_read' as const, model: 'stub', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 0, thinking: false as const, promptVersion: 'stub' } };
  }
}
class StubExplainer implements ExplainerProvider {
  calls: ExplainerRequest[] = [];
  queue: unknown[] = [];
  fallback: unknown;
  constructor(fallback: unknown) { this.fallback = fallback; }
  async writeExplainerScript(request: ExplainerRequest) {
    this.calls.push(request);
    const value = this.queue.length ? this.queue.shift() : this.fallback;
    return { value, run: { stage: 'explainer' as const, model: 'stub', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 0, thinking: false as const, promptVersion: 'stub' } };
  }
}

let VALID_SCRIPT: ExplainerScript;
let insightStub: StubInsight;
let explainerStub: StubExplainer;
let ttsCalls: string[];
let busy = false;
let stopInsight: () => void = () => undefined;
let stopExplainer: () => void = () => undefined;
const ttsStub = async (text: string) => { ttsCalls.push(text); return { mime: 'audio/wav', audio: Buffer.from(`audio-${text}`) }; };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'explainer-http-'));
let scheduler: MobileRecognitionService;
let server: ReturnType<express.Express['listen']>;
let base = '';

beforeAll(async () => {
  ensureStudentProfile();
  const mock = new MockAiProvider();
  const ctx = { questionNumber: '1', questionText: QUESTION, subject: '数学' as const, chapter: '', knowledgeTags: ['方程'], questionType: '计算', requiresDiagram: false, observations: [], uncertainties: [] };
  VALID_SCRIPT = (await mock.writeExplainerScript({ context: ctx, insight: { answer: '13', solution: 's' }, background: true, stage: '初中' })).value as ExplainerScript;
  scheduler = new MobileRecognitionService(await MobileRecognitionStore.open(dir), {
    inventory: async () => ({ candidates: [], warnings: [], capacityReached: false }),
    recognizeQuestion: async () => { throw new Error('unused'); },
  });
  const app = express();
  app.use('/s/api', createStudentApi(
    { mobileDataDir: dir, service: scheduler, timeZone: 'Asia/Singapore', now: () => new Date() },
    { studentHostWorker: true, service: scheduler, accountRoleOf: () => 'student', inviteExpiresOf: () => null },
  ));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  if (scheduler) await scheduler.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  clearPracticeFixtures();
  resetInsightQueueForTest();
  resetExplainerQueueForTest();
  insightStub = new StubInsight();
  explainerStub = new StubExplainer(VALID_SCRIPT);
  ttsCalls = [];
  busy = false;
  stopInsight = startInsightQueue({ busy: () => busy, provider: insightStub, intervalMs: 0, backfillDays: 30 });
  stopExplainer = startExplainerQueue({ busy: () => busy, provider: explainerStub, tts: ttsStub, intervalMs: 0 });
});
afterEach(() => { stopInsight(); stopExplainer(); vi.useRealTimers(); });

/** 把一道题的 AI 解答生成到就绪。 */
async function readyInsight(item: string): Promise<void> {
  await drainInsightQueue();
  expect(insightState(item).state).toBe('ready');
}

describe('讲解视频：前置条件与去重', () => {
  it('AI 解答没就绪时不排队、不调模型、不落行（需求 9）', () => {
    const item = seed();
    expect(requestExplainer(item)).toMatchObject({ state: 'unavailable' });
    expect(explainerState(item)).toMatchObject({ state: 'unavailable' });
    expect(explainerStub.calls).toHaveLength(0);
    expect(countRows('item_explainer')).toBe(0);
  });

  it('同一题排队时重复请求只落一行、额度只减一次（需求 10）', async () => {
    const item = seed();
    await readyInsight(item);
    const before = (explainerState(item) as { remainingToday: number }).remainingToday;
    expect(before).toBe(5);
    expect(requestExplainer(item).state).toBe('queued');
    const second = requestExplainer(item) as { state: string; remainingToday: number };
    expect(second.state).toBe('queued');
    expect(countRows('item_explainer', item)).toBe(1);
    expect(second.remainingToday).toBe(before - 1);
  });
});

describe('讲解视频：解答中的核实备注不阻止生成（#328）', () => {
  it.each([
    '无',
    '本题无不确定项。',
    '若标准答案为 A，则题目应为「有实数根」；按当前题干 C 才严谨。',
    '图中有手写痕迹干扰，需确认题目问的是"不正确的是"',
    '',
    '   ',
    '无。',
    '暂无',
    '没有。',
    '无不确定项',
    'none',
    '\t无\n',
    '　无　',
  ])('uncertain=%j：照常排队、生成正确脚本、提供音频', async uncertain => {
    insightStub.insight = { ...INSIGHT, uncertain };
    const item = seed();
    await readyInsight(item);
    expect(requestExplainer(item).state).toBe('queued');
    await drainExplainerQueue();
    const state = explainerState(item);
    expect(state.state).toBe('ready');
    if (state.state !== 'ready') return;
    expect(state.script).toEqual(VALID_SCRIPT);
    expect(explainerStub.calls).toHaveLength(1);
    expect(countRows('item_explainer', item)).toBe(1);
    for (const line of state.script.lines) {
      const clip = explainerAudio(item, line.id);
      expect(clip, `line ${line.id}`).not.toBeNull();
      expect(clip!.mime).toBe('audio/wav');
      expect(clip!.audio).toEqual(Buffer.from(`audio-${line.say}`));
    }
  });
});

describe('讲解视频：北京自然日限额（需求 4）', () => {
  it('now=2026-12-01T16:30Z（北京已是 12-02）：昨天的 5 条不挡今天，今天的 5 条挡住', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T16:30:00Z'));
    const items = seedMany(6);
    await drainInsightQueue();
    for (const item of items.slice(0, 5)) requestExplainer(item);
    await drainExplainerQueue();
    expect(countRows('item_explainer')).toBe(5);
    const target = items[5]!;
    // 5 条就绪都在今天（北京 12-02）→ 额度用完。
    const blocked = requestExplainer(target) as { state: string; remainingToday: number; message?: string };
    expect(blocked.state).toBe('limit');
    expect(blocked.remainingToday).toBe(0);
    expect(blocked.message).toContain('5 条');
    expect(countRows('item_explainer', target)).toBe(0);
    // 把这 5 条挪到昨天（北京 12-01）→ 今天还能生成。
    getDb().prepare("UPDATE item_explainer SET ready_day = '2026-12-01' WHERE status = 'ready'").run();
    const allowed = requestExplainer(target) as { state: string; remainingToday: number };
    expect(allowed.state).toBe('queued');
    expect(allowed.remainingToday).toBe(4);
    expect(countRows('item_explainer', target)).toBe(1);
  });
});

describe('讲解视频：完整管线（需求 5）', () => {
  it('联合验证：高中两小问的配图、引导和修稿共存，提示不配音', async () => {
    const item = seed('（1）求 y=x+2 与 y=6 的交点。（2）用代入验证。');
    categoryForItem(item);
    getDb().prepare("UPDATE item_category SET grade='高中' WHERE item_id=?").run(item);
    const nextSteps = [
      { part: '(1)', start: '已画出两条直线。', question: '交点的两个纵坐标有什么关系？', why: '两条直线共用同一个交点。' },
      { part: '(2)', start: '已求得交点。', question: '把横坐标代回哪两个式子？', why: '两个式子同时成立才是交点。' },
    ];
    const figures: Insight['figures'] = [
      { part: '(1)', kind: 'html', html: '<svg></svg>', caption: '两条直线的交点' },
      { part: '(2)', kind: 'none', caption: '只需代入检验。' },
    ];
    insightStub.insight = { answer: 'x = 4', solution: '联立，再代回检验。', uncertain: null, figures, nextSteps };
    const script = cloneScript(VALID_SCRIPT);
    script.answer = 'x = 4';
    script.parts = [{ label: '(1)', diagram: true }, { label: '(2)', diagram: false }];
    Object.assign(script.lines[0]!, { say: nextSteps[0]!.question, sub: nextSteps[0]!.question, hint: '看交点的高度。' });
    const partial = cloneScript(script);
    Object.assign(script.lines[4]!, { say: nextSteps[1]!.question, sub: nextSteps[1]!.question, hint: '考察两条直线。' });
    explainerStub.queue = [partial, script];
    await readyInsight(item);
    expect(insightStub.explains[0]?.stage).toBe('高中');
    expect(insightState(item)).toMatchObject({ state: 'ready', insight: { nextSteps, figures } });
    const visible = await (await fetch(`${base}/s/api/items/${item}/insight`)).json();
    expect(visible).toMatchObject({ state: 'ready', nextSteps, figures: [
      { part: '(1)', url: expect.stringContaining('/figure/0') },
      { part: '(2)', url: null, caption: '只需代入检验。' },
    ] });
    requestExplainer(item);
    await drainExplainerQueue();
    expect(explainerStub.calls).toHaveLength(2);
    expect(explainerStub.calls[1]?.fixErrors?.join('')).toContain('至少 2 处');
    for (const call of explainerStub.calls) expect(call).toMatchObject({ stage: '高中', insight: { nextSteps } });
    expect(explainerState(item)).toMatchObject({ state: 'ready', script: { parts: script.parts, lines: script.lines } });
    expect(ttsCalls).toEqual(script.lines.map(line => line.say));
    expect(requestExplainer(item).state).toBe('ready');
    expect(explainerStub.calls).toHaveLength(2);
  });

  it('联合验证：缓存中的空引导数组仍为空，不会退回旧解答的无引导路径', async () => {
    const item = seed();
    insightStub.insight = { ...INSIGHT, nextSteps: [] };
    await readyInsight(item);
    expect(insightState(item)).toMatchObject({ state: 'ready', insight: { figures: [], nextSteps: [] } });
    requestExplainer(item);
    await drainExplainerQueue();
    expect(explainerStub.calls[0]?.insight.nextSteps).toEqual([]);
    expect(explainerState(item).state).toBe('ready');
  });

  it('逐问引导传入脚本并参与缓存，提示不配音，两种播放方式复用成片', async () => {
    const step = { part: '本题', start: '已经按每家公司计数。', question: '一对公司握手会被记几次？', why: '两边都计了数。' };
    insightStub.insight = { ...INSIGHT, nextSteps: [step] };
    const script = cloneScript(VALID_SCRIPT);
    Object.assign(script.lines[0]!, { say: step.question, sub: step.question, hint: '想想两边各记了什么。' });
    explainerStub.queue = [VALID_SCRIPT, script]; // 第一份缺思考点，配音前先要求修稿。
    const item = seed();
    await readyInsight(item);
    requestExplainer(item);
    await drainExplainerQueue();
    expect(explainerStub.calls[0]?.insight.nextSteps).toEqual([step]);
    expect(explainerStub.calls[1]?.fixErrors?.join('')).toContain('hint');
    expect(explainerStub.calls[1]?.insight.nextSteps).toEqual([step]);
    expect(explainerState(item)).toMatchObject({ state: 'ready', script: { lines: script.lines } });
    expect(ttsCalls).not.toContain(script.lines[0]!.hint);
    expect(requestExplainer(item).state).toBe('ready');
    expect(explainerStub.calls).toHaveLength(2);
    expect(ttsCalls).toHaveLength(script.lines.length);
    getDb().prepare('UPDATE item_insight SET content_json = ? WHERE item_id = ?').run(JSON.stringify({ ...INSIGHT, nextSteps: [{ ...step, why: '同一对被记录两次。' }] }), item);
    expect(explainerState(item).state).toBe('none');
  });

  it('旧解答已配好音的视频仍能直接播放，不重复生成', async () => {
    const item = seed();
    await readyInsight(item);
    requestExplainer(item);
    await drainExplainerQueue();
    const legacy = createHash('sha256').update(JSON.stringify(['explainer-v2', INSIGHT.answer, INSIGHT.solution, QUESTION])).digest('hex');
    getDb().prepare('UPDATE item_explainer SET basis_hash = ? WHERE item_id = ?').run(legacy, item);
    expect(requestExplainer(item).state).toBe('ready');
    expect(explainerAudio(item, 'q1')).not.toBeNull();
    expect(explainerStub.calls).toHaveLength(1);
  });

  it('旧成片复用只限仍无逐问引导的旧解答：新增 nextSteps 后不复用旧缓存', async () => {
    const item = seed();
    await readyInsight(item);
    requestExplainer(item);
    await drainExplainerQueue();
    const legacy = createHash('sha256').update(JSON.stringify(['explainer-v2', INSIGHT.answer, INSIGHT.solution, QUESTION])).digest('hex');
    getDb().prepare('UPDATE item_explainer SET basis_hash = ? WHERE item_id = ?').run(legacy, item);
    expect(requestExplainer(item).state).toBe('ready');
    const step = { part: '第（2）问', start: '已沿对称轴写出顶点。', question: '把顶点坐标代回哪个式子？', why: '顶点在抛物线上，坐标满足解析式。' };
    getDb().prepare('UPDATE item_insight SET content_json = ? WHERE item_id = ?').run(JSON.stringify({ ...INSIGHT, nextSteps: [step] }), item);
    expect(explainerState(item).state).toBe('none');
    expect(requestExplainer(item).state).toBe('queued');
    expect(explainerStub.calls).toHaveLength(1);
  });

  it('ready_day 是今天、audit 只记 ID、每句音频恰好对应那一句', async () => {
    const item = seed();
    await readyInsight(item);
    requestExplainer(item);
    await drainExplainerQueue();
    const state = explainerState(item);
    expect(state.state).toBe('ready');
    const row = getDb().prepare('SELECT ready_day, status FROM item_explainer WHERE item_id = ?').get(item) as { ready_day: string; status: string };
    expect(row.status).toBe('ready');
    expect(row.ready_day).toBe(beijingToday());
    const audits = getDb().prepare("SELECT name, entity_type, entity_id FROM audit_event WHERE name LIKE 'item_explainer_%' AND entity_id = ?").all(item);
    expect(audits).toEqual([{ name: 'item_explainer_ready', entity_type: 'item', entity_id: item }]);
    if (state.state !== 'ready') return;
    // 存的就是模型写的脚本本身：系统不再追加「3 天后」结尾或别的内容。
    expect(state.script).toEqual(VALID_SCRIPT);
    for (const line of state.script.lines) {
      const clip = explainerAudio(item, line.id);
      expect(clip, `line ${line.id}`).not.toBeNull();
      expect(clip!.mime).toBe('audio/wav');
      expect(clip!.audio).toEqual(Buffer.from(`audio-${line.say}`));
    }
    // 每句都被配音了一次（顺序可能因并行而不同，但集合一致）。
    expect([...ttsCalls].sort()).toEqual(state.script.lines.map(l => l.say).sort());
  });
});

describe('讲解视频：脚本校验失败重试（需求 6）', () => {
  it('第一版非法 → 第二次带 fixErrors（含具体错误）；第二版合法 → ready', async () => {
    const item = seed();
    await readyInsight(item);
    const bad = cloneScript(VALID_SCRIPT);
    (bad.scenes.find(scene => scene.type === 'steps') as { rows: Array<{ tex?: string }> }).rows[0]!.tex = '\\frac{1}';  // KaTeX 渲染不了，修正步骤也救不回来（#331 后 mock 场景顺序含 diagram，按类型找）
    explainerStub.queue = [bad, VALID_SCRIPT];
    requestExplainer(item);
    await drainExplainerQueue();
    expect(explainerState(item).state).toBe('ready');
    expect(explainerStub.calls).toHaveLength(2);
    expect(explainerStub.calls[1]!.fixErrors).toBeDefined();
    expect(explainerStub.calls[1]!.fixErrors!.join(' ')).toContain('无法用 KaTeX 渲染');
  });

  it('两版都非法 → failed，额度不减、不存音频', async () => {
    const item = seed();
    await readyInsight(item);
    const bad = cloneScript(VALID_SCRIPT);
    (bad.scenes.find(scene => scene.type === 'steps') as { rows: Array<{ tex?: string }> }).rows[0]!.tex = '\\frac{1}';  // KaTeX 渲染不了，修正步骤也救不回来（#331 后 mock 场景顺序含 diagram，按类型找）
    explainerStub.fallback = bad;
    requestExplainer(item);
    await drainExplainerQueue();
    const state = explainerState(item) as { state: string; remainingToday: number };
    expect(state.state).toBe('failed');
    expect(state.remainingToday).toBe(5);
    expect(countRows('item_explainer_audio')).toBe(0);
  });
});

describe('讲解视频：答案一致性（需求 7）', () => {
  it('脚本答案与解答不一致 → failed(answer_mismatch)，不存音频', async () => {
    const item = seed();
    await readyInsight(item);
    const wrong = cloneScript(VALID_SCRIPT);
    wrong.answer = '1';
    explainerStub.fallback = wrong;
    requestExplainer(item);
    await drainExplainerQueue();
    const state = explainerState(item) as { state: string; message: string };
    expect(state.state).toBe('failed');
    expect(state.message).toContain('对不上');
    expect(countRows('item_explainer_audio')).toBe(0);
    expect(ttsCalls).toHaveLength(0);
    const row = getDb().prepare('SELECT error FROM item_explainer WHERE item_id = ?').get(item) as { error: string };
    expect(row.error).toBe('answer_mismatch');
  });

  it('格式差异默认放行并直接透传 AI 解答答案到画面答案条 (#240)', async () => {
    const item = seed();
    insightStub.insight = { answer: '$1.26 \\times 10^5\\ \\text{J}$', solution: '1. 代入公式 $Q = cm\\Delta t$\n\n**答案：$1.26 \\times 10^5\\ \\text{J}$**', uncertain: null, figures: [] };
    await readyInsight(item);
    const differentFormat = cloneScript(VALID_SCRIPT);
    differentFormat.answer = '126000 焦耳';
    explainerStub.fallback = differentFormat;
    requestExplainer(item);
    await drainExplainerQueue();
    const state = explainerState(item) as { state: string; script?: { answer: string } };
    expect(state.state).toBe('ready');
    // 画面答案条使用权威的 AI 解答答案，而非脚本重抄的格式。
    expect(state.script?.answer).toBe('$1.26 \\times 10^5\\ \\text{J}$');
  });

  it('选择题明确字母矛盾（解答 A、脚本 B）仍拦截 answer_mismatch (#240)', async () => {
    const item = seed();
    insightStub.insight = { answer: 'A（$1.26 \\times 10^5\\ \\text{J}$）', solution: '1. 计算得 $1.26 \\times 10^5\\ \\text{J}$\n\n**答案：A**', uncertain: null, figures: [] };
    await readyInsight(item);
    const conflictingChoice = cloneScript(VALID_SCRIPT);
    conflictingChoice.answer = 'B';
    explainerStub.fallback = conflictingChoice;
    requestExplainer(item);
    await drainExplainerQueue();
    const row = getDb().prepare('SELECT status, error FROM item_explainer WHERE item_id = ?').get(item) as { status: string; error: string };
    expect(row).toEqual({ status: 'failed', error: 'answer_mismatch' });
    expect(ttsCalls).toHaveLength(0);
  });
});

describe('讲解视频：指纹变化（需求 8）', () => {
  it('解答答案变了 → 不再 ready，旧音频不再提供', async () => {
    const item = seed();
    await readyInsight(item);
    requestExplainer(item);
    await drainExplainerQueue();
    const ready = explainerState(item);
    expect(ready.state).toBe('ready');
    if (ready.state !== 'ready') return;
    const lineId = ready.script.lines[0]!.id;
    expect(explainerAudio(item, lineId)).not.toBeNull();
    getDb().prepare('UPDATE item_insight SET content_json = ? WHERE item_id = ?').run(JSON.stringify({ ...INSIGHT, answer: '99' }), item);
    expect(explainerState(item).state).not.toBe('ready');
    expect(explainerAudio(item, lineId)).toBeNull();
  });
});

describe('讲解视频：独立审查发现的问题（#206）', () => {
  it('当天额度把「失败后等自动再试」的那条也算上，不会超过 5 条', async () => {
    const items = seedMany(6);
    await drainInsightQueue();
    const insert = getDb().prepare('INSERT INTO item_explainer (id, item_id, basis_hash, status, attempts, ready_day, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)');
    items.slice(0, 4).forEach((item, i) => insert.run(`exp_ready_${i}`, item, `h${i}`, 'ready', 0, beijingToday(), now(), now()));
    // 等自动再试的那条用真实请求建（内容指纹要对得上当前解答；对不上的是过期条目，不占额度），再标成失败过一次。
    expect(requestExplainer(items[4]!).state).toBe('queued');
    getDb().prepare("UPDATE item_explainer SET status = 'failed', attempts = 1 WHERE item_id = ?").run(items[4]!);
    const blocked = requestExplainer(items[5]!) as { state: string; remainingToday: number };
    expect(blocked.state).toBe('limit');
    expect(blocked.remainingToday).toBe(0);
    expect(countRows('item_explainer', items[5]!)).toBe(0);
  });

  it('题目改过后重新生成：配音地址带新版本号，旧版本的配音删掉，旧条目留作额度计数', async () => {
    const item = seed();
    await readyInsight(item);
    requestExplainer(item);
    await drainExplainerQueue();
    const first = explainerState(item);
    expect(first.state).toBe('ready');
    if (first.state !== 'ready') return;
    const firstRow = (getDb().prepare("SELECT id FROM item_explainer WHERE item_id = ? AND status = 'ready'").get(item) as { id: string }).id;
    expect(first.audio[0]!.url).toContain(`?v=${firstRow}`);
    expect(countRows('item_explainer_audio')).toBeGreaterThan(0);

    getDb().prepare('UPDATE item_insight SET content_json = ? WHERE item_id = ?').run(JSON.stringify({ ...INSIGHT, solution: '1. 换一种列式\n2. 求解' }), item);
    expect(requestExplainer(item).state).toBe('queued');
    await drainExplainerQueue();
    const second = explainerState(item);
    expect(second.state).toBe('ready');
    if (second.state !== 'ready') return;
    const secondRow = (getDb().prepare("SELECT id FROM item_explainer WHERE item_id = ? AND status = 'ready'").get(item) as { id: string }).id;
    expect(secondRow).not.toBe(firstRow);
    // 同一句的地址变了，浏览器不会拿缓存里的旧配音来播。
    expect(second.audio[0]!.lineId).toBe(first.audio[0]!.lineId);
    expect(second.audio[0]!.url).not.toBe(first.audio[0]!.url);
    expect(second.audio[0]!.url).toContain(`?v=${secondRow}`);
    // 旧版本的配音删掉，旧条目标成 superseded，仍算今天的额度（两条都算）。
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM item_explainer_audio WHERE explainer_id = ?').get(firstRow) as { n: number }).n).toBe(0);
    expect((getDb().prepare('SELECT status FROM item_explainer WHERE id = ?').get(firstRow) as { status: string }).status).toBe('superseded');
    expect(second.remainingToday).toBe(3);
  });
});

describe('讲解视频：Codex 审查发现的问题（#208）', () => {
  it('因为「这一小时试得太多」失败的那条，过了一小时就能再生成', async () => {
    const mutableConfig = config as { explainerItemHourlyLimit: number };
    const saved = mutableConfig.explainerItemHourlyLimit;
    mutableConfig.explainerItemHourlyLimit = 3;
    try {
      const item = seed();
      await readyInsight(item);
      expect(requestExplainer(item).state).toBe('queued');
      // 排着的时候这道题已经试满 3 次：任务开始时被限，记成不可重试的失败。
      const insert = getDb().prepare('INSERT INTO item_explainer_attempt (id, item_id, day, created_at) VALUES (?,?,?,?)');
      for (let i = 0; i < 3; i += 1) insert.run(`exa_${i}`, item, beijingToday(), now());
      await drainExplainerQueue();
      expect(explainerState(item)).toMatchObject({ state: 'failed', retryable: false });
      // 一小时过去（尝试记录挪到两小时前）：恢复成可以生成，点了能排上。
      getDb().prepare('UPDATE item_explainer_attempt SET created_at = ? WHERE item_id = ?').run(new Date(Date.now() - 2 * 3600 * 1000).toISOString(), item);
      expect(explainerState(item).state).toBe('none');
      expect(requestExplainer(item).state).toBe('queued');
    } finally {
      mutableConfig.explainerItemHourlyLimit = saved;
    }
  });

  it('旧任务做完时，不删学生改题后刚排上的新请求', async () => {
    const item = seed();
    await readyInsight(item);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    const gated: ExplainerProvider = {
      writeExplainerScript: async request => {
        if (first) { first = false; await gate; }
        return explainerStub.writeExplainerScript(request);
      },
    };
    stopExplainer();
    stopExplainer = startExplainerQueue({ busy: () => busy, provider: gated, tts: ttsStub, intervalMs: 0 });
    expect(requestExplainer(item).state).toBe('queued');
    const running = drainExplainerQueue();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(explainerState(item).state).toBe('generating');
    // 学生改了题，解答变了，又点了生成：新请求排上。
    getDb().prepare('UPDATE item_insight SET content_json = ? WHERE item_id = ?').run(JSON.stringify({ ...INSIGHT, solution: '1. 改过的列式\n2. 求解' }), item);
    expect(requestExplainer(item).state).toBe('queued');
    const newer = (getDb().prepare("SELECT id FROM item_explainer WHERE item_id = ? AND status = 'queued'").get(item) as { id: string }).id;
    release();
    await running;
    // 旧任务过期作废；新请求还在并且被做完。
    const state = explainerState(item);
    expect(state.state).toBe('ready');
    if (state.state !== 'ready') return;
    expect(state.audio[0]!.url).toContain(`?v=${newer}`);
  });
});

describe('讲解视频：HTTP 接口', () => {
  it('POST 生成、GET 状态、音频路由返回正确字节与 content-type', async () => {
    const item = seed();
    await readyInsight(item);
    const post = await fetch(`${base}/s/api/items/${item}/explainer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
    expect(post.status).toBe(200);
    expect((await post.json() as { state: string }).state).toBe('queued');
    await drainExplainerQueue();
    const get = await fetch(`${base}/s/api/items/${item}/explainer`, { headers: { accept: 'application/json' } });
    const state = await get.json() as { state: string; script: ExplainerScript; audio: Array<{ lineId: string; url: string }> };
    expect(state.state).toBe('ready');
    const [l1, l2] = state.script.lines;
    const r1 = await fetch(`${base}/s/api/items/${item}/explainer/audio/${l1!.id}`);
    expect(r1.status).toBe(200);
    expect(r1.headers.get('content-type')).toContain('audio/wav');
    expect(r1.headers.get('cache-control')).toBe('private, max-age=86400');
    expect(Buffer.from(await r1.arrayBuffer())).toEqual(Buffer.from(`audio-${l1!.say}`));
    const r2 = await fetch(`${base}/s/api/items/${item}/explainer/audio/${l2!.id}`);
    expect(Buffer.from(await r2.arrayBuffer())).toEqual(Buffer.from(`audio-${l2!.say}`));
    // 非法 lineId 格式 → 404；格式合法但不是这句 → 404。
    expect((await fetch(`${base}/s/api/items/${item}/explainer/audio/zz99`)).status).toBe(404);
    expect((await fetch(`${base}/s/api/items/${item}/explainer/audio/h9`)).status).toBe(404);
    // state 里的 audio 地址按句子顺序。
    expect(state.audio.map(a => a.lineId)).toEqual(state.script.lines.map(l => l.id));
  });

  it('已有解答同时带核实备注和矛盾结论时，提醒保留，视频按答案栏生成（#328）', async () => {
    const item = seed();
    getDb().prepare("UPDATE evidence_record SET confidence_badge = 'low' WHERE item_id = ?").run(item);
    const note = '题干可能有笔误，请核对原题。';
    insightStub.insight = { ...INSIGHT, uncertain: note };
    await readyInsight(item);
    // 模拟历史解答。答案栏是 13，推导却以 42 结尾。
    const stored = { ...insightStub.insight, solution: '1. 列式\n2. 求解\n\n答案：42', images: 0 };
    getDb().prepare('UPDATE item_insight SET content_json = ? WHERE item_id = ?').run(JSON.stringify(stored), item);

    const url = `${base}/s/api/items/${item}`;
    const insightRes = await fetch(`${url}/insight`);
    const insight = await insightRes.json() as { state: string; answer: string; warnings: string[] };
    expect(insight.state).toBe('ready');
    expect(insight.answer).toBe('13');
    expect(insight.warnings).toContain(note);

    const before = await fetch(`${url}/explainer`);
    expect((await before.json() as { state: string }).state).toBe('none');

    const post = await fetch(`${url}/explainer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
    expect(post.status).toBe(200);
    expect((await post.json() as { state: string }).state).toBe('queued');
    expect(countRows('item_explainer', item)).toBe(1);

    await drainExplainerQueue();

    const getRes = await fetch(`${url}/explainer`);
    const state = await getRes.json() as { state: string; script: ExplainerScript; audio: Array<{ lineId: string; url: string }>; warnings: string[] };
    expect(state.state).toBe('ready');
    expect(state.script.answer).toBe('13');
    expect(state.warnings).toContain('识别出的题目文字可能有错，讲解以照片为准。');
    expect(countRows('item_explainer', item)).toBe(1);
    expect(ttsCalls).toHaveLength(state.script.lines.length);

    const first = state.script.lines[0]!;
    const audioRes = await fetch(`${base}${state.audio[0]!.url}`);
    expect(audioRes.status).toBe(200);
    expect(audioRes.headers.get('content-type')).toContain('audio/wav');
    expect(Buffer.from(await audioRes.arrayBuffer())).toEqual(Buffer.from(`audio-${first.say}`));
  });
});

describe('学段送进讲解请求（#330）', () => {
  it('默认初中：解答与讲解请求都带 stage 初中', async () => {
    const item = seed();
    await readyInsight(item);
    expect(insightStub.explains[0]!.stage).toBe('初中');
    requestExplainer(item);
    await drainExplainerQueue();
    expect(explainerStub.calls).toHaveLength(1);
    expect(explainerStub.calls[0]!.stage).toBe('初中');
  });

  it('题目分类改成高中：讲解请求带 stage 高中（不是常量）', async () => {
    const item = seed();
    await readyInsight(item);
    categoryForItem(item); // 首次读取落分类行（此时档案是初中）
    getDb().prepare("UPDATE item_category SET grade='高中' WHERE item_id=?").run(item);
    requestExplainer(item);
    await drainExplainerQueue();
    expect(explainerStub.calls).toHaveLength(1);
    expect(explainerStub.calls[0]!.stage).toBe('高中');
  });
});

describe('学段变更与讲解缓存（#330 审查）', () => {
  const changeGrade = (item: string, grade: '初中' | '高中'): string | null => {
    const category = categoryForItem(item);
    return editItemCategory(getDb(), ensureStudentProfile().id, item, { grade, subject: category.subject, chapter: category.chapter });
  };
  const hashesOf = (table: string, item: string): string[] =>
    (getDb().prepare(`SELECT basis_hash FROM ${table} WHERE item_id=?`).all(item) as Array<{ basis_hash: string }>).map(r => r.basis_hash);

  it('分类改学段：解答与讲解缓存墓碑化（账本行保留、孤儿配音清掉），重新生成带新学段，旧讲解转 superseded 计配额', async () => {
    const item = seed();
    await readyInsight(item);
    requestExplainer(item);
    await drainExplainerQueue();
    const readyState = explainerState(item);
    expect(readyState.state).toBe('ready');
    const before = readyState.state === 'ready' ? readyState.remainingToday : -1;
    expect(countRows('item_explainer_audio')).toBeGreaterThan(0);
    expect(changeGrade(item, '高中')).toBeNull();
    // 行保留但 hash 墓碑化（账本 intact）；墓碑行的配音没有地方再播放，blob 显式清掉（round 3）。
    expect(countRows('item_insight', item)).toBe(1);
    expect(countRows('item_explainer', item)).toBe(1);
    expect(hashesOf('item_insight', item).every(h => h.endsWith(':stage'))).toBe(true);
    expect(hashesOf('item_explainer', item).every(h => h.endsWith(':stage'))).toBe(true);
    expect(countRows('item_explainer_audio')).toBe(0);
    await drainInsightQueue();
    expect(insightStub.explains.at(-1)!.stage).toBe('高中');
    requestExplainer(item);
    await drainExplainerQueue();
    expect(explainerStub.calls.at(-1)!.stage).toBe('高中');
    const after = explainerState(item);
    expect(after.state).toBe('ready');
    expect(countRows('item_explainer_audio')).toBeGreaterThan(0); // 新讲解的配音
    // 旧 ready 行转 superseded（花费已发生，仍计配额）：remainingToday 比再就绪前少 1。
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM item_explainer WHERE item_id=? AND status='superseded'").get(item) as { n: number }).n).toBe(1);
    expect(after.state === 'ready' ? after.remainingToday : -1).toBe(before - 1);
  });

  it('切换学段不退还当日配额：ready 行墓碑化后 remainingToday 不增', async () => {
    const item = seed();
    await readyInsight(item);
    requestExplainer(item);
    await drainExplainerQueue();
    const readyState = explainerState(item);
    expect(readyState.state).toBe('ready');
    const before = readyState.state === 'ready' ? readyState.remainingToday : -1;
    expect(changeGrade(item, '高中')).toBeNull();
    expect(countRows('item_explainer', item)).toBe(1); // 墓碑保留，不是删除
    await drainInsightQueue(); // 解答按新学段重生成
    const after = explainerState(item);
    expect(after.state).toBe('none');
    expect(after.state === 'none' ? after.remainingToday : -1).toBe(before); // 配额不退还
  });

  it('生成期间改分类：讲解不持久化、不消耗尝试但计当日配额（blocked: explainer.stage_changed），之后按新学段重生成', async () => {
    const item = seed();
    await readyInsight(item);
    const initial = explainerState(item);
    expect(initial.state).toBe('none');
    const quota0 = initial.state === 'none' ? initial.remainingToday : -1;
    let changed = false;
    const original = explainerStub.writeExplainerScript.bind(explainerStub);
    explainerStub.writeExplainerScript = async request => {
      if (!changed) { changed = true; changeGrade(item, '高中'); }
      return original(request);
    };
    requestExplainer(item);
    await drainExplainerQueue();
    expect(explainerState(item).state).not.toBe('ready');
    // 生成中的行被墓碑化保留（不是 0 行），尝试退回，配音没落库。
    expect(countRows('item_explainer', item)).toBe(1);
    expect(hashesOf('item_explainer', item).every(h => h.endsWith(':stage'))).toBe(true);
    // 墓碑行转 superseded，不留永不回收的 generating 残留（round 3）。
    expect((getDb().prepare("SELECT status FROM item_explainer WHERE item_id=?").get(item) as { status: string }).status).toBe('superseded');
    expect(countRows('item_explainer_attempt', item)).toBe(0);
    expect(countRows('item_explainer_audio')).toBe(0);
    const blocked = listTraces(process.env.SEL_DATA_DIR!, { kind: 'explainer', outcome: 'blocked' }).find(t => t.entityId === item);
    expect(blocked?.ruleCode).toBe('explainer.stage_changed');
    // 解答按新学段重生成后，重新请求讲解能按新学段就绪。
    await drainInsightQueue();
    expect(insightStub.explains.at(-1)!.stage).toBe('高中');
    // 丢弃的调用花费已发生：ready_day 记今天，当日配额减 1（尝试与配额是两本账，round 4）。
    const midState = explainerState(item);
    expect(midState.state).toBe('none');
    expect(midState.state === 'none' ? midState.remainingToday : -1).toBe(quota0 - 1);
    requestExplainer(item);
    await drainExplainerQueue();
    expect(explainerStub.calls.at(-1)!.stage).toBe('高中');
    const finalState = explainerState(item);
    expect(finalState.state).toBe('ready');
    expect(finalState.state === 'ready' ? finalState.remainingToday : -1).toBe(quota0 - 2);
  });

  it('守卫重新发起：insight 仍就绪时同一轮队列按新学段重新生成（requestExplainer 不是死代码）', async () => {
    const item = seed();
    await readyInsight(item);
    const original = explainerStub.writeExplainerScript.bind(explainerStub);
    explainerStub.writeExplainerScript = async request => {
      // 直接改分类（解答缓存未墓碑化、仍就绪）：守卫退尝试后应自动重新发起并同一轮做完。
      getDb().prepare("UPDATE item_category SET grade='高中' WHERE item_id=?").run(item);
      return original(request);
    };
    requestExplainer(item);
    await drainExplainerQueue();
    expect(explainerStub.calls.map(r => r.stage)).toEqual(['初中', '高中']);
    expect(explainerState(item).state).toBe('ready');
    expect(countRows('item_explainer_attempt', item)).toBe(1); // 只有成功那次计尝试
  });

  it('生成期间改走又改回：学段回到原值但 basis 已失效 → 退尝试并记 blocked', async () => {
    const item = seed();
    await readyInsight(item);
    const original = explainerStub.writeExplainerScript.bind(explainerStub);
    explainerStub.writeExplainerScript = async request => {
      await new Promise(resolve => setTimeout(resolve, 5)); // 保证 updated_at（毫秒）与 run 开头不同
      changeGrade(item, '高中');
      changeGrade(item, '初中');
      return original(request);
    };
    requestExplainer(item);
    await drainExplainerQueue();
    expect(countRows('item_explainer_attempt', item)).toBe(0); // 改走改回也退尝试
    expect(countRows('item_explainer', item)).toBe(0); // 过期行删掉（从未 ready，无配额价值）
    const blocked = listTraces(process.env.SEL_DATA_DIR!, { kind: 'explainer', outcome: 'blocked' }).find(t => t.entityId === item);
    expect(blocked?.ruleCode).toBe('explainer.stage_changed');
  });

  it('生成期间只改学科（学段没变）：既有 expired 语义，不退尝试、不记 stage_changed', async () => {
    const item = seed();
    await readyInsight(item);
    const original = explainerStub.writeExplainerScript.bind(explainerStub);
    explainerStub.writeExplainerScript = async request => {
      const category = categoryForItem(item);
      editItemCategory(getDb(), ensureStudentProfile().id, item, { grade: category.grade, subject: '物理', chapter: category.chapter });
      // 改题干让 basis 失效（只改学科本身不动 basis）：过期判定不能把学科编辑误判成学段变化。
      getDb().prepare('UPDATE evidence_record SET content_json=?, updated_at=? WHERE item_id=?')
        .run(JSON.stringify(evidence('改题：一共握了 105 次手，求 n。')), now(), item);
      return original(request);
    };
    requestExplainer(item);
    await drainExplainerQueue();
    expect(countRows('item_explainer_attempt', item)).toBe(1); // 不退尝试
    expect(countRows('item_explainer', item)).toBe(0); // 过期行删掉
    const blocked = listTraces(process.env.SEL_DATA_DIR!, { kind: 'explainer', outcome: 'blocked' }).find(t => t.entityId === item && t.ruleCode === 'explainer.stage_changed');
    expect(blocked).toBeUndefined(); // 不记 stage_changed
  });

  it('生成期间题目被删：不记 model_failed、trace 跳过', async () => {
    const item = seed();
    await readyInsight(item);
    const original = explainerStub.writeExplainerScript.bind(explainerStub);
    explainerStub.writeExplainerScript = async request => {
      getDb().prepare('DELETE FROM error_item WHERE id=?').run(item);
      return original(request);
    };
    requestExplainer(item);
    await drainExplainerQueue();
    expect(listTraces(process.env.SEL_DATA_DIR!, { kind: 'explainer', q: item })).toHaveLength(0);
  });
});

describe('按小问序号取图（#331）', () => {
  it('动点图经队列与缓存后仍可从沙箱打开，并给小程序提供真实的 PNG 首帧', async () => {
    const item = seed('点 P 在以 B 为圆心、半径为 2 的圆上运动，求 P 到直线 AB 的最大距离。');
    insightStub.insight = validateInsight({
      answer: '2', solution: '圆心在直线上，最大距离等于半径。\n\n**答案：2**', uncertain: null,
      figures: [{ part: '整题', kind: 'motion', points: [{ name: 'A', x: 0, y: 0, z: 0 }, { name: 'B', x: 4, y: 0, z: 0 }],
        edges: [], motion: { path: 'circle', from: 'B', to: null, radius: 2, point: 'P', start: 45,
          pivot: null, degrees: 0, image: null, centerImage: null, line: ['A', 'B'], foot: null } }],
    });
    await readyInsight(item);
    const url = `${base}/s/api/items/${item}`;
    const web = await fetch(`${url}/figure/0`);
    expect(web.status).toBe(200);
    expect(web.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
    expect(await web.text()).toContain('最远位置');
    const data = await (await fetch(`${url}/figure-data`)).json() as { svgPngUrl: string };
    expect(data.svgPngUrl).toContain('/figure-svg.png?v=');
    const png = await fetch(base + data.svgPngUrl);
    expect(png.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await png.arrayBuffer()).subarray(1, 4).toString()).toBe('PNG');
    expect(insightStub.explains).toHaveLength(1);
  });

  it('figure/<i> 回该小问的沙箱页；kind none、越界、非整数序号都 404', async () => {
    const item = seed();
    insightStub.insight = { ...INSIGHT, figures: [
      { part: '(1)', kind: 'html', html: '<svg id="g"></svg>', caption: null },
      { part: '(2)', kind: 'none', caption: '纯计算，看图无益' },
    ] };
    await readyInsight(item);
    const ok = await fetch(`${base}/s/api/items/${item}/figure/0?v=abc`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toContain('text/html');
    expect(ok.headers.get('content-security-policy')).toContain('sandbox');
    expect(await ok.text()).toContain('<svg id="g"></svg>');
    expect((await fetch(`${base}/s/api/items/${item}/figure/1`)).status).toBe(404); // kind none 没有图
    expect((await fetch(`${base}/s/api/items/${item}/figure/2`)).status).toBe(404); // 越界
    expect((await fetch(`${base}/s/api/items/${item}/figure/x`)).status).toBe(404); // 非整数
    expect((await fetch(`${base}/s/api/items/${item}/figure/-1`)).status).toBe(404);
  });
});
