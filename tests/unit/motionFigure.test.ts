import { describe, expect, it } from 'vitest';
import { validateInsight } from '../../src/ai/evidence.js';
import { validateMotion } from '../../src/ai/motion.js';
import { figureDocument } from '../../src/web/api.js';
import { motionGeometry } from '../../src/shared/motionGeometry.js';
import { extractSafeInlineSvg } from '../../src/web/safeSvg.js';

const motion = {
  path: 'circle', from: 'B', to: null, radius: 1, point: 'P', start: 45,
  pivot: 'A', degrees: -30, image: 'Q', centerImage: 'B′', line: ['A', 'B'], foot: 'H',
};
const circle = {
  part: '(1)', kind: 'motion', motion, caption: '旋转时，哪条线段的长度不变？',
  points: [{ name: 'A', x: 0, y: 0, z: 0 }, { name: 'B', x: 6, y: 0, z: 0 }],
  edges: [['A', 'B']], html: null, faces: null, highlights: null,
};
const segment = {
  ...circle, part: '(2)', caption: null,
  points: [...circle.points, { name: 'M', x: 2, y: 3, z: 0 }, { name: 'N', x: 2, y: -1, z: 0 }],
  motion: { ...motion, path: 'segment', from: 'M', to: 'N', radius: null, start: 0.5,
    pivot: null, degrees: 0, image: null, centerImage: null, foot: null },
};
const text = { answer: '4', solution: '圆心到直线的距离加上半径。', uncertain: null };

describe('动点到直线的最值位置', () => {
  const rad = Math.PI / 180;
  it.each([-30, 30])('绕原点转 %i° 后，按原圆参数复算像点的纵坐标', degrees => {
    const g = motionGeometry(validateMotion({ ...circle, motion: { ...motion, degrees } })!);
    const y = (t: number) => 6 * Math.sin(degrees * rad) + Math.sin((t + degrees) * rad);
    expect(g.distance).toBeCloseTo(Math.abs(y(motion.start)), 10);
    expect(y(g.far)).toBeCloseTo(Math.sign(degrees) * 4, 10);
    expect(y(g.near)).toBeCloseTo(Math.sign(degrees) * 2, 10);
  });

  it('直线 y = x − 2 与圆相交，最近点落在交点处', () => {
    const points = [...circle.points, { name: 'L', x: 2, y: 0, z: 0 }, { name: 'K', x: 4, y: 2, z: 0 }];
    const m = { ...motion, radius: 3, line: ['L', 'K'], pivot: null, degrees: 0, image: null, centerImage: null };
    const g = motionGeometry(validateMotion({ ...circle, points, motion: m })!);
    const distance = (t: number) => Math.abs(6 + 3 * Math.cos(t * rad) - 3 * Math.sin(t * rad) - 2) / Math.SQRT2;
    expect(distance(g.far)).toBeCloseTo(2 * Math.SQRT2 + 3, 10);
    expect(distance(g.near)).toBeCloseTo(0, 10);
  });

  it('线段从 y=3 到 y=−1，最远在起点，最近在四分之三处', () => {
    const g = motionGeometry(validateMotion(segment)!);
    expect(g.far).toBe(0);
    expect(g.near).toBeCloseTo(0.75, 10);
  });
});

describe('动点图的模型输出与静态预览', () => {
  it('按小问保留旋转圆与线段，初始帧无需执行脚本即可安全提取', () => {
    const { figures } = validateInsight({ ...text, figures: [circle, segment] });
    expect(figures.map(f => [f.part, f.kind])).toEqual([['(1)', 'motion'], ['(2)', 'motion']]);
    for (const figure of figures) {
      if (figure.kind === 'none') throw new Error('应有动点图');
      const svg = extractSafeInlineSvg(figureDocument(figure));
      expect(svg).toContain('<circle');
      expect(svg).toContain('>P<');
      expect(svg).not.toMatch(/NaN|Infinity|undefined|<script/);
    }
  });

  it.each([
    { point: '<bad>' }, { image: 'P' }, { foot: 'A' }, { pivot: 'Z' },
    { line: ['A', 'A'] }, { radius: 0 }, { start: Infinity }, { degrees: NaN },
  ])('非法约束 %j 只丢弃受影响的小问图', patch => {
    const bad = { ...circle, motion: { ...motion, ...patch } };
    const result = validateInsight({ ...text, figures: [bad, segment] });
    expect(result).toMatchObject({ ...text, figures: [{ part: '(2)', kind: 'motion' }] });
  });

  it('转过直角后，垂足与旋转中心重合时可复用点名，只标一次', () => {
    const f = validateMotion({ ...circle, motion: { ...motion, degrees: -90, foot: 'A' } });
    expect(f).not.toBeNull();
    expect(extractSafeInlineSvg(figureDocument(f!))?.match(/>A</g)).toHaveLength(1);
  });

  it('直线两端点即使名称不同，重合时仍不能用于测距', () => {
    const coincident = { ...circle, points: circle.points.map(p => ({ ...p, x: 0 })), edges: [] };
    expect(validateInsight({ ...text, figures: [coincident] })).toEqual({ ...text, figures: [] });
  });

  it('线段端点必须不同且初始位置在线段内', () => {
    for (const patch of [{ start: 1.1 }, { to: 'M' }]) {
      const bad = { ...segment, motion: { ...segment.motion, ...patch } };
      expect(validateInsight({ ...text, figures: [bad] })).toEqual({ ...text, figures: [] });
    }
  });

  it('动点数据不能夹带模型提供的脚本', () => {
    const html = '<div><script>window.untrustedMarker = true</script></div>';
    const { figures } = validateInsight({ ...text, figures: [{ ...circle, html, motion: { ...motion, html } }] });
    expect(JSON.stringify(figures)).not.toContain('untrustedMarker');
    for (const f of figures) if (f.kind !== 'none') expect(figureDocument(f)).not.toContain('untrustedMarker');
  });
});
