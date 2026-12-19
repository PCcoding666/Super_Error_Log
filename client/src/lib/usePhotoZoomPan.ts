import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

/**
 * #345 全屏查看器的本地缩放/平移（原卷、整页、答案照片共用）：
 * - 默认保持宽度适配；1x 时竖长图使用垂直拖动/桌面滚轮从上往下读；
 * - 双击/双触在点击点 1x↔2x 切换；双指围绕中点连续捏合（1–4x）；
 * - 放大后单指可平移到图片边缘，偏移按「渲染后的图片 × 视口」双向夹取；旋转/缩放窗口时重算边界；
 * - 手势与 touch-action 只作用于已加载的图片表面，图片外保留浏览器缩放、标题栏返回与失败重试；
 * - 换图、重开（含 Escape/硬件返回后再开）、重试重挂都会复位；关闭退场期间保持当前画面、冻结手势；
 *   prefers-reduced-motion 下关闭过渡动画但保留手势。
 * 不引入第三方手势库，全部用 Pointer Events 实现；坐标换算一律读实时 rect（含滚动与视觉偏移）。
 */

const MIN_SCALE = 1;
const MAX_SCALE = 4;
const TAP_SCALE = 2;
const TAP_MOVE_PX = 10;
const TAP_MS = 300;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 30;
const ANIM_MS = 180;

interface Point { x: number; y: number }
interface Transform { s: number; tx: number; ty: number }
interface Geometry { vl: number; vt: number; vw: number; vh: number; ox: number; oy: number; w: number; h: number }
interface ScrollHost { getScrollElement: () => Promise<HTMLElement> }

const IDENTITY: Transform = { s: 1, tx: 0, ty: 0 };
const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value));

export interface PhotoZoomPanRefs {
  surfaceRef: RefObject<HTMLDivElement | null>;
  imgRef: RefObject<HTMLImageElement | null>;
}

/**
 * ready：图片已加载（手势只在此时生效）；resetKey：打开时的图片×重试 key，变化即复位，
 * null 表示弹层已关闭（退场动画期间保持画面、冻结手势，下一次打开绘制前再复位）；
 * attached：查看器主体是否挂载（viewing 非空），用于挂/卸事件监听。
 */
