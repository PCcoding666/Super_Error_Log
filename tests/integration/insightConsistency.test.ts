/**
 * #232：AI 解答的答案栏和解题过程的结论对不上。
 * - 生成解答：不一致就带着说明重解一次；还不一致，这次算失败（不展示）；
 * - 讲解视频（#328）：库里已有的矛盾解答（修复前生成的）照常做视频，答案条透传答案栏；选择题讲解稿口播最后说的选项要和答案一致。
 * 合成学习记录 + 确定性模型桩，不调真实模型、不连网络、不读 .env 与 data/。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Evidence, Insight } from '../../src/ai/evidence.js';
import type { AnswerPhotoRequest, ExplainerProvider, ExplainerRequest, InsightProvider, InsightRequest } from '../../src/ai/provider.js';
import { MockAiProvider } from '../../src/ai/mockProvider.js';
import { getDb, now } from '../../src/db/connection.js';
import { ensureStudentProfile } from '../../src/services/studentService.js';
import { drainInsightQueue, insightState, requestInsight, resetInsightQueueForTest, startInsightQueue } from '../../src/v2/insightService.js';
import { PreemptedError } from '../../src/studentHost/parentPermit.js';
import { drainExplainerQueue, explainerAudio, explainerState, requestExplainer, resetExplainerQueueForTest, startExplainerQueue } from '../../src/v2/explainerService.js';
import type { ExplainerScript } from '../../src/explainer/script.js';
import { clearPracticeFixtures, seedPracticeItems } from '../helpers/practiceTask.js';

const QUESTION = '如图是甲、乙两个电学元件的电流与电压关系图像，下列说法正确的是（　）A. 甲的电阻随电压增大而增大 B. 乙的电阻随电压增大而增大 C. 乙的电阻是 5 Ω D. 甲是小灯泡';
const CONTRADICTORY: Insight = { answer: 'A', solution: '逐项分析……乙的图线向电压轴弯曲，电阻变大。\n\n**综上，正确答案为 B。**', uncertain: null, figure: null };
const CONSISTENT: Insight = { answer: 'B', solution: '逐项分析……乙的图线向电压轴弯曲，电阻变大。\n\n**答案：B**', uncertain: null, figure: null };

function evidence(): Evidence {
  return {
    version: 1, questionNumber: '7', questionText: QUESTION, subject: '物理', chapter: '', knowledgeTags: ['欧姆定律'], questionType: '选择',
    questionRegion: { x: 0, y: 0, width: 1, height: 1 }, requiresDiagram: false, regions: [], observations: [], uncertainties: [],
  };
}
function seed(): string {
  const [item] = seedPracticeItems(1);
  getDb().prepare('INSERT INTO evidence_record (item_id, content_json, confidence_badge, updated_at) VALUES (?,?,?,?)').run(item!, JSON.stringify(evidence()), 'ok', now());
  return item!;
}
const run = (stage: 'explain' | 'explainer' | 'answer_read') => ({ stage, model: 'stub', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 0, thinking: false as const, promptVersion: 'stub' });

/** 按顺序返回 answers 里的解答，用完了重复最后一个；preemptCalls 里的第 n 次调用（从 1 数）模拟名额被前台抢走。 */
class StubInsight implements InsightProvider {
  explains: InsightRequest[] = [];
  answers: Insight[] = [CONSISTENT];
  preemptCalls = new Set<number>();
  async explainItem(request: InsightRequest) {
    this.explains.push(request);
    if (this.preemptCalls.has(this.explains.length)) throw new PreemptedError();
    const value = this.answers[Math.min(this.explains.length - 1, this.answers.length - 1)]!;
    return { value, run: run('explain') };
  }
  async readAnswerPhoto(_request: AnswerPhotoRequest) { return { value: { found: false, text: null }, run: run('answer_read') }; }
}
class StubExplainer implements ExplainerProvider {
  calls: ExplainerRequest[] = [];
  script: ExplainerScript | null = null;
  async writeExplainerScript(request: ExplainerRequest) { this.calls.push(request); return { value: this.script, run: run('explainer') }; }
}

