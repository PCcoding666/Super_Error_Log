/**
 * issue #206 独立补充回归测试（不与 explainerScript.test.ts 重复）：
 * - normalizeExplainerScript 只修结构/ok/pause/at，绝不改内容（题干、选项、步骤文字/公式、答案、小挑战答案）；
 * - 内容本身不合法的脚本，normalize 之后仍然不合法；
 * - answersMatch 的边界（百分号、负号、前缀数字、选项字母、大小写）；
 * - hasInsightUncertainty 的空白边界（制表符、换行、全角空格）；
 * - client timeline.playbackPlan 在句子 start / end / pause 间隙的排法。
 * 纯函数测试，合成数据，不碰网络与数据库。
 */
import { describe, expect, it } from 'vitest';
import { answersMatch, hasInsightUncertainty, normalizeExplainerScript, validateExplainerScript, type ExplainerScript } from '../../src/explainer/script.js';
import { buildTimeline, playbackPlan } from '../../client/src/explainer/timeline.js';

/**
 * 一份必然通过校验的主体脚本，字段值刻意各不相同（题干/选项/步骤/结果/答案/挑战），
 * 任意一处内容被 normalize 改写都能被对等比较抓到。
 * 场景：question(h1) → steps(g2) → options(t1) → challenge(x1)；pause 依约在 g1、x1。
 */
function canonical(): ExplainerScript {
  return {
    version: 1,
    title: '唯一标题甲',
    answer: '13',
    keyPoint: { text: '唯一要点乙', at: { line: 'g3', word: '除以二' } },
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
      { id: 't2', say: '第二个选项也顺手判断一下。', sub: '第二个选项也判断一下' },
      { id: 'x1', say: '换个问法，如果有二十家公司，一共握几次手？先想三秒。', sub: '20 家公司握几次手？', pause: 3 },
      { id: 'x2', say: '答案是十九乘二十除以二，等于一百九十次。', sub: '19×20÷2 = **190** 次' },
    ],
    scenes: [
      {
        type: 'question', from: 'h1', stem: '唯一题干丙',
        options: [{ label: 'A', text: '选项文字丁' }, { label: 'B', text: '选项文字戊' }],
      },
      {
        type: 'steps', from: 'g2', title: '唯一步骤标题己',
        rows: [
          { tex: 'n(n-1)/2=78', at: { line: 'g2', word: '公司' } },
          { text: '唯一步骤文字庚', at: { line: 'g3' } },
          { tex: 'n(n-1)=156', at: { line: 's3' } },
        ],
        result: { text: '唯一结果辛', at: { line: 's4', word: '十三' } },
      },
      {
        type: 'options', from: 't1', items: [
          { label: 'A', text: '唯一点评文字壬', ok: true, reason: '唯一理由癸', at: { line: 't1' } },
          { label: 'B', text: '唯一点评文字子', ok: false, reason: '唯一理由丑', at: { line: 't2' } },
        ],
      },
      {
        type: 'challenge', from: 'x1', question: '唯一挑战题干寅', answer: '唯一挑战答案卯',
        work: '19\\times20/2=190', at: { line: 'x2', word: '一百九十' },
      },
    ],
  };
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe('normalizeExplainerScript：内容只读', () => {
  it('一份本来就合规的脚本逐字节不变（只允许结构/ok/pause/at 被修）', () => {
    const script = canonical();
    // 前置：这份脚本本身通过校验，否则「原样返回」没有意义。
    expect(validateExplainerScript(script).ok).toBe(true);
    const normalized = normalizeExplainerScript(clone(script)) as ExplainerScript;
    expect(normalized).toEqual(script);
  });

  it('题干、选项文字、步骤文字/公式、结果、答案、小挑战答案都保持原值', () => {
    const normalized = normalizeExplainerScript(clone(canonical())) as ExplainerScript;
    const question = normalized.scenes[0] as Extract<ExplainerScript['scenes'][number], { type: 'question' }>;
    const steps = normalized.scenes[1] as Extract<ExplainerScript['scenes'][number], { type: 'steps' }>;
    const options = normalized.scenes[2] as Extract<ExplainerScript['scenes'][number], { type: 'options' }>;
    const challenge = normalized.scenes[3] as Extract<ExplainerScript['scenes'][number], { type: 'challenge' }>;
    expect(question.stem).toBe('唯一题干丙');
    expect(question.options!.map(option => option.text)).toEqual(['选项文字丁', '选项文字戊']);
    expect(steps.title).toBe('唯一步骤标题己');
    expect(steps.rows.map(row => row.text ?? row.tex)).toEqual(['n(n-1)/2=78', '唯一步骤文字庚', 'n(n-1)=156']);
    expect(steps.result!.text).toBe('唯一结果辛');
    expect(options.items.map(item => item.text)).toEqual(['唯一点评文字壬', '唯一点评文字子']);
    expect(normalized.answer).toBe('13');
    expect(challenge.answer).toBe('唯一挑战答案卯');
    expect(challenge.question).toBe('唯一挑战题干寅');
    expect(normalized.keyPoint!.text).toBe('唯一要点乙');
  });
});

