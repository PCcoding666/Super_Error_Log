/**
 * #334：打印辅导按题接收并跟随冻结学段（初中/高中）。
 * - 学段单独随载荷发送（不改共享 LearningContext），提示词为打印专用 print-coach-v2；
 * - 初中禁用高中方法、第一条提示只点方法、提示与答案同学段；
 * - 无学段（历史 v1 清单）与非打印 coach() 保持旧提示词/旧载荷；
 * - 非法学段在发请求前被拒绝；mock 打印辅导按学段区分。
 * 合成数据 + 假 fetch 客户端，不调真实模型、不连网络。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatClient } from '../../src/ai/chatClient.js';
import { StagedProvider, STAGED_SAFETY } from '../../src/ai/stagedProvider.js';
import { MockAiProvider } from '../../src/ai/mockProvider.js';
import { PRINT_COACH_PROMPT_VERSION } from '../../src/ai/provider.js';
import { validateCoaching, validateLearningContext, type Diagnosis, type Evidence } from '../../src/ai/evidence.js';
import type { Stage } from '../../src/classification/stages.js';

afterEach(() => { vi.unstubAllGlobals(); });

const COACHING = { hints: ['先想方法方向', '再列已知条件'], solution: '完整步骤与检查', answer: 'x=3', source: 'ai_generated' };
function stubFetch(): Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    bodies.push(body);
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(COACHING) } }] }));
  }));
  return bodies;
}
const client = () => new ChatClient({ baseUrl: 'https://synthetic.example/v1', apiKey: 'synthetic-test-key', models: { coach: 'coach-model' }, timeoutMs: 1000, bailianOnly: false });
const systemOf = (body: Record<string, unknown>) => (body.messages as Array<{ content: unknown }>)[0]!.content as string;
const payloadOf = (body: Record<string, unknown>) => JSON.parse(((body.messages as Array<{ content: Array<{ text: string }> }>)[1]!.content)[0]!.text) as { evidence: Record<string, unknown>; diagnosis: Diagnosis; stage?: string };

function evidence(number: string, questionText: string, tags: string[]): Evidence {
  return {
    version: 1, questionNumber: number, questionText, subject: '数学', chapter: '', knowledgeTags: tags, questionType: '计算',
    questionRegion: { x: 0, y: 0, width: 1, height: 1 }, requiresDiagram: false, regions: [],
    observations: [{ id: 'o1', kind: 'student_work', text: 'x = 2', regionId: null, confidence: 0.9 }], uncertainties: [],
  };
}
/** 服务器为打印合成的诊断（无 findings），coachForPrint 不得再校验它。 */
const printDiagnosis: Diagnosis = { summary: '', possibleCause: null, confidence: 0.5, findings: [], clarificationQuestion: null };
const junior = () => validateLearningContext(evidence('3', '解方程 2x = 6', ['一元一次方程']));
const senior = () => validateLearningContext(evidence('17', '求二次函数 y = x² 在 x = 2 处的值', ['二次函数']));

