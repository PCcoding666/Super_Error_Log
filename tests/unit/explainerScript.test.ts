/**
 * 讲解脚本校验器 / 答案一致性 / 时长估算的单元测试。
 * 每个规则都用「只破坏该规则」的脚本验证它会报错并点名出错的 id/字段。合成数据，不碰网络与数据库。
 * 2026-12-07 起内容只讲解题过程：没有 pause、避坑、小挑战、系统结尾，这些都要被拒。
 */
import { describe, expect, it } from 'vitest';
import {
  answersMatch, estimateSeconds, normalizeExplainerScript, validateExplainerScript, type ExplainerScript,
} from '../../src/explainer/script.js';

/** 一份必然通过校验的脚本（握手问题，答案 13）：读题 → 推出公式 → 列方程求解 → 答案。每个用例克隆后再改，互不污染。 */
function base(): ExplainerScript {
  return {
    version: 1,
    title: '握手问题怎么解',
    answer: '13',
    lines: [
      { id: 'q1', say: '这道题问一共有几家公司，也就是求 n 。', sub: '求公司数 n' },
      { id: 'q2', say: '已知每两家公司握一次手，一共握了七十八次。', sub: '每两家握 1 次，共 **78** 次' },
      { id: 's1', say: '先看一家公司，它要和其他 n 减一家各握一次。', sub: '一家公司握 n − 1 次' },
      { id: 's2', say: 'n 家公司加起来，就是 n 乘 n 减一次。', sub: 'n 家合计 n(n − 1) 次' },
      { id: 's3', say: '但每次握手被两家公司各算了一遍，要除以二。', sub: '每次握手算了两遍，**÷ 2**' },
      { id: 's4', say: '所以握手次数是 n 乘 n 减一，再除以二。', sub: '次数 = n(n − 1) ÷ 2' },
      { id: 's5', say: '题目说一共握了七十八次，据此列出方程。', sub: 'n(n − 1) ÷ 2 = 78' },
      { id: 's6', say: '两边同时乘二，n 乘 n 减一等于一百五十六。', sub: 'n(n − 1) = 156' },
      { id: 's7', say: '十三乘十二正好是一百五十六，所以 n 等于十三。', sub: '13 × 12 = 156，n = **13**' },
      { id: 's8', say: '所以最终答案是，一共有十三家公司。', sub: '答案：13 家公司' },
    ],
    scenes: [
      { type: 'question', from: 'q1', stem: '有 n 家公司，每两家公司握一次手，一共握了 78 次手，求 n。', mark: '78 次' },
      { type: 'steps', from: 's1', title: '握手次数怎么算', rows: [
        { text: '一家公司握 n − 1 次', at: { line: 's1' } },
        { tex: 'n(n-1)', at: { line: 's2' } },
        { text: '每次握手算了两遍', at: { line: 's3', word: '除以二' } },
        { tex: '\\frac{n(n-1)}{2}', at: { line: 's4' } },
      ] },
      { type: 'steps', from: 's5', title: '列方程求解', rows: [
        { tex: '\\frac{n(n-1)}{2}=78', at: { line: 's5' } },
        { tex: 'n(n-1)=156', at: { line: 's6' } },
        { tex: '13\\times12=156', at: { line: 's7', word: '十三' } },
      ], result: { text: 'n=13', at: { line: 's8', word: '十三' } } },
    ],
  };
}

function expectInvalid(s: unknown, needle: string): string[] {
  const result = validateExplainerScript(s);
  expect(result.ok).toBe(false);
  if (result.ok) return [];
  expect(result.errors.join(' | ')).toContain(needle);
  return result.errors;
}

describe('validateExplainerScript：合法脚本', () => {
  it('读题 + 两段推导的脚本通过校验，输出不多不少', () => {
    const result = validateExplainerScript(base());
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok) expect(result.script).toEqual(base());
  });
  it('选择题：读题 + 逐项分析也能通过', () => {
    const s = base();
    s.scenes = [
      { type: 'question', from: 'q1', stem: '握手 78 次，有几家公司？', options: [{ label: 'A', text: '12' }, { label: 'B', text: '13' }] },
      { type: 'options', from: 's1', items: [
        { label: 'A', text: '12 家', ok: false, reason: '12 × 11 ÷ 2 = 66，不是 78', at: { line: 's2' } },
        { label: 'B', text: '13 家', ok: true, reason: '13 × 12 ÷ 2 = 78', at: { line: 's7', word: '十三' } },
      ] },
    ];
    expect(validateExplainerScript(s).ok).toBe(true);
  });
  it('模型多写的 keyPoint 直接丢掉，不报错', () => {
    const s = { ...base(), keyPoint: { text: '两两握手要除以二', at: { line: 's3' } } };
    const result = validateExplainerScript(s);
    expect(result.ok).toBe(true);
    if (result.ok) expect('keyPoint' in result.script).toBe(false);
  });
});

