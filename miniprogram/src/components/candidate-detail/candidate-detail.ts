import { fetchProtectedMedia } from '../../lib/mediaCache';
import type { IntakeCandidateDetail } from '../../lib/types';

type CandidateMediaState = {
  _mediaSeq?: number;
};

function bumpMediaSeq(inst: CandidateMediaState): number {
  const next = (inst._mediaSeq ?? 0) + 1;
  inst._mediaSeq = next;
  return next;
}

Component({
  properties: {
    visible: {
      type: Boolean,
      value: false,
      observer(val: boolean) {
        if (!val) {
          bumpMediaSeq(this as unknown as CandidateMediaState);
          this.setData({ cropPath: '', figurePaths: [], sourcePath: '' });
        }
      },
    },
    title: { type: String, value: '' },
    loading: { type: Boolean, value: false },
    error: { type: String, value: '' },
    detail: {
      type: Object,
      value: {} as Record<string, unknown>,
      observer(rawVal: Record<string, unknown>) {
        const self = this as unknown as CandidateMediaState;
        const seq = bumpMediaSeq(self);
        const val = rawVal as unknown as IntakeCandidateDetail | null;
        if (!val || !val.id) {
          const fallbackCrop = (this.data as unknown as { fallbackCrop: string }).fallbackCrop;
          this.setData({ cropPath: '', figurePaths: [], sourcePath: '' });
          if (fallbackCrop && this.data.visible) {
            void fetchProtectedMedia(fallbackCrop)
              .then(p => {
                if (self._mediaSeq !== seq || !this.data.visible) return;
                this.setData({ cropPath: p });
              })
              .catch(() => undefined);
          }
          return;
        }
        this.setData({ cropPath: '', figurePaths: [], sourcePath: '' });
        const fallbackCrop = (this.data as unknown as { fallbackCrop: string }).fallbackCrop;
        const cropUrl = val.crop || fallbackCrop;
        if (cropUrl) {
          void fetchProtectedMedia(cropUrl)
            .then(p => {
              if (self._mediaSeq !== seq || !this.data.visible) return;
              this.setData({ cropPath: p });
            })
            .catch(() => undefined);
        }
        if (val.figures?.length) {
          void Promise.all(val.figures.map(f => fetchProtectedMedia(f.crop).catch(() => '')))
            .then(paths => {
              if (self._mediaSeq !== seq || !this.data.visible) return;
              this.setData({ figurePaths: paths.filter(Boolean) });
            })
            .catch(() => undefined);
        }
        if (val.source) {
          void fetchProtectedMedia(val.source)
            .then(p => {
              if (self._mediaSeq !== seq || !this.data.visible) return;
              this.setData({ sourcePath: p });
            })
            .catch(() => undefined);
        }
      },
    },
    fallbackCrop: {
      type: String,
      value: '',
      observer(val: string) {
        const detail = this.data.detail as unknown as IntakeCandidateDetail | null;
        if (detail && detail.id) return;
        const self = this as unknown as CandidateMediaState;
        const seq = bumpMediaSeq(self);
        this.setData({ cropPath: '' });
        if (val && this.data.visible) {
          void fetchProtectedMedia(val)
            .then(p => {
              if (self._mediaSeq !== seq || !this.data.visible) return;
              this.setData({ cropPath: p });
            })
            .catch(() => undefined);
        }
      },
    },
    addable: { type: Boolean, value: false },
    selected: { type: Boolean, value: false },
  },
  lifetimes: {
    detached() {
      bumpMediaSeq(this as unknown as CandidateMediaState);
    },
  },
  data: {
    cropPath: '',
    figurePaths: [] as string[],
    sourcePath: '',
  },
  methods: {
    onClose() {
      this.triggerEvent('close');
    },
    onTogglePick() {
      this.triggerEvent('toggle');
    },
    onPreviewCrop() {
      if (this.data.cropPath) wx.previewImage({ urls: [this.data.cropPath], current: this.data.cropPath });
    },
    onPreviewSrc(e: WechatMiniprogram.TouchEvent) {
      const src = String(e.currentTarget.dataset.src || '');
      if (src) wx.previewImage({ urls: [src], current: src });
    },
    onPreviewSource() {
      if (this.data.sourcePath) wx.previewImage({ urls: [this.data.sourcePath], current: this.data.sourcePath });
    },
  },
});
