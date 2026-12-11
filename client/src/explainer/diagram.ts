/**
 * 白板 2D 示意图渲染器（#261）：将结构化 DiagramSpec 渲染为安全 SVG（纯 createElementNS + textContent，绝不进 innerHTML），
 * 并按图元各自的 at 时间点接入 ExplainerPlayer 动画引擎，实现“边讲边画”。
 */
import type { At, DiagramColor, DiagramSpec } from '../../../src/explainer/script';
import type { Engine } from './engine';
import { atTime, type Timeline } from './timeline';

const SVG_NS = 'http://www.w3.org/2000/svg';
const W = 880;
const H = 560;
const PAD_L = 62;
const PAD_R = 54;
const PAD_T = 48;
const PAD_B = 54;
const PLOT_W = W - PAD_L - PAD_R;
const PLOT_H = H - PAD_T - PAD_B;

const PALETTE: Record<DiagramColor, string> = {
  ink: '#2f2a24',
  blue: '#1d6fd6',
  orange: '#e86a17',
  green: '#0b7a50',
  red: '#c92a2a',
};

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  text?: string,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (text !== undefined) node.textContent = text;
  return node;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function colorOf(c?: DiagramColor): string {
  return c ? PALETTE[c] ?? PALETTE.ink : PALETTE.ink;
}

/** 带半透明白底描边的文字标注，保证压在网格/曲线上依然清晰可读，且自动约束不越出画布。 */
function createTag(x: number, y: number, text: string, color: string, anchor: 'start' | 'middle' | 'end' = 'middle'): SVGGElement {
  const g = svgEl('g');
  const cx = clamp(x, 36, W - 36);
  const cy = clamp(y, 34, H - 18);
  const halo = svgEl('text', {
    x: cx, y: cy, 'text-anchor': anchor, 'dominant-baseline': 'middle',
    'font-size': 28, 'font-weight': 700, fill: '#fffaf2', stroke: '#fffaf2', 'stroke-width': 9, 'stroke-linejoin': 'round',
  }, text);
  const fg = svgEl('text', {
    x: cx, y: cy, 'text-anchor': anchor, 'dominant-baseline': 'middle',
    'font-size': 28, 'font-weight': 700, fill: color,
  }, text);
  g.append(halo, fg);
  return g;
}

/** 计算合适的坐标轴步长（1 / 2 / 5 × 10^k），让网格稀疏清爽。 */
function niceStep(span: number): number {
  const raw = span / 6;
  const pow = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-6)));
  const norm = raw / pow;
  if (norm <= 1.5) return pow;
  if (norm <= 3.5) return 2 * pow;
  if (norm <= 7.5) return 5 * pow;
  return 10 * pow;
}