describe('validateExplainerScript：形状 / version / title / answer', () => {
  it('version 不是 1 报错', () => { const s = base(); (s as { version: number }).version = 2; expectInvalid(s, 'version'); });
  it('title 超过 20 字报错', () => { const s = base(); s.title = '一二三四五六七八九十一二三四五六七八九十一'; expectInvalid(s, 'title'); });
  it('answer 为空报错', () => { const s = base(); s.answer = '   '; expectInvalid(s, 'answer'); });
});

describe('validateExplainerScript：lines', () => {
  it('say 太短（1 字）报错并点名 id', () => { const s = base(); s.lines[0]!.say = '题'; expectInvalid(s, 'q1'); });
  it('sub 36 字可以、37 字报错并点名 id', () => {
    const s = base();
    s.lines[2]!.sub = '字'.repeat(36);
    expect(validateExplainerScript(s).ok).toBe(true);
    s.lines[2]!.sub = '字'.repeat(37);
    expectInvalid(s, 's1');
  });
  it('id 格式不对（大写）报错', () => { const s = base(); s.lines[0]!.id = 'Q1'; expectInvalid(s, 'id'); });
  it('id 重复报错', () => { const s = base(); s.lines[1]!.id = 'q1'; expectInvalid(s, '重复'); });
  it('带 pause 报错：讲解不停顿', () => { const s = base(); (s.lines[1] as { pause?: number }).pause = 3; expectInvalid(s, 'pause'); });
  it('少于 6 句报错', () => { const s = base(); s.lines = s.lines.slice(0, 5); s.scenes = [s.scenes[0]!, { type: 'steps', from: 's1', rows: [{ tex: 'n', at: { line: 's1' } }] }]; expectInvalid(s, '6–40'); });
  it.each([
    ['先别往下看，自己想三秒。', '先别往下看'],
    ['停下来，自己想一想这一步。', '自己想'],
    ['三天后，这道题还会回来找你。', '三天后'],
    ['再来一道小挑战，换个数字。', '小挑战'],
  ])('和解题无关的话「%s」报错', (say, needle) => {
    const s = base();
    s.lines[3]!.say = say;
    const errors = expectInvalid(s, needle);
    expect(errors.join(' | ')).toContain('s2');
  });
});

describe('validateExplainerScript：say 合计 100–750 字', () => {
  it('合计不足 100 字报错（每句仍合法、关键词仍在）', () => {
    const s = base();
    const short: Record<string, string> = {
      q1: '求 n 。', q2: '共握七十八次。', s1: '一家握 n 减一次。', s2: '合计 n 乘 n 减一。', s3: '算了两遍。',
      s4: '要除以二。', s5: '列方程。', s6: '乘二。', s7: '十三乘十二。', s8: '答案十三。',
    };
    for (const line of s.lines) line.say = short[line.id]!;
    (s.scenes[1] as { rows: Array<{ at: { word?: string } }> }).rows[2]!.at = { line: 's3' } as never;
    expectInvalid(s, '合计字数');
  });
  it('超过 750 字报错', () => {
    const s = base();
    for (const line of s.lines) line.say = '字'.repeat(60);
    s.lines.push(...Array.from({ length: 4 }, (_, i) => ({ id: `s${9 + i}`, say: '字'.repeat(60), sub: '字' })));
    expectInvalid(s, '合计字数');
  });
});

describe('validateExplainerScript：scenes 结构 / 顺序', () => {
  it('场景顺序和句子顺序不一致报错', () => {
    const s = base();
    (s.scenes[1] as { from: string }).from = 's5';
    (s.scenes[2] as { from: string }).from = 's1';
    expectInvalid(s, '场景顺序');
  });
  it('第一个场景不是从第一句开始报错', () => { const s = base(); (s.scenes[0] as { from: string }).from = 'q2'; expectInvalid(s, '第一个场景'); });
  it.each(['traps', 'challenge', 'ending'])('%s 场景不合法', type => {
    const s = base() as unknown as { scenes: unknown[] };
    s.scenes.push({ type, from: 's8', items: [], question: 'x', answer: 'y', prompt: 'z', at: { line: 's8' } });
    expectInvalid(s, `type「${type}」不合法`);
  });
  it('只有原题、没有讲解场景报错', () => {
    const s = base();
    s.scenes = [s.scenes[0]!, { type: 'question', from: 's1', stem: '又一题' }];
    expectInvalid(s, '至少要有一个 steps、diagram 或 options');
  });
  it('一个 steps 场景超过 6 行报错', () => {
    const s = base();
    const rows = (s.scenes[1] as { rows: unknown[] }).rows;
    while (rows.length < 7) rows.push({ tex: 'n', at: { line: 's4' } });
    expectInvalid(s, '1–6 行');
  });
});

