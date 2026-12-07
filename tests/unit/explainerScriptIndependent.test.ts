/**
 * issue #206 独立补充回归测试（不与 explainerScript.test.ts 重复）：
 * - normalizeExplainerScript 只修结构/ok/pause/at，绝不改内容（题干、选项、步骤文字/公式、结果、答案）；
 * - 内容本身不合法的脚本，normalize 之后仍然不合法；
 * - answersMatch 的边界（百分号、负号、前缀数字、选项字母、大小写）；
 * - hasInsightUncertainty 的空白边界（制表符、换行、全角空格）；
 * - client timeline.playbackPlan 在句子 start / end / 句间间隙的排法（讲解不停顿）。
 * 纯函数测试，合成数据，不碰网络与数据库。
 */
import { describe, expect, it } from 'vitest';
import { answersMatch, hasInsightUncertainty, normalizeExplainerScript, validateExplainerScript, type ExplainerScript } from '../../src/explainer/script.js';
import { buildTimeline, playbackPlan } from '../../client/src/explainer/timeline.js';

/**
 * 一份必然通过校验的脚本，字段值刻意各不相同（题干/选项/步骤/结果/点评/答案），
 * 任意一处内容被 normalize 改写都能被对等比较抓到。
 * 场景：question(q1) → steps(s1) → options(b1)。
 */
