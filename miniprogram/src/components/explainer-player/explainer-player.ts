import {
  atTime,
  buildTimeline,
  estimateLineDurations,
  evaluateExplainerFrame,
  type ExplainerFrame,
  type Timeline,
} from '../../lib/explainerTimeline';
import { fetchProtectedMedia } from '../../lib/mediaCache';
import type { DiagramColor, DiagramSpec, ItemExplainer } from '../../lib/types';

type ReadyExplainer = Extract<ItemExplainer, { state: 'ready' }>;

type Ctx2D = {
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
  fill(): void;
  arc(x: number, y: number, r: number, s: number, e: number): void;
  fillText(t: string, x: number, y: number): void;
  save(): void;
  restore(): void;
  scale(sx: number, sy: number): void;
  setLineDash(segments: number[]): void;
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  font: string;
};

const PALETTE: Record<DiagramColor, string> = {
  ink: '#2f2a24',
  blue: '#1d6fd6',
  orange: '#e86a17',
  green: '#0b7a50',
  red: '#c92a2a',
};

function mmss(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function niceStep(span: number): number {
  const raw = span / 6;
  const pow = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-6)));
  const norm = raw / pow;
  if (norm <= 1.5) return pow;
  if (norm <= 3.5) return 2 * pow;
  if (norm <= 7.5) return 5 * pow;
  return 10 * pow;
}

function drawDiagramCanvas(
  ctx: Ctx2D,
  w: number,
  h: number,
  spec: DiagramSpec,
  tl: Timeline,
  sceneStart: number,
  t: number,
): void {
  const padL = 32;
  const padR = 26;
  const padT = 22;
  const padB = 26;
  const plotW = Math.max(40, w - padL - padR);
  const plotH = Math.max(40, h - padT - padB);
  const [xMin, xMax] = spec.xRange;
  const [yMin, yMax] = spec.yRange;
  const xSpan = Math.max(1e-6, xMax - xMin);
  const ySpan = Math.max(1e-6, yMax - yMin);
  const mapX = (x: number): number => padL + ((x - xMin) / xSpan) * plotW;
  const mapY = (y: number): number => padT + ((yMax - y) / ySpan) * plotH;

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#fffaf2';
  ctx.fillRect(0, 0, w, h);

  if (spec.showAxes) {
    const xStep = niceStep(xSpan);
    const yStep = niceStep(ySpan);
    ctx.strokeStyle = 'rgba(47,42,36,0.08)';
    ctx.lineWidth = 1;
    for (let x = Math.ceil(xMin / xStep) * xStep; x <= xMax + 1e-9; x += xStep) {
      const px = mapX(x);
      ctx.beginPath();
      ctx.moveTo(px, padT);
      ctx.lineTo(px, h - padB);
      ctx.stroke();
    }
    for (let y = Math.ceil(yMin / yStep) * yStep; y <= yMax + 1e-9; y += yStep) {
      const py = mapY(y);
      ctx.beginPath();
      ctx.moveTo(padL, py);
      ctx.lineTo(w - padR, py);
      ctx.stroke();
    }
    ctx.strokeStyle = '#5f574d';
    ctx.lineWidth = 1.5;
    if (yMin <= 0 && yMax >= 0) {
      const y0 = mapY(0);
      ctx.beginPath();
      ctx.moveTo(padL, y0);
      ctx.lineTo(w - padR, y0);
      ctx.stroke();
    }
    if (xMin <= 0 && xMax >= 0) {
      const x0 = mapX(0);
      ctx.beginPath();
      ctx.moveTo(x0, padT);
      ctx.lineTo(x0, h - padB);
      ctx.stroke();
    }
  }

  for (const curve of spec.curves) {
    const start = curve.at ? atTime(tl, curve.at) : sceneStart;
    if (t < start) continue;
    const color = curve.color ? PALETTE[curve.color] : PALETTE.blue;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    if (curve.kind === 'polyline' && curve.points?.length) {
      curve.points.forEach(([x, y], idx) => {
        if (idx === 0) ctx.moveTo(mapX(x), mapY(y));
        else ctx.lineTo(mapX(x), mapY(y));
      });
    } else {
      const [d0, d1] = curve.domain ?? [xMin, xMax];
      const steps = 60;
      for (let i = 0; i <= steps; i += 1) {
        const x = d0 + ((d1 - d0) * i) / steps;
        const y = curve.kind === 'quadratic'
          ? (curve.a ?? 0) * x * x + (curve.b ?? 0) * x + (curve.c ?? 0)
          : (curve.a ?? 0) * x + (curve.b ?? 0);
        if (i === 0) ctx.moveTo(mapX(x), mapY(y));
        else ctx.lineTo(mapX(x), mapY(y));
      }
    }
    ctx.stroke();
    if (curve.label) {
      const lx = curve.kind === 'polyline' && curve.points?.length ? curve.points[curve.points.length - 1]![0] : (curve.domain?.[1] ?? xMax);
      const ly = curve.kind === 'polyline' && curve.points?.length
        ? curve.points[curve.points.length - 1]![1]
        : (curve.kind === 'quadratic'
          ? (curve.a ?? 0) * lx * lx + (curve.b ?? 0) * lx + (curve.c ?? 0)
          : (curve.a ?? 0) * lx + (curve.b ?? 0));
      ctx.font = 'bold 12px sans-serif';
      ctx.fillStyle = color;
      ctx.fillText(curve.label, Math.min(w - 40, mapX(lx) + 4), Math.max(16, mapY(ly) - 6));
    }
  }

  for (const seg of spec.segments) {
    const start = seg.at ? atTime(tl, seg.at) : sceneStart;
    if (t < start) continue;
    const color = seg.color ? PALETTE[seg.color] : PALETTE.ink;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    if (seg.style === 'dashed') ctx.setLineDash([5, 4]);
    const x1 = mapX(seg.from[0]);
    const y1 = mapY(seg.from[1]);
    const x2 = mapX(seg.to[0]);
    const y2 = mapY(seg.to[1]);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.restore();
    if (seg.label) {
      ctx.font = 'bold 12px sans-serif';
      ctx.fillStyle = color;
      ctx.fillText(seg.label, (x1 + x2) / 2 + 4, (y1 + y2) / 2 - 4);
    }
  }

  for (const pt of spec.points) {
    const start = pt.at ? atTime(tl, pt.at) : sceneStart;
    if (t < start) continue;
    const color = pt.color ? PALETTE[pt.color] : PALETTE.orange;
    const px = mapX(pt.x);
    const py = mapY(pt.y);
    ctx.beginPath();
    ctx.fillStyle = color;
    ctx.arc(px, py, 4, 0, Math.PI * 2);
    ctx.fill();
    if (pt.label) {
      ctx.font = 'bold 12px sans-serif';
      ctx.fillStyle = color;
      ctx.fillText(pt.label, px + 6, py - 6);
    }
  }

  for (const lb of spec.labels) {
    const start = lb.at ? atTime(tl, lb.at) : sceneStart;
    if (t < start) continue;
    ctx.font = 'bold 12px sans-serif';
    ctx.fillStyle = lb.color ? PALETTE[lb.color] : PALETTE.ink;
    ctx.fillText(lb.text, mapX(lb.x), mapY(lb.y));
  }
}

