/**
 * #330：学段（初中/高中）必须送进 explain / explainer 两个阶段的模型材料，提示词带学段硬规则。
 * badcase：中考抛物线面积小问被用高中「点到直线距离公式」解。这里用合成题（同形状、合成数据），
 * 桩掉 ChatClient.prototype.call 捕获消息（explainItem/writeExplainerScript 内部会用 options 新建客户端），
 * 不调真实模型、不连网络。初中/高中两个取值分别断言，证明 stage 是透传而不是常量。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatClient, type Message, type StageResult } from '../../src/ai/chatClient.js';
import { StagedProvider } from '../../src/ai/stagedProvider.js';
import { validateLearningContext, type Evidence } from '../../src/ai/evidence.js';

afterEach(() => { vi.restoreAllMocks(); });

const QUESTION = '抛物线 y = x² − 2x − 3 与 x 轴交于 A、B 两点，与 y 轴交于点 C。点 P 是直线 BC 下方抛物线上的动点，求 △PBC 面积的最大值。';
function evidence(): Evidence {
  return {
    version: 1, questionNumber: '24', questionText: QUESTION, subject: '数学', chapter: '二次函数', knowledgeTags: ['二次函数', '面积'], questionType: '解答',
    questionRegion: { x: 0, y: 0, width: 1, height: 1 }, requiresDiagram: false, regions: [],
    observations: [{ id: 'o1', kind: 'student_work', text: 'd=|x-y-3|/√5', regionId: null, confidence: 0.9 }], uncertainties: [],
  };
}
const context = () => validateLearningContext(evidence());

interface Captured { stage: string; messages: Message[] }
/** 桩掉 call：捕获 (阶段, 消息)，返回确定性的合法输出。 */
function stubCalls(): Captured[] {
  const captured: Captured[] = [];
  vi.spyOn(ChatClient.prototype, 'call').mockImplementation(async (stage, messages): Promise<StageResult<unknown>> => {
    captured.push({ stage, messages });
    const value = stage === 'explain'
      ? { answer: '$\\dfrac{27}{8}$', solution: '1. 铅垂高×水平宽\n2. 配方求最值\n\n**答案：$\\dfrac{27}{8}$**', uncertain: null, figures: [] }
      : { version: 1, title: 'stub', answer: 'x', lines: [], scenes: [] };
    return { value, run: { stage, model: 'stub-model', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 100, thinking: false, promptVersion: 'stub' } };
  });
  return captured;
}
function provider(): StagedProvider {
  return new StagedProvider(new ChatClient({ baseUrl: 'https://synthetic.example/v1', apiKey: 'synthetic', timeoutMs: 1000, bailianOnly: false, models: { explain: 'explain-model', explainer: 'explainer-model' } }));
}
const systemOf = (entry: Captured): string => String(entry.messages[0]!.content);
const userTextOf = (entry: Captured): string => {
  const content = entry.messages[1]!.content as Array<{ type: string; text?: string }>;
  return content[0]!.text ?? '';
};

describe('explainItem：学段进材料，提示词带学段硬规则（#330）', () => {
  it('stage 初中：user 材料带「初中」，system 带学段硬规则关键词，版本号升到 item-explain-v9', async () => {
    const captured = stubCalls();
    const result = await provider().explainItem({ context: context(), images: [], providedAnswers: [], background: true, stage: '初中' });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.stage).toBe('explain');
    expect(userTextOf(captured[0]!)).toContain('"stage":"初中"');
    const system = systemOf(captured[0]!);
    expect(system).toContain('解法必须落在该学段工具范围内');
    expect(system).toContain('面积割补');
    expect(system).toContain('铅垂高×水平宽');
    expect(system).toContain('平行线等积变换');
    expect(system).toContain('构造相似/全等');
    expect(system).toContain('点到直线距离公式');
    expect(system).toContain('必须同时给出一种完整的初中替代解法');
    expect(systemOf(captured[0]!)).toContain('kind="motion"');
    expect(systemOf(captured[0]!)).toContain('滑动读数不能代替证明');
    expect(result.run.promptVersion).toBe('item-explain-v9');
  });

  it('stage 高中：user 材料带「高中」而不是「初中」（透传，不是常量）', async () => {
    const captured = stubCalls();
    await provider().explainItem({ context: context(), images: [], providedAnswers: [], background: true, stage: '高中' });
    const text = userTextOf(captured[0]!);
    expect(text).toContain('"stage":"高中"');
    expect(text).not.toContain('"stage":"初中"');
  });
});

describe('writeExplainerScript：学段进材料，提示词带学段硬规则（#330）', () => {
  it('stage 初中：user 材料带「初中」，system 要求按 insight 的学段解法讲，版本号升到 explainer-v11', async () => {
    const captured = stubCalls();
    const result = await provider().writeExplainerScript({ context: context(), insight: { answer: '$\\dfrac{27}{8}$', solution: '铅垂高×水平宽' }, background: true, stage: '初中' });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.stage).toBe('explainer');
    expect(userTextOf(captured[0]!)).toContain('"stage":"初中"');
    const system = systemOf(captured[0]!);
    expect(system).toContain('讲解按 insight 的学段解法讲');
    expect(system).toContain('初中学段不得把高中独有工具');
    expect(system).toContain('作为唯一方法');
    expect(system).toContain('点到直线距离公式');
    // 审查发现 4：insight 解法与学段不一致时的优先级——按学段重讲，但答案仍跟 insight 一致。
    expect(system).toContain('insight 的解法与学段不一致时，按学段工具重讲');
    expect(system).toContain('最终答案仍须与 insight.answer 一致');
    expect(result.run.promptVersion).toBe('explainer-v11');
  });

  it('stage 高中：user 材料带「高中」而不是「初中」（透传，不是常量）', async () => {
    const captured = stubCalls();
    await provider().writeExplainerScript({ context: context(), insight: { answer: '$\\dfrac{27}{8}$', solution: '点到直线距离公式' }, background: true, stage: '高中' });
    const text = userTextOf(captured[0]!);
    expect(text).toContain('"stage":"高中"');
    expect(text).not.toContain('"stage":"初中"');
  });
});
