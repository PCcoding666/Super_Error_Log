import { captureSession, MAX_SET_PAGES, uploader, type CaptureMode, type PageKind, type StagedPage } from '../../lib/uploader';

Component({
  properties: {
    showFab: { type: Boolean, value: true },
    inlineButton: { type: Boolean, value: false },
    onIntakePage: { type: Boolean, value: false },
  },
  data: {
    pages: [] as StagedPage[],
    maxSetPages: MAX_SET_PAGES,
  },
  lifetimes: {
    attached() {
      const sync = () => {
        this.setData({ pages: captureSession.pages });
      };
      sync();
      (this as unknown as { _unsub?: () => void })._unsub = captureSession.subscribe(sync);
    },
    detached() {
      (this as unknown as { _unsub?: () => void })._unsub?.();
    },
  },
  methods: {
    onOpenQuickPick() {
      wx.showActionSheet({
        itemList: ['拍照（单页）', '从相册选图（单页）', '多页组合录入（试卷 + 答题卡）'],
        success: res => {
          if (res.tapIndex === 0) void this.pick('camera', 'single');
          else if (res.tapIndex === 1) void this.pick('album', 'single');
          else if (res.tapIndex === 2) void this.pick('album', 'multi');
        },
      });
    },

    onTapSource(event: WechatMiniprogram.TouchEvent) {
      const source = event.currentTarget.dataset.source === 'camera' ? 'camera' : 'album';
      if (captureSession.pages.length > 0) {
        void this.pick(source, 'multi');
        return;
      }
      wx.showActionSheet({
        itemList: ['单页录入', `多页组合录入（最多 ${this.data.maxSetPages} 页）`],
        success: res => {
          const mode: CaptureMode = res.tapIndex === 1 ? 'multi' : 'single';
          void this.pick(source, mode);
        },
      });
    },

    onAppendFromAlbum() {
      void this.pick('album', 'multi');
    },

    async pick(source: 'camera' | 'album', mode: CaptureMode) {
      // 老版本微信相册单次最多 9 张：多页按剩余名额取小，超出用「继续加页」分批补足
      const remaining = mode === 'multi' ? Math.min(9, Math.max(1, MAX_SET_PAGES - captureSession.pages.length)) : 9;
      if (mode === 'multi' && captureSession.pages.length >= MAX_SET_PAGES) {
        wx.showToast({ title: `最多放 ${MAX_SET_PAGES} 页`, icon: 'none' });
        return;
      }
      wx.chooseMedia({
        count: source === 'camera' ? 1 : remaining,
        mediaType: ['image'],
        sourceType: [source],
        sizeType: ['compressed', 'original'],
        success: res => {
          const files = (res.tempFiles ?? []).map(f => f.tempFilePath).filter(Boolean);
          if (!files.length) return;
          captureSession.setMode(mode);
          if (mode === 'multi') {
            const rejected = captureSession.add(files.map(filePath => ({ filePath })));
            if (rejected > 0) {
              wx.showToast({ title: `最多 ${MAX_SET_PAGES} 页，多出的已忽略`, icon: 'none' });
            }
            return;
          }
          uploader.add(files);
          if (!this.properties.onIntakePage) {
            wx.navigateTo({ url: '/pages/intake/intake' });
          } else {
            this.triggerEvent('uploaded');
          }
        },
      });
    },

    onRemovePage(event: WechatMiniprogram.TouchEvent) {
      const id = String(event.currentTarget.dataset.id || '');
      if (id) captureSession.remove(id);
    },

    onToggleKind(event: WechatMiniprogram.TouchEvent) {
      const id = String(event.currentTarget.dataset.id || '');
      const kind = event.currentTarget.dataset.kind as PageKind;
      const current = captureSession.pages.find(p => p.id === id);
      if (!current) return;
      captureSession.setKind(id, current.kind === kind ? null : kind);
    },

    onDiscardTray() {
      captureSession.discard();
    },

    onSubmitTray() {
      const pages = captureSession.take();
      if (!pages.length) return;
      uploader.addSet(pages);
      if (!this.properties.onIntakePage) {
        wx.navigateTo({ url: '/pages/intake/intake' });
      } else {
        this.triggerEvent('uploaded');
      }
    },
  },
});
