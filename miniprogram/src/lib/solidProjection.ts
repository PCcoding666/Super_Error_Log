import type { SolidFigureData } from './types.js';

export interface ProjectedPoint {
  name: string;
  label: string;
  x: number;
  y: number;
  depth: number;
  align: 'left' | 'right';
}

export interface ProjectedEdge {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  far: boolean;
}

export interface ProjectedHighlight {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  label: string | null;
  mx: number;
  my: number;
}

export interface ProjectedFace {
  points: Array<{ x: number; y: number }>;
  color: string;
}

export interface SolidProjection {
  width: number;
  height: number;
  faces: ProjectedFace[];
  edges: ProjectedEdge[];
  highlights: ProjectedHighlight[];
  vertices: ProjectedPoint[];
  caption: string | null;
}

export const SOLID_DEFAULT_YAW = -0.55;
export const SOLID_DEFAULT_PITCH = 0.38;
const COLORS = ['#d32f2f', '#1565c0', '#2e7d32', '#ef6c00', '#6a1b9a', '#00838f', '#c2185b', '#5d4037'];
const SUBSCRIPT_DIGITS = '₀₁₂₃₄₅₆₇₈₉';

export function formatVertexName(name: string): string {
  return name.replace(/([A-Za-z])(\d+)$/, (_m, a: string, d: string) =>
    a + d.split('').map(x => SUBSCRIPT_DIGITS[Number(x)] ?? x).join(''),
  );
}

/**
 * 3D 线框立体图正交投影（对齐服务端 SOLID_SCRIPT）：
 * 质心居中并按最大半径归一化，按 yaw/pitch 旋转后分远近虚实线与彩色高亮边。
 */
export function computeSolidProjection(
  figure: SolidFigureData,
  yaw = SOLID_DEFAULT_YAW,
  pitch = SOLID_DEFAULT_PITCH,
  width = 320,
  height = 280,
): SolidProjection {
  const names = Object.keys(figure.points);
  const center: [number, number, number] = [0, 0, 0];
  if (names.length > 0) {
    for (const name of names) {
      const p = figure.points[name]!;
      center[0] += p[0] / names.length;
      center[1] += p[1] / names.length;
      center[2] += p[2] / names.length;
    }
  }
  let radius = 0;
  for (const name of names) {
    const p = figure.points[name]!;
    radius = Math.max(radius, Math.hypot(p[0] - center[0], p[1] - center[1], p[2] - center[2]));
  }
  radius = radius || 1;

  const scale = Math.min(width, height) * 0.375;
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);

  const projected: Record<string, { x: number; y: number; depth: number }> = {};
  for (const name of names) {
    const p = figure.points[name]!;
    const x = (p[0] - center[0]) / radius;
    const y = (p[1] - center[1]) / radius;
    const z = (p[2] - center[2]) / radius;
    const x1 = x * cy - y * sy;
    const y1 = x * sy + y * cy;
    projected[name] = {
      x: width / 2 + x1 * scale,
      y: height / 2 - (y1 * sp + z * cp) * scale,
      depth: y1 * cp - z * sp,
    };
  }

  const faces: ProjectedFace[] = [];
  figure.faces.forEach((face, i) => {
    const pts = face.map(n => projected[n]).filter((p): p is { x: number; y: number; depth: number } => !!p);
    if (pts.length >= 3) {
      faces.push({
        points: pts.map(p => ({ x: p.x, y: p.y })),
        color: COLORS[(i + 2) % COLORS.length]!,
      });
    }
  });

  const edges: ProjectedEdge[] = [];
  for (const [from, to] of figure.edges) {
    const a = projected[from];
    const b = projected[to];
    if (!a || !b) continue;
    edges.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, far: (a.depth + b.depth) / 2 > 0.15 });
  }

  const highlights: ProjectedHighlight[] = [];
  figure.highlights.forEach((h, i) => {
    const a = projected[h.from];
    const b = projected[h.to];
    if (!a || !b) return;
    highlights.push({
      x1: a.x,
      y1: a.y,
      x2: b.x,
      y2: b.y,
      color: COLORS[i % COLORS.length]!,
      label: h.label,
      mx: (a.x + b.x) / 2 + 6,
      my: (a.y + b.y) / 2 - 6,
    });
  });

  const vertices: ProjectedPoint[] = names.map(name => {
    const p = projected[name]!;
    return {
      name,
      label: formatVertexName(name),
      x: p.x,
      y: p.y,
      depth: p.depth,
      align: p.x >= width / 2 ? 'left' : 'right',
    };
  });

  return { width, height, faces, edges, highlights, vertices, caption: figure.caption };
}
