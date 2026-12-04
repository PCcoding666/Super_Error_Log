/**
 * issue #206 part 3：小挑战（变式题）答案的独立验算。
 * 脚本通过校验、答案一致、长度合格之后，checkChallenge 与配音并行跑：
 * 验算通过才就绪；不通过丢掉配音、带 fixErrors 换一版脚本再验一次；还不行 failed(challenge_wrong)。
 * 验算调用抛错或形状不对一律算失败，不能当成「通过」。
 * 合成学习记录 + 确定性模型/配音桩（统计调用次数），不调真实模型、不连网络、不读 .env 与 data/。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Evidence, Insight } from '../../src/ai/evidence.js';
import type { AnswerPhotoRequest, ChallengeCheckRequest, ExplainerProvider, ExplainerRequest, InsightProvider, InsightRequest } from '../../src/ai/provider.js';
import { AiError } from '../../src/ai/errors.js';
import { MockAiProvider } from '../../src/ai/mockProvider.js';
import type { SynthesizedAudio } from '../../src/ai/tts.js';
import { getDb, now } from '../../src/db/connection.js';
import { drainInsightQueue, insightState, resetInsightQueueForTest, startInsightQueue } from '../../src/v2/insightService.js';
import {
  drainExplainerQueue, explainerAudio, explainerState, requestExplainer, resetExplainerQueueForTest, setTtsRetryDelayForTest, startExplainerQueue,
} from '../../src/v2/explainerService.js';
import type { ExplainerScene, ExplainerScript } from '../../src/explainer/script.js';
import { clearPracticeFixtures, seedPracticeItems } from '../helpers/practiceTask.js';

const INSIGHT: Insight = { answer: '13', solution: '1. 列式\n2. 求解', mistake: null, cause: null, uncertain: null, figure: null };
const QUESTION = '有 n 家公司，每两家公司握一次手，一共握了 78 次手，求 n。';

function evidence(): Evidence {
  return {
    version: 1, questionNumber: '1', questionText: QUESTION, subject: '数学', chapter: '', knowledgeTags: ['方程'], questionType: '计算',
    questionRegion: { x: 0, y: 0, width: 1, height: 1 }, requiresDiagram: false, regions: [],
    observations: [{ id: 'o1', kind: 'student_work', text: 'n=13', regionId: null, confidence: 0.9 }], uncertainties: [],
  };
}
function seed(): string {
  const [item] = seedPracticeItems(1);
  getDb().prepare('INSERT INTO evidence_record (item_id, content_json, confidence_badge, updated_at) VALUES (?,?,?,?)').run(item!, JSON.stringify(evidence()), 'ok', now());
  return item!;
}
function countRows(table: string): number {
  return (getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}
const cloneScript = (s: unknown): ExplainerScript => JSON.parse(JSON.stringify(s)) as ExplainerScript;
const challengeOf = (s: ExplainerScript): Extract<ExplainerScene, { type: 'challenge' }> =>
  s.scenes.find((scene): scene is Extract<ExplainerScene, { type: 'challenge' }> => scene.type === 'challenge')!;
const lineOf = (s: ExplainerScript, id: string) => s.lines.find(l => l.id === id)!;

const RUN = { model: 'stub', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 0, thinking: false as const, promptVersion: 'stub' };
class StubInsight implements InsightProvider {
  async explainItem(_request: InsightRequest) { return { value: INSIGHT, run: { stage: 'explain' as const, ...RUN } }; }
  async readAnswerPhoto(_request: AnswerPhotoRequest) { return { value: { found: true, text: 'x' }, run: { stage: 'answer_read' as const, ...RUN } }; }
}
/** 脚本桩 + 可编排的验算桩：checkQueue 逐个消费（Error 实例则抛出），用完走 checkFallback；checkHook 可整体接管（并行测试用）。 */
class StubExplainer implements ExplainerProvider {
  calls: ExplainerRequest[] = [];
  queue: unknown[] = [];
  fallback: unknown;
  checkCalls: ChallengeCheckRequest[] = [];
  checkQueue: unknown[] = [];
  checkFallback: unknown = { solved: 'x=4', correct: true, reason: 'ok' };
  checkHook: ((request: ChallengeCheckRequest) => Promise<unknown>) | null = null;
  constructor(fallback: unknown) { this.fallback = fallback; }
  async writeExplainerScript(request: ExplainerRequest) {
    this.calls.push(request);
    const value = this.queue.length ? this.queue.shift() : this.fallback;
    return { value, run: { stage: 'explainer' as const, ...RUN } };
  }
  async checkChallenge(request: ChallengeCheckRequest) {
    this.checkCalls.push(request);
    if (this.checkHook) return { value: await this.checkHook(request), run: { stage: 'explainer_check' as const, ...RUN } };
    const next = this.checkQueue.length ? this.checkQueue.shift() : this.checkFallback;
    if (next instanceof Error) throw next;
    return { value: next, run: { stage: 'explainer_check' as const, ...RUN } };
  }
}