describe('validateExplainerScript：at 落在本场景 / word 原样出现', () => {
  it('at.word 没有出现在那句 say 里报错', () => {
    const s = base();
    (s.scenes[1] as { rows: Array<{ at: { word?: string } }> }).rows[0]!.at.word = '斑马';
    expectInvalid(s, 'word');
  });
  it('at.line 不在本场景范围内报错', () => {
    const s = base();
    (s.scenes[1] as { rows: Array<{ at: { line: string } }> }).rows[0]!.at.line = 'q1';
    expectInvalid(s, '不在本场景范围');
  });
});

describe('validateExplainerScript：tex 渲染且无中文', () => {
  it('tex 里有中文报错', () => {
    const s = base();
    (s.scenes[1] as { rows: Array<{ tex?: string }> }).rows[1]!.tex = 'x=中文';
    expectInvalid(s, '中文');
  });
  it('放在 \\text{} 里可以', () => {
    const s = base();
    (s.scenes[1] as { rows: Array<{ tex?: string }> }).rows[1]!.tex = '\\text{第1轮后} = 1 + x';
    expect(validateExplainerScript(s).ok).toBe(true);
  });
  it('KaTeX 拒绝的 tex（\\frac{1}）报错', () => {
    const s = base();
    (s.scenes[1] as { rows: Array<{ tex?: string }> }).rows[1]!.tex = '\\frac{1}';
    expectInvalid(s, 'KaTeX');
  });
});

describe('validateExplainerScript：options.reason 长度', () => {
  it('40 字可以、41 字报错', () => {
    const s = base();
    s.scenes[2] = { type: 'options', from: 's5', items: [{ label: 'A', text: '选项', ok: false, reason: '字'.repeat(40), at: { line: 's5' } }] };
    expect(validateExplainerScript(s).ok).toBe(true);
    s.scenes[2] = { type: 'options', from: 's5', items: [{ label: 'A', text: '选项', ok: false, reason: '字'.repeat(41), at: { line: 's5' } }] };
    expectInvalid(s, 'reason');
  });
});

describe('answersMatch', () => {
  it.each([
    ['13', '13家公司', true],
    ['1', '13', false],
    ['B', 'B', true],
    ['A', 'B', false],
    ['BD', 'DB', true],
    ['A', 'A（$1.26 \\times 10^5\\ \\text{J}$）', true],
    ['A（1.26×10⁵J）', 'A', true],
    ['A（1.26×10⁵J）', 'A（$1.26 \\times 10^5\\ \\text{J}$）', true],
    ['选 A', 'A：$1.26 \\times 10^5\\ \\text{J}$', true],
    ['B', 'A（$1.26 \\times 10^5\\ \\text{J}$）', false],
    ['BD', 'DB (均为正确项)', true],
    ['F', 'F(x)', false],
    ['F', 'F(x) = x + 1', false],
    ['氧化亚铜', '答案是氧化亚铜', true],
  ] as Array<[string, string, boolean]>)('(%s, %s) → %s', (a, b, expected) => {
    expect(answersMatch(a, b)).toBe(expected);
  });
});

describe('estimateSeconds', () => {
  it('按 say 字数 / 4.4 + 句数 × 0.2 + 场景数 × 0.35 + 2.85 计算（没有停顿）', () => {
    const s = base();
    const say = s.lines.reduce((sum, l) => sum + [...l.say].filter(ch => !/\s/u.test(ch) && !'，。！？、：；“”"（）'.includes(ch)).length, 0);
    const expected = say / 4.4 + s.lines.length * 0.2 + s.scenes.length * 0.35 + 2.85;
    expect(estimateSeconds(s)).toBeCloseTo(expected, 6);
    expect(estimateSeconds(s)).toBeLessThan(180);
  });
});

describe('answersMatch：数值符号（独立补测试发现）', () => {
  it.each([
    ['1', '-1', false],
    ['-1', '-1', true],
    ['1.5', '15', false],
    ['4', '±4', false],
    ['±4', '±4', true],
    ['√3/3', '√3/3', true],
    ['3/3', '√3/3', false],
    ['A', 'A．果糖可能转化为葡萄糖', true],
    ['B', 'A．果糖可能转化为葡萄糖', false],
    ['−12', '-12', true],
    ['-3', 'x=-3', true],
    ['3', 'x=-3', false],
    ['a<2', 'a≤2', false],
    ['a≤2', 'a≤2', true],
    ['1/2', '12', false],
    ['1/2+3', '1/(2+3)', false],
    ['23', '2^3', false],
    ['(1+x)^2', '(1+x)^2', true],
    ['2×3', '2+3', false],
  ])('(%s, %s) → %s', (script, insight, expected) => { expect(answersMatch(script, insight)).toBe(expected); });
});

