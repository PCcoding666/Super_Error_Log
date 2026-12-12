import { api, RequestError } from '../../lib/api';
import { getDevMode, hasSession } from '../../lib/auth';
import { fetchProtectedMedia, resolveMediaMap } from '../../lib/mediaCache';
import type { ItemDetailResponse, ItemExplainer, ItemInsight, ItemTrace } from '../../lib/types';
import { prepareUploadImage, readFileAsArrayBuffer } from '../../lib/uploader';
import { startVoiceRecording, type VoiceRecordingHandle } from '../../lib/voice';

const POLL_MS = 4000;
const MAX_POLLS = 150;
const PENDING_INSIGHT = new Set<ItemInsight['state']>(['none', 'queued', 'generating']);
const WORK_HINT = '只能把认错的字改回纸上实际写的，不能改成正确答案。';
const TEXT_HINT = '对照照片，把认错的地方改过来。改完 AI 会按新的内容重新解。';

type ReadyExplainer = Extract<ItemExplainer, { state: 'ready' }>;

Page({
  data: {
    itemId: '',
    loading: true,
    stageRequired: false,
    errorMsg: '',
    errorRid: '',
    data: null as ItemDetailResponse | null,
    subtitle: '',
    hasOriginPhoto: false,
    mediaMap: {} as Record<string, string>,
    insight: null as ItemInsight | null,
    answerNote: '稍后就好',
    explainer: null as ItemExplainer | null,
    readyExplainer: null as ReadyExplainer | null,
    playerOpen: false,
    remark: '',
    remarkStatusText: '',
    recording: false,
    transcribing: false,
    uploadingAnswer: false,
    traceKind: '' as '' | 'work' | 'marking',
    traceEntries: [] as ItemTrace[],
    solutionOpen: false,
    catOpen: false,
    catValues: { grade: '', subject: '', chapter: '' },
    catChapters: [] as string[],
    catStageIdx: 0,
    catSubjectIdx: 0,
    catChapterIdx: 0,
    editOpen: false,
    editTitle: '',
    editValue: '',
    editHint: '',
    editMaxLen: 4000,
    editSaving: false,
    editError: '',
    devMode: false,
  },

  onLoad(options: Record<string, string | undefined>) {
    if (!hasSession()) {
      wx.reLaunch({ url: '/pages/login/login' });
      return;
    }
    const id = decodeURIComponent(options.id || '');
    this.setData({ itemId: id, devMode: getDevMode() });
    void this.loadItem();
  },

  onShow() {
    this.setData({ devMode: getDevMode() });
    const self = this as unknown as {
      _wasHidden?: boolean;
      _insightPolls?: number;
      _explainerPolls?: number;
    };
    if (!self._wasHidden) return;
    self._wasHidden = false;
    if (!this.data.itemId) return;
    const insightPending = !this.data.data
      || (this.data.insight ? PENDING_INSIGHT.has(this.data.insight.state) : true)
      || Boolean(this.data.data?.answerPhotos.some(p => p.status === 'reading'));
    const explainerPending = Boolean(
      this.data.explainer && (this.data.explainer.state === 'queued' || this.data.explainer.state === 'generating'),
    );
    if (insightPending) {
      self._insightPolls = 0;
      void this.loadItem();
    } else if (explainerPending) {
      self._explainerPolls = 0;
      void this.loadExplainer();
    }
  },

  onHide() {
    const self = this as unknown as { _wasHidden?: boolean };
    self._wasHidden = true;
    this.stopTimers();
    this.flushRemark();
  },

  onUnload() {
    this.stopTimers();
    this.flushRemark();
    const self = this as unknown as { _voiceHandle?: VoiceRecordingHandle };
    self._voiceHandle?.cancel();
  },

  onPullDownRefresh() {
    void this.loadItem().finally(() => wx.stopPullDownRefresh());
  },

  stopTimers() {
    const self = this as unknown as {
      _loadSeq?: number;
      _explainerSeq?: number;
      _insightTimer?: ReturnType<typeof setTimeout>;
      _explainerTimer?: ReturnType<typeof setTimeout>;
      _remarkTimer?: ReturnType<typeof setTimeout>;
    };
    self._loadSeq = (self._loadSeq ?? 0) + 1;
    self._explainerSeq = (self._explainerSeq ?? 0) + 1;
    if (self._insightTimer) { clearTimeout(self._insightTimer); self._insightTimer = undefined; }
    if (self._explainerTimer) { clearTimeout(self._explainerTimer); self._explainerTimer = undefined; }
    if (self._remarkTimer) { clearTimeout(self._remarkTimer); self._remarkTimer = undefined; }
  },

  async loadItem() {
    const id = this.data.itemId;
    if (!id) return;
    const self = this as unknown as {
      _loadSeq?: number;
      _remarkInited?: boolean;
      _savedRemark?: string;
      _latestRemark?: string;
      _requestedInsight?: boolean;
    };
    const seq = (self._loadSeq ?? 0) + 1;
    self._loadSeq = seq;
    if (!this.data.data) this.setData({ loading: true });
    try {
      const res = await api.item(id);
      if (self._loadSeq !== seq) return;
      const subtitle = [res.item.shortId, res.item.grade, res.item.subject].filter(Boolean).join(' · ');
      const hasOriginPhoto = res.images.some(img => img.title === '原图');
      if (!self._remarkInited) {
        self._remarkInited = true;
        self._savedRemark = res.remark.text;
        self._latestRemark = res.remark.text;
        this.setData({ remark: res.remark.text });
      }
      this.setData({
        loading: false,
        stageRequired: false,
        errorMsg: '',
        errorRid: '',
        data: res,
        subtitle,
        hasOriginPhoto,
      });
      this.applyInsight(res.insight);
      if ((res.insight.state === 'none' || res.insight.state === 'queued') && !self._requestedInsight) {
        self._requestedInsight = true;
        void api.requestInsight(id).then(next => {
          if (self._loadSeq !== seq) return;
          this.applyInsight(next);
        }).catch(() => undefined);
      }
      if (res.answerPhotos.some(p => p.status === 'reading')) {
        this.scheduleInsightPoll(true);
      }
      void this.loadExplainer();

      const urls = [
        ...res.images.map(img => img.url),
        ...res.answerPhotos.map(p => p.imageUrl),
      ];
      void resolveMediaMap(urls).then(resolved => {
        if (self._loadSeq !== seq) return;
        if (Object.keys(resolved).length) {
          this.setData({ mediaMap: { ...this.data.mediaMap, ...resolved } });
        }
      });
    } catch (caught) {
      if (self._loadSeq !== seq) return;
      if (caught instanceof RequestError && caught.code === 'stage_required') {
        this.stopTimers();
        this.setData({ loading: false, stageRequired: true });
        return;
      }
      this.setData({
        loading: false,
        errorMsg: caught instanceof Error ? caught.message : '暂时打不开这道题',
        errorRid: caught instanceof RequestError && caught.requestId ? caught.requestId : '',
      });
    }
  },

  applyInsight(insight: ItemInsight) {
    const answerNote = insight.state === 'ready'
      ? 'AI 解答，仅供参考'
      : (insight.state === 'failed' || insight.state === 'unavailable')
        ? insight.message
        : '稍后就好';
    this.setData({ insight, answerNote });
    if (PENDING_INSIGHT.has(insight.state)) {
      this.scheduleInsightPoll(false);
    }
  },

  scheduleInsightPoll(refreshAll: boolean) {
    const self = this as unknown as {
      _insightTimer?: ReturnType<typeof setTimeout>;
      _insightPolls?: number;
    };
    if (self._insightTimer) clearTimeout(self._insightTimer);
    const count = (self._insightPolls ?? 0) + 1;
    if (count > MAX_POLLS) return;
    self._insightPolls = count;
    self._insightTimer = setTimeout(async () => {
      if (refreshAll) {
        await this.loadItem();
      } else {
        try {
          const next = await api.insight(this.data.itemId);
          this.applyInsight(next);
          if (next.state === 'ready') void this.loadExplainer();
        } catch {
          this.scheduleInsightPoll(false);
        }
      }
    }, POLL_MS);
  },

  async loadExplainer() {
    const self = this as unknown as { _explainerSeq?: number };
    const seq = (self._explainerSeq ?? 0) + 1;
    self._explainerSeq = seq;
    try {
      const ex = await api.explainer(this.data.itemId);
      if (self._explainerSeq !== seq) return;
      this.applyExplainer(ex);
    } catch {
      /* ignore */
    }
  },

  applyExplainer(ex: ItemExplainer) {
    this.setData({
      explainer: ex,
      readyExplainer: ex.state === 'ready' ? ex : null,
    });
    if (ex.state === 'queued' || ex.state === 'generating') {
      const self = this as unknown as {
        _explainerTimer?: ReturnType<typeof setTimeout>;
        _explainerPolls?: number;
      };
      if (self._explainerTimer) clearTimeout(self._explainerTimer);
      const count = (self._explainerPolls ?? 0) + 1;
      if (count > MAX_POLLS) return;
      self._explainerPolls = count;
      self._explainerTimer = setTimeout(() => void this.loadExplainer(), POLL_MS);
    }
  },

  onStageChosen() {
    this.setData({ stageRequired: false });
    void this.loadItem();
  },

  onReload() {
    void this.loadItem();
  },

  onPreviewImage(e: WechatMiniprogram.TouchEvent) {
    const full = String(e.currentTarget.dataset.full || '');
    if (!full) return;
    wx.showLoading({ title: '加载高清图…' });
    void fetchProtectedMedia(full)
      .then(path => {
        wx.hideLoading();
        wx.previewImage({ urls: [path], current: path });
      })
      .catch(() => {
        wx.hideLoading();
        wx.showToast({ title: '图片加载失败', icon: 'none' });
      });
  },

  onOpenMore() {
    const list = ['修改分类'];
    if (this.data.data?.editable) list.push('改题目文字');
    if (this.data.data?.canDiscard) list.push('不是错题，移除');
    wx.showActionSheet({
      itemList: list,
      success: res => {
        const picked = list[res.tapIndex];
        if (picked === '修改分类') this.onOpenCategory();
        else if (picked === '改题目文字') this.onEditStem();
        else if (picked === '不是错题，移除') this.onConfirmDiscard();
      },
    });
  },

  onEditStem() {
    const d = this.data.data;
    if (!d?.editable) return;
    this.openTextEditor('题目文字', d.questionText, TEXT_HINT, 4000, async text => {
      if (!d.revision) return '这道题现在不能改。';
      await api.editText(this.data.itemId, d.revision, 'question', text);
      (this as unknown as { _insightPolls?: number })._insightPolls = 0;
      await this.loadItem();
      wx.showToast({ title: '改好了，AI 会重新解', icon: 'none' });
      return null;
    });
  },

  onOpenWork() {
    const entries = this.data.data?.work ?? [];
    if (!entries.length) return;
    this.setData({ traceKind: 'work', traceEntries: entries });
  },

  onOpenMarking() {
    const entries = this.data.data?.marking ?? [];
    if (!entries.length) return;
    this.setData({ traceKind: 'marking', traceEntries: entries });
  },

  onCloseTrace() {
    this.setData({ traceKind: '' });
  },

  onEditTrace(e: WechatMiniprogram.TouchEvent) {
    const d = this.data.data;
    if (!d?.editable) return;
    const obsId = String(e.currentTarget.dataset.id || '');
    const label = String(e.currentTarget.dataset.label || '');
    const text = String(e.currentTarget.dataset.text || '');
    const hint = this.data.traceKind === 'work' && !label ? WORK_HINT : TEXT_HINT;
    this.openTextEditor(label || (this.data.traceKind === 'work' ? '你写的' : '批改痕迹'), text, hint, 4000, async next => {
      if (!d.revision) return '这道题现在不能改。';
      await api.editText(this.data.itemId, d.revision, obsId, next);
      this.setData({ traceKind: '' });
      await this.loadItem();
      return null;
    });
  },

  onOpenCategory() {
    const cat = this.data.data?.category;
    if (!cat) return;
    const values = { grade: cat.grade, subject: cat.subject, chapter: cat.chapter };
    const chapters = cat.chapterOptions.find(o => o.grade === values.grade && o.subject === values.subject)?.chapters ?? [];
    this.setData({
      catOpen: true,
      catValues: values,
      catChapters: chapters,
      catStageIdx: Math.max(0, cat.stages.indexOf(values.grade)),
      catSubjectIdx: Math.max(0, cat.subjects.indexOf(values.subject)),
      catChapterIdx: Math.max(0, chapters.indexOf(values.chapter)),
    });
  },

  onCloseCategory() {
    this.setData({ catOpen: false });
  },

  retargetCat(next: { grade: string; subject: string; chapter: string }) {
    const cat = this.data.data?.category;
    if (!cat) return;
    const chapters = cat.chapterOptions.find(o => o.grade === next.grade && o.subject === next.subject)?.chapters ?? [];
    const chapter = chapters.includes(next.chapter) ? next.chapter : '';
    this.setData({
      catValues: { ...next, chapter },
      catChapters: chapters,
      catChapterIdx: Math.max(0, chapters.indexOf(chapter)),
    });
  },

  onCatStageChange(e: WechatMiniprogram.PickerChange) {
    const cat = this.data.data?.category;
    if (!cat) return;
    const idx = Number(e.detail.value) || 0;
    const grade = cat.stages[idx] ?? this.data.catValues.grade;
    this.setData({ catStageIdx: idx });
    this.retargetCat({ ...this.data.catValues, grade });
  },

  onCatSubjectChange(e: WechatMiniprogram.PickerChange) {
    const cat = this.data.data?.category;
    if (!cat) return;
    const idx = Number(e.detail.value) || 0;
    const subject = cat.subjects[idx] ?? this.data.catValues.subject;
    this.setData({ catSubjectIdx: idx });
    this.retargetCat({ ...this.data.catValues, subject });
  },

  onCatChapterChange(e: WechatMiniprogram.PickerChange) {
    const idx = Number(e.detail.value) || 0;
    const chapter = this.data.catChapters[idx] ?? '';
    this.setData({
      catChapterIdx: idx,
      catValues: { ...this.data.catValues, chapter },
    });
  },

  onCatChapterInput(e: WechatMiniprogram.Input) {
    this.setData({ catValues: { ...this.data.catValues, chapter: e.detail.value } });
  },

  async onSaveCategory() {
    try {
      await api.category(this.data.itemId, this.data.catValues);
      this.setData({ catOpen: false });
      wx.showToast({ title: '分类已更新', icon: 'success' });
      await this.loadItem();
    } catch (caught) {
      wx.showToast({ title: caught instanceof Error ? caught.message : '没保存成功', icon: 'none' });
    }
  },

  onOpenSolution() {
    this.setData({ solutionOpen: true });
  },

  onCloseSolution() {
    this.setData({ solutionOpen: false });
  },

  async onRetryInsight() {
    (this as unknown as { _insightPolls?: number })._insightPolls = 0;
    this.applyInsight({ state: 'queued' });
    try {
      const next = await api.requestInsight(this.data.itemId, true);
      this.applyInsight(next);
    } catch {
      this.applyInsight({ state: 'failed', message: '暂时连不上，稍后再试。', retryable: true });
    }
  },

  onAddAnswerPhoto() {
    if (this.data.uploadingAnswer) return;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed', 'original'],
      success: async res => {
        const path = res.tempFiles?.[0]?.tempFilePath;
        if (!path) return;
        this.setData({ uploadingAnswer: true });
        try {
          const prepared = await prepareUploadImage(path);
          const buf = await readFileAsArrayBuffer(prepared);
          await api.addAnswerPhoto(this.data.itemId, buf);
          (this as unknown as { _insightPolls?: number })._insightPolls = 0;
          await this.loadItem();
          wx.showToast({ title: '答案照片收到了', icon: 'success' });
        } catch (caught) {
          wx.showToast({ title: caught instanceof Error ? caught.message : '没传上去', icon: 'none' });
        } finally {
          this.setData({ uploadingAnswer: false });
        }
      },
    });
  },

  onEditSourceAnswer(e: WechatMiniprogram.TouchEvent) {
    const d = this.data.data;
    if (!d?.editable) return;
    const obsId = String(e.currentTarget.dataset.id || '');
    const text = String(e.currentTarget.dataset.text || '');
    this.openTextEditor('参考答案', text, TEXT_HINT, 4000, async next => {
      if (!d.revision) return '这道题现在不能改。';
      await api.editText(this.data.itemId, d.revision, obsId, next);
      await this.loadItem();
      return null;
    });
  },

  onEditAnswerPhoto(e: WechatMiniprogram.TouchEvent) {
    const photoId = String(e.currentTarget.dataset.id || '');
    const text = String(e.currentTarget.dataset.text || '');
    this.openTextEditor('你拍的答案', text, '对照照片改；没认出来的话可以自己填上答案。', 8000, async next => {
      await api.editAnswerPhoto(this.data.itemId, photoId, next);
      await this.loadItem();
      return null;
    });
  },

  async onRetryAnswerPhoto(e: WechatMiniprogram.TouchEvent) {
    const photoId = String(e.currentTarget.dataset.id || '');
    if (!photoId) return;
    try {
      await api.retryAnswerPhoto(this.data.itemId, photoId);
      await this.loadItem();
      wx.showToast({ title: '重新识别中', icon: 'none' });
    } catch (caught) {
      wx.showToast({ title: caught instanceof Error ? caught.message : '操作失败', icon: 'none' });
    }
  },

  async onDeleteAnswerPhoto(e: WechatMiniprogram.TouchEvent) {
    const photoId = String(e.currentTarget.dataset.id || '');
    if (!photoId) return;
    try {
      await api.deleteAnswerPhoto(this.data.itemId, photoId);
      await this.loadItem();
      wx.showToast({ title: '已删除', icon: 'success' });
    } catch (caught) {
      wx.showToast({ title: caught instanceof Error ? caught.message : '删除失败', icon: 'none' });
    }
  },

  async onGenerateExplainer() {
    (this as unknown as { _explainerPolls?: number })._explainerPolls = 0;
    try {
      const next = await api.requestExplainer(this.data.itemId, false);
      this.applyExplainer(next);
    } catch (caught) {
      wx.showToast({ title: caught instanceof Error ? caught.message : '暂时连不上', icon: 'none' });
    }
  },

  async onRetryExplainer() {
    (this as unknown as { _explainerPolls?: number })._explainerPolls = 0;
    try {
      const next = await api.requestExplainer(this.data.itemId, true);
      this.applyExplainer(next);
    } catch (caught) {
      wx.showToast({ title: caught instanceof Error ? caught.message : '暂时连不上', icon: 'none' });
    }
  },

  onPlayExplainer() {
    if (this.data.readyExplainer) this.setData({ playerOpen: true });
  },

  onClosePlayer() {
    this.setData({ playerOpen: false });
  },

  onRemarkInput(e: WechatMiniprogram.TextareaInput) {
    const val = e.detail.value;
    const self = this as unknown as {
      _latestRemark?: string;
      _pendingRemark?: string | null;
      _remarkTimer?: ReturnType<typeof setTimeout>;
    };
    self._latestRemark = val;
    self._pendingRemark = val;
    this.setData({ remark: val });
    if (self._remarkTimer) clearTimeout(self._remarkTimer);
    self._remarkTimer = setTimeout(() => {
      self._remarkTimer = undefined;
      if (self._pendingRemark === val) self._pendingRemark = null;
      void this.saveRemark(val);
    }, 1000);
  },

  onRemarkBlur() {
    this.flushRemark();
  },

  flushRemark() {
    const self = this as unknown as { _pendingRemark?: string | null; _remarkTimer?: ReturnType<typeof setTimeout> };
    if (self._remarkTimer) { clearTimeout(self._remarkTimer); self._remarkTimer = undefined; }
    if (typeof self._pendingRemark === 'string') {
      const text = self._pendingRemark;
      self._pendingRemark = null;
      void this.saveRemark(text);
    }
  },

  async saveRemark(text: string) {
    const self = this as unknown as {
      _savedRemark?: string;
      _desiredRemark?: string;
      _savingRemark?: boolean;
      _pendingRemark?: string | null;
      _latestRemark?: string;
    };
    self._desiredRemark = text;
    if (self._savingRemark) return;
    if (self._desiredRemark === self._savedRemark) return;

    self._savingRemark = true;
    try {
      while (self._desiredRemark !== undefined && self._desiredRemark !== self._savedRemark) {
        const target: string = self._desiredRemark;
        this.setData({ remarkStatusText: '保存中…' });
        try {
          const res = await api.remark(this.data.itemId, target);
          self._savedRemark = res.remark.text;
          if (self._desiredRemark === target) {
            this.setData({ remarkStatusText: '已保存' });
            break;
          }
        } catch {
          if (self._desiredRemark === target) {
            if ((self._latestRemark ?? target) === target && self._pendingRemark == null) {
              self._pendingRemark = target;
            }
            this.setData({ remarkStatusText: '没保存上，检查网络后再改一下。' });
            break;
          }
        }
      }
    } finally {
      self._savingRemark = false;
    }
  },

  async onToggleVoice() {
    if (this.data.transcribing) return;
    const self = this as unknown as {
      _voiceHandle?: VoiceRecordingHandle;
      _latestRemark?: string;
      _pendingRemark?: string | null;
      _remarkTimer?: ReturnType<typeof setTimeout>;
    };
    if (this.data.recording && self._voiceHandle) {
      this.setData({ recording: false, transcribing: true });
      try {
        const spoken = await self._voiceHandle.finish();
        self._voiceHandle = undefined;
        if (self._remarkTimer) {
          clearTimeout(self._remarkTimer);
          self._remarkTimer = undefined;
        }
        const current = self._latestRemark ?? this.data.remark;
        const next = (current.trim() ? `${current.replace(/\s+$/, '')}\n${spoken}` : spoken).slice(0, 1000);
        self._latestRemark = next;
        self._pendingRemark = null;
        this.setData({ remark: next });
        await this.saveRemark(next);
      } catch (caught) {
        self._voiceHandle = undefined;
        wx.showToast({ title: caught instanceof Error ? caught.message : '转写失败', icon: 'none' });
      } finally {
        this.setData({ transcribing: false });
      }
      return;
    }

    this.setData({ recording: true });
    self._voiceHandle = startVoiceRecording(
      () => {
        if (this.data.recording) void this.onToggleVoice();
      },
      msg => {
        this.setData({ recording: false, transcribing: false });
        self._voiceHandle = undefined;
        wx.showToast({ title: msg, icon: 'none' });
      },
    );
  },

  openTextEditor(
    title: string,
    value: string,
    hint: string,
    maxLength: number,
    onSave: (text: string) => Promise<string | null>,
  ) {
    (this as unknown as { _onSaveEdit?: (text: string) => Promise<string | null> })._onSaveEdit = onSave;
    this.setData({
      editOpen: true,
      editTitle: title,
      editValue: value,
      editHint: hint,
      editMaxLen: maxLength,
      editSaving: false,
      editError: '',
    });
  },

  onCloseEdit() {
    this.setData({ editOpen: false });
  },

  async onSaveEdit(e: WechatMiniprogram.CustomEvent<{ text: string }>) {
    const fn = (this as unknown as { _onSaveEdit?: (text: string) => Promise<string | null> })._onSaveEdit;
    if (!fn) return;
    this.setData({ editSaving: true, editError: '' });
    try {
      const err = await fn(e.detail.text);
      if (err) {
        this.setData({ editSaving: false, editError: err });
        return;
      }
      this.setData({ editOpen: false, editSaving: false });
    } catch (caught) {
      this.setData({
        editSaving: false,
        editError: caught instanceof Error ? caught.message : '保存失败',
      });
    }
  },

  onConfirmDiscard() {
    wx.showModal({
      title: '不是错题，移出错题本？',
      content: '原图保留，移出后可以在首页撤销。',
      confirmText: '移除',
      confirmColor: '#d7282f',
      success: async res => {
        if (!res.confirm) return;
        try {
          await api.discard([this.data.itemId]);
          wx.navigateBack({ fail: () => wx.reLaunch({ url: '/pages/home/home' }) });
        } catch (caught) {
          wx.showToast({ title: caught instanceof Error ? caught.message : '移除失败', icon: 'none' });
        }
      },
    });
  },
});
