import type { MotionFigure, XY } from '../ai/motion.js';
import { motionGeometry } from '../shared/motionGeometry.js';

const blue = '#0969cf', orange = '#c14c0b', ink = '#304865', guide = '#74879b';
const at = ([x, y]: XY) => `cx="${x}" cy="${y}"`;
const dot = (p: XY, color: string, r: number, id = '') =>
  `<circle ${id ? `id="${id}"` : ''} ${at(p)} r="${r}" fill="${color}"/>`;
const line = (p: XY, q: XY, color: string, width = 1.5, dash = '', id = '') =>
  `<line ${id ? `id="${id}"` : ''} x1="${p[0]}" y1="${p[1]}" x2="${q[0]}" y2="${q[1]}" stroke="${color}" stroke-width="${width}"${dash ? ` stroke-dasharray="${dash}"` : ''}/>`;
// 点名来自已校验的字母数字白名单。缓存中多出的任何文本都不能成为标记。
const label = (p: XY, name: string, color: string, dx = 0, dy = -15, id = '') =>
  `<text ${id ? `id="${id}"` : ''} x="${p[0] + dx}" y="${p[1] + dy}" fill="${color}" font-size="17" font-style="italic" text-anchor="middle" dominant-baseline="central">${name.replace(/[&<>]/g, '')}</text>`;

/** 首帧本身就是完整的静态图，供小程序用原有 SVG 白名单流程生成预览。 */
export function motionSvg(f: MotionFigure, g = motionGeometry(f)): string {
  const m = f.motion;
  const track = (p: XY, q: XY | null, color: string, id: string) => q
    ? line(p, q, color, 2, '', id)
    : `<circle id="${id}" ${at(p)} r="${g.radius}" fill="${color}" fill-opacity="0.04" stroke="${color}" stroke-width="1.6"/>`;
  const overlapsFixed = (p: XY) => Object.values(f.points).some(v => {
    const [x, y] = g.screen(v);
    return Math.hypot(x - p[0], y - p[1]) < 1e-6;
  });
  const draw = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 ${g.height}" width="320" height="${g.height}" font-family="Georgia,serif" stroke-linecap="round">`,
    track(g.start, g.end, blue, 'track'),
    ...f.edges.map(([p, q]) => line(g.screen(f.points[p]!), g.screen(f.points[q]!), ink)),
    line(g.lineStart, g.lineEnd, ink),
  ];
  if (g.pivot) {
    draw.push(track(g.origin, g.destination, orange, 'locus'),
      line(g.pivot, g.initial, '#7aafe1', 1.4, '', 'ray'),
      line(g.pivot, g.target, '#e2996c', 1.4, '', 'rotatedRay'));
    if (g.radius) {
      draw.push(line(g.pivot, g.start, ink), line(g.pivot, g.origin, ink),
        line(g.start, g.origin, guide, 1.2, '4 4'));
      const a = Math.atan2(g.start[1] - g.pivot[1], g.start[0] - g.pivot[0]);
      const end = a - m.degrees * Math.PI / 180;
      const pos = (angle: number, r: number): XY => [g.pivot![0] + r * Math.cos(angle), g.pivot![1] + r * Math.sin(angle)];
      if (Math.hypot(g.start[0] - g.pivot[0], g.start[1] - g.pivot[1]) > 55 && Math.abs(m.degrees) <= 180) {
        draw.push(`<path d="M${pos(a, 21)} A21 21 0 0 ${m.degrees < 0 ? 1 : 0} ${pos(end, 21)}" fill="none" stroke="${ink}"/>`);
        const [x, y] = pos((a + end) / 2, 40);
        if (x > 19 && x < 301 && y > 10 && y < g.height - 10)
          draw.push(`<text x="${x}" y="${y}" font-size="14" fill="${ink}" text-anchor="middle" dominant-baseline="central">${+Math.abs(m.degrees).toFixed(2)}°</text>`);
      }
    }
  }
  if (g.radius) {
    const [nx, ny] = g.normal;
    const sign = (g.origin[0] - g.foot[0]) * nx + (g.origin[1] - g.foot[1]) * ny < 0 ? -1 : 1;
    if (Math.hypot(g.foot[0] - g.origin[0], g.foot[1] - g.origin[1]) > 10) {
      draw.push(line(g.foot, g.origin, guide, 1.5, '4 3'),
        `<path d="M${g.foot} l${ny * 8},${-nx * 8} l${sign * nx * 8},${sign * ny * 8} l${-ny * 8},${nx * 8}" fill="none" stroke="${guide}"/>`);
    }
    if (m.foot && !overlapsFixed(g.foot)) draw.push(dot(g.foot, ink, 2.5), label(g.foot, m.foot, ink, -sign * nx * 15, -sign * ny * 15));
    draw.push(line(g.start, g.initial, blue, 2.8, '', 'radius'));
    if (g.pivot) {
      draw.push(line(g.origin, g.target, orange, 2.8, '', 'imageRadius'), dot(g.origin, orange, 3.5));
      if (m.centerImage && !overlapsFixed(g.origin)) draw.push(label(g.origin, m.centerImage, orange, -18, 0));
    }
  }
  draw.push(line(g.drop, g.target, '#008578', 2, '4 4', 'distance'));
  for (const [name, p] of Object.entries(f.points)) {
    const q = g.screen(p), color = name === m.from ? blue : ink;
    draw.push(dot(q, color, 3.5), label(q, name, color, name === m.pivot ? -9 : 0, -15));
  }
  if (m.image) draw.push(dot(g.target, orange, 5, 'image'), label(g.target, m.image, orange, 13, 10, 'imageLabel'));
  draw.push(dot(g.initial, blue, 6, 'moving'), label(g.initial, m.point, blue, 12, g.end ? 14 : -12, 'movingLabel'),
    `<circle id="halo" ${at(g.initial)} r="12" fill="${blue}" fill-opacity="0.14"/>`,
    dot(g.initial, 'transparent', 26, 'handle'), '</svg>');
  return draw.join('');
}

