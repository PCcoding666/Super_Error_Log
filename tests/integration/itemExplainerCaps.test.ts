/**
 * 讲解视频的服务端调整（issue #206 part 2）：
 * - 就绪讲解带 warnings（题目识别置信度 low 时提示「讲解以照片为准」）；
 * - 尝试次数上限：每题最近一小时 3 次、每个学生每个北京自然日 10 次（自动重试同样受限），被限失败且不可重试；
 * - 失败不占「每天 5 条就绪」额度。
 * 合成学习记录 + 确定性模型/配音桩，不调真实模型、不连网络、不读 .env 与 data/。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Evidence, Insight } from '../../src/ai/evidence.js';
import type { AnswerPhotoRequest, ExplainerProvider, ExplainerRequest, InsightProvider, InsightRequest } from '../../src/ai/provider.js';
import { MockAiProvider } from '../../src/ai/mockProvider.js';
import { config } from '../../src/config.js';
import { getDb, newId, now } from '../../src/db/connection.js';
import { drainInsightQueue, insightState, requestInsight, resetInsightQueueForTest, startInsightQueue } from '../../src/v2/insightService.js';
import { drainExplainerQueue, explainerState, requestExplainer, resetExplainerQueueForTest, setTtsRetryDelayForTest, startExplainerQueue } from '../../src/v2/explainerService.js';
import type { SynthesizedAudio } from '../../src/ai/tts.js';
import { clearPracticeFixtures, seedPracticeItems } from '../helpers/practiceTask.js';

const INSIGHT: Insight = { answer: '13', solution: '1. 列式\n2. 求解', uncertain: null, figure: null };
const QUESTION = '有 n 家公司，每两家公司握一次手，一共握了 78 次手，求 n。';

function evidence(): Evidence {
  return {
    version: 1, questionNumber: '1', questionText: QUESTION, subject: '数学', chapter: '', knowledgeTags: ['方程'], questionType: '计算',
    questionRegion: { x: 0, y: 0, width: 1, height: 1 }, requiresDiagram: false, regions: [],
    observations: [{ id: 'o1', kind: 'student_work', text: 'n=13', regionId: null, confidence: 0.9 }], uncertainties: [],
  };
}
function seed(badge: 'ok' | 'low' = 'ok'): string {
  const [item] = seedPracticeItems(1);
  getDb().prepare('INSERT INTO evidence_record (item_id, content_json, confidence_badge, updated_at) VALUES (?,?,?,?)').run(item!, JSON.stringify(evidence()), badge, now());
  return item!;
}
function countAttempts(itemId?: string): number {
  const stmt = itemId ? getDb().prepare('SELECT COUNT(*) AS n FROM item_explainer_attempt WHERE item_id = ?') : getDb().prepare('SELECT COUNT(*) AS n FROM item_explainer_attempt');
  return ((itemId ? stmt.get(itemId) : stmt.get()) as { n: number }).n;
}
/** 记一次尝试（day 用北京自然日）。 */
function addAttempt(itemId: string, day?: string, createdAt?: string): void {
  const beijing = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  getDb().prepare('INSERT INTO item_explainer_attempt (id, item_id, day, created_at) VALUES (?,?,?,?)').run(newId('exa'), itemId, day ?? beijing, createdAt ?? now());
}

const RUN = { model: 'stub', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 0, thinking: false as const, promptVersion: 'stub' };
class StubInsight implements InsightProvider {
  async explainItem(_request: InsightRequest) { return { value: INSIGHT, run: { stage: 'explain' as const, ...RUN } }; }
  async readAnswerPhoto(_request: AnswerPhotoRequest) { return { value: { found: true, text: 'x' }, run: { stage: 'answer_read' as const, ...RUN } }; }
}
class StubExplainer implements ExplainerProvider {
  calls: ExplainerRequest[] = [];
  invalid = false;
  async writeExplainerScript(request: ExplainerRequest) {
    this.calls.push(request);
    const value = this.invalid ? { version: 1, title: '缺字段' } : (await new MockAiProvider().writeExplainerScript(request)).value;
    return { value, run: { stage: 'explainer' as const, ...RUN } };
  }
}
const stubTts = async (text: string): Promise<SynthesizedAudio> => ({ mime: 'audio/wav', audio: Buffer.from(`audio-${text}`) });

