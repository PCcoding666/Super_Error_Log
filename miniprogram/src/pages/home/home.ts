import { api, RequestError } from '../../lib/api';
import { hasSession } from '../../lib/auth';
import { resolveMediaMap } from '../../lib/mediaCache';
import type { NotebookGroup, NotebookItem, NotebookResponse } from '../../lib/types';
import { captureSession } from '../../lib/uploader';

const VIEW_KEY = 'sel_mp_notebook_view';

function formatDateLabel(day: string | null, groupKey: string): string {
  if (groupKey === 'today') return '今天';
  const match = day && /^\d{4}-(\d{2})-(\d{2})$/.exec(day);
  return match ? `${Number(match[1])}/${Number(match[2])}` : '';
}

type DecoratedGroup = {
  key: NotebookGroup['key'];
  title: string;
  items: Array<NotebookItem & { dateLabel: string }>;
};

type DecoratedNotebook = Omit<NotebookResponse, 'groups'> & { groups: DecoratedGroup[] };

Page({
  data: {
    loading: true,
    stageRequired: false,
    errorMsg: '',
    errorRid: '',
    data: null as DecoratedNotebook | null,
    totalRendered: 0,
    subtitle: '',
    view: 'list' as 'list' | 'grid',
    query: { subject: '', grade: '', chapter: '', tag: '', q: '' },
    searchOpen: false,
    searchInput: '',
    activeFilters: [] as Array<{ key: string; label: string }>,
    selecting: false,
    selectedIds: [] as string[],
    selectedMap: {} as Record<string, boolean>,
    thumbMap: {} as Record<string, string>,
    undoIds: [] as string[],
    undoMessage: '',
    trayOpen: false,
    pickerOpen: false,
    pickerTitle: '',
    pickerKind: '' as '' | 'subject' | 'grade' | 'chapter' | 'tag',
    pickerOptions: [] as Array<{ value: string; label: string; active: boolean }>,
  },

  onLoad(options: Record<string, string | undefined>) {
    if (!hasSession()) {
      wx.reLaunch({ url: '/pages/login/login' });
      return;
    }
    const savedView = wx.getStorageSync(VIEW_KEY) === 'grid' ? 'grid' : 'list';
    this.setData({ view: savedView });
    if (options.login === '1') {
      wx.showToast({ title: '已连接 ✓', icon: 'success' });
    }
  },

  onShow() {
    if (!hasSession()) {
      wx.reLaunch({ url: '/pages/login/login' });
      return;
    }
    const syncTray = () => this.setData({ trayOpen: captureSession.pages.length > 0 });
    syncTray();
    (this as unknown as { _unsubTray?: () => void })._unsubTray = captureSession.subscribe(syncTray);
    void this.loadNotebook();
  },

  onHide() {
    this.stopTimers();
    (this as unknown as { _unsubTray?: () => void })._unsubTray?.();
  },

  onUnload() {
    this.stopTimers();
    (this as unknown as { _unsubTray?: () => void })._unsubTray?.();
  },

  onPullDownRefresh() {
    void this.loadNotebook().finally(() => wx.stopPullDownRefresh());
  },

  clearSearchTimer() {
    const self = this as unknown as { _searchTimer?: ReturnType<typeof setTimeout> };
    if (self._searchTimer) {
      clearTimeout(self._searchTimer);
      self._searchTimer = undefined;
    }
  },

  stopTimers() {
    const self = this as unknown as {
      _loadSeq?: number;
      _pollTimer?: ReturnType<typeof setTimeout>;
      _undoTimer?: ReturnType<typeof setTimeout>;
    };
    self._loadSeq = (self._loadSeq ?? 0) + 1;
    if (self._pollTimer) { clearTimeout(self._pollTimer); self._pollTimer = undefined; }
    this.clearSearchTimer();
    if (self._undoTimer) { clearTimeout(self._undoTimer); self._undoTimer = undefined; }
  },

  syncPoll(finding: number) {
    const self = this as unknown as { _pollTimer?: ReturnType<typeof setTimeout> };
    if (self._pollTimer) {
      clearTimeout(self._pollTimer);
      self._pollTimer = undefined;
    }
    if (finding > 0) {
      self._pollTimer = setTimeout(() => {
        self._pollTimer = undefined;
        void this.loadNotebook(true);
      }, 3000);
    }
  },

  async loadNotebook(silent = false) {
    const self = this as unknown as { _loadSeq?: number; _pollTimer?: ReturnType<typeof setTimeout> };
    if (self._pollTimer) {
      clearTimeout(self._pollTimer);
      self._pollTimer = undefined;
    }
    const seq = (self._loadSeq ?? 0) + 1;
    self._loadSeq = seq;
    const reqQuery = { ...this.data.query };
    if (!silent) this.setData({ loading: true, errorMsg: '', errorRid: '' });
    try {
      const res = await api.notebook(reqQuery);
      if (self._loadSeq !== seq) return;
      const groups: DecoratedGroup[] = res.groups.map(g => ({
        key: g.key,
        title: g.title,
        items: g.items.map(it => ({ ...it, dateLabel: formatDateLabel(it.intakeDay, g.key) })),
      }));
      const totalRendered = groups.reduce((n, g) => n + g.items.length, 0);
      const activeFilters: Array<{ key: string; label: string }> = [];
      if (reqQuery.grade) activeFilters.push({ key: 'grade', label: `学段：${reqQuery.grade}` });
      if (reqQuery.chapter) activeFilters.push({ key: 'chapter', label: `章节：${reqQuery.chapter}` });
      if (reqQuery.tag) activeFilters.push({ key: 'tag', label: `知识点：${reqQuery.tag}` });
      if (reqQuery.q) activeFilters.push({ key: 'q', label: `搜索：${reqQuery.q}` });
      const subtitle = `${res.grade} · ${res.total} 道错题${res.shown !== res.total ? ` · 显示 ${res.shown} 道` : ''}`;

      this.setData({
        loading: false,
        stageRequired: false,
        errorMsg: '',
        errorRid: '',
        data: { ...res, groups },
        totalRendered,
        subtitle,
        activeFilters,
      });
      this.syncPoll(res.finding);

      if (this.data.view === 'grid') {
        const paths = groups.flatMap(g => g.items.map(it => it.thumb));
        const resolved = await resolveMediaMap(paths);
        if (self._loadSeq !== seq) return;
        if (Object.keys(resolved).length) {
          this.setData({ thumbMap: { ...this.data.thumbMap, ...resolved } });
        }
      }
    } catch (caught) {
      if (self._loadSeq !== seq) return;
      if (caught instanceof RequestError && caught.code === 'stage_required') {
        this.syncPoll(0);
        this.setData({ loading: false, stageRequired: true });
        return;
      }
      if (silent) {
        this.syncPoll(this.data.data?.finding ?? 0);
      } else {
        this.setData({
          loading: false,
          errorMsg: caught instanceof Error ? caught.message : '暂时连不上，稍后再试。',
          errorRid: caught instanceof RequestError && caught.requestId ? caught.requestId : '',
        });
      }
    }
  },

  onStageChosen() {
    this.setData({ stageRequired: false });
    void this.loadNotebook();
  },

  onReload() {
    void this.loadNotebook();
  },

  patchQuery(changes: Partial<{ subject: string; grade: string; chapter: string; tag: string; q: string }>) {
    if ('q' in changes) {
      this.clearSearchTimer();
    }
    this.setData({ query: { ...this.data.query, ...changes } }, () => {
      void this.loadNotebook();
    });
  },

  onOpenSettings() {
    wx.navigateTo({ url: '/pages/settings/settings' });
  },

  onGoIntake() {
    wx.navigateTo({ url: '/pages/intake/intake' });
  },

  openOptionPicker(
    kind: 'subject' | 'grade' | 'chapter' | 'tag',
    title: string,
    options: Array<{ value: string; label: string }>,
    currentValue: string,
  ) {
    this.setData({
      pickerOpen: true,
      pickerKind: kind,
      pickerTitle: title,
      pickerOptions: options.map(opt => ({
        ...opt,
        active: opt.value === currentValue,
      })),
    });
  },

  onClosePicker() {
    this.setData({ pickerOpen: false });
  },

  noop() {
    /* stop tap propagation inside bottom sheet */
  },

  onSelectPickerOption(e: WechatMiniprogram.TouchEvent) {
    const val = String(e.currentTarget.dataset.val ?? '');
    const kind = this.data.pickerKind;
    this.setData({ pickerOpen: false });
    if (kind === 'subject') {
      if (val) {
        this.setData({ searchOpen: false, searchInput: '' });
        this.patchQuery({ subject: val, grade: '', chapter: '', tag: '', q: '' });
      }
    } else if (kind === 'grade') {
      this.patchQuery({ grade: val, chapter: '', tag: '' });
    } else if (kind === 'chapter') {
      this.patchQuery({ chapter: val });
    } else if (kind === 'tag') {
      this.patchQuery({ tag: val });
    }
  },

  onOpenSubjectSheet() {
    const subjects = this.data.data?.subjects ?? [];
    if (!subjects.length) return;
    const current = this.data.query.subject || this.data.data?.subject || '';
    this.openOptionPicker(
      'subject',
      '切换学科',
      subjects.map(s => ({ value: s, label: s })),
      current,
    );
  },

  onOpenFilterMenu() {
    const d = this.data.data;
    const toggleViewLabel = this.data.view === 'grid' ? '切换为列表视图' : '切换为网格视图';
    const items = [toggleViewLabel, '批量选择移除', '筛选学段', '筛选章节', '筛选知识点'];
    wx.showActionSheet({
      itemList: items,
      success: res => {
        if (res.tapIndex === 0) {
          const nextView = this.data.view === 'grid' ? 'list' : 'grid';
          wx.setStorageSync(VIEW_KEY, nextView);
          this.setData({ view: nextView }, () => {
            if (nextView === 'grid' && d) void this.loadNotebook(true);
          });
        } else if (res.tapIndex === 1) {
          if (this.data.totalRendered === 0) {
            wx.showToast({ title: '当前没有可选题目', icon: 'none' });
            return;
          }
          this.setData({ selecting: true, selectedIds: [], selectedMap: {} });
        } else if (res.tapIndex === 2) {
          const stages = d?.stages ?? [];
          if (!stages.length) return;
          this.openOptionPicker(
            'grade',
            '筛选学段',
            [{ value: '', label: '全部学段' }, ...stages.map(s => ({ value: s, label: s }))],
            this.data.query.grade,
          );
        } else if (res.tapIndex === 3) {
          const chapters = d?.chapters ?? [];
          if (!chapters.length) {
            wx.showToast({ title: '当前没有章节可筛选', icon: 'none' });
            return;
          }
          this.openOptionPicker(
            'chapter',
            '筛选章节',
            [{ value: '', label: '全部章节' }, ...chapters.map(c => ({ value: c, label: c }))],
            this.data.query.chapter,
          );
        } else if (res.tapIndex === 4) {
          const tags = d?.tags ?? [];
          if (!tags.length) {
            wx.showToast({ title: '当前没有知识点可筛选', icon: 'none' });
            return;
          }
          this.openOptionPicker(
            'tag',
            '筛选知识点',
            [{ value: '', label: '全部知识点' }, ...tags.map(t => ({ value: t, label: t }))],
            this.data.query.tag,
          );
        }
      },
    });
  },

  onClearFilter(e: WechatMiniprogram.TouchEvent) {
    const key = String(e.currentTarget.dataset.key || '');
    if (key === 'grade') this.patchQuery({ grade: '' });
    else if (key === 'chapter') this.patchQuery({ chapter: '' });
    else if (key === 'tag') this.patchQuery({ tag: '' });
    else if (key === 'q') {
      this.setData({ searchOpen: false, searchInput: '' });
      this.patchQuery({ q: '' });
    }
  },

  onClearAllFilters() {
    this.setData({ searchOpen: false, searchInput: '' });
    this.patchQuery({ grade: '', chapter: '', tag: '', q: '' });
  },

  onToggleSearch() {
    if (this.data.searchOpen) this.clearSearchTimer();
    this.setData({ searchOpen: !this.data.searchOpen });
  },

  onSearchInput(e: WechatMiniprogram.Input) {
    const val = e.detail.value;
    this.setData({ searchInput: val });
    this.clearSearchTimer();
    const self = this as unknown as { _searchTimer?: ReturnType<typeof setTimeout> };
    self._searchTimer = setTimeout(() => {
      self._searchTimer = undefined;
      this.patchQuery({ q: val.trim() });
    }, 300);
  },

  onSearchConfirm(e: WechatMiniprogram.InputConfirm) {
    this.clearSearchTimer();
    this.patchQuery({ q: String(e.detail.value || '').trim() });
  },

  onCancelSearch() {
    this.clearSearchTimer();
    this.setData({ searchOpen: false, searchInput: '' });
    this.patchQuery({ q: '' });
  },

  onTapItem(e: WechatMiniprogram.TouchEvent) {
    const id = String(e.currentTarget.dataset.id || '');
    if (!id) return;
    if (this.data.selecting) {
      this.toggleSelected(id);
      return;
    }
    wx.navigateTo({ url: `/pages/item/item?id=${encodeURIComponent(id)}` });
  },

  onLongPressItem(e: WechatMiniprogram.TouchEvent) {
    const id = String(e.currentTarget.dataset.id || '');
    if (!id) return;
    if (!this.data.selecting) {
      this.setData({ selecting: true, selectedIds: [id], selectedMap: { [id]: true } });
    }
  },

  toggleSelected(id: string) {
    const map = { ...this.data.selectedMap };
    if (map[id]) delete map[id];
    else map[id] = true;
    this.setData({ selectedMap: map, selectedIds: Object.keys(map) });
  },

  onLeaveSelect() {
    this.setData({ selecting: false, selectedIds: [], selectedMap: {} });
  },

  onConfirmDiscardSelected() {
    const ids = this.data.selectedIds;
    if (!ids.length) return;
    wx.showModal({
      title: `把这 ${ids.length} 道移出错题本？`,
      content: '原图保留，移出后可以撤销。',
      confirmText: '移除',
      confirmColor: '#d7282f',
      success: res => {
        if (res.confirm) void this.discardIds(ids);
      },
    });
  },

  async discardIds(ids: string[]) {
    try {
      const result = await api.discard(ids);
      this.setData({ selecting: false, selectedIds: [], selectedMap: {} });
      if (result.removed.length) {
        this.showUndo(result.removed, `已移除 ${result.removed.length} 道`);
      } else {
        wx.showToast({ title: result.failed[0]?.message ?? '没有移除', icon: 'none' });
      }
      await this.loadNotebook();
    } catch (caught) {
      wx.showToast({ title: caught instanceof Error ? caught.message : '没有移除', icon: 'none' });
    }
  },

  showUndo(ids: string[], message: string) {
    const self = this as unknown as { _undoTimer?: ReturnType<typeof setTimeout> };
    if (self._undoTimer) clearTimeout(self._undoTimer);
    this.setData({ undoIds: ids, undoMessage: message });
    self._undoTimer = setTimeout(() => {
      this.setData({ undoIds: [], undoMessage: '' });
    }, 6000);
  },

  async onUndoDiscard() {
    const ids = [...this.data.undoIds];
    this.setData({ undoIds: [], undoMessage: '' });
    let failed = 0;
    for (const id of ids) {
      try { await api.restore(id); } catch { failed += 1; }
    }
    if (failed > 0) wx.showToast({ title: `${failed} 道题没能恢复`, icon: 'none' });
    await this.loadNotebook();
  },
});
