import { motionGeometry } from '../shared/motionGeometry.js';

/** 单动点到直线的距离。坐标按数学习惯，y 向上，角度逆时针为正。 */
export type XY = [number, number];
export interface MotionFigure {
  kind: 'motion';
  points: Record<string, XY>;
  edges: [string, string][];
  motion: {
    path: 'circle' | 'segment';
    from: string;
    to: string | null;
    radius: number | null;
    point: string;
    start: number;
    pivot: string | null;
    degrees: number;
    image: string | null;
    centerImage: string | null;
    line: [string, string];
    foot: string | null;
  };
  caption: string | null;
}

const nullableName = { type: ['string', 'null'] };
const properties = {
  path: { type: 'string', enum: ['circle', 'segment'] }, from: { type: 'string' }, to: nullableName,
  radius: { type: ['number', 'null'] }, point: { type: 'string' }, start: { type: 'number' },
  pivot: nullableName, degrees: { type: 'number' }, image: nullableName, centerImage: nullableName,
  line: { type: 'array', items: { type: 'string' } }, foot: nullableName,
};
export const MOTION_SCHEMA = {
  type: ['object', 'null'], additionalProperties: false, required: Object.keys(properties), properties,
};

export const MOTION_PROMPT = [
  '④ 平面动点求到直线的距离：若一个点在整圆或整条线段上运动，求它或它绕定点旋转后的像点到固定直线的距离，优先用 kind="motion"。系统计算轨迹、垂线和最远最近位置，不要自己写脚本。非整圆（如限在某段弧）、额外运动限制或不符合此模型的动点题仍用 html。',
  'points 列出定点的数学坐标（x 向右、y 向上，z=0，同一单位），edges 只连定点。motion 中 point 是动点名，line 是直线上两个定点名。圆用 path="circle"，from 为圆心，to=null，radius 为真实半径，start 为题图半径从 x 正方向逆时针转的度数。线段用 path="segment"，from、to 为端点，radius=null，start 为从起点到终点的比例 0 到 1。',
  '旋转时 pivot 是旋转中心名，degrees 为逆时针正、顺时针负的角度，image 为像点名；不旋转则 degrees=0，pivot、image 均为 null。centerImage 为旋转后的圆心名，foot 为轨迹圆心到直线的垂足名，没有该点或与已有定点重合时写 null。点名与推导一致，用字母开头，长度不超过 5。caption 用一句问题提示学生观察不变量，html、faces、highlights 写 null。',
  '格式示例（数字、点名按本题重算）：{"part":"整题","kind":"motion","points":[{"name":"O","x":0,"y":0,"z":0},{"name":"M","x":6,"y":0,"z":0}],"edges":[["O","M"]],"motion":{"path":"circle","from":"M","to":null,"radius":1,"point":"P","start":35,"pivot":"O","degrees":-45,"image":"Q","centerImage":"N","line":["O","M"],"foot":"H"},"caption":"拖动 P 时，哪一条半径的长度不变？","html":null,"faces":null,"highlights":null}。',
].join('');

const name = (n: unknown): n is string => typeof n === 'string' && /^[A-Za-z][A-Za-z0-9₀-₉'′]{0,4}$/u.test(n);
const number = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1000;
/** 只接收有界的点和关系。图无效时丢弃该图，文字推导仍可用。 */
export function validateMotion(f: Record<string, unknown>): MotionFigure | null {
  if (!Array.isArray(f.points) || f.points.length < 2 || f.points.length > 12) return null;
  const points: Record<string, XY> = {};
  for (const p of f.points) {
    if (!p || !name(p.name) || p.name in points || !number(p.x) || !number(p.y) || p.z !== 0) return null;
    points[p.name] = [p.x, p.y];
  }
  const fixed = (id: unknown): id is string => name(id) && Object.hasOwn(points, id);
  const pair = (v: unknown): v is [string, string] => {
    if (!Array.isArray(v) || v.length !== 2 || !fixed(v[0]) || !fixed(v[1])) return false;
    const [x, y] = points[v[0]]!, [u, w] = points[v[1]]!;
    return Math.hypot(x - u, y - w) >= 0.001;
  };
  const edges = f.edges ?? [];
  if (!Array.isArray(edges) || edges.length > 24 || !edges.every(pair)) return null;
  if (!f.motion || typeof f.motion !== 'object' || Array.isArray(f.motion)) return null;
  const { path, from, to, radius, point, start, pivot, degrees, image, centerImage, line, foot } = f.motion as Record<string, unknown>;
  if (!fixed(from) || !name(point) || !pair(line) || !number(start) || !number(degrees) || Math.abs(degrees) >= 360) return null;
  if (path !== 'circle' && path !== 'segment') return null;
  if (radius !== null && !number(radius) || to !== null && !fixed(to)) return null;
  if (path === 'circle') {
    if (to !== null || radius === null || radius < 0.001 || Math.abs(start) > 360) return null;
  } else if (!pair([from, to]) || radius !== null || start < 0 || start > 1 || centerImage !== null || foot !== null) return null;
  if (pivot !== null && !fixed(pivot) || image !== null && !name(image) || centerImage !== null && !name(centerImage) || foot !== null && !name(foot)) return null;
  if (degrees === 0 ? pivot !== null || image !== null || centerImage !== null : pivot === null || image === null) return null;
  const labels = [point, image, centerImage, foot].filter(n => n !== null);
  if (fixed(point) || fixed(image)) return null;
  if (new Set(labels).size !== labels.length) return null;
  const caption = typeof f.caption === 'string' && f.caption.trim() ? f.caption.trim().slice(0, 200) : null;
  const figure: MotionFigure = { kind: 'motion', points, edges, motion: { path, from, to, radius, point, start, pivot, degrees, image, centerImage, line, foot }, caption };
  // 例如绕 A 旋转 90° 后，像圆心到 AB 的垂足正是 A。只有确实重合才允许复用点名。
  if (fixed(foot) || fixed(centerImage)) {
    const g = motionGeometry(figure);
    for (const [label, position] of [[foot, g.foot], [centerImage, g.origin]] as const) {
      if (!fixed(label)) continue;
      const [x, y] = g.screen(points[label]!);
      if (Math.hypot(x - position[0], y - position[1]) > 1e-6) return null;
    }
  }
  return figure;
}
