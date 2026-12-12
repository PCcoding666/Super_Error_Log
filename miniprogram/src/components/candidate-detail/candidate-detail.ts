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
      observer() {
        this.syncMedia?.();
      },
    },
    title: { type: String, value: '' },
    loading: { type: Boolean, value: false },
    error: { type: String, value: '' },
    detail: {
      type: Object,
      value: {} as Record<string, unknown>,
      observer() {
        this.syncMedia?.();
      },
    },
    fallbackCrop: {
      type: String,
      value: '',
      observer() {
        this.syncMedia?.();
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
    syncMedia() {
      const self = this as unknown as CandidateMediaState;
      const seq = bumpMediaSeq(self);
      if (!this.data.visible) {
        this.setData({ cropPath: '', figurePaths: [], sourcePath: '' });
        return;
      }
      const val = this.data.detail as unknown as IntakeCandidateDetail | null;
      const hasDetail = Boolean(val && val.id);
      const fallbackCrop = (this.data as unknown as { fallbackCrop: string }).fallbackCrop;
      const cropUrl = (hasDetail ? val!.crop : '') || fallbackCrop;
      this.setData({ cropPath: '', figurePaths: [], sourcePath: '' });
      if (cropUrl) {
        void fetchProtectedMedia(cropUrl)
          .then(p => {
            if (self._mediaSeq !== seq || !this.data.visible) return;
            this.setData({ cropPath: p });
          })
          .catch(() => undefined);
      }
      if (hasDetail && val!.figures?.length) {
        void Promise.all(val!.figures.map(f => fetchProtectedMedia(f.crop).catch(() => '')))
          .then(paths => {
            if (self._mediaSeq !== seq || !this.data.visible) return;
            this.setData({ figurePaths: paths.filter(Boolean) });
          })
          .catch(() => undefined);
      }
      if (hasDetail && val!.source) {
        void fetchProtectedMedia(val!.source)
          .then(p => {
            if (self._mediaSeq !== seq || !this.data.visible) return;
            this.setData({ sourcePath: p });
          })
          .catch(() => undefined);
      }
    },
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
