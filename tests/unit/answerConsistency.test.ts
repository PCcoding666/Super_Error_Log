/**
 * #232：AI 解答的答案栏和解题过程的最终结论是否一致。
 * 解题过程是合成的，仿照线上看到的写法（「综上，正确答案为 B」「故 C 为严谨答案」「正确选项为 AD」「结论：D 选项说……」）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkAnswerConsistency, choiceConclusion, choiceLetters, finalAnswerLine } from '../../src/ai/answerConsistency.js';
import { ChatClient } from '../../src/ai/chatClient.js';
import { StagedProvider } from '../../src/ai/stagedProvider.js';
import { validateLearningContext } from '../../src/ai/evidence.js';

afterEach(() => { vi.unstubAllGlobals(); });

describe('答案栏是不是选项字母', () => {
  it.each([
    ['B', 'B'], ['BD', 'BD'], ['DB', 'BD'], ['A、C', 'AC'], ['A,C', 'AC'], ['$B$', 'B'], ['**C**', 'C'], ['选 B', 'B'], ['B 选项', 'B'], ['C。', 'C'],
    ['B（$k = 4$）', 'B'], ['B（$I = 0.6\\ \\text{A}$）', 'B'], ['BD (均为正确项)', 'BD'], ['选 A（200 m）。', 'A'],
  ])('%s → %s', (answer, letters) => { expect(choiceLetters(answer)).toBe(letters); });

  it.each(['12', '$x=10$', '10%', 'n = 13', 'AB = 5', 'A + B = 10', 'Cu₂O', '题目条件不完整，无法确定', '(1) A (2) B'])('%s 不是选项', answer => {
    expect(choiceLetters(answer)).toBeNull();
  });
});

describe('从解题过程里取选择题的最终结论', () => {
  it.each([
    ['甲是直线，乙是曲线……故 D 错误。\n\n**综上，正确答案为 B。**', 'B'],
    ['逐项代入……\n故选 C。', 'C'],
    ['5. 结论\n对比选项，范围对应选项 B。', 'B'],
    ['按题干「有两个实数根」，a=1 时只有一根，应排除，故 C 为严谨答案。', 'C'],
    ['故选项 C 错误，D 正确。\n\n综上所述，正确选项为 AD。', 'AD'],
    ['7. S = 1/2。 答案是 A。', 'A'],
    ['两者不同，D 错。\n* 结论：B', 'B'],
    ['综上所述，说法不正确的是 C。', 'C'],
    ['**最终答案：BD**', 'BD'],
  ])('%#：%s → %s', (solution, letters) => { expect(choiceConclusion(solution)).toBe(letters); });

  it('取最后一处结论：先说选 A、算完改成选 B', () => {
    expect(choiceConclusion('乍一看好像应选 A。\n再仔细算一遍：Δ = 8 > 0。\n所以选 B。')).toBe('B');
  });

  it.each([
    '选项 C 错误。选项 D 正确。',
    '* 结论：D 选项说「等于」通常是不对的。',
    '故选项 A 不正确。',
    '只写了推导，没有写选哪个。',
  ])('逐项分析、没写结论：取不到 —— %s', solution => { expect(choiceConclusion(solution)).toBeNull(); });
});

describe('解题过程最后一行「答案：…」', () => {
  it.each([
    ['1. 列方程\n2. 解得 x = 10\n\n**答案：$x = 10$**', '$x = 10$'],
    ['……\n- 答案：13。', '13'],
    ['……\n最终答案: 10%', '10%'],
  ])('%#', (solution, line) => { expect(finalAnswerLine(solution)).toBe(line); });

  it('答案行不在最后：不算（可能是中间的小结）', () => {
    expect(finalAnswerLine('答案：12\n\n再检验一遍：……')).toBeNull();
  });
});

describe('答案栏和结论是否一致', () => {
  it('选择题：答案栏 A、结论 B → 不一致，说明里写出两边', () => {
    const result = checkAnswerConsistency('A', '逐项分析……\n\n**综上，正确答案为 B。**');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.conclusion).toBe('B');
    expect(result.message).toContain('answer 写的是「A」');
    expect(result.message).toContain('结论是「B」');
  });

  it('多选：答案栏 BD、结论 AD → 不一致；DB 和 BD 算一致', () => {
    expect(checkAnswerConsistency('BD', '综上所述，正确选项为 AD。').ok).toBe(false);
    expect(checkAnswerConsistency('DB', '综上所述，正确选项为 BD。').ok).toBe(true);
  });

  it('选择题带括号补充值：答案栏 B（$k = 4$）与结论 B 一致；答案栏 A（$k = 2$）与结论 B 不一致 (#237)', () => {
    expect(checkAnswerConsistency('B（$k = 4$）', '1. 判别式 $\\Delta = 16 - 4k = 0$，得 $k = 4$。\n\n**答案：B**').ok).toBe(true);
    expect(checkAnswerConsistency('B（$I = 0.6\\ \\text{A}$）', '由欧姆定律得 $I = 0.6\\text{ A}$。\n\n**答案：B**').ok).toBe(true);
    expect(checkAnswerConsistency('A（$k = 2$）', '1. 判别式 $\\Delta = 0$ 得 $k = 4$。\n\n**答案：B**').ok).toBe(false);
  });

  it('选择题一致、或者取不到结论：一致', () => {
    expect(checkAnswerConsistency('B', '……故选 B。').ok).toBe(true);
    expect(checkAnswerConsistency('B', '选项 C 错误。选项 D 错误。').ok).toBe(true);
  });

  it('非选择题：最后一行「答案：」和答案栏比（LaTeX、x= 前缀不影响）', () => {
    expect(checkAnswerConsistency('$x = 10$', '……\n**答案：x=10**').ok).toBe(true);
    expect(checkAnswerConsistency('10', '……\n**答案：$x = 10$**').ok).toBe(true);
    const bad = checkAnswerConsistency('$x = 10$', '……\n**答案：$x = 12$**');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.conclusion).toBe('$x = 12$');
  });

  it('非选择题：没有「答案：」行、或者答案分小问：不判断', () => {
    expect(checkAnswerConsistency('$x = 10$', '1. 列式\n2. 求解').ok).toBe(true);
    expect(checkAnswerConsistency('（1）3；（2）5', '……\n**答案：3**').ok).toBe(true);
  });
});

describe('独立审查发现的写法（PR #234）', () => {
  it('多选题逐项写「故选项 X 正确」「因此选项 X 符合题意」：逐项判断不算结论，不会只剩最后一个字母', () => {
    expect(checkAnswerConsistency('ABD', '逐项分析：故选项 A 正确。\n故选项 B 正确。\n故选项 C 错误。\n故选项 D 正确。')).toEqual({ ok: true });
    expect(checkAnswerConsistency('AB', '因此选项 A 符合题意；因此选项 B 符合题意；因此选项 C 不符合题意。')).toEqual({ ok: true });
    // 逐项之后有总结：照总结比。
    expect(checkAnswerConsistency('AB', '故选项 A 正确。故选项 B 正确。故选项 D 正确。\n综上，选 ABD。')).toMatchObject({ ok: false, conclusion: 'ABD' });
  });

  it('结论后面的易错点驳斥了别的选项：「有同学认为答案是 A，这是错误的」不算结论', () => {
    expect(checkAnswerConsistency('B', '……故选 B。\n易错点：有同学认为答案是 A，这是错误的。')).toEqual({ ok: true });
    expect(checkAnswerConsistency('B', '……故选 B。\n注意：「答案为 A」是错误的。')).toEqual({ ok: true });
  });

  it.each([
    ['故本题选 B。'], ['所以本题应选 B。'], ['综上，B 正确。'], ['综上所述，选项 B 正确。'], ['综上，B 符合题意。'],
  ])('答案栏 A、解题过程「%s」→ 不一致', ending => {
    expect(checkAnswerConsistency('A', `……${ending}`)).toMatchObject({ ok: false, conclusion: 'B' });
  });

  it('「故选 B 或 D」和答案栏 BD 一致', () => {
    expect(choiceLetters('B 或 D')).toBe('BD');
    expect(checkAnswerConsistency('BD', '……故选 B 或 D。')).toEqual({ ok: true });
  });

  it.each([
    ['± 和「或」', 'x=3 或 x=-3', '$x=\\pm 3$'],
    ['m 和 米', '$200\\ \\text{m}$', '200 米'],
    ['「、」和（1）（2）分小问', '3、5', '（1）3（2）5'],
  ])('非选择题只是写法、单位不同（%s）：一致，不白白重解', (_label, answer, line) => {
    expect(checkAnswerConsistency(answer, `……\n答案：${line}`)).toEqual({ ok: true });
  });

  it.each([['x=2', 'x=3'], ['x=3', 'x=-3'], ['12 米', '15 米']])('非选择题数不一样（%s 和 %s）：仍判不一致', (answer, line) => {
    expect(checkAnswerConsistency(answer, `……\n答案：${line}`)).toMatchObject({ ok: false, conclusion: line });
  });
});

describe('解答提示词和重解请求', () => {
  it('提示词要先写 solution 再写 answer、最后一行写「答案：」；重解时把不一致的说明带给模型', async () => {
    const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string));
      const content = JSON.stringify({ solution: '……\n**答案：B**', answer: 'B', uncertain: null, figure: null });
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }));
    }));
    const client = new ChatClient({ baseUrl: 'https://synthetic.example/v1', apiKey: 'synthetic', timeoutMs: 1000, bailianOnly: false, models: { explain: 'explain-model' } });
    const context = validateLearningContext({ version: 1, questionNumber: '7', questionText: '下列说法正确的是', subject: '物理', chapter: '', knowledgeTags: [], questionType: '选择', questionRegion: { x: 0, y: 0, width: 1, height: 1 }, requiresDiagram: false, regions: [], observations: [], uncertainties: [] });
    const provider = new StagedProvider(client);
    await provider.explainItem({ context, images: [], providedAnswers: [], background: true, stage: '高中' });
    await provider.explainItem({ context, images: [], providedAnswers: [], background: true, fixErrors: ['answer 写的是「A」，但 solution 最后的结论是「B」'], stage: '高中' });
    const system = bodies[0]!.messages[0]!.content as string;
    expect(system.indexOf('"solution":"……","answer":"……"')).toBeGreaterThan(0);
    expect(system).toContain('最后单独一行写「**答案：……**」');
    const text = (body: (typeof bodies)[number]) => ((body.messages[1]!.content as Array<{ type: string; text?: string }>)[0]!.text ?? '');
    expect(text(bodies[0]!)).not.toContain('上一版解答');
    expect(text(bodies[1]!)).toContain('上一版解答有这些问题');
    expect(text(bodies[1]!)).toContain('answer 写的是「A」，但 solution 最后的结论是「B」');
  });
});