describe('answersMatch：选项写法', () => {
  it.each([
    ['B 选项', 'B', true],
    ['选 B', 'B', true],
    ['C 选项', 'B', false],
    ['a≤2且a≠1', 'A', false],
  ])('(%s, %s) → %s', (script, insight, expected) => { expect(answersMatch(script, insight)).toBe(expected); });
});

describe('answersMatch：AI 解答答案是 LaTeX（2026-12-07 模拟器验收发现）', () => {
  it.each([
    ['200 m', '$200\\ \\text{m}$', true],
    ['32 cm²', '$32\\ \\text{cm}^2$', true],
    ['32 cm^2', '$32\\,\\mathrm{cm}^{2}$', true],
    ['a²+b²=13', '$a^2+b^2=13$', true],
    ['x⁻¹', '$x^{-1}$', true],
    ['2√3/3', '$\\frac{2\\sqrt{3}}{3}$', true],
    ['1/(2+3)', '$\\frac{1}{2+3}$', true],
    ['1/2+3', '$\\frac{1}{2+3}$', false],
    ['30°', '$30^\\circ$', true],
    ['2×3', '$2\\times 3$', true],
    ['2+3', '$2\\times 3$', false],
    ['x≤2', '$x \\leq 2$', true],
    ['x<2', '$x \\leq 2$', false],
    ['k = -2', '$k = -2$', true],
    ['2', '$k = -2$', false],
    ['-6', '$x = -6$', true],
    ['3 cm²', '$32\\ \\text{cm}^2$', false],
  ])('(%s, %s) → %s', (script, insight, expected) => { expect(answersMatch(script, insight)).toBe(expected); });
});

describe('answersMatch：百分号、比号、度数、逗号、多解和简写 LaTeX（2026-12-07 Qoder 独立审查发现）', () => {
  it.each([
    // 符号不能丢：50 和 50%、12 和 1:2、30 和 30°、(1,2) 和 (12) 是不同的答案。
    ['50', '50%', false],
    ['50%', '50%', true],
    ['12', '1:2', false],
    ['1:2', '1∶2', true],
    ['1:2', '1：2', true],
    ['1,2', '12', false],
    ['(1,2)', '(12)', false],
    ['(1, 2)', '(1，2)', true],
    ['30', '30°', false],
    // 多解、多个量：只写其中一个是不完整的答案。
    ['x=2', 'x=2或x=-2', false],
    ['2', 'x=2或x=-2', false],
    ['x=2 或 x=-2', '$x=2$ 或 $x=-2$', true],
    ['a=2', 'a=2，b=3', false],
    ['a=2,b=3', 'a=2，b=3', true],
    ['a=2,b=3', 'a=2、b=3', true],
    ['x', 'x=2', false],
    // 不带花括号的 \frac12、\sqrt2 是常见简写。
    ['1/2', '$\\frac12$', true],
    ['√2', '$\\sqrt2$', true],
    ['1/2', '$\\dfrac{1}2$', true],
    ['2√3/3', '$\\frac{2\\sqrt3}{3}$', true],
    ['1/3', '$\\frac12$', false],
  ])('(%s, %s) → %s', (script, insight, expected) => { expect(answersMatch(script, insight)).toBe(expected); });
});

/** 真实模型（2026-12-02 试写）常见的偏差：嵌套场景、ok 写成对/错、多写 pause、at 指到场景外。 */
function modelLike(): Record<string, unknown> {
  const s = JSON.parse(JSON.stringify(base())) as Record<string, unknown> & { lines: Array<Record<string, unknown>>; scenes: Array<Record<string, unknown>> };
  s.lines[1]!.pause = 3; // 旧格式的「停 3 秒」
  s.lines[6]!.pause = 3;
  const [question, steps] = s.scenes as Array<Record<string, unknown>>;
  const { type: _q, from: qFrom, ...qBody } = question!;
  const { type: _s, from: sFrom, ...sBody } = steps!;
  sBody.result = { text: 'n(n-1)/2', at: { line: 's8', word: '十三' } }; // 场景外
  (sBody.rows as Array<Record<string, unknown>>)[0]!.at = { line: 's1', word: '没有这个词' };
  s.scenes = [
    { from: qFrom, question: qBody },
    { from: sFrom, steps: sBody },
    { type: 'options', from: 's5', items: [{ label: 'A', text: '选项甲', ok: '对', reason: '理由甲', at: { line: 's5' } }, { label: 'B', text: '选项乙', ok: '错', reason: '理由乙', at: { line: 's6' } }] },
  ];
  return s;
}

