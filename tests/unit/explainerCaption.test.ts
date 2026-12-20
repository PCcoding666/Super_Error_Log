/**
 * 字幕 sub 里的公式（2026-12-07）：模型常在字幕里写 $…$（物理单位、化学式、上下标）。
 * 旧校验按原文码点计字，LaTeX 标记也算进去，物理题带单位的字幕超 36 字被打回（测试账号上欧姆定律题两次都没生成成功）；
 * 播放器又把字幕当纯文本，$…$ 原样露出来。现在字幕和题干、选项一样：$…$ 由播放器用 KaTeX 排，字数按显示出来的算。
 * 合成数据，不调真实模型、不连网络。
 */
import { describe, expect, it } from 'vitest';
import { MockAiProvider } from '../../src/ai/mockProvider.js';
import { validateLearningContext, type Evidence } from '../../src/ai/evidence.js';
import { normalizeExplainerScript, subDisplayLength, texDisplayText, validateExplainerScript, type ExplainerScript } from '../../src/explainer/script.js';

function evidence(): Evidence {
  return {
    version: 1, questionNumber: '1', questionText: '一个数加上 2 等于 6，求这个数。', subject: '数学', chapter: '', knowledgeTags: ['方程'], questionType: '计算',
    questionRegion: { x: 0, y: 0, width: 1, height: 1 }, requiresDiagram: false, regions: [],
    observations: [{ id: 'o1', kind: 'student_work', text: 'x=4', regionId: null, confidence: 0.9 }], uncertainties: [],
  };
}
async function scriptWithSub(sub: string): Promise<ExplainerScript> {
  const script = (await new MockAiProvider().writeExplainerScript({ context: validateLearningContext(evidence()), insight: { answer: 'x=4', solution: 's' }, background: true, stage: '初中' })).value as ExplainerScript;
  script.lines[2]!.sub = sub; // s1
  return script;
}
async function check(sub: string) {
  return validateExplainerScript(normalizeExplainerScript(await scriptWithSub(sub)));
}

const OHM = '读图：$U=1\\text{ V}$ 时 $I_乙=0.4\\text{ A}$';

describe('字幕字数按显示出来的算', () => {
  it('欧姆定律题的字幕：原文 38 个码点，显示出来 17 个字，通过', async () => {
    expect([...OHM].length).toBe(38);
    expect(subDisplayLength(OHM)).toBe(17);
    expect((await check(OHM)).ok).toBe(true);
  });

  it('公式按显示的字算：\\text 只留里面的字，\\frac 算 a/b，命令算 1 个字，^ _ { } 和空白不算', () => {
    expect(texDisplayText('U=1\\text{ V}')).toBe('U=1V');
    expect(texDisplayText('(1-x)^2 = \\frac{81}{100}')).toBe('(1-x)2=81/100');
    expect(texDisplayText('\\Delta=(-k)^2-4\\times1\\times1')).toBe('·=(-k)2-4·1·1');
    expect(texDisplayText('CH_2OH(CHOH)_4CHO')).toBe('CH2OH(CHOH)4CHO');
    expect(texDisplayText('\\sqrt{2}+\\frac12+\\left(a\\right)')).toBe('√2+1/2+(a)');
    expect(subDisplayLength('传染人数为正，$x=-12$ **舍去**')).toBe(15);
  });

  it('正好 36 字通过，37 字打回，错误里写出当前字数', async () => {
    const at36 = `${'一'.repeat(31)}$x_1=10$`; // 31 + 5（x1=10）
    expect(subDisplayLength(at36)).toBe(36);
    expect((await check(at36)).ok).toBe(true);
    const at37 = `**${'一'.repeat(32)}**$x_1=10$`;
    expect(subDisplayLength(at37)).toBe(37);
    const result = await check(at37);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join('\n')).toContain('句子「s1」的 sub 显示出来必须为 1–36 字，当前 37 字');
  });

  it('只有空白公式 $ $ 也算空字幕', async () => {
    expect((await check('$ $')).ok).toBe(false);
  });

  it('和播放器同一个顺序：公式外面的 ** 不算，公式里的 * 算；\\sqrt[3] 的根指数、\\textit 外壳不算', () => {
    expect(subDisplayLength('**舍去** $2**10$ 种')).toBe(10); // 舍去 + 空格 + 2**10 + 空格 + 种
    expect(texDisplayText('\\sqrt[3]{x}+\\textit{kg}+\\mathsf{m}')).toBe('√x+kg+m');
  });
});

