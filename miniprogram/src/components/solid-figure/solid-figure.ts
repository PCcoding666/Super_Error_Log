import { api } from '../../lib/api';
import { API_ORIGIN } from '../../lib/config';
import { fetchProtectedMedia } from '../../lib/mediaCache';
import { computeSolidProjection, SOLID_DEFAULT_PITCH, SOLID_DEFAULT_YAW } from '../../lib/solidProjection';
import type { SolidFigureData } from '../../lib/types';

type Ctx2D = {
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
  fill(): void;
  stroke(): void;
  arc(x: number, y: number, r: number, s: number, e: number): void;
  fillText(t: string, x: number, y: number): void;
  scale(sx: number, sy: number): void;
  setLineDash(segments: number[]): void;
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  lineCap: string;
  font: string;
  textAlign: string;
};

type SolidInstance = {
  _solid?: SolidFigureData;
  _yaw?: number;
  _pitch?: number;
  _ctx?: Ctx2D;
  _w?: number;
  _h?: number;
  _drag?: [number, number];
};

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

function renderSolid(inst: SolidInstance): void {
  if (!inst._solid || !inst._ctx || !inst._w || !inst._h) return;
  const ctx = inst._ctx;
  const w = inst._w;
  const h = inst._h;
  const proj = computeSolidProjection(
    inst._solid,
    inst._yaw ?? SOLID_DEFAULT_YAW,
    inst._pitch ?? SOLID_DEFAULT_PITCH,
    w,
    h,
  );

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);

  for (const face of proj.faces) {
    if (face.points.length < 3) continue;
    ctx.beginPath();
    ctx.moveTo(face.points[0]!.x, face.points[0]!.y);
    for (let i = 1; i < face.points.length; i += 1) {
      ctx.lineTo(face.points[i]!.x, face.points[i]!.y);
    }
    ctx.closePath();
    ctx.fillStyle = hexToRgba(face.color, 0.12);
    ctx.fill();
  }

  for (const edge of proj.edges) {
    ctx.beginPath();
    ctx.setLineDash(edge.far ? [5, 4] : []);
    ctx.strokeStyle = edge.far ? '#9e9e9e' : '#37474f';
    ctx.lineWidth = edge.far ? 1.2 : 1.8;
    ctx.moveTo(edge.x1, edge.y1);
    ctx.lineTo(edge.x2, edge.y2);
    ctx.stroke();
  }
  ctx.setLineDash([]);

  for (const hl of proj.highlights) {
    ctx.beginPath();
    ctx.lineCap = 'round';
    ctx.strokeStyle = hl.color;
    ctx.lineWidth = 3;
    ctx.moveTo(hl.x1, hl.y1);
    ctx.lineTo(hl.x2, hl.y2);
    ctx.stroke();
    if (hl.label) {
      ctx.font = '13px sans-serif';
      ctx.fillStyle = hl.color;
      ctx.textAlign = 'left';
      ctx.fillText(hl.label, hl.mx, hl.my);
    }
  }

  for (const v of proj.vertices) {
    ctx.beginPath();
    ctx.fillStyle = '#263238';
    ctx.arc(v.x, v.y, 2.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = '14px sans-serif';
    ctx.textAlign = v.align;
    ctx.fillText(v.label, v.x + (v.align === 'left' ? 6 : -6), v.y - 6);
  }
}