export function motionDocument(f: MotionFigure): string {
  const g = motionGeometry(f), m = f.motion;
  const data = JSON.stringify({ ...g, startAt: m.start, degrees: m.degrees }).replace(/</g, '\\u003c');
  const target = m.image ?? m.point;
  const sameRadius = m.radius && m.centerImage && m.image
    ? `<div class="invariant"><span style="color:${blue}">${m.from}${m.point}</span> = <span style="color:${orange}">${m.centerImage}${m.image}</span> = ${m.radius}</div>` : '';
  return `<style>
    #motion{max-width:390px;margin:auto;color:${ink};text-align:center;font-size:13px}
    #motion svg{display:block;width:100%;height:auto;max-height:350px;margin:auto;user-select:none;-webkit-user-select:none}
    #motion text{paint-order:stroke;stroke:#fff;stroke-width:3px;stroke-linejoin:round;pointer-events:none}
    #handle{cursor:grab;touch-action:none;-webkit-touch-callout:none}
    #handle:active{cursor:grabbing}
    #motion .measure{display:flex;align-items:center;justify-content:center;gap:9px;flex-wrap:wrap;font-weight:500}
    #motion output{font-size:20px;min-width:4em;font-variant-numeric:tabular-nums;color:#007569;font-weight:650}
    #motion .invariant{font:italic 16px Georgia,serif;margin:0 0 3px}
    #motion .controls{display:flex;gap:6px;margin:9px 0 0;flex-wrap:wrap}
    #motion button{flex:1 0 64px;font-size:clamp(12px,4.35vw,14px);min-height:44px;border:1px solid #d8e3ed;border-radius:12px;color:#244669;background:#f6f9fc;padding:4px 2px;touch-action:manipulation}
    #motion button[aria-pressed=true]{background:#e8f3ff;border-color:#9dc9f9;color:#095eb9;font-weight:600}
    #motion input{display:block;width:100%;box-sizing:border-box;margin:0;accent-color:${blue};height:28px}
    #motion p{margin:4px 0 0;color:#536778;line-height:1.5}
  </style><div id="motion">
    ${sameRadius}${motionSvg(f, g)}
    <div class="measure"><span>${target} 到直线 ${m.line.join('')} 的距离</span><output>≈ ${g.distance.toFixed(2)}</output></div>
    <input type="range" aria-label="移动点 ${m.point}" min="0" max="${g.radius ? 360 : 1}" step="${g.radius ? 0.1 : 0.001}">
    <p>拖动蓝点 ${m.point} 或滑块${m.image ? `，观察 ${m.image} 的轨迹` : '，观察距离的变化'}</p>
    <div class="controls"><button type="button" id="reset">题图位置</button><button type="button" id="far">最远位置</button><button type="button" id="near">最近位置</button></div>
  </div><script type="application/json" id="geometry">${data}</script><script>${MOTION_SCRIPT}</script>`;
}

