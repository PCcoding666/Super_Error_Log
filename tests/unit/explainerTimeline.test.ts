/**
 * 讲解视频时间轴（纯函数）：句间 0.2 s、场景边界多 0.35 s、开头 0.45 s、结尾 +2.4 s，讲解不停顿；
 * lineAt(t) 与 seek 到句子中间时 playbackPlan 的 when/offset。不碰 DOM、不碰音频设备。
 */
import { describe, expect, it } from 'vitest';
import { atTime, buildTimeline, lineAt, playbackPlan, thinkingPoints, wordTime } from '../../client/src/explainer/timeline.js';
import type { ExplainerScript } from '../../src/explainer/script.js';

/** 四个场景各一句：question(h1) → steps(g1) → steps(x1) → options(e1)。 */
function script(): ExplainerScript {
  return {
    version: 1, title: 't', answer: 'x=4',
    lines: [
      { id: 'h1', say: '一', sub: '一' },
      { id: 'g1', say: '二', sub: '二' },
      { id: 'x1', say: '三', sub: '三' },
      { id: 'e1', say: '四', sub: '四' },
    ],
    scenes: [
      { type: 'question', from: 'h1', stem: '题' },
      { type: 'steps', from: 'g1', rows: [{ tex: 'x=4', at: { line: 'g1' } }] },
      { type: 'steps', from: 'x1', rows: [{ tex: 'x=4', at: { line: 'x1' } }] },
      { type: 'options', from: 'e1', items: [{ label: 'A', text: 'a', ok: true, reason: 'r', at: { line: 'e1' } }] },
    ],
  };
}

describe('buildTimeline：与 make.mjs「2. 时间轴」同一套规则', () => {
  it('第一句 0.45 s；同场景句间 0.2 s；场景第一句前多 0.35 s；没有停顿；总时长结尾 +2.4 s', () => {
    const tl = buildTimeline(script(), [1, 1, 1, 1]);
    expect(tl.lines.map(l => [l.start, l.end])).toEqual([
      [0.45, 1.45],   // h1：开头 0.45
      [2.0, 3.0],     // g1：1.45 + 0.2 + 0.35（场景边界）
      [3.55, 4.55],   // x1：3.0 + 0.2 + 0.35（场景边界）
      [5.1, 6.1],     // e1：4.55 + 0.2 + 0.35（场景边界）
    ]);
    expect(tl.total).toBe(8.7); // 6.1 + 0.2 + 2.4
  });

  it('同一场景内的两句之间只有 0.2 s，没有场景加时', () => {
    const s = script();
    s.lines.splice(1, 0, { id: 'h2', say: '半', sub: '半' });
    const tl = buildTimeline(s, [1, 1, 1, 1, 1]);
    expect(tl.byId.h2!.start).toBe(1.65); // 1.45 + 0.2
    expect(tl.byId.g1!.start).toBe(3.2);  // 2.65 + 0.2 + 0.35
  });

  it('时长用每句配音的真实秒数（不是估算）', () => {
    const tl = buildTimeline(script(), [2.5, 0.7, 1.2, 3]);
    expect(tl.byId.h1!.end).toBe(2.95);
    expect(tl.byId.g1!.start).toBe(3.5); // 2.95 + 0.2 + 0.35
    expect(tl.byId.g1!.end).toBe(4.2);
  });
});