describe('normalizeExplainerScript', () => {
  it('没修正前不通过，修正后通过', () => {
    expect(validateExplainerScript(modelLike()).ok).toBe(false);
    const result = validateExplainerScript(normalizeExplainerScript(modelLike()));
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });
  it('嵌套场景展开成 type + 字段，内容不变', () => {
    const n = normalizeExplainerScript(modelLike()) as { scenes: Array<Record<string, unknown>> };
    expect(n.scenes[0]).toMatchObject({ type: 'question', from: 'q1', stem: (base().scenes[0] as { stem: string }).stem });
    expect(n.scenes[1]).toMatchObject({ type: 'steps', from: 's1', title: '握手次数怎么算' });
  });
  it('ok 的「对 / 错」按各自选项转成 true / false', () => {
    const n = normalizeExplainerScript(modelLike()) as { scenes: Array<{ items?: Array<{ label: string; ok: unknown }> }> };
    expect(n.scenes[2]!.items!.map(i => [i.label, i.ok])).toEqual([['A', true], ['B', false]]);
  });
  it('模型写的 pause 一律去掉', () => {
    const n = normalizeExplainerScript(modelLike()) as { lines: Array<{ id: string; pause?: number }> };
    expect(n.lines.filter(l => 'pause' in l)).toEqual([]);
  });
  it('场景外的 at 挪到本场景最后一句并去掉 word；不在 say 里的 word 去掉', () => {
    const n = normalizeExplainerScript(modelLike()) as { scenes: Array<{ rows?: Array<{ at: unknown }>; result?: { at: unknown } }> };
    expect(n.scenes[1]!.result!.at).toEqual({ line: 's4' });
    expect(n.scenes[1]!.rows![0]!.at).toEqual({ line: 's1' });
  });
});

describe('文字字段里的 LaTeX（2026-12-07 模拟器验收发现画面露出 \\text{…}）', () => {
  it('推导行 text 里写了 LaTeX：normalize 挪到 tex（中文包进 \\text{}），修正后通过', () => {
    const s = base() as unknown as { scenes: Array<{ rows?: Array<Record<string, unknown>> }> };
    s.scenes[1]!.rows![0] = { text: '\\text{规则：绝对值大的反而小}', at: { line: 's1' } };
    s.scenes[1]!.rows![2] = { text: '\\text{已知 } a+b=5,\; ab=6', at: { line: 's3' } };
    expectInvalid(s, 'LaTeX 命令');
    const n = normalizeExplainerScript(s) as typeof s;
    expect(n.scenes[1]!.rows![0]).toEqual({ tex: '\\text{规则：绝对值大的反而小}', at: { line: 's1' } });
    expect(n.scenes[1]!.rows![2]).toEqual({ tex: '\\text{已知 } a+b=5,\; ab=6', at: { line: 's3' } });
    expect(validateExplainerScript(n).ok).toBe(true);
  });
  it('$…$ 里的公式不算；$ 外的命令在题干、选项理由、结果里都报错', () => {
    const s = base();
    (s.scenes[0] as { stem: string }).stem = '已知 $\\frac{1}{2}$ 和 n，求 n。';
    expect(validateExplainerScript(s).ok).toBe(true);
    (s.scenes[0] as { stem: string }).stem = '已知 \\frac{1}{2} 和 n，求 n。';
    expectInvalid(s, 'stem');
    const t = base();
    (t.scenes[2] as { result: { text: string } }).result.text = 'n = 13\\,';
    expectInvalid(t, 'result');
    const u = base();
    u.scenes[2] = { type: 'options', from: 's5', items: [{ label: 'A', text: '13', ok: true, reason: '\\dfrac{13 \\times 12}{2}=78', at: { line: 's5' } }] };
    expectInvalid(u, 'reason');
  });
});

describe('normalizeExplainerScript：公式里的中文', () => {
  it('裸写的中文包进 \\text{}，已经包好的不动，修正后通过校验', () => {
    const s = base() as unknown as { scenes: Array<{ rows?: Array<{ tex?: string }> }> };
    s.scenes[1]!.rows![1]!.tex = 'mv_1 = (M+m)v_共';
    s.scenes[2]!.rows![0]!.tex = '\\text{第1轮后} = 1 + x';
    s.scenes[2]!.rows![1]!.tex = '\\frac{路程}{时间}=2';
    expect(validateExplainerScript(s).ok).toBe(false);
    const n = normalizeExplainerScript(s) as typeof s;
    expect(n.scenes[1]!.rows![1]!.tex).toBe('mv_1 = (M+m)v_\\text{共}');
    expect(n.scenes[2]!.rows![0]!.tex).toBe('\\text{第1轮后} = 1 + x');
    expect(n.scenes[2]!.rows![1]!.tex).toBe('\\frac{\\text{路程}}{\\text{时间}}=2');
    expect(validateExplainerScript(n).ok).toBe(true);
  });
});