describe('字幕里的公式要能排出来', () => {
  it('$ 外面直接写 LaTeX 命令：打回（播放器会原样露出反斜杠）', async () => {
    const result = await check('判别式 \\Delta = b^2 - 4ac');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join('\n')).toContain('句子「s1」的 sub「判别式 \\Delta = b^2 - 4ac」里有 LaTeX 命令 \\Delta');
  });

  it('$ 没有成对：打回', async () => {
    const result = await check('列方程：$(1+x)^2 = 121');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join('\n')).toContain('$ 没有成对');
  });

  it('KaTeX 排不出来的公式：打回', async () => {
    const result = await check('化简：$x^{2$ 和 $y$');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join('\n')).toContain('句子「s1」的 sub 里的公式「x^{2」无法用 KaTeX 渲染');
  });

  it('$$：成对的 $$…$$ 改成行内 $…$ 后通过；落单的 $$ 打回', async () => {
    const script = await scriptWithSub('列方程：$$(1+x)^2=121$$');
    const result = validateExplainerScript(normalizeExplainerScript(script));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.script.lines[2]!.sub).toBe('列方程：$(1+x)^2=121$');
    const stray = await check('答案$$');
    expect(stray.ok).toBe(false);
    if (!stray.ok) expect(stray.errors.join('\n')).toContain('字幕里的公式只能写成行内的 $…$');
  });

  it('方程组、换行的公式撑破字幕框：打回', async () => {
    for (const sub of ['联立 $\\begin{cases}x+y=3\\\\x-y=1\\end{cases}$', '$x=1\\\\y=2$']) {
      const result = await check(sub);
      expect(result.ok, sub).toBe(false);
      if (!result.ok) expect(result.errors.join('\n')).toContain('不能换行');
    }
  });

  it('公式里有中文下标（I_乙）、占位方块（■）、化学式：照常通过', async () => {
    for (const sub of ['$I_乙=0.4\\text{ A}$', '已知 $y=x^2-■x+1$', '葡萄糖：$CH_2OH(CHOH)_4CHO$', '$1-x = \\pm\\frac{9}{10}$']) {
      expect((await check(sub)).ok, sub).toBe(true);
    }
  });
});

describe('JSON 吃掉的反斜杠先修好', () => {
  it('字幕里 \\blacksquare 被吃成退格符、画面公式里 \\frac 被吃成换页符：改回来后通过', async () => {
    const script = await scriptWithSub('设 $b=-\x08lacksquare$');
    const steps = script.scenes.find(scene => scene.type === 'steps')!;
    if (steps.type !== 'steps') return;
    steps.rows[1] = { ...steps.rows[1]!, tex: '\x0crac{12}{2}=6' };
    const result = validateExplainerScript(normalizeExplainerScript(script));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.script.lines[2]!.sub).toBe('设 $b=-\\blacksquare$');
    const fixed = result.script.scenes.find(scene => scene.type === 'steps')!;
    expect(fixed.type === 'steps' && fixed.rows[1]!.tex).toBe('\\frac{12}{2}=6');
  });

  it('say 是口播，不动', async () => {
    const script = await scriptWithSub('x');
    script.lines[0]!.say = `${script.lines[0]!.say}\x08`;
    const normalized = normalizeExplainerScript(script) as ExplainerScript;
    expect(normalized.lines[0]!.say.endsWith('\x08')).toBe(true);
  });
});