let BASE_SCRIPT: ExplainerScript;
let insightStub: StubInsight;
let explainerStub: StubExplainer;
let stopInsight: () => void = () => undefined;
let stopExplainer: () => void = () => undefined;
const tts = vi.fn(async (text: string) => ({ mime: 'audio/wav', audio: Buffer.from(`audio-${text}`) }));

/** 选择题讲解稿：答案 B，最后一句口播说 finalLetter 选项。 */
function choiceScript(finalLetter: string): ExplainerScript {
  const script = JSON.parse(JSON.stringify(BASE_SCRIPT)) as ExplainerScript;
  script.answer = 'B';
  const last = script.lines[script.lines.length - 1]!;
  last.say = `综上分析，这道题的正确答案是 ${finalLetter} 选项。`;
  last.sub = `答案：**${finalLetter}**`;
  return script;
}

beforeAll(async () => {
  ensureStudentProfile();
  const ctx = { questionNumber: '7', questionText: QUESTION, subject: '物理' as const, chapter: '', knowledgeTags: [], questionType: '选择', requiresDiagram: false, observations: [], uncertainties: [] };
  BASE_SCRIPT = (await new MockAiProvider().writeExplainerScript({ context: ctx, insight: { answer: 'B', solution: 's' }, background: true, stage: '高中' })).value as ExplainerScript;
});
beforeEach(() => {
  clearPracticeFixtures();
  tts.mockClear();
  resetInsightQueueForTest();
  resetExplainerQueueForTest();
  insightStub = new StubInsight();
  explainerStub = new StubExplainer();
  stopInsight = startInsightQueue({ busy: () => false, provider: insightStub, intervalMs: 0, backfillDays: 30 });
  stopExplainer = startExplainerQueue({ busy: () => false, provider: explainerStub, tts, intervalMs: 0 });
});
afterEach(() => { stopInsight(); stopExplainer(); });

const insightRows = (item: string) => getDb().prepare('SELECT content_json, error FROM item_insight WHERE item_id = ? ORDER BY rowid').all(item) as Array<{ content_json: string | null; error: string | null }>;

describe('生成解答：答案栏和解题过程的结论要一致', () => {
  it('一致：调一次模型，不带 fixErrors', async () => {
    const item = seed();
    await drainInsightQueue();
    expect(insightStub.explains).toHaveLength(1);
    expect(insightStub.explains[0]!.fixErrors).toBeUndefined();
    expect(insightState(item)).toMatchObject({ state: 'ready', insight: { answer: 'B' } });
  });

  it('第一次矛盾：带着「答案栏 A、结论 B」重解一次，存第二次的', async () => {
    insightStub.answers = [CONTRADICTORY, CONSISTENT];
    const item = seed();
    await drainInsightQueue();
    expect(insightStub.explains).toHaveLength(2);
    const fix = insightStub.explains[1]!.fixErrors ?? [];
    expect(fix).toHaveLength(1);
    expect(fix[0]).toContain('answer 写的是「A」');
    expect(fix[0]).toContain('结论是「B」');
    expect(insightState(item)).toMatchObject({ state: 'ready', insight: { answer: 'B', solution: CONSISTENT.solution } });
    // 两次模型调用各记一行：每小时上限按行数算，重解那次也算进去。
    const rows = insightRows(item);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ content_json: null, error: 'inconsistent' });
    expect(JSON.parse(rows[1]!.content_json!)).toMatchObject({ answer: 'B' });
  });

  it('重解后还矛盾：两次都记 inconsistent，自动尝试用完、不再从头重来，不展示矛盾的解答', async () => {
    insightStub.answers = [CONTRADICTORY];
    const item = seed();
    await drainInsightQueue();
    expect(insightStub.explains).toHaveLength(2);
    expect(insightState(item)).toMatchObject({ state: 'failed' });
    expect(insightRows(item)).toEqual([{ content_json: null, error: 'inconsistent' }, { content_json: null, error: 'inconsistent' }]);
    await drainInsightQueue();
    expect(insightStub.explains).toHaveLength(2);
  });

  it('学生点重试后名额被前台抢走：排回去时仍是学生的重试，空出来接着做', async () => {
    insightStub.answers = [CONTRADICTORY, CONTRADICTORY, CONSISTENT];
    const item = seed();
    await drainInsightQueue();
    expect(insightState(item)).toMatchObject({ state: 'failed' });
    insightStub.preemptCalls.add(3);
    expect(requestInsight(item, { retry: true })).toMatchObject({ state: 'queued' });
    await drainInsightQueue();
    expect(insightStub.explains).toHaveLength(4);
    expect(insightState(item)).toMatchObject({ state: 'ready', insight: { answer: 'B' } });
  });
});

