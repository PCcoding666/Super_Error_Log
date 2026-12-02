/**
 * 讲解脚本校验器 / 答案一致性 / 系统结尾 / 时长估算的单元测试。
 * 每个规则都用「只破坏该规则」的脚本验证它会报错并点名出错的 id/字段。合成数据，不碰网络与数据库。
 */
import { describe, expect, it } from 'vitest';
import {
  answersMatch, appendEnding, ENDING_LINES, estimateSeconds, hasInsightUncertainty, normalizeExplainerScript, validateExplainerScript, type ExplainerScript,
} from '../../src/explainer/script.js';

/** 一份必然通过校验的主体脚本（握手问题，答案 13）。每个用例克隆后再改，互不污染。 */
function base(): ExplainerScript {
  return {
    version: 1,
    title: '握手问题怎么想',
    answer: '13',
    keyPoint: { text: '两两握手要除以二', at: { line: 'g3', word: '除以二' } },
    lines: [
      { id: 'h1', say: '这道题问十三家公司怎么算，先别急着下笔。', sub: '13 家公司怎么算？先别急着下笔' },
      { id: 'h2', say: '很多人直接把七十八当成公司数，这就错了。', sub: '别把 **78** 当成公司数' },
      { id: 'g1', say: '先别往下看，自己想三秒。', sub: '先自己想三秒', pause: 3 },
      { id: 'g2', say: '关键是每家公司和其他公司都握一次手。', sub: '每家公司和其他公司握一次手' },
      { id: 'g3', say: 'n 家公司两两握手，次数是 n 乘 n 减一除以二。', sub: '握手次数 = n(n−1)÷2' },
      { id: 's1', say: '题目说一共握了七十八次手。', sub: '一共握了 **78** 次手' },
      { id: 's2', say: '所以 n 乘 n 减一除以二等于七十八。', sub: 'n(n−1)÷2 = 78' },
      { id: 's3', say: '两边乘二，n 乘 n 减一等于一百五十六。', sub: 'n(n−1) = 156' },
      { id: 's4', say: '十三乘十二正好是一百五十六，所以 n 等于十三。', sub: '13×12 = 156，n = **13**' },
      { id: 't1', say: '易错点是忘了除以二，把顺序当成组合。', sub: '别忘了 **除以 2**' },
      { id: 'x1', say: '换个问法，如果有二十家公司，一共握几次手？先想三秒。', sub: '20 家公司握几次手？', pause: 3 },
      { id: 'x2', say: '答案是十九乘二十除以二，等于一百九十次。', sub: '19×20÷2 = **190** 次' },
    ],
    scenes: [
      { type: 'question', from: 'h1', stem: '有 n 家公司，每两家公司握一次手，一共握了 78 次手，求 n。' },
      { type: 'steps', from: 'g2', title: '列式求解', rows: [{ tex: 'n(n-1)/2=78', at: { line: 'g2', word: '公司' } }, { tex: 'n(n-1)=156', at: { line: 's3' } }], result: { text: 'n=13', at: { line: 's4', word: '十三' } } },
      { type: 'traps', from: 't1', items: [{ title: '忘除以二', tex: 'n(n-1)', why: '顺序握手会重复计一次', at: { line: 't1', word: '除以二' } }] },
      { type: 'challenge', from: 'x1', question: '20 家公司一共握几次手？', answer: '190', work: '19\\times20/2=190', at: { line: 'x2', word: '一百九十' } },
    ],
  };
}

const clone = (s: ExplainerScript): ExplainerScript => JSON.parse(JSON.stringify(s)) as ExplainerScript;
function expectInvalid(s: ExplainerScript, needle: string): string[] {
  const result = validateExplainerScript(s);
  expect(result.ok).toBe(false);
  if (result.ok) return [];
  expect(result.errors.join(' | ')).toContain(needle);
  return result.errors;
}

describe('validateExplainerScript：合法脚本', () => {
  it('一份结构完整的主体脚本通过校验', () => {
    const result = validateExplainerScript(base());
    expect(result.ok).toBe(true);
  });
});