type PlayerState = {
  _prepGen?: number;
  _tickTimer?: ReturnType<typeof setInterval>;
  _gapTimer?: ReturnType<typeof setTimeout>;
  _audioCtx?: WechatMiniprogram.InnerAudioContext;
  _audioMap?: Map<string, string>;
  _durations?: number[];
  _tl?: Timeline;
  _t?: number;
  _activeLineIdx?: number;
  _anchorMs?: number;
  _anchorT?: number;
  _diagramCtx?: Ctx2D;
  _diagramW?: number;
  _diagramH?: number;
  _diagramGen?: number;
  _diagramPending?: boolean;
};

function cleanupPlayer(inst: PlayerState): void {
  inst._prepGen = (inst._prepGen ?? 0) + 1;
  inst._diagramGen = (inst._diagramGen ?? 0) + 1;
  inst._diagramPending = false;
  inst._diagramCtx = undefined;
  inst._diagramW = undefined;
  inst._diagramH = undefined;
  if (inst._tickTimer) {
    clearInterval(inst._tickTimer);
    inst._tickTimer = undefined;
  }
  if (inst._gapTimer) {
    clearTimeout(inst._gapTimer);
    inst._gapTimer = undefined;
  }
  if (inst._audioCtx) {
    try { inst._audioCtx.stop(); } catch { /* ignore */ }
    try { inst._audioCtx.destroy(); } catch { /* ignore */ }
    try { wx.setInnerAudioOption?.({ obeyMuteSwitch: true, fail: () => {} }); } catch { /* ignore */ }
    inst._audioCtx = undefined;
  }
}