/** 沙箱内只处理位置、读数与交互。极值由同一组几何参数解析算出，不用采样猜测。 */
const MOTION_SCRIPT = `(function(){
  const node = id => document.getElementById(id);
  const g = JSON.parse(node('geometry').textContent);
  const svg = document.querySelector('svg'), handle = node('handle'), slider = document.querySelector('input');
  const presets = {reset:g.startAt, far:g.far, near:g.near};
  const output = document.querySelector('output'), rad = Math.PI/180;
  let t = g.startAt, pointer = null, frame = 0;
  const set = (id, x, y, a='cx', b='cy') => {
    const el=node(id);
    el.setAttribute(a,x); el.setAttribute(b,y);
  };
  function at(p, q, angle) {
    return q ? [p[0]+t*(q[0]-p[0]),p[1]+t*(q[1]-p[1])]
      : [p[0]+g.radius*Math.cos(angle*rad),p[1]-g.radius*Math.sin(angle*rad)];
  }
  function label(id, p, c, offset) {
    const angle = g.end ? offset : Math.atan2(p[1]-c[1],p[0]-c[0]);
    set(id, Math.max(14,Math.min(306,p[0]+17*Math.cos(angle))),p[1]+17*Math.sin(angle),'x','y');
  }
  function draw(value, mode) {
    t = value;
    const p = at(g.start,g.end,t), q = at(g.origin,g.destination,t+g.degrees);
    for(const id of ['moving','handle','halo']) set(id,...p);
    label('movingLabel',p,g.start,0.9);
    if(g.radius) set('radius',...p,'x2','y2');
    if(g.pivot) {
      set('ray',...p,'x2','y2'); set('rotatedRay',...q,'x2','y2');
      set('image',...q); label('imageLabel',q,g.origin,2.2);
      if(g.radius) set('imageRadius',...q,'x2','y2');
    }
    const [nx,ny] = g.normal, d=(q[0]-g.a[0])*nx+(q[1]-g.a[1])*ny;
    set('distance',q[0]-nx*d,q[1]-ny*d,'x1','y1');
    set('distance',...q,'x2','y2');
    const length = Math.abs(d)/g.scale;
    output.textContent = length < 1e-9 ? '0' : '≈ '+(length < 0.01 ? length.toPrecision(2) : length.toFixed(2));
    slider.value = g.radius ? (t === 360 ? 360 : ((t%360)+360)%360) : t;
    for(const id of Object.keys(presets)) node(id).setAttribute('aria-pressed',String(mode===id));
  }
  function go(id) {
    cancelAnimationFrame(frame);
    const end=presets[id], start=t, delta=g.radius ? ((end-start)%360+540)%360-180 : end-start;
    if(matchMedia('(prefers-reduced-motion: reduce)').matches || Math.abs(delta)<1e-8) return draw(end,id);
    const began=performance.now();
    function step(now) {
      const fraction=Math.min(1,Math.max(0,(now-began)/460));
      if(fraction===1) return draw(end,id);
      draw(start+delta*(1-Math.cos(Math.PI*fraction))/2);
      frame=requestAnimationFrame(step);
    }
    frame=requestAnimationFrame(step);
  }
  for(const id of Object.keys(presets)) node(id).onclick=()=>go(id);
  slider.oninput=()=>{ cancelAnimationFrame(frame); draw(slider.valueAsNumber); };
  handle.onpointerdown=e=>{
    if(pointer!==null) return;
    cancelAnimationFrame(frame); pointer=e.pointerId; handle.setPointerCapture(pointer);
  };
  handle.onpointermove=e=>{
    if(pointer!==e.pointerId) return;
    const pt=new DOMPoint(e.clientX,e.clientY).matrixTransform(svg.getScreenCTM().inverse());
    const dx=pt.x-g.start[0], dy=pt.y-g.start[1];
    if(g.end) {
      const x=g.end[0]-g.start[0], y=g.end[1]-g.start[1];
      draw(Math.max(0,Math.min(1,(x*dx+y*dy)/(x*x+y*y))));
    } else if(Math.hypot(dx,dy)>0.001) draw(Math.atan2(-dy,dx)/rad);
  };
  handle.onlostpointercapture=()=>{pointer=null};
  draw(g.startAt,'reset');
})();`;