describe('validateExplainerScript：规则 1（形状 / version / title / answer）', () => {
  it('version 不是 1 报错', () => { const s = base(); (s as { version: number }).version = 2; expectInvalid(s, 'version'); });
  it('title 超过 20 字报错', () => { const s = base(); s.title = '一二三四五六七八九十一二三四五六七八九十一'; expectInvalid(s, 'title'); });
  it('answer 为空报错', () => { const s = base(); s.answer = '   '; expectInvalid(s, 'answer'); });
});

describe('validateExplainerScript：规则 2（lines）', () => {
  it('模型用了系统结尾 id e1 报错', () => { const s = base(); s.lines[0]!.id = 'e1'; expectInvalid(s, 'e1'); });
  it('say 太短（1 字）报错并点名 id', () => { const s = base(); s.lines[0]!.say = '题'; expectInvalid(s, 'h1'); });
  it('sub 36 字可以、37 字报错并点名 id', () => {
    const s = base(); s.lines[0]!.sub = '字'.repeat(36); expect(validateExplainerScript(s).ok).toBe(true);
    s.lines[0]!.sub = '字'.repeat(37); expectInvalid(s, 'h1');
  });
  it('id 格式不对（大写）报错', () => { const s = base(); s.lines[0]!.id = 'H1'; expectInvalid(s, 'id'); });
  it('id 重复报错', () => { const s = base(); s.lines[1]!.id = 'h1'; expectInvalid(s, '重复'); });
  it('pause 不是 3 报错', () => { const s = base(); (s.lines[2] as { pause?: number }).pause = 2; expectInvalid(s, 'pause'); });
});

describe('validateExplainerScript：规则 3（恰好两句 pause）', () => {
  it('三句 pause 报错', () => { const s = base(); (s.lines[0] as { pause?: number }).pause = 3; expectInvalid(s, 'pause'); });
  it('只有一句 pause 报错', () => { const s = base(); delete (s.lines[10] as { pause?: number }).pause; expectInvalid(s, 'pause'); });
});

describe('validateExplainerScript：规则 4（say 合计 150–480 字）', () => {
  it('合计不足 150 字报错（每句仍合法、关键词仍在）', () => {
    const short: Record<string, string> = {
      h1: '这道题怎么算？', h2: '别把七十八当公司数。', g1: '自己想三秒。', g2: '每家公司握一次手。',
      g3: '次数是 n 乘 n 减一除以二。', s1: '一共握了七十八次。', s2: 'n 乘 n 减一除以二等于七十八。',
      s3: 'n 乘 n 减一等于一百五十六。', s4: '十三乘十二等于一百五十六。', t1: '忘了除以二。',
      x1: '二十家公司握几次手？', x2: '等于一百九十次。',
    };
    const s = base();
    for (const line of s.lines) line.say = short[line.id]!;
    expectInvalid(s, '合计字数');
  });
});

describe('validateExplainerScript：规则 5（scenes 结构 / 顺序）', () => {
  it('场景顺序和句子顺序不一致报错', () => {
    const s = base();
    (s.scenes[1] as { from: string }).from = 't1';
    (s.scenes[2] as { from: string }).from = 'g2';
    expectInvalid(s, '场景顺序');
  });
  it('第一个场景不是从第一句开始报错', () => { const s = base(); (s.scenes[0] as { from: string }).from = 'h2'; expectInvalid(s, '第一个场景'); });
  it('最后一个场景不是 challenge 报错', () => {
    const s = base();
    s.scenes[3] = { type: 'traps', from: 'x1', items: [{ title: 'x', why: 'y', at: { line: 'x2' } }] };
    expectInvalid(s, 'challenge');
  });
});

describe('validateExplainerScript：规则 6（at 落在本场景 / word 原样出现）', () => {
  it('at.word 没有出现在那句 say 里报错', () => {
    const s = base();
    (s.scenes[1] as { rows: Array<{ at: { word?: string } }> }).rows[0]!.at.word = '斑马';
    expectInvalid(s, 'word');
  });
  it('at.line 不在本场景范围内报错', () => {
    const s = base();
    (s.scenes[1] as { rows: Array<{ at: { line: string } }> }).rows[0]!.at.line = 'h1';
    expectInvalid(s, '不在本场景范围');
  });
});