export function renderDiagram(
  spec: DiagramSpec,
  engine: Engine,
  tl: Timeline,
  sceneStart: number,
): SVGSVGElement {
  const [xMin, xMax] = spec.xRange;
  const [yMin, yMax] = spec.yRange;
  const xSpan = xMax - xMin;
  const ySpan = yMax - yMin;

  const mapX = (x: number): number => PAD_L + ((x - xMin) / xSpan) * PLOT_W;
  const mapY = (y: number): number => PAD_T + ((yMax - y) / ySpan) * PLOT_H;

  const svg = svgEl('svg', {
    class: 'diagram-svg',
    viewBox: `0 0 ${W} ${H}`,
    role: 'img',
    'aria-label': '解题示意图',
  });

  // 裁剪区：曲线不飞出画框
  const clipId = `dg-clip-${Math.random().toString(36).slice(2, 8)}`;
  const defs = svgEl('defs');
  const clip = svgEl('clipPath', { id: clipId });
  clip.appendChild(svgEl('rect', { x: PAD_L - 8, y: PAD_T - 8, width: PLOT_W + 16, height: PLOT_H + 16 }));
  defs.appendChild(clip);

  // 各颜色箭头 marker（供 arrow 线段使用）
  for (const [name, hex] of Object.entries(PALETTE)) {
    const marker = svgEl('marker', {
      id: `${clipId}-arr-${name}`, viewBox: '0 0 12 12', refX: 10, refY: 6,
      markerWidth: 10, markerHeight: 10, orient: 'auto-start-reverse',
    });
    marker.appendChild(svgEl('path', { d: 'M 1 1.5 L 10.5 6 L 1 10.5 z', fill: hex }));
    defs.appendChild(marker);
  }
  svg.appendChild(defs);

  // 淡米色白板底框
  svg.appendChild(svgEl('rect', { x: 2, y: 2, width: W - 4, height: H - 4, rx: 28, fill: '#fffcf7', stroke: '#e7e1d5', 'stroke-width': 3 }));

  // 1. 坐标系与网格（showAxes = true 时绘制）
  if (spec.showAxes) {
    const gridG = svgEl('g', { stroke: '#efe8db', 'stroke-width': 1.5 });
    const sx = niceStep(xSpan);
    for (let x = Math.ceil(xMin / sx) * sx; x <= xMax + 1e-9; x += sx) {
      const px = mapX(x);
      gridG.appendChild(svgEl('line', { x1: px, y1: PAD_T, x2: px, y2: PAD_T + PLOT_H }));
    }
    const sy = niceStep(ySpan);
    for (let y = Math.ceil(yMin / sy) * sy; y <= yMax + 1e-9; y += sy) {
      const py = mapY(y);
      gridG.appendChild(svgEl('line', { x1: PAD_L, y1: py, x2: PAD_L + PLOT_W, y2: py }));
    }
    svg.appendChild(gridG);

    const axesG = svgEl('g', { stroke: '#6c6256', 'stroke-width': 3, 'stroke-linecap': 'round' });
    const xAxisY = yMin <= 0 && yMax >= 0 ? mapY(0) : PAD_T + PLOT_H;
    const yAxisX = xMin <= 0 && xMax >= 0 ? mapX(0) : PAD_L;

    // x 轴 + 箭头
    axesG.appendChild(svgEl('line', { x1: PAD_L - 12, y1: xAxisY, x2: PAD_L + PLOT_W + 18, y2: xAxisY }));
    axesG.appendChild(svgEl('path', { d: `M ${PAD_L + PLOT_W + 8} ${xAxisY - 7} L ${PAD_L + PLOT_W + 20} ${xAxisY} L ${PAD_L + PLOT_W + 8} ${xAxisY + 7}`, fill: 'none' }));
    // y 轴 + 箭头
    axesG.appendChild(svgEl('line', { x1: yAxisX, y1: PAD_T + PLOT_H + 12, x2: yAxisX, y2: PAD_T - 18 }));
    axesG.appendChild(svgEl('path', { d: `M ${yAxisX - 7} ${PAD_T - 8} L ${yAxisX} ${PAD_T - 20} L ${yAxisX + 7} ${PAD_T - 8}`, fill: 'none' }));
    svg.appendChild(axesG);

    svg.appendChild(createTag(PAD_L + PLOT_W + 28, xAxisY + 24, 'x', '#6c6256'));
    svg.appendChild(createTag(yAxisX - 24, PAD_T - 16, 'y', '#6c6256'));
    if (xMin <= 0 && xMax >= 0 && yMin <= 0 && yMax >= 0) {
      svg.appendChild(createTag(yAxisX - 20, xAxisY + 24, 'O', '#6c6256'));
    }
  }

  const reveal = (node: SVGElement, at?: At): void => {
    if (!at) return;
    // 在念到该元素对应那一句/词时淡入上浮出现；确保不早于场景入场。
    const t = Math.max(sceneStart, atTime(tl, at));
    engine.show(node as unknown as HTMLElement, t, { y: 12, dur: 0.35 });
  };

  // 2. 光滑曲线（quadratic / linear / polyline）
  for (const curve of spec.curves) {
    const g = svgEl('g');
    const hex = colorOf(curve.color ?? 'blue');
    const pathGroup = svgEl('g', { 'clip-path': `url(#${clipId})` });
    const pts: Array<[number, number]> = [];
    const [dMin, dMax] = curve.domain ?? [xMin, xMax];

    if (curve.kind === 'quadratic' && curve.a !== undefined && curve.b !== undefined && curve.c !== undefined) {
      const steps = 140;
      for (let i = 0; i <= steps; i += 1) {
        const x = dMin + ((dMax - dMin) * i) / steps;
        const y = curve.a * x * x + curve.b * x + curve.c;
        if (Number.isFinite(y)) pts.push([x, y]);
      }
    } else if (curve.kind === 'linear' && curve.a !== undefined && curve.b !== undefined) {
      const steps = 40;
      for (let i = 0; i <= steps; i += 1) {
        const x = dMin + ((dMax - dMin) * i) / steps;
        const y = curve.a * x + curve.b;
        if (Number.isFinite(y)) pts.push([x, y]);
      }
    } else if (curve.kind === 'polyline' && curve.points?.length) {
      for (const p of curve.points) pts.push(p);
    }

    // 过滤极端超出 yRange 的段，避免 SVG 坐标溢出导致直线拉扯
    const yMargin = ySpan * 0.6;
    let d = '';
    let penDown = false;
    let labelAnchor: [number, number] | null = null;
    for (const [x, y] of pts) {
      if (y < yMin - yMargin || y > yMax + yMargin) { penDown = false; continue; }
      const px = mapX(x);
      const py = mapY(y);
      d += `${penDown ? 'L' : 'M'} ${px.toFixed(1)} ${py.toFixed(1)} `;
      penDown = true;
      if (y >= yMin + ySpan * 0.15 && y <= yMax - ySpan * 0.12 && x >= xMin + xSpan * 0.12 && x <= xMax - xSpan * 0.12) {
        labelAnchor = [px, py];
      }
    }
    if (d) {
      pathGroup.appendChild(svgEl('path', {
        d: d.trim(), fill: 'none', stroke: hex, 'stroke-width': 5.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      }));
    }
    g.appendChild(pathGroup);
    if (curve.label && labelAnchor) {
      const [lx, ly] = labelAnchor;
      const anchor = lx > W * 0.65 ? 'end' : lx < W * 0.35 ? 'start' : 'middle';
      g.appendChild(createTag(lx + (anchor === 'end' ? -14 : anchor === 'start' ? 14 : 0), ly - 24, curve.label, hex, anchor));
    }
    svg.appendChild(g);
    reveal(g, curve.at);
  }

  // 3. 线段 / 虚线 / 箭头
  for (const seg of spec.segments) {
    const g = svgEl('g');
    const cName: DiagramColor = seg.color ?? 'orange';
    const hex = colorOf(cName);
    const x1 = mapX(seg.from[0]);
    const y1 = mapY(seg.from[1]);
    const x2 = mapX(seg.to[0]);
    const y2 = mapY(seg.to[1]);
    const attrs: Record<string, string | number> = {
      x1: x1.toFixed(1), y1: y1.toFixed(1), x2: x2.toFixed(1), y2: y2.toFixed(1),
      stroke: hex, 'stroke-width': seg.style === 'dashed' ? 3.5 : 5, 'stroke-linecap': 'round',
    };
    if (seg.style === 'dashed') attrs['stroke-dasharray'] = '12 9';
    if (seg.style === 'arrow') attrs['marker-end'] = `url(#${clipId}-arr-${cName})`;
    g.appendChild(svgEl('line', attrs));

    if (seg.label) {
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2;
      // 垂线（如对称轴）标签靠上偏移，水平线标签靠下/上偏移
      const vertical = Math.abs(x2 - x1) < 18;
      const lx = vertical ? mx + 14 : mx;
      const ly = vertical ? Math.min(y1, y2) + 34 : my - 24;
      g.appendChild(createTag(lx, ly, seg.label, hex, vertical ? 'start' : 'middle'));
    }
    svg.appendChild(g);
    reveal(g, seg.at);
  }

  // 4. 关键点
  for (const pt of spec.points) {
    const g = svgEl('g');
    const hex = colorOf(pt.color ?? 'red');
    const px = mapX(pt.x);
    const py = mapY(pt.y);
    g.appendChild(svgEl('circle', { cx: px.toFixed(1), cy: py.toFixed(1), r: 10, fill: '#fffcf7', stroke: hex, 'stroke-width': 4.5 }));
    g.appendChild(svgEl('circle', { cx: px.toFixed(1), cy: py.toFixed(1), r: 5, fill: hex }));
    // 点标签放在点下方/上方，尽量避开 x 轴
    const dy = py > H * 0.72 ? -30 : 32;
    g.appendChild(createTag(px, py + dy, pt.label, hex));
    svg.appendChild(g);
    reveal(g, pt.at);
  }

  // 5. 补充文字标注（靠近左右边界时自动靠左/靠右对齐，防止裁边）
  for (const lbl of spec.labels) {
    const hex = colorOf(lbl.color ?? 'ink');
    const lx = mapX(lbl.x);
    const ly = mapY(lbl.y);
    const anchor = lx < PAD_L + PLOT_W * 0.22 ? 'start' : lx > PAD_L + PLOT_W * 0.78 ? 'end' : 'middle';
    const tag = createTag(lx, ly, lbl.text, hex, anchor);
    svg.appendChild(tag);
    reveal(tag, lbl.at);
  }

  return svg;
}