describe('diagram 示意图场景校验 (#261)', () => {
  it('合法的抛物线 diagram 场景（含曲线、虚线对称轴、交点、标注和下方公式行）通过校验', () => {
    const s = base();
    s.scenes[1] = {
      type: 'diagram',
      from: 's1',
      title: '画出抛物线示意图',
      diagram: {
        xRange: [-7, 3],
        yRange: [-10, 6],
        showAxes: true,
        curves: [{ kind: 'quadratic', a: 1, b: 4, c: -5, color: 'blue', label: 'y = x²+2mx-(5/4)m²', at: { line: 's1' } }],
        segments: [
          { from: [-2, -10], to: [-2, 6], style: 'dashed', color: 'orange', label: 'x = -m', at: { line: 's2' } },
          { from: [-5, 0], to: [1, 0], style: 'arrow', color: 'red', label: 'AB = 6', at: { line: 's3' } },
        ],
        points: [
          { x: -5, y: 0, label: 'A', color: 'red', at: { line: 's2' } },
          { x: 1, y: 0, label: 'B', color: 'red', at: { line: 's2' } },
        ],
        labels: [{ x: -2, y: -9, text: '顶点', color: 'ink', at: { line: 's4' } }],
      },
      rows: [{ tex: '\\Delta = 9m^2 > 0', at: { line: 's4' } }],
    };
    const res = validateExplainerScript(normalizeExplainerScript(s));
    expect(res.ok).toBe(true);
  });

  it('xRange 非递增、缺图元、或图元 at 越出本场景范围时判失败', () => {
    const s1 = base();
    s1.scenes[1] = {
      type: 'diagram',
      from: 's1',
      diagram: { xRange: [5, -5], yRange: [-5, 5], showAxes: true, curves: [], segments: [], points: [], labels: [] },
    };
    expectInvalid(s1, 'xRange');
    expectInvalid(s1, '至少要有一个图元');

    const s2 = base();
    s2.scenes[1] = {
      type: 'diagram',
      from: 's1',
      diagram: {
        xRange: [-5, 5], yRange: [-5, 5], showAxes: true,
        curves: [{ kind: 'quadratic', a: 1, b: 0, c: 0, at: { line: 's8' } }],
        segments: [], points: [], labels: [],
      },
    };
    expectInvalid(s2, '不在本场景范围内');

    const s3 = base();
    s3.scenes[1] = {
      type: 'diagram',
      from: 's1',
      diagram: {
        xRange: [-5, 5], yRange: [-5, 5], showAxes: true,
        curves: [{ kind: 'quadratic', a: 1, b: 0, c: 0, label: 'y = $x^2$' }],
        segments: [], points: [], labels: [],
      },
    };
    expectInvalid(s3, '不能包含 $ 或 **');
  });
});