describe('StagedProvider.coachForPrint 按题学段（#334）', () => {
  it('初中：stage 单独随载荷发送，提示词带初中完整解法与高中禁用方法规则', async () => {
    const bodies = stubFetch();
    const result = await new StagedProvider(client()).coachForPrint(junior(), printDiagnosis, '初中');
    expect(result).toEqual(COACHING);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.model).toBe('coach-model');
    const payload = payloadOf(bodies[0]!);
    expect(payload.stage).toBe('初中');
    expect(payload.evidence.questionNumber).toBe('3');
    expect(payload.evidence.questionText).toBe('解方程 2x = 6');
    expect(payload.evidence).not.toHaveProperty('stage'); // 共享 LearningContext 不带学段
    expect(payload.diagnosis).toEqual(printDiagnosis);
    const system = systemOf(bodies[0]!);
    expect(system.startsWith(STAGED_SAFETY)).toBe(true);
    expect(system).toContain('stage 是这道题冻结的学段');
    expect(system).toContain('至少给出一条该学段课内知识能完整做出来的解法');
    expect(system).toContain('两点间距离公式');
    expect(system).toContain('导数');
    expect(system).toContain('向量');
    expect(system).toContain('第一条只提示方法不泄露最终答案');
    expect(system).toContain('不能提示用初中方法而答案用高中方法');
  });
  it('高中：另一道题发送各自的题干与学段（逐题不同值，不是全局一个学段）', async () => {
    const bodies = stubFetch();
    const provider = new StagedProvider(client());
    await provider.coachForPrint(junior(), printDiagnosis, '初中');
    await provider.coachForPrint(senior(), printDiagnosis, '高中');
    expect(bodies).toHaveLength(2);
    const first = payloadOf(bodies[0]!), second = payloadOf(bodies[1]!);
    expect([first.stage, second.stage]).toEqual(['初中', '高中']);
    expect([first.evidence.questionNumber, second.evidence.questionNumber]).toEqual(['3', '17']);
    expect([first.evidence.questionText, second.evidence.questionText]).toEqual(['解方程 2x = 6', '求二次函数 y = x² 在 x = 2 处的值']);
    expect(systemOf(bodies[1]!)).toContain('高中：可用高中课内方法');
    expect(second.evidence).not.toHaveProperty('stage');
  });
  it('无学段（历史 v1）：沿用旧提示词与旧载荷，和非打印 coach() 完全一致', async () => {
    const bodies = stubFetch();
    const provider = new StagedProvider(client());
    await provider.coachForPrint(junior(), printDiagnosis);
    const e = evidence('3', '解方程 2x = 6', ['一元一次方程']);
    await provider.coach(e, { summary: '把系数除反了', possibleCause: null, confidence: 0.5, findings: [], clarificationQuestion: '这一步当时怎么想的？' });
    expect(bodies).toHaveLength(2);
    expect(systemOf(bodies[0]!)).toBe(systemOf(bodies[1]!));
    expect(systemOf(bodies[0]!)).not.toContain('学段');
    expect(systemOf(bodies[0]!)).toContain('基于完整题干、图示和诊断给出1到3条逐级提示');
    const payload = payloadOf(bodies[0]!);
    expect(payload).not.toHaveProperty('stage');
    expect(payload.diagnosis).toEqual(printDiagnosis);
  });
  it.each(['初一', '高中 ', '', '全部', '初中\n'])('非法学段 %j 在发送任何请求前被拒绝', async value => {
    const bodies = stubFetch();
    await expect(new StagedProvider(client()).coachForPrint(junior(), printDiagnosis, value as Stage)).rejects.toThrow('学段');
    expect(bodies).toHaveLength(0);
  });
  it('打印辅导提示词版本为 print-coach-v2', () => {
    expect(PRINT_COACH_PROMPT_VERSION).toBe('print-coach-v2');
  });
});

describe('MockAiProvider.coachForPrint 按题学段（#334）', () => {
  it('初中/高中二级提示各自注明学段方法，答案仍按题号区分', async () => {
    const mock = new MockAiProvider();
    const juniorResult = await mock.coachForPrint(junior(), printDiagnosis, '初中');
    const seniorResult = await mock.coachForPrint(senior(), printDiagnosis, '高中');
    expect(validateCoaching(juniorResult)).toEqual(juniorResult);
    expect(juniorResult.hints[1]).toContain('初中');
    expect(seniorResult.hints[1]).toContain('高中');
    expect(juniorResult.hints[1]).not.toBe(seniorResult.hints[1]);
    expect(juniorResult.answer).toBe('【mock】第 3 题参考答案');
    expect(seniorResult.answer).toBe('【mock】第 17 题参考答案');
    expect(juniorResult.hints[0]).not.toContain('x=3'); // 一级提示只点方法，不带最终答案
  });
  it('无学段保持旧文案；非法学段拒绝', async () => {
    const mock = new MockAiProvider();
    const legacy = await mock.coachForPrint(junior(), printDiagnosis);
    expect(legacy.hints[1]).toBe('把已知条件列出来，再决定第一步怎么算');
    await expect(mock.coachForPrint(junior(), printDiagnosis, '初一' as Stage)).rejects.toThrow('学段');
  });
});