let VALID_SCRIPT: ExplainerScript;
/** 第二版脚本：小挑战换了数字（答案 x=6），揭晓句 x2 的文字不同 → 配音字节也不同。 */
let SECOND_SCRIPT: ExplainerScript;
let insightStub: StubInsight;
let explainerStub: StubExplainer;
let ttsCalls: string[];
let ttsImpl: (text: string) => Promise<SynthesizedAudio>;
let stopInsight: () => void = () => undefined;
let stopExplainer: () => void = () => undefined;

beforeAll(async () => {
  const mock = new MockAiProvider();
  const ctx = { questionNumber: '1', questionText: QUESTION, subject: '数学' as const, chapter: '', knowledgeTags: ['方程'], questionType: '计算', requiresDiagram: false, observations: [], uncertainties: [] };
  VALID_SCRIPT = (await mock.writeExplainerScript({ context: ctx, insight: { answer: '13', solution: 's', mistake: null }, background: true })).value as ExplainerScript;
  SECOND_SCRIPT = cloneScript(VALID_SCRIPT);
  const challenge = challengeOf(SECOND_SCRIPT);
  challenge.question = '如果 x+3=9，x 等于几？';
  challenge.answer = 'x=6';
  challenge.work = 'x+3=9';
  const x2 = lineOf(SECOND_SCRIPT, 'x2');
  x2.say = '答案是 x 等于六，算式是 x 加三等于九。';
  x2.sub = '答案 x=6，x+3=9';
});

beforeEach(() => {
  clearPracticeFixtures();
  resetInsightQueueForTest();
  resetExplainerQueueForTest();
  setTtsRetryDelayForTest(0);
  insightStub = new StubInsight();
  explainerStub = new StubExplainer(VALID_SCRIPT);
  ttsCalls = [];
  // 每句配音字节由句子文字决定；两版脚本的 x2 文字不同，字节随之不同。
  ttsImpl = async (text: string) => { ttsCalls.push(text); return { mime: 'audio/wav', audio: Buffer.from(`audio-${text}`) }; };
  stopInsight = startInsightQueue({ busy: () => false, provider: insightStub, intervalMs: 0, backfillDays: 30 });
  stopExplainer = startExplainerQueue({ busy: () => false, provider: explainerStub, tts: text => ttsImpl(text), intervalMs: 0 });
});
afterEach(() => {
  stopInsight(); stopExplainer();
  getDb().prepare('DELETE FROM item_insight').run();
  getDb().prepare('DELETE FROM item_explainer_attempt').run();
  vi.useRealTimers();
});

/** 把一道题的 AI 解答生成到就绪。 */
async function readyInsight(item: string): Promise<void> {
  await drainInsightQueue();
  expect(insightState(item).state).toBe('ready');
}

describe('小挑战验算：通过才就绪', () => {
  it('验算说对 → ready；checkChallenge 收到的恰好是脚本里的小挑战 question/answer/work', async () => {
    const item = seed();
    await readyInsight(item);
    requestExplainer(item);
    await drainExplainerQueue();
    expect(explainerState(item).state).toBe('ready');
    expect(explainerStub.checkCalls).toHaveLength(1);
    const challenge = challengeOf(VALID_SCRIPT);
    expect(explainerStub.checkCalls[0]).toEqual({
      subject: '数学', questionText: QUESTION,
      challenge: { question: challenge.question, answer: challenge.answer, work: challenge.work },
      background: true,
    });
  });
});

describe('小挑战验算：不对就换一版脚本', () => {
  it('第一次不对（solved=v0*sqrt((M+m)/M)）、第二次对 → fixErrors 带验算结果，存的是第二版的配音字节', async () => {
    const item = seed();
    await readyInsight(item);
    explainerStub.queue = [VALID_SCRIPT, SECOND_SCRIPT];
    explainerStub.checkQueue = [
      { solved: 'v0*sqrt((M+m)/M)', correct: false, reason: '只在 M=m 时成立' },
      { solved: 'x=6', correct: true, reason: 'ok' },
    ];
    requestExplainer(item);
    await drainExplainerQueue();
    const state = explainerState(item);
    expect(state.state).toBe('ready');
    // 第二次脚本调用带着验算结果回去。
    expect(explainerStub.calls).toHaveLength(2);
    const fixErrors = explainerStub.calls[1]!.fixErrors!.join(' ');
    expect(fixErrors).toContain('验算');
    expect(fixErrors).toContain('v0*sqrt((M+m)/M)');
    // 两次验算分别收到两版脚本的小挑战。
    expect(explainerStub.checkCalls).toHaveLength(2);
    expect(explainerStub.checkCalls[0]!.challenge.answer).toBe(challengeOf(VALID_SCRIPT).answer);
    expect(explainerStub.checkCalls[1]!.challenge.answer).toBe(challengeOf(SECOND_SCRIPT).answer);
    if (state.state !== 'ready') return;
    // 存的是第二版脚本：小挑战答案换了，每句配音字节都是第二版文字的。
    expect(challengeOf(state.script).answer).toBe('x=6');
    const secondX2 = lineOf(SECOND_SCRIPT, 'x2').say;
    const firstX2 = lineOf(VALID_SCRIPT, 'x2').say;
    expect(secondX2).not.toBe(firstX2);
    expect(explainerAudio(item, 'x2')!.audio).toEqual(Buffer.from(`audio-${secondX2}`));
    expect(explainerAudio(item, 'x2')!.audio).not.toEqual(Buffer.from(`audio-${firstX2}`));
    for (const line of state.script.lines) {
      expect(explainerAudio(item, line.id)!.audio, `line ${line.id}`).toEqual(Buffer.from(`audio-${line.say}`));
    }
  });

  it('两次都不对 → failed(challenge_wrong)、文案固定、不存音频、每天额度不减', async () => {
    const item = seed();
    await readyInsight(item);
    const wrong = { solved: 'v0*sqrt((M+m)/M)', correct: false, reason: '只在 M=m 时成立' };
    explainerStub.checkQueue = [wrong, wrong];
    explainerStub.checkFallback = wrong;
    requestExplainer(item);
    await drainExplainerQueue();
    const state = explainerState(item) as { state: string; message: string; retryable: boolean; remainingToday: number };
    expect(state.state).toBe('failed');
    expect(state.message).toBe('小挑战的答案没通过验算，没有生成。');
    expect(state.retryable).toBe(true);
    expect(state.remainingToday).toBe(5);
    expect(countRows('item_explainer_audio')).toBe(0);
    const row = getDb().prepare('SELECT error FROM item_explainer WHERE item_id = ?').get(item) as { error: string };
    expect(row.error).toBe('challenge_wrong');
  });
});