const DEFAULT_HOURLY_LIMIT = config.explainerItemHourlyLimit;
const DEFAULT_DAILY_ATTEMPT_LIMIT = config.explainerStudentDailyAttemptLimit;
const mutableConfig = config as { explainerItemHourlyLimit: number; explainerStudentDailyAttemptLimit: number };

let explainer: StubExplainer;
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-02T02:00:00Z'), toFake: ['Date'] });
  mutableConfig.explainerItemHourlyLimit = 3;
  mutableConfig.explainerStudentDailyAttemptLimit = 10;
  setTtsRetryDelayForTest(0);
  startInsightQueue({ busy: () => false, intervalMs: 0, provider: new StubInsight(), backfillDays: 30 });
  explainer = new StubExplainer();
  startExplainerQueue({ busy: () => false, intervalMs: 0, provider: explainer, tts: stubTts });
});
afterEach(() => {
  mutableConfig.explainerItemHourlyLimit = DEFAULT_HOURLY_LIMIT;
  mutableConfig.explainerStudentDailyAttemptLimit = DEFAULT_DAILY_ATTEMPT_LIMIT;
  resetExplainerQueueForTest();
  resetInsightQueueForTest();
  clearPracticeFixtures();
  getDb().prepare('DELETE FROM item_insight').run();
  getDb().prepare('DELETE FROM item_explainer_attempt').run();
  vi.useRealTimers();
});

/** 走真实解答队列把这道题的 AI 解答做好（讲解只依赖解答就绪）。 */
async function readyInsight(itemId: string): Promise<void> {
  requestInsight(itemId);
  await drainInsightQueue();
  if (insightState(itemId).state !== 'ready') throw new Error('insight 没就绪');
}

describe('就绪讲解的 warnings（识别置信度 low）', () => {
  it('badge 为 low 时带「讲解以照片为准」；ok 时 warnings 为空', async () => {
    const low = seed('low');
    const ok = seed('ok');
    await readyInsight(low);
    await readyInsight(ok);
    requestExplainer(low);
    requestExplainer(ok);
    await drainExplainerQueue();
    const lowState = explainerState(low);
    const okState = explainerState(ok);
    expect(lowState.state).toBe('ready');
    expect(okState.state).toBe('ready');
    if (lowState.state === 'ready') expect(lowState.warnings).toEqual(['识别出的题目文字可能有错，讲解以照片为准。']);
    if (okState.state === 'ready') expect(okState.warnings).toEqual([]);
  });
});