Component({
  properties: {
    visible: {
      type: Boolean,
      value: false,
      observer(val: boolean) {
        const st = this.data.state as ReadyExplainer | undefined;
        if (val && st?.state === 'ready') {
          void this.prepare?.();
        } else if (!val) {
          cleanupPlayer(this as unknown as PlayerState);
        }
      },
    },
    state: {
      type: Object,
      value: {} as Record<string, unknown>,
    },
  },
  data: {
    phase: 'loading' as 'loading' | 'ready' | 'error',
    playing: false,
    ended: false,
    progressPct: 0,
    currentMs: 0,
    totalMs: 1000,
    timeLabel: '00:00 / 00:00',
    frame: {} as ExplainerFrame,
  },
  lifetimes: {
    detached() {
      cleanupPlayer(this as unknown as PlayerState);
    },
  },
  methods: {
    onReload() {
      void this.prepare?.();
    },

    async prepare() {
      const self = this as unknown as PlayerState;
      cleanupPlayer(self);
      const prepGen = self._prepGen ?? 0;
      const st = this.data.state as ReadyExplainer | undefined;
      if (!st || st.state !== 'ready' || !this.data.visible) return;
      this.setData({ phase: 'loading', playing: false, ended: false });
      try {
        const audioMap = new Map<string, string>();
        await Promise.all(st.audio.map(async clip => {
          const localPath = await fetchProtectedMedia(clip.url);
          audioMap.set(clip.lineId, localPath);
        }));
        if (self._prepGen !== prepGen || !this.data.visible) return;
        const durations = estimateLineDurations(st.script);
        const tl = buildTimeline(st.script, durations);
        self._audioMap = audioMap;
        self._durations = durations;
        self._tl = tl;
        self._t = 0;
        self._activeLineIdx = -1;
        self._diagramCtx = undefined;
        try { wx.setInnerAudioOption?.({ obeyMuteSwitch: false, fail: () => {} }); } catch { /* ignore */ }
        const ctx = wx.createInnerAudioContext();
        self._audioCtx = ctx;
        ctx.onEnded(() => {
          if (self._prepGen !== prepGen) return;
          const idx = self._activeLineIdx ?? -1;
          this.advanceAfterLine?.(idx);
        });
        ctx.onCanplay(() => {
          if (self._prepGen !== prepGen) return;
          const idx = self._activeLineIdx ?? -1;
          if (idx >= 0 && ctx.duration > 0.1 && self._durations) {
            const diff = Math.abs(self._durations[idx]! - ctx.duration);
            if (diff > 0.15) {
              self._durations[idx] = ctx.duration;
              self._tl = buildTimeline(st.script, self._durations);
            }
          }
        });
        this.setData({ phase: 'ready' }, () => {
          if (self._prepGen !== prepGen || !this.data.visible) return;
          this.paintAt?.(0);
          this.startPlayFrom?.(0);
        });
      } catch {
        if (self._prepGen !== prepGen || !this.data.visible) return;
        this.setData({ phase: 'error' });
      }
    },

    paintAt(t: number) {
      const st = this.data.state as ReadyExplainer | undefined;
      const self = this as unknown as PlayerState;
      if (!st || st.state !== 'ready' || !self._tl) return;
      const tl = self._tl;
      const clamped = Math.max(0, Math.min(tl.total, t));
      self._t = clamped;
      const frame = evaluateExplainerFrame(st.script, tl, clamped);
      const isDiagram = frame.scene?.type === 'diagram' && Boolean(frame.scene.diagram);
      if (!isDiagram && (self._diagramCtx || self._diagramPending)) {
        self._diagramGen = (self._diagramGen ?? 0) + 1;
        self._diagramPending = false;
        self._diagramCtx = undefined;
        self._diagramW = undefined;
        self._diagramH = undefined;
      }
      this.setData(
        {
          frame,
          progressPct: Math.round(frame.progressRatio * 100),
          currentMs: Math.round(clamped * 1000),
          totalMs: Math.max(1000, Math.round(tl.total * 1000)),
          timeLabel: `${mmss(clamped)} / ${mmss(tl.total)}`,
        },
        () => {
          if (frame.scene?.type === 'diagram' && frame.scene.diagram) {
            this.renderDiagram?.(frame.scene.diagram.spec, tl, frame.scene.diagram.sceneStart, self._t ?? clamped);
          }
        },
      );
    },

    renderDiagram(spec: DiagramSpec, tl: Timeline, sceneStart: number, t: number) {
      const self = this as unknown as PlayerState;
      if (self._diagramCtx && self._diagramW && self._diagramH) {
        drawDiagramCanvas(self._diagramCtx, self._diagramW, self._diagramH, spec, tl, sceneStart, t);
        return;
      }
      if (self._diagramPending) return;
      const dGen = (self._diagramGen ?? 0) + 1;
      self._diagramGen = dGen;
      self._diagramPending = true;
      this.createSelectorQuery()
        .select('#xp-diagram-canvas')
        .fields({ node: true, size: true })
        .exec(res => {
          if (self._diagramGen !== dGen) return;
          self._diagramPending = false;
          if (!this.data.visible) return;
          const entry = res?.[0] as { node?: WechatMiniprogram.Canvas; width?: number; height?: number } | undefined;
          if (!entry?.node || !entry.width || !entry.height) return;
          const dpr = wx.getWindowInfo().pixelRatio || 2;
          entry.node.width = Math.round(entry.width * dpr);
          entry.node.height = Math.round(entry.height * dpr);
          const ctx = entry.node.getContext('2d') as unknown as Ctx2D;
          ctx.scale(dpr, dpr);
          self._diagramCtx = ctx;
          self._diagramW = entry.width;
          self._diagramH = entry.height;
          drawDiagramCanvas(ctx, entry.width, entry.height, spec, tl, sceneStart, self._t ?? t);
        });
    },

    startPlayFrom(startT: number) {
      const self = this as unknown as PlayerState;
      const tl = self._tl;
      if (!tl) return;
      if (self._tickTimer) clearInterval(self._tickTimer);
      if (self._gapTimer) clearTimeout(self._gapTimer);

      const t = startT >= tl.total - 0.05 ? 0 : startT;
      self._t = t;
      self._anchorMs = Date.now();
      self._anchorT = t;
      this.setData({ playing: true, ended: false });
      this.scheduleAudioAt?.(t);

      self._tickTimer = setInterval(() => {
        if (!this.data.playing || !self._tl) return;
        const elapsed = (Date.now() - (self._anchorMs ?? Date.now())) / 1000;
        const nowT = (self._anchorT ?? 0) + elapsed;
        if (nowT >= self._tl.total) {
          this.finishPlayback?.();
          return;
        }
        this.paintAt?.(nowT);
      }, 60);
    },

    scheduleAudioAt(t: number) {
      const self = this as unknown as PlayerState;
      const tl = self._tl;
      const ctx = self._audioCtx;
      if (!tl || !ctx) return;

      const idx = tl.lines.findIndex(line => line.end > t);
      if (idx < 0) {
        self._activeLineIdx = -1;
        return;
      }
      const line = tl.lines[idx]!;
      const delayMs = Math.max(0, Math.round((line.start - t) * 1000));
      const offset = Math.max(0, t - line.start);
      const localPath = self._audioMap?.get(line.id);
      if (!localPath) return;

      const playLine = () => {
        if (!this.data.playing) return;
        self._activeLineIdx = idx;
        ctx.src = localPath;
        ctx.startTime = offset > 0.05 ? offset : 0;
        ctx.play();
      };

      if (delayMs > 15) {
        self._gapTimer = setTimeout(playLine, delayMs);
      } else {
        playLine();
      }
    },

    advanceAfterLine(finishedIdx: number) {
      const self = this as unknown as PlayerState;
      const tl = self._tl;
      if (!tl || !this.data.playing) return;
      const next = tl.lines[finishedIdx + 1];
      if (!next) return;
      const gapBase = tl.lines[finishedIdx]?.end ?? (self._t ?? 0);
      self._anchorMs = Date.now();
      self._anchorT = gapBase;
      this.scheduleAudioAt?.(gapBase);
    },

    finishPlayback() {
      const self = this as unknown as PlayerState;
      if (self._tickTimer) { clearInterval(self._tickTimer); self._tickTimer = undefined; }
      if (self._gapTimer) { clearTimeout(self._gapTimer); self._gapTimer = undefined; }
      try { self._audioCtx?.stop(); } catch { /* ignore */ }
      if (self._tl) this.paintAt?.(self._tl.total);
      this.setData({ playing: false, ended: true });
    },

    onTogglePlay() {
      const self = this as unknown as PlayerState;
      if (this.data.playing) {
        if (self._tickTimer) { clearInterval(self._tickTimer); self._tickTimer = undefined; }
        if (self._gapTimer) { clearTimeout(self._gapTimer); self._gapTimer = undefined; }
        try { self._audioCtx?.stop(); } catch { /* ignore */ }
        this.setData({ playing: false });
      } else {
        this.startPlayFrom?.(this.data.ended ? 0 : (self._t ?? 0));
      }
    },

    onSeek(e: WechatMiniprogram.SliderChange) {
      const targetSec = Number(e.detail.value || 0) / 1000;
      const self = this as unknown as PlayerState;
      if (self._tickTimer) { clearInterval(self._tickTimer); self._tickTimer = undefined; }
      if (self._gapTimer) { clearTimeout(self._gapTimer); self._gapTimer = undefined; }
      try { self._audioCtx?.stop(); } catch { /* ignore */ }
      this.paintAt?.(targetSec);
      if (this.data.playing) {
        this.startPlayFrom?.(targetSec);
      }
    },

    onClose() {
      cleanupPlayer(this as unknown as PlayerState);
      this.triggerEvent('close');
    },
  },
});