Component({
  properties: {
    itemId: {
      type: String,
      value: '',
      observer(id: string) {
        if (id) void this.loadFigure?.(id);
      },
    },
  },
  data: {
    loading: false,
    kind: '' as '' | 'solid' | 'svg_png' | 'html_fallback',
    caption: '',
    pngPath: '',
    webUrl: '',
  },
  lifetimes: {
    detached() {
      const self = this as unknown as { _loadSeq?: number; _ctx?: unknown };
      self._loadSeq = (self._loadSeq ?? 0) + 1;
      self._ctx = undefined;
    },
  },
  methods: {
    async loadFigure(itemId: string) {
      const self = this as unknown as SolidInstance & { _loadSeq?: number };
      const seq = (self._loadSeq ?? 0) + 1;
      self._loadSeq = seq;
      self._ctx = undefined;
      this.setData({ loading: true, kind: '', pngPath: '', caption: '' });
      try {
        const res = await api.figureData(itemId);
        if (self._loadSeq !== seq) return;
        if (res.kind === 'solid') {
          self._solid = res;
          self._yaw = SOLID_DEFAULT_YAW;
          self._pitch = SOLID_DEFAULT_PITCH;
          this.setData({ loading: false, kind: 'solid', caption: res.caption ?? '' }, () => {
            if (self._loadSeq !== seq) return;
            this.createSelectorQuery()
              .select('#solid-canvas')
              .fields({ node: true, size: true })
              .exec(qRes => {
                if (self._loadSeq !== seq) return;
                const entry = qRes?.[0] as { node?: WechatMiniprogram.Canvas; width?: number; height?: number } | undefined;
                if (!entry?.node || !entry.width || !entry.height) return;
                const dpr = wx.getWindowInfo().pixelRatio || 2;
                entry.node.width = Math.round(entry.width * dpr);
                entry.node.height = Math.round(entry.height * dpr);
                const ctx = entry.node.getContext('2d') as unknown as Ctx2D;
                ctx.scale(dpr, dpr);
                self._ctx = ctx;
                self._w = entry.width;
                self._h = entry.height;
                renderSolid(self);
              });
          });
          return;
        }
        const webUrl = `${API_ORIGIN}${res.webPath}`;
        if (res.svgPngUrl) {
          this.setData({ loading: false, kind: 'svg_png', webUrl });
          try {
            const localPath = await fetchProtectedMedia(res.svgPngUrl);
            if (self._loadSeq !== seq) return;
            this.setData({ pngPath: localPath });
          } catch {
            if (self._loadSeq !== seq) return;
            this.setData({ kind: 'html_fallback' });
          }
          return;
        }
        this.setData({ loading: false, kind: 'html_fallback', webUrl });
      } catch {
        if (self._loadSeq !== seq) return;
        this.setData({ loading: false, kind: '' });
      }
    },

    onTouchStart(e: WechatMiniprogram.TouchEvent) {
      const t = e.touches[0];
      if (!t) return;
      (this as unknown as SolidInstance)._drag = [t.clientX, t.clientY];
    },

    onTouchMove(e: WechatMiniprogram.TouchEvent) {
      const t = e.touches[0];
      const self = this as unknown as SolidInstance;
      if (!t || !self._drag) return;
      const dx = t.clientX - self._drag[0];
      const dy = t.clientY - self._drag[1];
      self._yaw = (self._yaw ?? SOLID_DEFAULT_YAW) + dx * 0.012;
      self._pitch = Math.max(-1.45, Math.min(1.45, (self._pitch ?? SOLID_DEFAULT_PITCH) + dy * 0.012));
      self._drag = [t.clientX, t.clientY];
      renderSolid(self);
    },

    onTouchEnd() {
      (this as unknown as SolidInstance)._drag = undefined;
    },

    onResetAngle() {
      const self = this as unknown as SolidInstance;
      self._yaw = SOLID_DEFAULT_YAW;
      self._pitch = SOLID_DEFAULT_PITCH;
      renderSolid(self);
    },

    onPreviewPng() {
      if (!this.data.pngPath) return;
      wx.previewImage({ urls: [this.data.pngPath], current: this.data.pngPath });
    },

    onCopyWebLink() {
      if (!this.data.webUrl) return;
      wx.setClipboardData({
        data: this.data.webUrl,
        success: () => wx.showToast({ title: '链接已复制', icon: 'success' }),
      });
    },
  },
});