describe('讲解视频：库里已有的矛盾解答与口播一致性（#232、#328）', () => {
  it('修复前生成的矛盾解答（库里已有）：照常排队、生成、提供音频，答案条透传答案栏 A', async () => {
    const item = seed();
    await drainInsightQueue();
    // 模拟修复前存下的矛盾解答：只改内容，内容指纹（按题目）不变。
    getDb().prepare('UPDATE item_insight SET content_json = ? WHERE item_id = ?').run(JSON.stringify({ ...CONTRADICTORY, images: 0 }), item);
    expect(insightState(item)).toMatchObject({ state: 'ready', insight: { answer: 'A' } });
    // 讲解稿和口播都采用答案栏的 A。
    explainerStub.script = { ...choiceScript('A'), answer: 'A' };
    expect(requestExplainer(item).state).toBe('queued');
    await drainExplainerQueue();
    const state = explainerState(item);
    expect(state.state).toBe('ready');
    if (state.state !== 'ready') return;
    expect(explainerStub.calls).toHaveLength(1);
    // 画面答案条透传库里的权威答案 A，哪怕解题过程结论写的是 B。
    expect(state.script.answer).toBe('A');
    expect(state.script.lines[state.script.lines.length - 1]!.say).toBe('综上分析，这道题的正确答案是 A 选项。');
    for (const line of state.script.lines) {
      const clip = explainerAudio(item, line.id);
      expect(clip, `line ${line.id}`).not.toBeNull();
      expect(clip!.mime).toBe('audio/wav');
      expect(clip!.audio).toEqual(Buffer.from(`audio-${line.say}`));
    }
    // 生成讲解不改上游解答：矛盾解答原样留着。
    expect(insightState(item)).toMatchObject({ state: 'ready', insight: { answer: 'A', solution: CONTRADICTORY.solution } });
  });

  it('选择题讲解稿：answer 抄对了、口播最后却说另一个选项 → answer_mismatch，不做配音', async () => {
    const item = seed();
    await drainInsightQueue();
    explainerStub.script = choiceScript('A');
    expect(requestExplainer(item)).toMatchObject({ state: 'queued' });
    await drainExplainerQueue();
    expect(explainerStub.calls.length).toBeGreaterThanOrEqual(1);
    expect(explainerState(item).state).not.toBe('ready');
    const row = getDb().prepare('SELECT status, error FROM item_explainer WHERE item_id = ? ORDER BY rowid DESC').get(item) as { status: string; error: string | null };
    expect(row.error).toBe('answer_mismatch');
    expect(tts).not.toHaveBeenCalled();
  });

  it('选择题讲解稿：口播最后说的也是 B → 照常生成', async () => {
    const item = seed();
    await drainInsightQueue();
    explainerStub.script = choiceScript('B');
    requestExplainer(item);
    await drainExplainerQueue();
    expect(explainerState(item)).toMatchObject({ state: 'ready' });
  });
});
