/**
 * 讲解视频服务端：2026-12-07 Qoder（Qwen4-Max）独立审查发现的三处问题。
 * - 一句配音重试完仍失败，其余并行的不再开始新的配音请求；
 * - 改题后解答没了的排队讲解，不再永久占掉每天 5 条的名额；
 * - 名额让给前台（PreemptedError）不计入尝试次数。
 * 合成学习记录 + 确定性模型/配音桩，不调真实模型、不连网络、不读 .env 与 data/。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Evidence, Insight } from '../../src/ai/evidence.js';
import type { AnswerPhotoRequest, ExplainerProvider, ExplainerRequest, InsightProvider, InsightRequest } from '../../src/ai/provider.js';
import { MockAiProvider } from '../../src/ai/mockProvider.js';
import { getDb, now } from '../../src/db/connection.js';
import { drainInsightQueue, insightState, requestInsight, resetInsightQueueForTest, startInsightQueue } from '../../src/v2/insightService.js';
import { drainExplainerQueue, explainerQueueBusy, explainerState, requestExplainer, resetExplainerQueueForTest, setTtsRetryDelayForTest, startExplainerQueue } from '../../src/v2/explainerService.js';
import { PreemptedError } from '../../src/studentHost/parentPermit.js';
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
function seed(): string {
  const [item] = seedPracticeItems(1);
  getDb().prepare('INSERT INTO evidence_record (item_id, content_json, confidence_badge, updated_at) VALUES (?,?,?,?)').run(item!, JSON.stringify(evidence()), 'ok', now());
  return item!;
}
function countAttempts(itemId: string): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM item_explainer_attempt WHERE item_id = ?').get(itemId) as { n: number }).n;
}
function rowStatus(itemId: string): string | undefined {
  return (getDb().prepare('SELECT status FROM item_explainer WHERE item_id = ? ORDER BY rowid DESC LIMIT 1').get(itemId) as { status: string } | undefined)?.status;
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const RUN = { model: 'stub', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 0, thinking: false as const, promptVersion: 'stub' };
class StubInsight implements InsightProvider {
  async explainItem(_request: InsightRequest) { return { value: INSIGHT, run: { stage: 'explain' as const, ...RUN } }; }
  async readAnswerPhoto(_request: AnswerPhotoRequest) { return { value: { found: true, text: 'x' }, run: { stage: 'answer_read' as const, ...RUN } }; }
}
class StubExplainer implements ExplainerProvider {
  lineCount = 0;
  /** 前几次调用抛 PreemptedError（名额被前台要走）。 */
  preemptions = 0;
  async writeExplainerScript(request: ExplainerRequest) {
    if (this.preemptions > 0) { this.preemptions -= 1; throw new PreemptedError(); }
    const value = (await new MockAiProvider().writeExplainerScript(request)).value as { lines: Array<{ say: string }> };
    // 模拟脚本里有几句话一样；配音测试要按句区分，给每句加上编号。
    value.lines = value.lines.map((line, i) => ({ ...line, say: `第${i + 1}句，${line.say}` }));
    this.lineCount = value.lines.length;
    return { value, run: { stage: 'explainer' as const, ...RUN } };
  }
}
const okTts = async (text: string): Promise<SynthesizedAudio> => ({ mime: 'audio/wav', audio: Buffer.from(`audio-${text}`) });

let explainer: StubExplainer;
function startQueue(tts: (text: string) => Promise<SynthesizedAudio>): void {
  startExplainerQueue({ busy: () => false, intervalMs: 0, provider: explainer, tts });
}
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-07T02:00:00Z'), toFake: ['Date'] });
  setTtsRetryDelayForTest(0);
  startInsightQueue({ busy: () => false, intervalMs: 0, provider: new StubInsight(), backfillDays: 30 });
  explainer = new StubExplainer();
  startQueue(okTts);
});
afterEach(() => {
  resetExplainerQueueForTest();
  resetInsightQueueForTest();
  clearPracticeFixtures();
  getDb().prepare('DELETE FROM item_insight').run();
  getDb().prepare('DELETE FROM item_explainer_attempt').run();
  vi.useRealTimers();
});

async function readyInsight(itemId: string): Promise<void> {
  requestInsight(itemId);
  await drainInsightQueue();
  if (insightState(itemId).state !== 'ready') throw new Error('insight 没就绪');
}

describe('配音：一句重试完仍失败，其余并行的不再开始新的句子', () => {
  it('只配了失败那句和当时已经在配的几句；讲解失败', async () => {
    const item = seed();
    await readyInsight(item);
    const texts: string[] = [];
    let failText: string | null = null;
    startQueue(async text => {
      texts.push(text);
      failText ??= text; // 第一个开始配的句子一直失败
      if (text === failText) throw new Error('tts down');
      await sleep(20); // 其他句子配得慢一些：失败那句的 3 次尝试先用完
      return okTts(text);
    });
    requestExplainer(item);
    await drainExplainerQueue();
    await sleep(100); // 原先剩下的几路会在讲解判失败之后继续配下去
    expect(rowStatus(item)).toBe('failed');
    expect(explainer.lineCount).toBeGreaterThan(6); // 句数多于并行数（6），才看得出有没有停
    const distinct = new Set(texts);
    // 后台自动做 2 次，每次失败那句配 3 遍（第一次 + 重试 2 次），另外只有当时已经在配的 5 句。
    expect(texts.filter(t => t === failText)).toHaveLength(6);
    expect(texts.length).toBeLessThanOrEqual(2 * (3 + 5));
    expect(distinct.size).toBeLessThanOrEqual(6);
    expect(distinct.size).toBeLessThan(explainer.lineCount);
  });

  it('全部成功时照常就绪（每句配一次）', async () => {
    const item = seed();
    await readyInsight(item);
    const texts: string[] = [];
    startQueue(async text => { texts.push(text); return okTts(text); });
    requestExplainer(item);
    await drainExplainerQueue();
    expect(rowStatus(item)).toBe('ready');
    expect(texts).toHaveLength(explainer.lineCount);
  });
});

describe('额度：解答没了的排队讲解不占名额', () => {
  it('题目的解答失效后，那条排队的讲解不再计入「今天还剩几条」，后台也不算忙', async () => {
    const stuck = seed();
    const other = seed();
    await readyInsight(stuck);
    await readyInsight(other);
    expect(requestExplainer(stuck).state).toBe('queued');
    expect((explainerState(other) as { remainingToday: number }).remainingToday).toBe(4);
    // 学生改了题，解答要重做，后来又一直失败：解答不在了，那条讲解永远轮不到。
    getDb().prepare('DELETE FROM item_insight WHERE item_id = ?').run(stuck);
    expect(insightState(stuck).state).not.toBe('ready');
    expect((explainerState(other) as { remainingToday: number }).remainingToday).toBe(5);
    expect(explainerQueueBusy()).toBe(false);
  });
});

describe('名额让给前台请求：不计尝试次数', () => {
  it('被抢占的那次不留尝试记录，排回去后再做成功只记 1 次', async () => {
    const item = seed();
    await readyInsight(item);
    explainer.preemptions = 1;
    requestExplainer(item);
    await drainExplainerQueue();
    expect(rowStatus(item)).toBe('ready');
    expect(countAttempts(item)).toBe(1);
  });

  it('连续被抢占 3 次也不会触发「这一小时试得太多」', async () => {
    const item = seed();
    await readyInsight(item);
    explainer.preemptions = 3;
    requestExplainer(item);
    await drainExplainerQueue();
    expect(rowStatus(item)).toBe('ready');
    expect(countAttempts(item)).toBe(1);
  });
});