describe('按小问的 diagram 覆盖（#331）', () => {
  /** base() 的第二景换成带 part 的抛物线 diagram（at 都在 s1–s4，落在该场景跨度内）。 */
  function withDiagram(part?: string): ExplainerScript {
    const s = base();
    s.parts = [{ label: '(1)', diagram: true }];
    s.scenes[1] = {
      type: 'diagram',
      from: 's1',
      ...(part !== undefined ? { part } : {}),
      title: '画出抛物线示意图',
      diagram: {
        xRange: [-7, 3], yRange: [-10, 6], showAxes: true,
        curves: [{ kind: 'quadratic', a: 1, b: 4, c: -5, color: 'blue', at: { line: 's1' } }],
        segments: [], points: [{ x: -5, y: 0, label: 'A', at: { line: 's2' } }], labels: [],
      },
    };
    return s;
  }

  it('parts 声明的小问有 part 指向它的 diagram 场景：通过，parts 与 part 原样保留', () => {
    const result = validateExplainerScript(normalizeExplainerScript(withDiagram('(1)')));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.script.parts).toEqual([{ label: '(1)', diagram: true }]);
    expect(result.script.scenes[1]).toMatchObject({ type: 'diagram', part: '(1)' });
  });

  it('diagram:true 的小问没有覆盖它的 diagram 场景：判失败并点名小问', () => {
    const s = base();
    s.parts = [{ label: '(1)', diagram: true }, { label: '(2)', diagram: true }];
    const errors = expectInvalid(s, '小问「(1)」');
    expect(errors.join(' | ')).toContain('小问「(2)」');
  });

  it('diagram 场景的 part 必须是声明过的 label；缺 part 也判失败', () => {
    expectInvalid(withDiagram('(9)'), 'parts 里声明的小问 label');
    expectInvalid(withDiagram(undefined), 'parts 里声明的小问 label');
  });

  it('非 diagram 场景写了 part：判失败（只有 diagram 场景按小问配图）', () => {
    const s = withDiagram('(1)');
    (s.scenes[0] as { part?: string }).part = '(1)';
    expectInvalid(s, '非 diagram 场景的 part 必须为 null');
  });

  it('diagram:false 的小问不要求图；parts 形状不对、label 重复判失败', () => {
    const s = base();
    s.parts = [{ label: '(1)', diagram: false }];
    expect(validateExplainerScript(s).ok).toBe(true);
    const badShape = base();
    (badShape as { parts: unknown }).parts = [{ label: '(1)' }];
    expectInvalid(badShape, 'parts[0]');
    const dup = base();
    dup.parts = [{ label: '(1)', diagram: false }, { label: '(1)', diagram: true }];
    expectInvalid(dup, '重复');
    const empty = base();
    (empty as { parts: unknown }).parts = [];
    expectInvalid(empty, 'parts');
  });

  it('旧脚本没有 parts：diagram 场景不带 part 也照常通过（兼容 #331 之前的存储与回放）', () => {
    const s = base();
    s.scenes[1] = {
      type: 'diagram', from: 's1', title: '画图',
      diagram: { xRange: [-5, 5], yRange: [-5, 5], showAxes: true, curves: [{ kind: 'quadratic', a: 1, b: 0, c: 0, at: { line: 's1' } }], segments: [], points: [], labels: [] },
    };
    const result = validateExplainerScript(normalizeExplainerScript(s));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok) expect(result.script.parts).toBeUndefined();
  });

  it('normalizeExplainerScript：part:null 当没写，parts 里的 null 字段去掉', () => {
    const s = withDiagram('(1)');
    (s.scenes[0] as { part?: string | null }).part = null;
    const normalized = normalizeExplainerScript(s) as ExplainerScript;
    expect(normalized.scenes[0]).not.toHaveProperty('part');
    expect(validateExplainerScript(normalized).ok).toBe(true);
  });

  it('normalizeExplainerScript：非 diagram 场景 part:"" 当没写；diagram 的 part 空串仍判失败（#331 复核）', () => {
    const s = withDiagram('(1)');
    (s.scenes[0] as { part?: string }).part = '';
    const normalized = normalizeExplainerScript(s) as ExplainerScript;
    expect(normalized.scenes[0]).not.toHaveProperty('part');
    expect(validateExplainerScript(normalized).ok).toBe(true);
    // diagram 的空串 part 不被清理：覆盖校验照常报错。
    expectInvalid(withDiagram(''), 'parts 里声明的小问 label');
    expect(validateExplainerScript(normalizeExplainerScript(withDiagram(''))).ok).toBe(false);
  });

  /** 10 个小问全要图：question + 10 个互不相同、各挂各 part 的 diagram + 结尾 summary（2 句口播），共 12 景。
   * 每张图按小问取唯一值：直线 y = i·x + (11 − i)，关键点 P_i = (i, i² + 11 − i) 恰好在这条直线上。 */
  function tenDiagramScript(): ExplainerScript {
    const lines: ExplainerScript['lines'] = [{ id: 'q1', say: '这道题一共十个小问，条件都写在题干里，先认真读题。', sub: '十个小问，条件在题干' }];
    const scenes: ExplainerScript['scenes'] = [{ type: 'question', from: 'q1', stem: '如图，回答下列十个小问。' }];
    const parts: Array<{ label: string; diagram: boolean }> = [];
    for (let i = 1; i <= 10; i++) {
      lines.push({ id: `s${i}`, say: `第 ${i} 问先画示意图，再结合图形计算，结果是 ${i}。`, sub: `第 ${i} 问画图再算` });
      parts.push({ label: `(${i})`, diagram: true });
      scenes.push({
        type: 'diagram', from: `s${i}`, part: `(${i})`, title: `第 ${i} 问示意图`,
        diagram: {
          xRange: [-5, 15], yRange: [-5, 110], showAxes: true,
          curves: [{ kind: 'linear', a: i, b: 11 - i, color: 'blue', label: `第 ${i} 问直线`, at: { line: `s${i}` } }],
          segments: [], points: [{ x: i, y: i * i + 11 - i, label: `P${i}`, color: 'red', at: { line: `s${i}` } }], labels: [],
        },
      });
    }
    lines.push(
      { id: 't1', say: '这十问的套路都是先画图，再列式计算。', sub: '套路：先画图，再列式' },
      { id: 't2', say: '对应知识点是一次函数的图象与性质。', sub: '知识点：一次函数图象' },
    );
    scenes.push({
      type: 'summary', from: 't1', title: '套路与知识点总结',
      patterns: [{ trigger: '多小问且每问要图', action: '逐问画图，再列式计算', at: { line: 't1', word: '画图' } }],
      knowledge: [{ chapter: '第十九章 一次函数', point: '一次函数的图象', role: '用图象看清每问变化', at: { line: 't2', word: '一次函数' } }],
    });
    return { version: 1, title: '十问逐题讲', answer: '见各小问', parts, lines, scenes };
  }

  it('10 个小问全要图仍可满足：question + 10 个 diagram + summary = 12 个场景（#331 复核）', () => {
    const s = tenDiagramScript();
    const result = validateExplainerScript(normalizeExplainerScript(s));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.script.scenes).toHaveLength(12);
    expect(result.script.parts).toHaveLength(10);
    // 10 张图互不相同、各挂各的小问：part、直线系数、关键点都按小问取唯一值，at 绑到本问的口播。
    const diagrams = result.script.scenes.filter(scene => scene.type === 'diagram');
    expect(diagrams).toHaveLength(10);
    expect(new Set(diagrams.map(d => d.part)).size).toBe(10);
    diagrams.forEach((d, idx) => {
      const i = idx + 1;
      expect(d.part).toBe(`(${i})`);
      expect(d.from).toBe(`s${i}`);
      expect(d.diagram.curves[0]).toMatchObject({ kind: 'linear', a: i, b: 11 - i, at: { line: `s${i}` } });
      expect(d.diagram.points[0]).toMatchObject({ x: i, y: i * i + 11 - i, label: `P${i}`, at: { line: `s${i}` } });
    });
    // 结尾 summary 形状完整：patterns/knowledge 齐全，at 落在 summary 自己的 2 句口播里。
    const last = result.script.scenes[11]!;
    expect(last.type).toBe('summary');
    if (last.type !== 'summary') return;
    expect(last.from).toBe('t1');
    expect(last.patterns).toEqual([{ trigger: '多小问且每问要图', action: '逐问画图，再列式计算', at: { line: 't1', word: '画图' } }]);
    expect(last.knowledge).toEqual([{ chapter: '第十九章 一次函数', point: '一次函数的图象', role: '用图象看清每问变化', at: { line: 't2', word: '一次函数' } }]);
  });

  it('13 个场景超出预算：判失败并点名当前数量（上限 12）', () => {
    const s = tenDiagramScript();
    s.lines.splice(11, 0, { id: 's11', say: '再把十问的结果汇总核对一遍。', sub: '汇总核对十问结果' });
    s.scenes.splice(11, 0, { type: 'steps', from: 's11', rows: [{ text: '汇总核对', at: { line: 's11' } }] });
    const errors = expectInvalid(s, '2–12');
    expect(errors.join(' | ')).toContain('当前 13');
  });

  it('旧形状 11 景（无 summary）仍通过：summary 不做全局必需，历史记录可缺（#331 兼容）', () => {
    const s = tenDiagramScript();
    s.scenes.pop();
    s.lines = s.lines.filter(line => line.id !== 't1' && line.id !== 't2');
    const result = validateExplainerScript(normalizeExplainerScript(s));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok) expect(result.script.scenes).toHaveLength(11);
  });
});

describe('summary 套路与知识点总结场景校验 (#261)', () => {
  it('合法 summary 场景通过校验，缺失 patterns/knowledge 或 at 越界判失败', () => {
    const s = base();
    s.scenes.push({
      type: 'summary',
      from: 's8',
      title: '套路与知识点总结',
      patterns: [{ trigger: '求两两握手次数', action: '用组合公式 $n(n-1)/2$ 列方程', at: { line: 's8' } }],
      knowledge: [{ chapter: '第二十一章 一元二次方程', point: '实际问题与一元二次方程', role: '由总次数建立一元二次方程', at: { line: 's8' } }],
    });
    expect(validateExplainerScript(normalizeExplainerScript(s)).ok).toBe(true);

    const bad = base();
    bad.scenes.push({ type: 'summary', from: 's8', patterns: [], knowledge: [] });
    expectInvalid(bad, 'patterns 必须为 1–3 条');
    expectInvalid(bad, 'knowledge 必须为 1–3 条');
  });
});
