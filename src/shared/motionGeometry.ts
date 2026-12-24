import type { MotionFigure, XY } from '../ai/motion.js';

const add = ([x, y]: XY, [u, v]: XY, k = 1): XY => [x + k * u, y + k * v];
const sub = (p: XY, q: XY): XY => add(p, q, -1);
const dot = ([x, y]: XY, [u, v]: XY): number => x * u + y * v;
const rad = Math.PI / 180;
const polar = (degrees: number): XY => [Math.cos(rad * degrees), Math.sin(rad * degrees)];

/** 在数学坐标中求出两个极值位置。只在最后一步换算到 SVG 像素，保证圆与距离等比。 */
export function motionGeometry({ points, motion: m }: MotionFigure) {
  const start = points[m.from]!, end = m.to ? points[m.to]! : null;
  const pivot = m.pivot ? points[m.pivot]! : null;
  const [cos, sin] = polar(m.degrees);
  const rotate = (p: XY): XY => {
    if (!pivot) return p;
    const [x, y] = sub(p, pivot);
    return add(pivot, [cos * x - sin * y, sin * x + cos * y]);
  };
  const a = points[m.line[0]]!, b = points[m.line[1]]!;
  const line = sub(b, a), len = Math.hypot(...line);
  const axis: XY = [line[0] / len, line[1] / len], normal: XY = [-axis[1], axis[0]];
  const signed = (p: XY) => dot(sub(p, a), normal);
  const project = (p: XY) => add(p, normal, -signed(p));
  const origin = rotate(start), d = signed(origin), r = m.radius ?? 0;
  let far: number, near: number;
  // 参数为圆上的极角（度），或在线段上从起点出发的比例。
  if (end) {
    const e = signed(rotate(end));
    far = Math.abs(d) >= Math.abs(e) ? 0 : 1;
    near = d * e < 0 ? d / (d - e) : 1 - far;
  } else {
    const orientation = Math.atan2(normal[1], normal[0]) / rad - m.degrees;
    far = orientation + (d < 0 ? 180 : 0);
    // 轨迹圆与直线相交时最近点在交点，不是圆的最高点或最低点。
    near = Math.abs(d) <= r ? orientation + Math.acos(-d / r) / rad : far + 180;
  }
  const at = (t: number) => end ? add(start, sub(end, start), t) : add(start, polar(t), r);
  const initial = at(m.start), target = rotate(initial);
  const bounds = Object.values(points);
  if (end) {
    bounds.push(origin, rotate(end), project(origin), project(rotate(end)));
  } else {
    for (const c of [start, origin, project(origin)]) {
      bounds.push(add(c, [r, r]), add(c, [-r, -r]));
    }
  }
  const xs = bounds.map(p => p[0]), ys = bounds.map(p => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const scale = 260 / Math.max(x1 - x0, y1 - y0);
  const height = Math.max(170, Math.ceil((y1 - y0) * scale + 60));
  const screen = ([x, y]: XY): XY => [160 + (x - (x0 + x1) / 2) * scale, height / 2 - (y - (y0 + y1) / 2) * scale];
  // 在直线方向上覆盖所有可能的垂足，包括落在线段延长线上的情形。
  const along = (p: XY) => dot(sub(p, a), axis);
  const range = [0, len, along(origin) - r, along(origin) + r, end ? along(rotate(end)) : 0];
  const lineAt = (t: number) => screen(add(a, axis, t));
  return {
    height, scale, start: screen(start), end: end && screen(end), radius: r * scale,
    origin: screen(origin), destination: end && screen(rotate(end)), pivot: pivot && screen(pivot),
    initial: screen(initial), target: screen(target), foot: screen(project(origin)), drop: screen(project(target)),
    a: screen(a), normal: [normal[0], -normal[1]] as XY,
    lineStart: lineAt(Math.min(...range) - 14 / scale), lineEnd: lineAt(Math.max(...range) + 14 / scale),
    far, near, screen, distance: Math.abs(signed(target)),
  };
}
