import { fetchProtectedMedia } from '../../lib/mediaCache';
import type { IntakeCandidateDetail } from '../../lib/types';

Component({
  properties: {
    visible: { type: Boolean, value: false },
    title: { type: String, value: '' },
    loading: { type: Boolean, value: false },
    error: { type: String, value: '' },
    detail: {
      type: Object,
      value: {} as Record<string, unknown>,
      observer(rawVal: Record<string, unknown>) {
        const val = rawVal as unknown as IntakeCandidateDetail | null;
        if (!val || !val.id) {
          this.setData({ cropPath: '', figurePaths: [], sourcePath: '' });
          return;
        }
        const fallbackCrop = (this.data as unknown as { fallbackCrop: string }).fallbackCrop;
        const cropUrl = val.crop || fallbackCrop;
        if (cropUrl) {
          fetchProtectedMedia(cropUrl).then(p => this.setData({ cropPath: p })).catch(() => undefined);
        }
        if (val.figures?.length) {
          Promise.all(val.figures.map(f => fetchProtectedMedia(f.crop).catch(() => '')))
            .then(paths => this.setData({ figurePaths: paths.filter(Boolean) }))
            .catch(() => undefined);
        }
        if (val.source) {
          fetchProtectedMedia(val.source).then(p => this.setData({ sourcePath: p })).catch(() => undefined);
        }
      },
    },
    fallbackCrop: {
      type: String,
      value: '',
      observer(val: string) {
        if (val && !this.data.cropPath) {
          void fetchProtectedMedia(val).then(p => this.setData({ cropPath: p })).catch(() => undefined);
        }
      },
    },
    addable: { type: Boolean, value: false },
    selected: { type: Boolean, value: false },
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
