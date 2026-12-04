/**
 * 可逐帧定位的动画引擎（从原型 engine.js 移植，去掉品牌、吉祥物、音效、封面）。
 * 所有动画都用 Web Animations API 预先排好、整体暂停；seek(t) 把每个动画拨到同一时刻，
 * 所以同一时间点渲染出的画面永远一样——播放时由音频时钟每帧驱动 seek。
 */

const EASE: Record<string, string> = {
  out: 'cubic-bezier(.2,.8,.2,1)',
  pop: 'cubic-bezier(.34,1.56,.64,1)',
  inout: 'cubic-bezier(.65,0,.35,1)',
  in: 'cubic-bezier(.5,0,.75,0)',
  linear: 'linear',
};

interface PendingAnim { el: Element; keyframes: Keyframe[]; t: number; dur: number; easing: string; seq: number }
export interface ShowOpts { dur?: number; y?: number; x?: number; scale?: number; easing?: string }

export interface Engine {
  anim(el: Element, keyframes: Keyframe[], t: number, dur?: number, easing?: string): void;
  show(el: Element, t: number, opts?: ShowOpts): void;
  hide(el: Element, t: number, opts?: { dur?: number; y?: number }): void;
  pop(el: Element, t: number, opts?: { dur?: number; from?: number }): void;
  pulse(el: Element, t: number, opts?: { scale?: number; dur?: number }): void;
  stamp(el: Element, t: number, opts?: { rot?: number }): void;
  strike(el: Element, t: number, dur?: number): void;
  mark(el: Element, t: number, dur?: number): void;
  reveal(el: Element, t: number, dur?: number): void;
  draw(path: SVGPathElement, t: number, dur?: number, easing?: string): void;
  onSeek(fn: (t: number) => void): void;
  finalize(): void;
  seek(t: number): void;
  dispose(): void;
}

export function createEngine(): Engine {
  const pending: PendingAnim[] = [];
  const hooks: Array<(t: number) => void> = [];
  let animations: Animation[] = [];

  const anim: Engine['anim'] = (el, keyframes, t, dur = 0.45, easing = 'out') => {
    pending.push({ el, keyframes, t: Math.max(0, t), dur, easing: EASE[easing] ?? easing, seq: pending.length });
  };

  const finalize = (): void => {
    pending.sort((a, b) => a.t - b.t || a.seq - b.seq);
    const touched = new WeakMap<Element, Set<string>>();
    for (const p of pending) {
      const props = new Set<string>();
      for (const k of p.keyframes) for (const key of Object.keys(k)) if (!['offset', 'easing', 'composite'].includes(key)) props.add(key);
      let seen = touched.get(p.el);
      if (!seen) touched.set(p.el, (seen = new Set()));
      const first = [...props].every(pr => !seen.has(pr));
      props.forEach(pr => seen.add(pr));
      const a = p.el.animate(p.keyframes, {
        delay: p.t * 1000,
        duration: Math.max(1, p.dur * 1000),
        fill: first ? 'both' : 'forwards',
        easing: p.easing,
      });
      a.pause();
      animations.push(a);
    }
    pending.length = 0;
  };

  const seek = (t: number): void => {
    const ms = t * 1000;
    for (const a of animations) a.currentTime = ms;
    for (const h of hooks) h(t);
  };

  const dispose = (): void => {
    for (const a of animations) a.cancel();
    animations = [];
    hooks.length = 0;
  };

  return {
    anim,
    show: (el, t, { dur = 0.45, y = 28, x = 0, scale = 1, easing = 'out' } = {}) =>
      anim(el, [
        { opacity: 0, transform: `translate(${x}px, ${y}px) scale(${scale})` },
        { opacity: 1, transform: 'translate(0,0) scale(1)' },
      ], t, dur, easing),
    hide: (el, t, { dur = 0.3, y = -16 } = {}) =>
      anim(el, [
        { opacity: 1, transform: 'translate(0,0) scale(1)' },
        { opacity: 0, transform: `translate(0, ${y}px) scale(1)` },
      ], t, dur, 'in'),
    pop: (el, t, { dur = 0.5, from = 0.3 } = {}) =>
      anim(el, [
        { opacity: 0, transform: `scale(${from})` },
        { opacity: 1, transform: 'scale(1)' },
      ], t, dur, 'pop'),
    pulse: (el, t, { scale = 1.12, dur = 0.55 } = {}) =>
      anim(el, [
        { transform: 'scale(1)' },
        { transform: `scale(${scale})`, offset: 0.4 },
        { transform: 'scale(1)' },
      ], t, dur, 'inout'),
    stamp: (el, t, { rot = -10 } = {}) =>
      anim(el, [
        { opacity: 0, transform: `scale(2.4) rotate(${rot * 2}deg)` },
        { opacity: 1, transform: `scale(0.92) rotate(${rot}deg)`, offset: 0.7 },
        { opacity: 1, transform: `scale(1) rotate(${rot}deg)` },
      ], t, 0.42, 'in'),
    strike: (el, t, dur = 0.35) =>
      anim(el, [{ clipPath: 'inset(-20px 100% -20px 0)' }, { clipPath: 'inset(-20px 0% -20px 0)' }], t, dur, 'out'),
    mark: (el, t, dur = 0.55) =>
      anim(el, [{ backgroundSize: '0% 100%' }, { backgroundSize: '100% 100%' }], t, dur, 'out'),
    reveal: (el, t, dur = 1.2) =>
      anim(el, [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0% 0 0)' }], t, dur, 'linear'),
    draw: (path, t, dur = 0.5, easing = 'inout') => {
      const len = Math.ceil(path.getTotalLength ? path.getTotalLength() : 1000) + 2;
      path.style.strokeDasharray = `${len}`;
      anim(path, [{ strokeDashoffset: len }, { strokeDashoffset: 0 }], t, dur, easing);
    },
    onSeek: fn => { hooks.push(fn); },
    finalize,
    seek,
    dispose,
  };
}