function canonical(): ExplainerScript {
  return {
    version: 1,
    title: '唯一标题甲',
    answer: '13',
    lines: [
      { id: 'q1', say: '这道题问一共有几家公司，也就是求 n 。', sub: '求公司数 n' },
      { id: 'q2', say: '已知每两家公司握一次手，一共握了七十八次。', sub: '每两家握 1 次，共 **78** 次' },
      { id: 's1', say: '每家公司要和其他公司都握一次手。', sub: '每家公司和其他公司握一次手' },
      { id: 's2', say: 'n 家公司两两握手，次数是 n 乘 n 减一除以二。', sub: '握手次数 = n(n−1)÷2' },
      { id: 's3', say: '两边乘二，n 乘 n 减一等于一百五十六。', sub: 'n(n−1) = 156' },
      { id: 's4', say: '十三乘十二正好是一百五十六，所以 n 等于十三。', sub: '13×12 = 156，n = **13**' },
      { id: 'b1', say: 'A 选项说十三家，代回去正好七十八次，正确。', sub: 'A：13 家 → 78 次，正确' },
      { id: 'b2', say: 'B 选项说十二家，代回去只有六十六次，错误。', sub: 'B：12 家 → 66 次，错误' },
    ],
    scenes: [
      {
        type: 'question', from: 'q1', stem: '唯一题干丙',
        options: [{ label: 'A', text: '选项文字丁' }, { label: 'B', text: '选项文字戊' }],
      },
      {
        type: 'steps', from: 's1', title: '唯一步骤标题己',
        rows: [
          { tex: 'n(n-1)/2=78', at: { line: 's1', word: '公司' } },
          { text: '唯一步骤文字庚', at: { line: 's2' } },
          { tex: 'n(n-1)=156', at: { line: 's3' } },
        ],
        result: { text: '唯一结果辛', at: { line: 's4', word: '十三' } },
      },
      {
        type: 'options', from: 'b1', items: [
          { label: 'A', text: '唯一点评文字壬', ok: true, reason: '唯一理由癸', at: { line: 'b1' } },
          { label: 'B', text: '唯一点评文字子', ok: false, reason: '唯一理由丑', at: { line: 'b2' } },
        ],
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

  it('题干、选项文字、步骤文字/公式、结果、点评、答案都保持原值', () => {
    const normalized = normalizeExplainerScript(clone(canonical())) as ExplainerScript;
    const question = normalized.scenes[0] as Extract<ExplainerScript['scenes'][number], { type: 'question' }>;
    const steps = normalized.scenes[1] as Extract<ExplainerScript['scenes'][number], { type: 'steps' }>;
    const options = normalized.scenes[2] as Extract<ExplainerScript['scenes'][number], { type: 'options' }>;
    expect(question.stem).toBe('唯一题干丙');
    expect(question.options!.map(option => option.text)).toEqual(['选项文字丁', '选项文字戊']);
    expect(steps.title).toBe('唯一步骤标题己');
    expect(steps.rows.map(row => row.text ?? row.tex)).toEqual(['n(n-1)/2=78', '唯一步骤文字庚', 'n(n-1)=156']);
    expect(steps.result!.text).toBe('唯一结果辛');
    expect(options.items.map(item => [item.text, item.reason])).toEqual([['唯一点评文字壬', '唯一理由癸'], ['唯一点评文字子', '唯一理由丑']]);
    expect(normalized.answer).toBe('13');
  });
});

describe('normalizeExplainerScript：内容错误不会被「修好」', () => {
  function normalizeThenValidate(script: unknown): string[] {
    const result = validateExplainerScript(normalizeExplainerScript(clone(script)));
    expect(result.ok).toBe(false);
    return result.ok ? [] : result.errors;
  }

  it('answer 为空：正常化之后仍报 answer 不能为空', () => {
    const script = canonical();
    script.answer = '   ';
    expect(normalizeThenValidate(script).join(' | ')).toContain('answer 不能为空');
  });

  it('多写了避坑场景：正常化之后仍报场景类型不合法', () => {
    const script = canonical() as unknown as { scenes: unknown[] };
    script.scenes[2] = { type: 'traps', from: 'b1', items: [{ title: '唯一陷阱', why: '唯一原因', at: { line: 'b2' } }] };
    expect(normalizeThenValidate(script).join(' | ')).toContain('type「traps」不合法');
  });

  it('句子里让学生停下来想：正常化之后仍报错（normalize 不删内容）', () => {
    const script = canonical();
    script.lines[1]!.say = '先别往下看，自己想三秒，再听讲解。';
    expect(normalizeThenValidate(script).join(' | ')).toContain('先别往下看');
  });

  it('lines 少于 6 句：正常化之后仍报 6–40 句', () => {
    const script = canonical();
    script.lines = script.lines.slice(0, 5);
    expect(normalizeThenValidate(script).join(' | ')).toContain('6–40');
  });
});

describe('answersMatch：边界值', () => {
  it.each([
    ['10%', '10%', true],
    ['0.1', '10%', false], // 正常化后是 0.1 与 10，不能把「0.1」当成「10」的一部分
    ['x=10', '10', false], // 正常化去掉等号得到 x10，不是 10 的完整词
    ['12', '120', false],  // 12 是 120 的前缀，但不是完整词
    ['C', 'C. 2', true],   // 「C. 2」按选项写法取出字母 C（修复后：解答常写成「C．选项内容」）
    ['AC', 'CA', true],    // 选项字母按集合比较，顺序无关
    ['B 选项', 'B', true],
  ] as Array<[string, string, boolean]>)('answersMatch(%j, %j) → %j', (scriptAnswer, insightAnswer, expected) => {
    expect(answersMatch(scriptAnswer, insightAnswer)).toBe(expected);
  });

  // 旧实现把负号当成标点删掉，-1 与 1 都变成「1」而误判一致；已修复，负号必须保留。
  it('("-1", "1") 判为不一致', () => {
    expect(answersMatch('-1', '1')).toBe(false);
  });
});

describe('hasInsightUncertainty：空白边界', () => {
  it.each([
    ['\t无\n', false],
    ['\n无\t', false],
    ['　无　', false], // 全角空格 U+3000
    ['无。', false],   // #237：带末尾句号的无不确定项放行
    ['暂无。', false],
    ['没有', false],
    ['　', false],      // 只有一个全角空格
    ['\t \n', false],
  ] as Array<[string, boolean]>)('%j → %s', (value, expected) => {
    expect(hasInsightUncertainty(value)).toBe(expected);
  });
});

/** 三个场景四句；每句配音时长刻意不同，便于分辨时间轴映射。 */
function timelineScript(): ExplainerScript {
  return {
    version: 1, title: 't', answer: 'x=4',
    lines: [
      { id: 'q1', say: '一', sub: '一' },
      { id: 's1', say: '二', sub: '二' },
      { id: 's2', say: '三', sub: '三' },
      { id: 'b1', say: '四', sub: '四' },
    ],
    scenes: [
      { type: 'question', from: 'q1', stem: '题' },
      { type: 'steps', from: 's1', rows: [{ tex: 'x=4', at: { line: 's1' } }] },
      { type: 'options', from: 'b1', items: [{ label: 'A', text: 'a', ok: true, reason: 'r', at: { line: 'b1' } }] },
    ],
  };
}

describe('playbackPlan：句子 start / end / 句间间隙', () => {
  const tl = buildTimeline(timelineScript(), [1.4, 2.6, 0.8, 1.1]);

  it('时间轴用每句不同的真实时长：q1 [0.45,1.85]、s1 [2.4,5]、s2 [5.2,6]、b1 [6.55,7.65]，没有停顿', () => {
    expect(tl.lines.map(line => [line.id, line.start, line.end])).toEqual([
      ['q1', 0.45, 1.85],
      ['s1', 2.4, 5],
      ['s2', 5.2, 6],
      ['b1', 6.55, 7.65],
    ]);
    expect(tl.total).toBe(10.25);
  });

  it('正好落在某句 start：那句立即从头播，之前的不排，后面的按剩余时间排', () => {
    expect(playbackPlan(tl, 2.4)).toEqual([
      { lineId: 's1', when: 0, offset: 0 },
      { lineId: 's2', when: 2.8, offset: 0 },
      { lineId: 'b1', when: 4.15, offset: 0 },
    ]);
    expect(playbackPlan(tl, 5.2)[0]).toEqual({ lineId: 's2', when: 0, offset: 0 });
  });

  it('正好落在某句 end：那句算念完、不排；下一句与再下一句按剩余时间排', () => {
    expect(playbackPlan(tl, 5)).toEqual([
      { lineId: 's2', when: 0.2, offset: 0 },
      { lineId: 'b1', when: 1.55, offset: 0 },
    ]);
    expect(playbackPlan(tl, 6)).toEqual([{ lineId: 'b1', when: 0.55, offset: 0 }]);
    expect(playbackPlan(tl, 7.65)).toEqual([]);
  });

  it('场景间隙（s2.end 之后、b1.start 之前）：只排后面还没开始的句子', () => {
    expect(playbackPlan(tl, 6.3)).toEqual([{ lineId: 'b1', when: 0.25, offset: 0 }]);
  });
});