describe('lineAt / playbackPlan：seek 到任意时刻', () => {
  const tl = buildTimeline(script(), [1, 1, 1, 1]);

  it('交互在问句末尾截断排程，继续时跳过已听的问句；连续听时不截断', () => {
    const s = script();
    s.lines[0]!.hint = '观察已知量';
    s.lines[2]!.hint = '检查成立条件';
    const points = thinkingPoints(s, tl);
    expect(points.map(p => p.end)).toEqual([1.45, 4.55]);
    expect(playbackPlan(tl, 0, points[0]!.end).map(c => c.lineId)).toEqual(['h1']);
    expect(playbackPlan(tl, points[0]!.end, points[1]!.end).map(c => c.lineId)).toEqual(['g1', 'x1']);
    expect(playbackPlan(tl, points[1]!.end).map(c => c.lineId)).toEqual(['e1']);
    expect(playbackPlan(tl, 0)).toHaveLength(4);
    expect(thinkingPoints(script(), tl).map(p => p.end)).toEqual([1.45]);
  });

  it('老讲稿无 hint：原有问句各停一次；显式 hint 优先于问句；读题兜底提示看标注条件', () => {
    const s = script();
    s.lines[0]!.say = '这题考什么？'; s.lines[0]!.sub = '这题考什么？';
    s.lines[2]!.say = '符号怎么定？'; s.lines[2]!.sub = '符号怎么定？';
    const byQuestion = thinkingPoints(s, tl);
    expect(byQuestion.map(p => p.end)).toEqual([1.45, 4.55]);
    expect(byQuestion[0]!.hint).toBe('从要求的量往回想一步，还缺哪个条件或关系？');
    s.lines[1]!.hint = '看开口方向';
    const marked = thinkingPoints(s, tl);
    expect(marked.map(p => p.end)).toEqual([3.0]);
    expect(marked[0]!.hint).toBe('看开口方向');
    const intro = script();
    (intro.scenes[0] as Extract<ExplainerScript['scenes'][number], { type: 'question' }>).mark = '关键条件';
    expect(thinkingPoints(intro, tl)[0]!.hint).toBe('看看标出的条件能帮你确定哪个量。');
  });

  it('lineAt 返回正在念的那一句；间隙 / 开头 / 结尾返回 null', () => {
    expect(lineAt(tl, 0.5)?.id).toBe('h1');
    expect(lineAt(tl, 2.0)?.id).toBe('g1'); // start 含
    expect(lineAt(tl, 3.0)).toBeNull();     // end 不含
    expect(lineAt(tl, 1.5)).toBeNull();     // 句间
    expect(lineAt(tl, 0)).toBeNull();
    expect(lineAt(tl, 4.8)).toBeNull();     // 场景间隙
    expect(lineAt(tl, tl.total)).toBeNull();
  });

  it('从头播：每句排在 start 秒后，offset 0', () => {
    expect(playbackPlan(tl, 0)).toEqual([
      { lineId: 'h1', when: 0.45, offset: 0 },
      { lineId: 'g1', when: 2.0, offset: 0 },
      { lineId: 'x1', when: 3.55, offset: 0 },
      { lineId: 'e1', when: 5.1, offset: 0 },
    ]);
  });

  it('seek 到句子中间：这句立刻播、从 t - start 接着播；后面的按剩余时间排', () => {
    expect(playbackPlan(tl, 2.5)).toEqual([
      { lineId: 'g1', when: 0, offset: 0.5 },
      { lineId: 'x1', when: 1.05, offset: 0 },
      { lineId: 'e1', when: 2.6, offset: 0 },
    ]);
  });

  it('seek 到句间 / 场景间隙：不排已念完的，下一句从头播', () => {
    expect(playbackPlan(tl, 1.5)).toEqual([
      { lineId: 'g1', when: 0.5, offset: 0 },
      { lineId: 'x1', when: 2.05, offset: 0 },
      { lineId: 'e1', when: 3.6, offset: 0 },
    ]);
    expect(playbackPlan(tl, 4.8)).toEqual([
      { lineId: 'e1', when: 0.3, offset: 0 },
    ]);
  });

  it('seek 到结尾之后：什么都不排', () => {
    expect(playbackPlan(tl, tl.total)).toEqual([]);
    expect(playbackPlan(tl, 6.1)).toEqual([]); // 最后一句 end 之后
  });
});

describe('wordTime / atTime：词被念到的时刻', () => {
  it('按字数加权（标点更重）；词不在句子里时退回句子开头', () => {
    const s = script();
    s.lines[0] = { id: 'h1', say: '你好，世界', sub: '你好，世界' };
    const tl = buildTimeline(s, [2, 1, 1, 1]);
    // 权重：你1 好1 ，1.3 世1 界1 → total 5.3，「世界」前 3.3
    expect(wordTime(tl, 'h1', '世界')).toBeCloseTo(0.45 + 2 * (3.3 / 5.3), 6);
    expect(wordTime(tl, 'h1', '没有这个词')).toBe(0.45);
    expect(atTime(tl, { line: 'h1', word: '世界' })).toBeCloseTo(0.45 + 2 * (3.3 / 5.3), 6);
    expect(atTime(tl, { line: 'h1', word: '没有' })).toBe(0.45);
    expect(atTime(tl, { line: 'g1' })).toBe(3.0); // 2.45 + 0.2 + 0.35
  });
});