describe('normalizeExplainerScript：内容错误不会被「修好」', () => {
  function normalizeThenValidate(script: ExplainerScript): string[] {
    const result = validateExplainerScript(normalizeExplainerScript(clone(script)));
    expect(result.ok).toBe(false);
    return result.ok ? [] : result.errors;
  }

  it('answer 为空：正常化之后仍报 answer 不能为空', () => {
    const script = canonical();
    script.answer = '   ';
    expect(normalizeThenValidate(script).join(' | ')).toContain('answer 不能为空');
  });

  it('缺 challenge 场景：正常化之后仍报 challenge 数量/结尾错误', () => {
    const script = canonical();
    script.scenes[3] = { type: 'traps', from: 'x1', items: [{ title: '唯一陷阱', why: '唯一原因', at: { line: 'x2' } }] };
    const errors = normalizeThenValidate(script).join(' | ');
    expect(errors).toContain('1 个 challenge');
    expect(errors).toContain('最后一个场景必须是 challenge');
  });

  it('lines 少于 8 句：正常化之后仍报 8–24 句', () => {
    const script = canonical();
    script.lines = script.lines.slice(0, 7);
    expect(normalizeThenValidate(script).join(' | ')).toContain('8–24');
  });
});

describe('answersMatch：边界值', () => {
  it.each([
    ['10%', '10%', true],
    ['0.1', '10%', false], // 正常化后是 0.1 与 10，不能把「0.1」当成「10」的一部分
    ['x=10', '10', false], // 正常化去掉等号得到 x10，不是 10 的完整词
    ['12', '120', false],  // 12 是 120 的前缀，但不是完整词
    ['C', 'C. 2', false],  // 「C. 2」不是纯选项字母，按完整词包含规则不匹配（现行为）
    ['AC', 'CA', true],    // 选项字母按集合比较，顺序无关
    ['B 选项', 'B', true],
  ] as Array<[string, string, boolean]>)('answersMatch(%j, %j) → %j', (scriptAnswer, insightAnswer, expected) => {
    expect(answersMatch(scriptAnswer, insightAnswer)).toBe(expected);
  });

  // 现行为把负号当成标点删掉，-1 与 1 都变成「1」而误判一致。
  // 否定号判断答案正负是有意义的，正确行为应为不一致；这里钉住正确行为，等实现修复后本用例会转为通过。
  it.fails('("-1", "1") 必须判为不一致（当前实现把负号删掉误判）', () => {
    expect(answersMatch('-1', '1')).toBe(false);
  });
});

describe('hasInsightUncertainty：空白边界', () => {
  it.each([
    ['\t无\n', false],
    ['\n无\t', false],
    ['　无　', false], // 全角空格 U+3000
    ['无。', true],    // 带句号已不是「正好是无」，按现规则算有内容、阻止生成
    ['　', false],      // 只有一个全角空格
    ['\t \n', false],
  ] as Array<[string, boolean]>)('%j → %s', (value, expected) => {
    expect(hasInsightUncertainty(value)).toBe(expected);
  });
});

/** 四个场景各一句；每句配音时长刻意不同，便于分辨时间轴映射。 */
function timelineScript(): ExplainerScript {
  return {
    version: 1, title: 't', answer: 'x=4',
    lines: [
      { id: 'h1', say: '一', sub: '一' },
      { id: 'g1', say: '二', sub: '二' },
      { id: 'x1', say: '三', sub: '三', pause: 3 },
      { id: 'e1', say: '四', sub: '四' },
    ],
    scenes: [
      { type: 'question', from: 'h1', stem: '题' },
      { type: 'steps', from: 'g1', rows: [{ tex: 'x=4', at: { line: 'g1' } }] },
      { type: 'challenge', from: 'x1', question: 'q', answer: 'a', at: { line: 'x1' } },
      { type: 'ending', from: 'e1', prompt: 'p' },
    ],
  };
}

describe('playbackPlan：句子 start / end / pause 间隙', () => {
  const tl = buildTimeline(timelineScript(), [1.4, 2.6, 0.8, 1.1]);

  it('时间轴用每句不同的真实时长：h1 [0.45,1.85]、g1 [2.4,5]、x1 [5.55,6.35]、e1 [10.25,11.35]', () => {
    expect(tl.lines.map(line => [line.id, line.start, line.end])).toEqual([
      ['h1', 0.45, 1.85],
      ['g1', 2.4, 5],
      ['x1', 5.55, 6.35],
      ['e1', 10.25, 11.35],
    ]);
  });

  it('正好落在某句 start：那句立即从头播，之前的不排，后面的按剩余时间排', () => {
    expect(playbackPlan(tl, 2.4)).toEqual([
      { lineId: 'g1', when: 0, offset: 0 },
      { lineId: 'x1', when: 3.15, offset: 0 },
      { lineId: 'e1', when: 7.85, offset: 0 },
    ]);
    expect(playbackPlan(tl, 5.55)[0]).toEqual({ lineId: 'x1', when: 0, offset: 0 });
  });

  it('正好落在某句 end：那句算念完、不排；下一句与再下一句按剩余时间排', () => {
    expect(playbackPlan(tl, 5)).toEqual([
      { lineId: 'x1', when: 0.55, offset: 0 },
      { lineId: 'e1', when: 5.25, offset: 0 },
    ]);
    expect(playbackPlan(tl, 6.35)).toEqual([{ lineId: 'e1', when: 3.9, offset: 0 }]);
    expect(playbackPlan(tl, 11.35)).toEqual([]);
  });

  it('pause 间隙（x1.end 之后、e1.start 之前）：只排后面还没开始的句子', () => {
    expect(playbackPlan(tl, 7)).toEqual([{ lineId: 'e1', when: 3.25, offset: 0 }]);
  });
});