describe('validateExplainerScript：规则 7（pause 位置）', () => {
  it('第一句 pause 不在 question 场景里报错', () => {
    const s = base();
    delete (s.lines[2] as { pause?: number }).pause;   // g1 不再 pause
    (s.lines[5] as { pause?: number }).pause = 3;       // s1（steps 场景）pause
    expectInvalid(s, 'question');
  });
});

describe('validateExplainerScript：规则 8（tex / work 渲染且无中文）', () => {
  it('tex 里有中文报错', () => {
    const s = base();
    (s.scenes[1] as { rows: Array<{ tex?: string }> }).rows[0]!.tex = 'x=中文';
    expectInvalid(s, '中文');
  });
  it('KaTeX 拒绝的 tex（\\frac{1}）报错', () => {
    const s = base();
    (s.scenes[1] as { rows: Array<{ tex?: string }> }).rows[0]!.tex = '\\frac{1}';
    expectInvalid(s, 'KaTeX');
  });
});

describe('validateExplainerScript：规则 9（keyPoint / reason / why 长度）', () => {
  it('keyPoint.text 超过 25 字报错', () => { const s = base(); s.keyPoint!.text = '字'.repeat(26); expectInvalid(s, 'keyPoint'); });
  it('traps.why 40 字可以、41 字报错', () => {
    const s = base();
    (s.scenes[2] as { items: Array<{ why: string }> }).items[0]!.why = '字'.repeat(40);
    expect(validateExplainerScript(s).ok).toBe(true);
    (s.scenes[2] as { items: Array<{ why: string }> }).items[0]!.why = '字'.repeat(41);
    expectInvalid(s, 'why');
  });
  it('options.reason 30 字可以、31 字报错', () => {
    const s = base();
    s.scenes[2] = { type: 'options', from: 't1', items: [{ label: 'A', text: '选项', ok: false, reason: '字'.repeat(30), at: { line: 't1' } }] };
    expect(validateExplainerScript(s).ok).toBe(true);
    s.scenes[2] = { type: 'options', from: 't1', items: [{ label: 'A', text: '选项', ok: false, reason: '字'.repeat(31), at: { line: 't1' } }] };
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
    ['氧化亚铜', '答案是氧化亚铜', true],
  ] as Array<[string, string, boolean]>)('(%s, %s) → %s', (a, b, expected) => {
    expect(answersMatch(a, b)).toBe(expected);
  });
});

describe('appendEnding', () => {
  it('恰好追加 e1–e3 三句和 ending 场景，且结果仍通过校验', () => {
    const model = base();
    const result = validateExplainerScript(model);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const final = appendEnding(result.script);
    expect(final.lines).toHaveLength(model.lines.length + 3);
    expect(final.lines.slice(-3)).toEqual(ENDING_LINES);
    expect(final.scenes).toHaveLength(model.scenes.length + 1);
    expect(final.scenes[final.scenes.length - 1]).toEqual({ type: 'ending', from: 'e1', prompt: '这道题，我当初卡在哪一步？' });
    expect(validateExplainerScript(final).ok).toBe(true);
  });
});

describe('estimateSeconds', () => {
  it('按 say 字数 / 4.4 + 句数 × 0.2 + 2 × 3.55 + 2.9 计算', () => {
    const s = base();
    const say = s.lines.reduce((sum, l) => sum + [...l.say].filter(ch => !/\s/u.test(ch) && !'，。！？、：；“”"（）'.includes(ch)).length, 0);
    const expected = say / 4.4 + s.lines.length * 0.2 + 2 * 3.55 + 2.9;
    expect(estimateSeconds(s)).toBeCloseTo(expected, 6);
    expect(estimateSeconds(s)).toBeLessThan(120);
  });
});