describe('尝试次数上限：每题每小时 3 次', () => {
  it('开始一次后台任务记一行尝试；失败自动再试也记；失败不占每天 5 条额度', async () => {
    const item = seed();
    await readyInsight(item);
    explainer.invalid = true; // 脚本校验不过 → 失败 → 自动再试一次（每次任务先写一版再修一版，共 2 次调用）
    requestExplainer(item);
    await drainExplainerQueue();
    expect(explainer.calls.length).toBe(4);
    expect(countAttempts(item)).toBe(2); // 两次后台任务各记一行
    const state = explainerState(item);
    expect(state.state).toBe('failed');
    if (state.state === 'failed') expect(state.remainingToday).toBe(5);
  });

  it('最近一小时已有 3 次尝试：第 4 次被拒（failed、不可重试），别的题不受影响', async () => {
    const item = seed();
    const other = seed();
    await readyInsight(item);
    await readyInsight(other);
    addAttempt(item); addAttempt(item); addAttempt(item);
    const state = requestExplainer(item);
    expect(state).toMatchObject({ state: 'failed', retryable: false, message: '这道题这一小时试得太多了，过一会儿再试。' });
    // 被拒不落排队行：再查这道题还是「没生成」，但尝试次数已满，再点仍被拒。
    expect(explainerState(item).state).toBe('none');
    expect(requestExplainer(item)).toMatchObject({ state: 'failed', retryable: false });
    expect(requestExplainer(other).state).toBe('queued');
  });

  it('一小时前的尝试不计入；排着队的任务开始时被限同样失败、不调模型', async () => {
    const item = seed();
    await readyInsight(item);
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    addAttempt(item, undefined, old); addAttempt(item, undefined, old); addAttempt(item, undefined, old);
    expect(requestExplainer(item).state).toBe('queued');
    await drainExplainerQueue();
    expect(explainerState(item).state).toBe('ready');

    const item2 = seed();
    await readyInsight(item2);
    requestExplainer(item2);
    addAttempt(item2); addAttempt(item2); addAttempt(item2);
    explainer.calls.length = 0;
    await drainExplainerQueue();
    expect(explainer.calls.length).toBe(0);
    expect(explainerState(item2)).toMatchObject({ state: 'failed', retryable: false, message: '这道题这一小时试得太多了，过一会儿再试。' });
  });
});

describe('尝试次数上限：每个学生每个北京自然日 10 次', () => {
  // 16:00:01Z 刚过：UTC 还是 12-02，北京已经是 12-03。
  beforeEach(() => { vi.setSystemTime(new Date('2026-12-02T16:00:01Z')); });

  it('今天（北京日）已有 10 次尝试：再请求被拒（failed、不可重试），额度不减', async () => {
    const items = seedPracticeItems(6);
    for (const item of items) {
      getDb().prepare('INSERT INTO evidence_record (item_id, content_json, confidence_badge, updated_at) VALUES (?,?,?,?)').run(item, JSON.stringify(evidence()), 'ok', now());
      await readyInsight(item);
    }
    // 前 5 题各 2 次（每题都没到每小时 3 次），day 记北京今天 12-03。
    for (const item of items.slice(0, 5)) { addAttempt(item, '2026-12-03'); addAttempt(item, '2026-12-03'); }
    const state = requestExplainer(items[5]!);
    expect(state).toMatchObject({ state: 'failed', retryable: false, message: '今天生成得太多了，明天再来。' });
    if (state.state === 'failed') expect(state.remainingToday).toBe(5);
  });

  it('按北京自然日而不是 UTC 日：昨天（北京 12-02）的 10 次不算今天', async () => {
    const item = seed();
    const other = seed();
    await readyInsight(item);
    await readyInsight(other);
    // 10 次都记在北京 12-02（UTC 日也是 12-02），且是一小时前以前（不触发每小时限）：若按 UTC 日算就会误限。
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    for (let i = 0; i < 10; i += 1) addAttempt(i % 2 ? item : other, '2026-12-02', old);
    expect(requestExplainer(item).state).toBe('queued');
  });

  it('测试阶段默认配置为 0（不限制）：超过 3 次/小时与 10 次/天仍正常排队生成 (#253)', async () => {
    expect(DEFAULT_HOURLY_LIMIT).toBe(0);
    expect(DEFAULT_DAILY_ATTEMPT_LIMIT).toBe(0);
    mutableConfig.explainerItemHourlyLimit = DEFAULT_HOURLY_LIMIT;
    mutableConfig.explainerStudentDailyAttemptLimit = DEFAULT_DAILY_ATTEMPT_LIMIT;
    const item = seed();
    await readyInsight(item);
    for (let i = 0; i < 12; i += 1) addAttempt(item);
    expect(requestExplainer(item).state).toBe('queued');
    await drainExplainerQueue();
    expect(explainerState(item).state).toBe('ready');
  });
});