describe('小挑战验算：抛错或形状不对不能当成通过', () => {
  it('验算抛 AiError → failed（按错误 kind），不存音频', async () => {
    const item = seed();
    await readyInsight(item);
    explainerStub.checkFallback = new AiError('timeout', '验算超时');
    requestExplainer(item);
    await drainExplainerQueue();
    const state = explainerState(item);
    expect(state.state).toBe('failed');
    expect(countRows('item_explainer_audio')).toBe(0);
    const row = getDb().prepare('SELECT error FROM item_explainer WHERE item_id = ?').get(item) as { error: string };
    expect(row.error).toBe('timeout');
  });

  it('验算返回 { correct: "yes" }（形状不对）→ failed(invalid_json)，不存音频', async () => {
    const item = seed();
    await readyInsight(item);
    explainerStub.checkFallback = { correct: 'yes' };
    requestExplainer(item);
    await drainExplainerQueue();
    const state = explainerState(item);
    expect(state.state).toBe('failed');
    expect(countRows('item_explainer_audio')).toBe(0);
    const row = getDb().prepare('SELECT error FROM item_explainer WHERE item_id = ?').get(item) as { error: string };
    expect(row.error).toBe('invalid_json');
  });
});

describe('小挑战验算：与配音并行', () => {
  it('验算等配音开始、配音等验算开始（各自 2 秒保险超时）：顺序实现会死锁，并行才就绪', async () => {
    const item = seed();
    await readyInsight(item);
    let checkStarted = false;
    let ttsStarted = false;
    let releaseCheck!: () => void;
    let releaseTts!: () => void;
    const checkGate = new Promise<void>(resolve => { releaseCheck = resolve; });
    const ttsGate = new Promise<void>(resolve => { releaseTts = resolve; });
    const withTimeout = <T,>(p: Promise<T>, label: string): Promise<T> => new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(label)), 2000);
      p.then(v => { clearTimeout(timer); resolve(v); }, e => { clearTimeout(timer); reject(e); });
    });
    explainerStub.checkHook = async () => {
      checkStarted = true;
      releaseCheck();
      await withTimeout(ttsGate, '验算在等配音开始：先验算后配音的顺序实现会在这里超时');
      return { solved: 'x=4', correct: true, reason: 'ok' };
    };
    ttsImpl = async (text: string) => {
      if (!ttsStarted) { ttsStarted = true; releaseTts(); }
      await withTimeout(checkGate, '配音在等验算开始：先配音后验算的顺序实现会在这里超时');
      ttsCalls.push(text);
      return { mime: 'audio/wav', audio: Buffer.from(`audio-${text}`) };
    };
    requestExplainer(item);
    await drainExplainerQueue();
    expect(checkStarted).toBe(true);
    expect(ttsStarted).toBe(true);
    expect(explainerState(item).state).toBe('ready');
  });
});

describe('小挑战验算：mock 全流程', () => {
  it('MockAiProvider 自带验算（认可给出的答案）：完整 mock 跑仍能就绪', async () => {
    stopExplainer();
    stopExplainer = startExplainerQueue({ busy: () => false, provider: new MockAiProvider(), tts: text => ttsImpl(text), intervalMs: 0 });
    const item = seed();
    await readyInsight(item);
    requestExplainer(item);
    await drainExplainerQueue();
    expect(explainerState(item).state).toBe('ready');
    expect(countRows('item_explainer_audio')).toBeGreaterThan(0);
  });
});
