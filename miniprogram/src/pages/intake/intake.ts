import { api, RequestError } from '../../lib/api';
import { hasSession } from '../../lib/auth';
import {
  finishButtonLabel,
  finishPlanCount,
  INTAKE_SELECT_LIMIT,
  intakeActionableCounts,
  intakeFinishPlan,
  intakePickKey,
  intakeStatusText,
  isFocusVerdict,
  otherGroupTitle,
  partitionIntakePhotos,
  processLabel,
  readVerdict,
  shouldPreselect,
  showsVerdictGroups,
  verdictGroups,
  type OrderedCandidate,
} from '../../lib/intakeLogic';
import { fetchProtectedMedia, resolveMediaMap } from '../../lib/mediaCache';
import type { IntakeCandidate, IntakeCandidateDetail, IntakeGroup, IntakePhoto, IntakeResponse } from '../../lib/types';
import { uploader, type UploadEntry } from '../../lib/uploader';

function todayText(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function timeLabel(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '';
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return sameDay ? `今天 ${time}` : `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

interface CandidateRowVm {
  id: string;
  pickKey: string;
  candidate: IntakeCandidate;
  verdict: ReturnType<typeof readVerdict>;
  processLabel: string | null;
}

interface PhotoVm extends IntakePhoto {
  displayNumber: number;
  timeText: string;
  showGroups: boolean;
  wrongRows: CandidateRowVm[];
  otherRows: CandidateRowVm[];
  otherTitle: string;
}

interface GroupVm extends Omit<IntakeGroup, 'candidates'> {
  candidates: Array<IntakeCandidate & { pickKey: string; processLabel: string | null }>;
}

Page({
  data: {
    stageRequired: false,
    errorMsg: '',
    errorRid: '',
    todayDate: todayText(),
    filterDate: '',
    page: 0,
    hasMore: false,
    statusText: '正在查找…',
    pendingUploads: [] as UploadEntry[],
    groups: [] as GroupVm[],
    visiblePhotos: [] as PhotoVm[],
    earlierCount: 0,
    showEarlier: false,
    pickedMap: {} as Record<string, boolean>,
    mediaMap: {} as Record<string, string>,
    finishLabel: '完成',
    finishing: false,
    detailVisible: false,
    detailTitle: '',
    detailLoading: false,
    detailError: '',
    detailData: null as IntakeCandidateDetail | null,
    detailCrop: '',
    detailPhotoId: '',
    detailCandidateId: '',
    detailSelected: false,
  },

  onLoad() {
    if (!hasSession()) {
      wx.reLaunch({ url: '/pages/login/login' });
    }
  },

  onShow() {
    if (!hasSession()) {
      wx.reLaunch({ url: '/pages/login/login' });
      return;
    }
    const self = this as unknown as {
      _unsubUpload?: () => void;
      _touched?: Set<string>;
      _picks?: Record<string, Set<string>>;
    };
    if (!self._touched) self._touched = new Set();
    if (!self._picks) self._picks = {};

    const syncUploads = () => {
      const pending = uploader.entries.filter(e => !e.photoId);
      this.setData({ pendingUploads: pending });
      const data = (this as unknown as { _lastData?: IntakeResponse })._lastData;
      if (data) {
        this.applyData(data);
        const uploading = uploader.entries.some(e => e.state !== 'succeeded' && e.state !== 'failed');
        const awaitingUpload = !this.data.filterDate
          && uploader.entries.some(e => e.state === 'succeeded' && !!e.photoId && !data.photos.some(p => p.id === e.photoId));
        if (uploading || awaitingUpload || data.busy) {
          this.ensurePollScheduled();
        }
      }
    };
    syncUploads();
    self._unsubUpload = uploader.subscribe(syncUploads);
    void this.loadIntake();
  },

  onHide() {
    this.stopPoll();
    (this as unknown as { _unsubUpload?: () => void })._unsubUpload?.();
  },

  onUnload() {
    this.stopPoll();
    (this as unknown as { _unsubUpload?: () => void })._unsubUpload?.();
  },

  onPullDownRefresh() {
    void this.loadIntake().finally(() => wx.stopPullDownRefresh());
  },

  stopPoll() {
    const self = this as unknown as {
      _pollTimer?: ReturnType<typeof setTimeout>;
      _loadSeq?: number;
      _loadingIntake?: boolean;
    };
    self._loadSeq = (self._loadSeq ?? 0) + 1;
    self._loadingIntake = false;
    if (self._pollTimer) { clearTimeout(self._pollTimer); self._pollTimer = undefined; }
  },

  ensurePollScheduled() {
    const self = this as unknown as { _pollTimer?: ReturnType<typeof setTimeout>; _loadingIntake?: boolean };
    if (self._pollTimer || self._loadingIntake) return;
    self._pollTimer = setTimeout(() => {
      self._pollTimer = undefined;
      void this.loadIntake(true);
    }, 3000);
  },

  syncPoll(busy: boolean) {
    const self = this as unknown as { _pollTimer?: ReturnType<typeof setTimeout> };
    if (self._pollTimer) {
      clearTimeout(self._pollTimer);
      self._pollTimer = undefined;
    }
    if (busy) {
      self._pollTimer = setTimeout(() => {
        self._pollTimer = undefined;
        void this.loadIntake(true);
      }, 3000);
    }
  },

  async loadIntake(silent = false) {
    const self = this as unknown as {
      _lastData?: IntakeResponse;
      _loadSeq?: number;
      _pollTimer?: ReturnType<typeof setTimeout>;
      _loadingIntake?: boolean;
    };
    if (self._pollTimer) {
      clearTimeout(self._pollTimer);
      self._pollTimer = undefined;
    }
    const seq = (self._loadSeq ?? 0) + 1;
    self._loadSeq = seq;
    self._loadingIntake = true;
    const filterDate = this.data.filterDate;
    const maxPage = filterDate ? Math.max(0, this.data.page) : 0;
    try {
      let res: IntakeResponse;
      if (!filterDate || maxPage === 0) {
        const query: Record<string, string> = {};
        if (filterDate) {
          query.date = filterDate;
          query.page = '0';
        }
        res = await api.intake(query);
      } else {
        const pages = await Promise.all(
          Array.from({ length: maxPage + 1 }, (_, p) => api.intake({ date: filterDate, page: String(p) })),
        );
        const lastPage = pages[pages.length - 1]!;
        const seenPhotoIds = new Set<string>();
        const mergedPhotos = pages.flatMap(p => p.photos).filter(photo => {
          if (seenPhotoIds.has(photo.id)) return false;
          seenPhotoIds.add(photo.id);
          return true;
        });
        const seenGroupIds = new Set<string>();
        const mergedGroups = pages.flatMap(p => p.groups ?? []).filter(group => {
          if (seenGroupIds.has(group.id)) return false;
          seenGroupIds.add(group.id);
          return true;
        });
        res = {
          ...lastPage,
          busy: pages.some(p => p.busy),
          photos: mergedPhotos,
          groups: mergedGroups,
          page: maxPage,
          hasMore: Boolean(lastPage.hasMore),
        };
      }
      if (self._loadSeq !== seq) return;
      self._loadingIntake = false;
      self._lastData = res;
      uploader.setMode(
        res.mode === 'materials' && res.draftNamespace
          ? { kind: 'materials', namespace: res.draftNamespace }
          : { kind: 'legacy' },
      );
      this.setData({ stageRequired: false, errorMsg: '', errorRid: '' });
      this.applyData(res);
      const uploading = uploader.entries.some(e => e.state !== 'succeeded' && e.state !== 'failed');
      const awaitingUpload = !this.data.filterDate && uploader.entries.some(e => e.state === 'succeeded' && !!e.photoId && !res.photos.some(p => p.id === e.photoId));
      this.syncPoll(res.busy || uploading || awaitingUpload);
    } catch (caught) {
      if (self._loadSeq !== seq) return;
      self._loadingIntake = false;
      if (caught instanceof RequestError && caught.code === 'stage_required') {
        this.stopPoll();
        this.setData({ stageRequired: true });
        return;
      }
      if (silent) {
        const prev = self._lastData;
        const uploading = uploader.entries.some(e => e.state !== 'succeeded' && e.state !== 'failed');
        this.syncPoll(Boolean(prev?.busy) || uploading);
      } else {
        this.setData({
          errorMsg: caught instanceof Error ? caught.message : '暂时连不上，稍后再试。',
          errorRid: caught instanceof RequestError && caught.requestId ? caught.requestId : '',
        });
      }
    }
  },

  applyData(res: IntakeResponse) {
    const self = this as unknown as {
      _touched?: Set<string>;
      _picks?: Record<string, Set<string>>;
    };
    const touched = self._touched ?? (self._touched = new Set());
    const picks = self._picks ?? (self._picks = {});
    const selectLimit = res.mode === 'legacy' ? INTAKE_SELECT_LIMIT.legacy : INTAKE_SELECT_LIMIT.materials;

    // Auto-preselect wrong/partial candidates once until student touches them
    for (const photo of res.photos) {
      const set = picks[photo.id] ?? new Set<string>();
      for (const candidate of photo.candidates) {
        const key = intakePickKey(photo.id, candidate.id);
        if (shouldPreselect(candidate, touched.has(key)) && !set.has(candidate.id) && set.size < selectLimit) {
          set.add(candidate.id);
        }
      }
      if (set.size > 0) picks[photo.id] = set;
    }

    const pickedMap: Record<string, boolean> = {};
    for (const [photoId, ids] of Object.entries(picks)) {
      for (const id of ids) pickedMap[intakePickKey(photoId, id)] = true;
    }

    const uploadedIds = new Set(uploader.batchIds);
    const batchSize = uploadedIds.size + uploader.entries.filter(e => !e.photoId).length;
    const part = this.data.filterDate
      ? { current: res.photos, earlier: [] as IntakePhoto[], batchCount: 0 }
      : partitionIntakePhotos(res.photos, uploadedIds, batchSize, res.groups ?? []);

    const toRow = (photoId: string, oc: OrderedCandidate<IntakeCandidate>): CandidateRowVm => ({
      id: oc.candidate.id,
      pickKey: intakePickKey(photoId, oc.candidate.id),
      candidate: oc.candidate,
      verdict: oc.verdict,
      processLabel: processLabel(oc.candidate.status),
    });

    const mapPhoto = (photo: IntakePhoto, index: number): PhotoVm => {
      const vg = verdictGroups(photo.candidates);
      const showGroups = showsVerdictGroups(vg);
      const wrongRows = (showGroups ? vg.wrong : [...vg.wrong, ...vg.other]).map(oc => toRow(photo.id, oc));
      const otherRows = showGroups ? vg.other.map(oc => toRow(photo.id, oc)) : [];
      const displayNumber = index >= part.batchCount ? part.batchCount + (index - part.batchCount) + 1 : photo.number;
      return {
        ...photo,
        displayNumber,
        timeText: timeLabel(photo.takenAt),
        showGroups,
        wrongRows,
        otherRows,
        otherTitle: otherGroupTitle(vg.other),
      };
    };

    const currentVms = part.current.map((p, i) => mapPhoto(p, i));
    const earlierVms = part.earlier.map((p, i) => mapPhoto(p, part.current.length + i));
    const visiblePhotos = this.data.showEarlier ? [...currentVms, ...earlierVms] : currentVms;

    const groups: GroupVm[] = (res.groups ?? []).map(g => ({
      ...g,
      candidates: g.candidates.map(c => ({
        ...c,
        pickKey: intakePickKey(c.photoId || '', c.id),
        processLabel: processLabel(c.status),
      })),
    }));

    const pendingUploads = uploader.entries.filter(e => !e.photoId);
    const found = part.current.reduce((n, p) => n + p.questions.length, 0);
    const pendingWrong = part.current.reduce(
      (n, p) => n + p.candidates.filter(c => !c.submitted && isFocusVerdict(readVerdict(c.verdict))).length,
      0,
    );
    const uploading = uploader.entries.some(e => e.state !== 'succeeded' && e.state !== 'failed');
    const statusText = intakeStatusText({
      pendingUploads: pendingUploads.length,
      uploadsRemaining: pendingUploads.filter(e => e.state !== 'failed').length,
      listReady: true,
      dayFilter: !!this.data.filterDate,
      busy: res.busy || uploading,
      counts: intakeActionableCounts(res.photos, uploadedIds),
      found,
      pendingWrong,
      expanded: part.current.length,
      dayTotal: res.total ?? 0,
    });

    const plan = intakeFinishPlan(picks, res.photos);
    const finishLabel = finishButtonLabel(finishPlanCount(plan));

    this.setData({
      statusText,
      pendingUploads,
      groups,
      visiblePhotos,
      earlierCount: earlierVms.length,
      pickedMap,
      finishLabel,
      hasMore: !!res.hasMore,
    });

    const mediaPaths = [
      ...visiblePhotos.map(p => p.thumb),
      ...groups.flatMap(g => g.thumbs.map(t => t.src)),
    ];
    void resolveMediaMap(mediaPaths).then(resolved => {
      if (Object.keys(resolved).length) {
        this.setData({ mediaMap: { ...this.data.mediaMap, ...resolved } });
      }
    });
  },

  onStageChosen() {
    this.setData({ stageRequired: false });
    void this.loadIntake();
  },

  onReload() {
    void this.loadIntake();
  },

  onSetAllDays() {
    this.setData({ filterDate: '', page: 0, showEarlier: false }, () => void this.loadIntake());
  },

  onSetToday() {
    this.setData({ filterDate: this.data.todayDate, page: 0 }, () => void this.loadIntake());
  },

  onPickDate(e: WechatMiniprogram.PickerChange) {
    this.setData({ filterDate: String(e.detail.value || ''), page: 0 }, () => void this.loadIntake());
  },

  onExpandEarlier() {
    this.setData({ showEarlier: true }, () => {
      const last = (this as unknown as { _lastData?: IntakeResponse })._lastData;
      if (last) this.applyData(last);
    });
  },

  onLoadMore() {
    this.setData({ page: this.data.page + 1 }, () => void this.loadIntake());
  },

  onRetryUpload(e: WechatMiniprogram.TouchEvent) {
    const key = String(e.currentTarget.dataset.key || '');
    if (key) uploader.retry(key);
  },

  async onRetryServerPhoto(e: WechatMiniprogram.TouchEvent) {
    const id = String(e.currentTarget.dataset.id || '');
    if (!id) return;
    try {
      await api.retryPhoto(id);
      await this.loadIntake();
    } catch (caught) {
      wx.showToast({ title: caught instanceof Error ? caught.message : '重试失败', icon: 'none' });
    }
  },

  onPreviewFull(e: WechatMiniprogram.TouchEvent) {
    const full = String(e.currentTarget.dataset.full || '');
    if (!full) return;
    wx.showLoading({ title: '加载原图…' });
    void fetchProtectedMedia(full)
      .then(path => {
        wx.hideLoading();
        wx.previewImage({ urls: [path], current: path });
      })
      .catch(() => {
        wx.hideLoading();
        wx.showToast({ title: '原图加载失败', icon: 'none' });
      });
  },

  onOpenQuestion(e: WechatMiniprogram.TouchEvent) {
    const id = String(e.currentTarget.dataset.id || '');
    if (id) wx.navigateTo({ url: `/pages/item/item?id=${encodeURIComponent(id)}` });
  },

  async onDeleteQuestion(e: WechatMiniprogram.TouchEvent) {
    const id = String(e.currentTarget.dataset.id || '');
    if (!id || this.data.finishing) return;
    try {
      await api.discard([id]);
      wx.showToast({ title: '已移除', icon: 'success' });
      await this.loadIntake();
    } catch (caught) {
      wx.showToast({ title: caught instanceof Error ? caught.message : '没移除成功', icon: 'none' });
    }
  },

  togglePick(photoId: string, cid: string) {
    if (!photoId || !cid || this.data.finishing) return;
    const self = this as unknown as {
      _touched?: Set<string>;
      _picks?: Record<string, Set<string>>;
      _lastData?: IntakeResponse;
    };
    const touched = self._touched ?? (self._touched = new Set());
    const picks = self._picks ?? (self._picks = {});
    const key = intakePickKey(photoId, cid);
    touched.add(key);

    const set = new Set(picks[photoId] ?? []);
    if (set.has(cid)) set.delete(cid);
    else set.add(cid);
    if (set.size > 0) picks[photoId] = set;
    else delete picks[photoId];

    if (self._lastData) this.applyData(self._lastData);
  },

  onTogglePick(e: WechatMiniprogram.TouchEvent) {
    if (e.currentTarget.dataset.submitted) return;
    const photoId = String(e.currentTarget.dataset.photoid || '');
    const cid = String(e.currentTarget.dataset.cid || '');
    this.togglePick(photoId, cid);
  },

  async onDismissCandidate(e: WechatMiniprogram.TouchEvent) {
    const photoId = String(e.currentTarget.dataset.photoid || '');
    const cid = String(e.currentTarget.dataset.cid || '');
    if (!photoId || !cid || this.data.finishing) return;
    try {
      await api.dismissCandidates(photoId, [cid]);
      const self = this as unknown as { _picks?: Record<string, Set<string>> };
      self._picks?.[photoId]?.delete(cid);
      await this.loadIntake();
    } catch (caught) {
      wx.showToast({ title: caught instanceof Error ? caught.message : '删除失败', icon: 'none' });
    }
  },

  async onOpenCandidate(e: WechatMiniprogram.TouchEvent) {
    const self = this as unknown as { _detailSeq?: number };
    const seq = (self._detailSeq ?? 0) + 1;
    self._detailSeq = seq;
    const photoId = String(e.currentTarget.dataset.photoid || '');
    const cid = String(e.currentTarget.dataset.cid || '');
    const label = String(e.currentTarget.dataset.label || '题目详情');
    const crop = String(e.currentTarget.dataset.crop || '');
    const key = intakePickKey(photoId, cid);
    this.setData({
      detailVisible: true,
      detailTitle: label,
      detailLoading: false,
      detailError: '',
      detailData: null,
      detailCrop: crop,
      detailPhotoId: photoId,
      detailCandidateId: cid,
      detailSelected: !!this.data.pickedMap[key],
    });
    const m = /^([A-Za-z0-9_-]{1,80}):([0-9]{1,9})$/.exec(cid);
    if (!m) return;
    this.setData({ detailLoading: true });
    try {
      const detail = await api.candidateDetail(m[1]!, Number(m[2]!));
      if (self._detailSeq !== seq || !this.data.detailVisible || this.data.detailCandidateId !== cid) return;
      this.setData({ detailLoading: false, detailData: detail });
    } catch (caught) {
      if (self._detailSeq !== seq || !this.data.detailVisible || this.data.detailCandidateId !== cid) return;
      this.setData({
        detailLoading: false,
        detailError: caught instanceof Error ? caught.message : '暂时打不开这道题',
      });
    }
  },

  onCloseDetail() {
    const self = this as unknown as { _detailSeq?: number };
    self._detailSeq = (self._detailSeq ?? 0) + 1;
    this.setData({ detailVisible: false, detailLoading: false });
  },

  onToggleDetailPick() {
    const { detailPhotoId, detailCandidateId } = this.data;
    this.togglePick(detailPhotoId, detailCandidateId);
    const key = intakePickKey(detailPhotoId, detailCandidateId);
    this.setData({ detailSelected: !!this.data.pickedMap[key] });
  },

  async onFinish() {
    if (this.data.finishing) return;
    const self = this as unknown as {
      _picks?: Record<string, Set<string>>;
      _lastData?: IntakeResponse;
    };
    const picks = self._picks ?? {};
    const data = self._lastData;
    const plan = intakeFinishPlan(picks, data?.photos ?? []);
    const limit = data?.mode === 'legacy' ? INTAKE_SELECT_LIMIT.legacy : INTAKE_SELECT_LIMIT.materials;
    if (plan.some(b => b.ids.length > limit)) {
      wx.showToast({ title: `一次最多加入 ${limit} 道`, icon: 'none' });
      return;
    }
    this.setData({ finishing: true });
    try {
      for (const batch of plan) {
        const res = await api.select(batch.photoId, batch.ids);
        const set = picks[batch.photoId];
        if (set) {
          for (const id of batch.ids) set.delete(id);
          if (set.size === 0) delete picks[batch.photoId];
        }
        if (res.pending) {
          wx.showToast({ title: `已保存 ${res.pending} 道选择`, icon: 'none' });
        }
      }
      uploader.clearFinishedBatch();
      wx.navigateBack({
        fail: () => wx.reLaunch({ url: '/pages/home/home' }),
      });
    } catch (caught) {
      wx.showToast({ title: caught instanceof Error ? caught.message : '没加进去，再试一次', icon: 'none' });
    } finally {
      this.setData({ finishing: false });
    }
  },
});