describe('tex 里的中文', () => {
  it('放在 \\text{} 里可以，裸写报错', () => {
    const s = base();
    (s.scenes[1] as { rows: Array<{ tex?: string }> }).rows[0]!.tex = '\\text{第1轮后} = 1 + x';
    expect(validateExplainerScript(s).ok).toBe(true);
    (s.scenes[1] as { rows: Array<{ tex?: string }> }).rows[0]!.tex = '第1轮后 = 1 + x';
    expectInvalid(s, '中文');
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

/** 真实模型（2026-12-02 试写）常见的偏差：嵌套场景、ok 写成对/错、pause 漏写或写错位置、at 指到场景外。 */
function modelLike(): Record<string, unknown> {
  const s = JSON.parse(JSON.stringify(base())) as Record<string, unknown> & { lines: Array<Record<string, unknown>>; scenes: Array<Record<string, unknown>> };
  for (const line of s.lines) delete line.pause;
  s.lines[0]!.pause = 3; // 写错位置
  const [question, steps, , challenge] = s.scenes as Array<Record<string, unknown>>;
  const { type: _q, from: qFrom, ...qBody } = question!;
  const { type: _s, from: sFrom, ...sBody } = steps!;
  (sBody.result as Record<string, unknown>).at = { line: 't1', word: '除以二' }; // 场景外
  (sBody.rows as Array<Record<string, unknown>>)[0]!.at = { line: 'g2', word: '没有这个词' };
  s.scenes = [
    { from: qFrom, question: qBody },
    { from: sFrom, steps: sBody },
    { type: 'options', from: 't1', items: [{ label: 'A', text: '选项甲', ok: '对', reason: '理由甲', at: { line: 't1' } }, { label: 'B', text: '选项乙', ok: '错', reason: '理由乙', at: { line: 't1' } }] },
    challenge!,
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
    expect(n.scenes[0]).toMatchObject({ type: 'question', from: 'h1', stem: base().scenes[0]!.type === 'question' ? (base().scenes[0] as { stem: string }).stem : '' });
    expect(n.scenes[1]).toMatchObject({ type: 'steps', from: 'g2', title: '列式求解' });
  });
  it('ok 的「对 / 错」按各自选项转成 true / false', () => {
    const n = normalizeExplainerScript(modelLike()) as { scenes: Array<{ items?: Array<{ label: string; ok: unknown }> }> };
    expect(n.scenes[2]!.items!.map(i => [i.label, i.ok])).toEqual([['A', true], ['B', false]]);
  });
  it('pause 固定在 question 场景最后一句（g1）和 challenge 场景第一句（x1）', () => {
    const n = normalizeExplainerScript(modelLike()) as { lines: Array<{ id: string; pause?: number }> };
    expect(n.lines.filter(l => l.pause === 3).map(l => l.id)).toEqual(['g1', 'x1']);
  });
  it('场景外的 at 挪到本场景最后一句并去掉 word；不在 say 里的 word 去掉', () => {
    const n = normalizeExplainerScript(modelLike()) as { scenes: Array<{ rows?: Array<{ at: unknown }>; result?: { at: unknown } }> };
    expect(n.scenes[1]!.result!.at).toEqual({ line: 's4' });
    expect(n.scenes[1]!.rows![0]!.at).toEqual({ line: 'g2' });
  });
});

describe('hasInsightUncertainty（拿不准字段）', () => {
  it.each([
    [null, false],
    [undefined, false],
    ['', false],
    ['   ', false],
    ['无', false],
    ['  无\n', false],
    ['无。', true],
    ['图中有手写痕迹干扰，需确认题目问的是"不正确的是"', true],
  ])('%j → %s', (value, expected) => { expect(hasInsightUncertainty(value as string | null | undefined)).toBe(expected); });
});

describe('normalizeExplainerScript：公式里的中文', () => {
  it('裸写的中文包进 \\text{}，已经包好的不动，修正后通过校验', () => {
    const s = base() as unknown as { scenes: Array<{ rows?: Array<{ tex?: string }>; work?: string }> };
    s.scenes[1]!.rows![0]!.tex = 'mv_1 = (M+m)v_共';
    s.scenes[1]!.rows![1]!.tex = '\\text{第1轮后} = 1 + x';
    s.scenes[3]!.work = '\\frac{路程}{时间}=2';
    expect(validateExplainerScript(s).ok).toBe(false);
    const n = normalizeExplainerScript(s) as typeof s;
    expect(n.scenes[1]!.rows![0]!.tex).toBe('mv_1 = (M+m)v_\\text{共}');
    expect(n.scenes[1]!.rows![1]!.tex).toBe('\\text{第1轮后} = 1 + x');
    expect(n.scenes[3]!.work).toBe('\\frac{\\text{路程}}{\\text{时间}}=2');
    expect(validateExplainerScript(n).ok).toBe(true);
  });
});
