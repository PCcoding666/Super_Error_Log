import { describe, expect, it } from 'vitest';
import {
  buildTimeline,
  estimateLineDurations,
  evaluateExplainerFrame,
} from '../../miniprogram/src/lib/explainerTimeline.js';
import {
  finishButtonLabel,
  finishPlanCount,
  intakeFinishPlan,
  orderCandidates,
  shouldPreselect,
  showsVerdictGroups,
  verdictGroups,
} from '../../miniprogram/src/lib/intakeLogic.js';
import { extractInvitationCode, formatInvitationCode, normalizeInvitationCodeInput } from '../../miniprogram/src/lib/inviteCode.js';
import { formatInlinePlain, latexToReadable, parseMarkdownBlocks, parseStemBlocks } from '../../miniprogram/src/lib/markdownMath.js';
import { computeSolidProjection, formatVertexName } from '../../miniprogram/src/lib/solidProjection.js';
import type { ExplainerScript } from '../../miniprogram/src/lib/types.js';

describe('miniprogram 纯逻辑库', () => {
  it('inviteCode：支持裸码、大小写/空格/短横线归一化与二维码链接提取', () => {
    expect(normalizeInvitationCodeInput(' abcd-efgh-jk12 ')).toBe('ABCDEFGHJK12');
    expect(normalizeInvitationCodeInput('INVALID_I_O')).toBeNull();
    expect(formatInvitationCode('ABCDEFGHJK12')).toBe('ABCD-EFGH-JK12');
    expect(extractInvitationCode('https://study.pccoding666.com/s/?code=abcd-efgh-jk12')).toBe('ABCD-EFGH-JK12');
    expect(extractInvitationCode('https://study.pccoding666.com/s/login?foo=1&code=abcd%20efgh%20jk12')).toBe('ABCD-EFGH-JK12');
    expect(extractInvitationCode('https://example.com/no-code')).toBeNull();
  });

  it('markdownMath：题干表格解析、LaTeX 转可读 Unicode 数学与安全 Markdown', () => {
    const stem = parseStemBlocks('看表答题：\n| x | y |\n| --- | --- |\n| 1 | 2 |\n求 $x+y$');
    expect(stem).toHaveLength(3);
    expect(stem[0]).toEqual({ kind: 'text', text: '看表答题：' });
    expect(stem[1]).toMatchObject({ kind: 'table', head: ['x', 'y'], rows: [['1', '2']] });
    expect(stem[2]).toEqual({ kind: 'text', text: '求 $x+y$' });

    expect(latexToReadable('\\frac{a+b}{2} + \\sqrt{x^2+1} \\leq \\pi')).toBe('(a+b)/2 + √(x²+1) ≤ π');
    expect(latexToReadable('30^\\circ')).toBe('30°');
    expect(formatInlinePlain('答案是 **$x_1 = \\frac{1}{2}$**')).toBe('答案是 x₁ = 1/2');

    const blocks = parseMarkdownBlocks('## 解析\n- 第一步：设 $x^2=4$\n$$\nx = \\pm 2\n$$');
    expect(blocks.map(b => b.kind)).toEqual(['heading', 'list_item', 'math_block']);
  });

  it('solidProjection：3D 坐标归一化、远近虚实线判定与下标格式化', () => {
    expect(formatVertexName('A1')).toBe('A₁');
    expect(formatVertexName('P')).toBe('P');
    const proj = computeSolidProjection({
      kind: 'solid',
      points: { A1: [0, 0, 0], B1: [2, 0, 0], C1: [0, 2, 0], P: [0, 0, 2] },
      edges: [['A1', 'B1'], ['B1', 'C1'], ['P', 'A1']],
      highlights: [{ from: 'P', to: 'A1', label: 'h' }],
      faces: [['A1', 'B1', 'C1']],
      caption: '四面体',
    });
    expect(proj.vertices).toHaveLength(4);
    expect(proj.vertices.find(v => v.name === 'A1')?.label).toBe('A₁');
    expect(proj.edges).toHaveLength(3);
    expect(proj.highlights[0]?.label).toBe('h');
    expect(proj.faces).toHaveLength(1);
  });

  it('explainerTimeline：估算句长、建时间轴并逐帧求值', () => {
    const script: ExplainerScript = {
      version: 1,
      title: '测试题',
      answer: '$x=2$',
      lines: [
        { id: 'a1', say: '先看原题条件。', sub: '先看**原题**条件。' },
        { id: 'b1', say: '移项得 x 等于 2。', sub: '移项得 $x=2$。' },
      ],
      scenes: [
        { type: 'question', from: 'a1', stem: '解方程 $x-2=0$' },
        { type: 'steps', from: 'b1', rows: [{ tex: 'x = 2', at: { line: 'b1' } }], result: { text: 'x=2', at: { line: 'b1', word: '等于' } } },
      ],
    };
    const durations = estimateLineDurations(script);
    expect(durations).toHaveLength(2);
    const tl = buildTimeline(script, durations);
    expect(tl.total).toBeGreaterThan(3);

    const frameStart = evaluateExplainerFrame(script, tl, 0.5);
    expect(frameStart.scene?.type).toBe('question');
    expect(frameStart.showAnswerBar).toBe(false);

    const frameEnd = evaluateExplainerFrame(script, tl, tl.lines[1]!.start + 0.1);
    expect(frameEnd.scene?.type).toBe('steps');
    expect(frameEnd.showAnswerBar).toBe(true);
    expect(frameEnd.answerText).toBe('x=2');
  });

  it('intakeLogic：候选排序、错题分组与提交计划', () => {
    const candidates = [
      { id: 'q1:1', verdict: 'right' as const, preselected: true },
      { id: 'q2:1', verdict: 'wrong' as const, preselected: true },
      { id: 'q3:1', verdict: 'confirm' as const, preselected: false },
    ];
    const ordered = orderCandidates(candidates);
    expect(ordered.map(r => r.candidate.id)).toEqual(['q2:1', 'q1:1', 'q3:1']);
    expect(shouldPreselect(candidates[0]!, false)).toBe(false);
    expect(shouldPreselect(candidates[1]!, false)).toBe(true);
    expect(shouldPreselect(candidates[1]!, true)).toBe(false);

    const vg = verdictGroups(candidates);
    expect(showsVerdictGroups(vg)).toBe(true);
    expect(vg.wrong).toHaveLength(1);
    expect(vg.other).toHaveLength(2);

    const plan = intakeFinishPlan({ p1: ['q2:1'] }, [{ id: 'p1', candidates }]);
    expect(finishPlanCount(plan)).toBe(1);
    expect(finishButtonLabel(1)).toBe('加入 1 道并完成');
    expect(finishButtonLabel(0)).toBe('完成');
  });
});