export function usePhotoZoomPan(ready: boolean, resetKey: string | null, attached: boolean): PhotoZoomPanRefs {
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const readyRef = useRef(ready);
  readyRef.current = ready;
  // 事件监听只在 attached 变化时重挂，手势开关必须经 ref 读最新渲染值：关闭退场期间冻结手势。
  const activeRef = useRef(resetKey !== null);
  activeRef.current = resetKey !== null;

  const transform = useRef<Transform>({ ...IDENTITY });
  const pointers = useRef(new Map<number, Point>());
  const single = useRef<{ id: number; type: string; start: Point; last: Point; moved: boolean; tap: boolean; at: number } | null>(null);
  const pinch = useRef<{ s0: number; dist0: number; local: Point } | null>(null);
  // 本轮手势簇是否出现过多指：多指收拢成单指后不得再判定双触，也不得沿用旧锚点拖动。
  const multi = useRef(false);
  const lastTap = useRef<{ at: number; x: number; y: number } | null>(null);
  const lastPointerType = useRef('');
  const scrollEl = useRef<HTMLElement | null>(null);
  const locked = useRef(false);
  const animating = useRef(false);
  const animTimer = useRef<number | null>(null);

  // 视口（滚动容器）与未变换的图片表面实时几何；表面尺寸即图片布局尺寸（transform 不影响布局）。
  const geometry = (): Geometry | null => {
    const el = scrollEl.current;
    const surface = surfaceRef.current;
    if (!el || !surface) return null;
    const vr = el.getBoundingClientRect();
    const wr = surface.getBoundingClientRect();
    if (wr.width <= 0 || wr.height <= 0) return null;
    return { vl: vr.left, vt: vr.top, vw: vr.width, vh: vr.height, ox: wr.left - vr.left, oy: wr.top - vr.top, w: wr.width, h: wr.height };
  };

  // 夹取：渲染后图片大于视口时允许平移到边缘（图片始终盖住视口），小于视口时居中。
  const clampTransform = (t: Transform): Transform => {
    const g = geometry();
    if (!g) return t;
    const sw = t.s * g.w;
    const sh = t.s * g.h;
    const tx = sw <= g.vw ? (g.vw - sw) / 2 - g.ox : clamp(t.tx, g.vw - sw - g.ox, -g.ox);
    const ty = sh <= g.vh ? (g.vh - sh) / 2 - g.oy : clamp(t.ty, g.vh - sh - g.oy, -g.oy);
    return { s: t.s, tx, ty };
  };

  const apply = (): void => {
    const img = imgRef.current;
    const surface = surfaceRef.current;
    if (!img || !surface) return;
    const { s, tx, ty } = transform.current;
    img.style.transform = s === 1 && tx === 0 && ty === 0 ? '' : `translate(${tx}px, ${ty}px) scale(${s})`;
    surface.classList.toggle('is-zoomed', s > 1);
  };

  const lockScroll = (): void => {
    const el = scrollEl.current;
    if (!el || locked.current) return;
    el.style.overflow = 'hidden';
    locked.current = true;
  };
  const unlockScroll = (): void => {
    const el = scrollEl.current;
    if (!el || !locked.current) return;
    el.style.overflow = '';
    locked.current = false;
  };

  const ensureScroll = (): void => {
    if (scrollEl.current) return;
    const host = surfaceRef.current?.closest('ion-content') as (HTMLElement & ScrollHost) | null;
    if (!host) return;
    // Ionic 的滚动容器在 shadow DOM 里；优先同步取到，避免首个手势赶不上异步 getScrollElement。
    const inner = host.shadowRoot?.querySelector('.inner-scroll');
    if (inner instanceof HTMLElement) { scrollEl.current = inner; return; }
    if (typeof host.getScrollElement === 'function') {
      void host.getScrollElement().then(el => { scrollEl.current = el; }).catch(() => undefined);
    }
  };

  const reducedMotion = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const stopAnim = (): void => {
    if (animTimer.current !== null) { window.clearTimeout(animTimer.current); animTimer.current = null; }
    animating.current = false;
    imgRef.current?.classList.remove('is-animating');
  };
  // 动画途中被新手势打断：读当前渲染矩阵作为真实状态，避免跳变。
  const syncFromComputed = (): void => {
    if (!animating.current) return;
    const img = imgRef.current;
    if (img) {
      const match = /^matrix\(([^)]+)\)$/.exec(getComputedStyle(img).transform);
      if (match) {
        const parts = match[1]!.split(',').map(value => Number.parseFloat(value));
        const a = parts[0];
        if (a !== undefined && Number.isFinite(a) && a > 0) {
          transform.current = { s: a, tx: parts[4] ?? 0, ty: parts[5] ?? 0 };
        }
      }
    }
    stopAnim();
    apply();
  };
  const animateTo = (target: Transform): void => {
    transform.current = target;
    const img = imgRef.current;
    if (!img) return;
    if (reducedMotion()) { stopAnim(); apply(); return; }
    img.classList.add('is-animating');
    animating.current = true;
    apply();
    if (animTimer.current !== null) window.clearTimeout(animTimer.current);
    animTimer.current = window.setTimeout(() => {
      animTimer.current = null;
      animating.current = false;
      img.classList.remove('is-animating');
    }, ANIM_MS + 40);
  };

  // 回到 1x：解锁滚动并恢复阅读位置，再复位变换。
  // 有触点锚点（双触回退）时，让触点下的图片像素留在原处（夹到 1x 可滚动范围）；
  // 无锚点（捏合收拢）时沿用「当前视口中心对应的图片位置」。
  const zoomOutTo1x = (anchor?: Point): void => {
    const g = geometry();
    const el = scrollEl.current;
    let targetScroll: number | null = null;
    if (g && el) {
      const maxScroll = el.scrollHeight - el.clientHeight;
      if (maxScroll > 0) {
        const t = transform.current;
        if (anchor) {
          const localY = (anchor.y - g.vt - g.oy - t.ty) / t.s;
          targetScroll = clamp(g.oy + el.scrollTop + localY - (anchor.y - g.vt), 0, maxScroll);
        } else {
          const centerLocalY = (g.vh / 2 - g.oy - t.ty) / t.s;
          targetScroll = clamp(centerLocalY - g.vh / 2, 0, maxScroll);
        }
      }
    }
    stopAnim();
    unlockScroll();
    if (el && targetScroll !== null) el.scrollTop = targetScroll;
    transform.current = { ...IDENTITY };
    apply();
  };

  const toggleZoom = (clientX: number, clientY: number): void => {
    syncFromComputed();
    const before = geometry();
    if (!before) return;
    if (transform.current.s > 1.01) { zoomOutTo1x({ x: clientX, y: clientY }); return; }
    lockScroll();
    const g = geometry() ?? before;
    const qx = clientX - g.vl;
    const qy = clientY - g.vt;
    const t = transform.current;
    const localX = (qx - g.ox - t.tx) / t.s;
    const localY = (qy - g.oy - t.ty) / t.s;
    animateTo(clampTransform({ s: TAP_SCALE, tx: qx - g.ox - TAP_SCALE * localX, ty: qy - g.oy - TAP_SCALE * localY }));
  };

  const settle = (): void => {
    multi.current = false;
    if (transform.current.s <= 1.001) zoomOutTo1x();
    else { transform.current = clampTransform(transform.current); apply(); }
  };

  const beginSingle = (id: number, p: Point, type: string): void => {
    single.current = { id, type, start: { ...p }, last: { ...p }, moved: false, tap: true, at: performance.now() };
  };
  const beginPinch = (): void => {
    const pts = [...pointers.current.values()].slice(0, 2);
    const a = pts[0];
    const b = pts[1];
    const g = geometry();
    if (!a || !b || !g) return;
    lockScroll();
    const mx = (a.x + b.x) / 2 - g.vl;
    const my = (a.y + b.y) / 2 - g.vt;
    const t = transform.current;
    pinch.current = {
      s0: t.s,
      dist0: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      local: { x: (mx - g.ox - t.tx) / t.s, y: (my - g.oy - t.ty) / t.s },
    };
    if (single.current) single.current.tap = false;
    single.current = null;
    multi.current = true;
    lastTap.current = null; // 捏合介入即打断双触序列
  };

  const onPointerDown = (e: PointerEvent): void => {
    if (!readyRef.current || !activeRef.current) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    lastPointerType.current = e.pointerType;
    ensureScroll();
    syncFromComputed();
    try { surfaceRef.current?.setPointerCapture(e.pointerId); } catch { /* 捕获失败不影响手势 */ }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 1) {
      multi.current = false;
      beginSingle(e.pointerId, { x: e.clientX, y: e.clientY }, e.pointerType);
    } else if (pointers.current.size === 2) {
      beginPinch();
    }
  };

  const onPointerMove = (e: PointerEvent): void => {
    const p = pointers.current.get(e.pointerId);
    if (!p || !readyRef.current || !activeRef.current) return;
    p.x = e.clientX;
    p.y = e.clientY;
    if (pinch.current && pointers.current.size >= 2) {
      const pts = [...pointers.current.values()].slice(0, 2);
      const a = pts[0];
      const b = pts[1];
      const g = geometry();
      if (!a || !b || !g) return;
      const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
      const mx = (a.x + b.x) / 2 - g.vl;
      const my = (a.y + b.y) / 2 - g.vt;
      const s = clamp(pinch.current.s0 * dist / pinch.current.dist0, MIN_SCALE, MAX_SCALE);
      transform.current = clampTransform({ s, tx: mx - g.ox - s * pinch.current.local.x, ty: my - g.oy - s * pinch.current.local.y });
      apply();
      return;
    }
    const gesture = single.current;
    if (!gesture || gesture.id !== e.pointerId) return;
    const dx = e.clientX - gesture.start.x;
    const dy = e.clientY - gesture.start.y;
    const stepX = e.clientX - gesture.last.x;
    const stepY = e.clientY - gesture.last.y;
    gesture.last = { x: e.clientX, y: e.clientY };
    if (!gesture.moved) {
      // 阈值内的抖动不算拖动：不滚动/不平移，也不打断点按判定。
      if (Math.hypot(dx, dy) <= TAP_MOVE_PX) return;
      gesture.moved = true;
      gesture.tap = false;
      lastTap.current = null; // 拖动介入即打断双触序列
    }
    if (transform.current.s > 1) {
      // 增量夹取：贴边后立即反向就能回移，不必先退回越界量。
      transform.current = clampTransform({ s: transform.current.s, tx: transform.current.tx + stepX, ty: transform.current.ty + stepY });
      apply();
    } else {
      // 1x：垂直拖动按增量滚动容器（桌面滚轮走原生滚动），保持宽度适配与从上往下阅读。
      const el = scrollEl.current;
      if (el && stepY !== 0) el.scrollTop -= stepY;
    }
  };

  const finishPointer = (e: PointerEvent, cancelled: boolean): void => {
    // 迟到/未知指针（已 cancel、已释放捕获）一律忽略，避免假双触与陈旧拖动。
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.delete(e.pointerId);
    if (!activeRef.current) {
      // 关闭退场途中释放/取消/丢失捕获的指针：只清理簿记，不触发双触、回弹或夹取，保持退场画面原样。
      if (single.current?.id === e.pointerId) single.current = null;
      pinch.current = null;
      multi.current = false;
      lastTap.current = null;
      return;
    }
    if (single.current?.id === e.pointerId) {
      const gesture = single.current;
      single.current = null;
      const isTap = !cancelled && gesture.tap && !gesture.moved && !multi.current
        && gesture.type !== 'mouse' && performance.now() - gesture.at < TAP_MS;
      if (isTap) {
        const now = performance.now();
        const previous = lastTap.current;
        if (previous && now - previous.at < DOUBLE_TAP_MS && Math.hypot(e.clientX - previous.x, e.clientY - previous.y) < DOUBLE_TAP_PX) {
          lastTap.current = null;
          toggleZoom(e.clientX, e.clientY);
          // 切换已完成（回 1x 时含触点锚点的滚动定位）；此时无捏合、无剩余指针，
          // 直接返回，避免 settle 再按视口中心重算而覆盖锚点位置。
          return;
        } else {
          lastTap.current = { at: now, x: e.clientX, y: e.clientY };
        }
      } else {
        // 取消/丢失捕获、拖动、长按、多指收拢或鼠标介入都打断双触序列，避免陈旧触点配对出假双触。
        lastTap.current = null;
      }
    }
    if (pinch.current) {
      if (pointers.current.size >= 2) {
        beginPinch(); // 指数变化后重定基准，避免跳变
      } else if (pointers.current.size === 1) {
        pinch.current = null;
        const entry = [...pointers.current.entries()][0];
        if (entry) {
          beginSingle(entry[0], entry[1], lastPointerType.current);
          if (single.current) { single.current.tap = false; single.current.moved = true; }
        }
        if (transform.current.s <= 1.001) zoomOutTo1x();
      } else {
        pinch.current = null;
        settle();
      }
    } else if (pointers.current.size === 0) {
      settle();
    }
  };

  // 鼠标双击走原生 dblclick；触摸双触走上面的探测。触摸后的兼容鼠标事件不会发 pointerdown，
  // lastPointerType 仍为 touch/pen，据此挡掉兼容 dblclick，避免二次切换；真实鼠标双击不受延迟限制。
  const onDblClick = (e: MouseEvent): void => {
    if (!readyRef.current || !activeRef.current) return;
    e.preventDefault();
    if (lastPointerType.current !== 'mouse') return;
    toggleZoom(e.clientX, e.clientY);
  };
  const onDragStart = (e: Event): void => { e.preventDefault(); };

  const reset = (): void => {
    stopAnim();
    for (const id of pointers.current.keys()) {
      try { surfaceRef.current?.releasePointerCapture(id); } catch { /* 忽略 */ }
    }
    pointers.current.clear();
    single.current = null;
    pinch.current = null;
    multi.current = false;
    lastTap.current = null;
    transform.current = { ...IDENTITY };
    unlockScroll();
    const el = scrollEl.current;
    if (el) el.scrollTop = 0;
    apply();
  };

  // 打开时的图片/重试 key/加载完成任一变化：在绘制前复位缩放、平移与滚动位置。
  // resetKey 为 null（关闭）时跳过：退场动画全程保持当前画面，复位留到下一次打开绘制前。
  useLayoutEffect(() => {
    if (resetKey === null) return;
    if (ready) ensureScroll();
    reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, resetKey]);

  useEffect(() => {
    if (!attached) return;
    const surface = surfaceRef.current;
    if (!surface) return;
    const down = (e: PointerEvent): void => onPointerDown(e);
    const move = (e: PointerEvent): void => onPointerMove(e);
    const up = (e: PointerEvent): void => finishPointer(e, false);
    const cancel = (e: PointerEvent): void => finishPointer(e, true);
    const lost = (e: PointerEvent): void => finishPointer(e, true);
    const dbl = (e: MouseEvent): void => onDblClick(e);
    const drag = (e: Event): void => onDragStart(e);
    surface.addEventListener('pointerdown', down);
    surface.addEventListener('pointermove', move);
    surface.addEventListener('pointerup', up);
    surface.addEventListener('pointercancel', cancel);
    surface.addEventListener('lostpointercapture', lost);
    surface.addEventListener('dblclick', dbl);
    surface.addEventListener('dragstart', drag);
    const onResize = (): void => {
      if (!activeRef.current) return; // 退场期间不因窗口/表面尺寸变化重新夹取而移动画面
      if (transform.current.s > 1) { transform.current = clampTransform(transform.current); apply(); }
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null;
    observer?.observe(surface);
    return () => {
      surface.removeEventListener('pointerdown', down);
      surface.removeEventListener('pointermove', move);
      surface.removeEventListener('pointerup', up);
      surface.removeEventListener('pointercancel', cancel);
      surface.removeEventListener('lostpointercapture', lost);
      surface.removeEventListener('dblclick', dbl);
      surface.removeEventListener('dragstart', drag);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
      observer?.disconnect();
      stopAnim();
      unlockScroll();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attached]);

  return { surfaceRef, imgRef };
}
