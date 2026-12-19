import {
  IonActionSheet, IonButton, IonButtons, IonCheckbox, IonContent, IonFab, IonFabButton, IonHeader, IonIcon, IonItem, IonItemOption, IonItemOptions, IonItemSliding,
  IonLabel, IonList, IonPage, IonPopover, IonSearchbar, IonSkeletonText, IonTitle, IonToast, IonToolbar, useIonViewWillEnter,
} from '@ionic/react';
import { cameraOutline, checkmark, checkmarkCircleOutline, chevronDown, closeCircle, gridOutline, listOutline, optionsOutline, searchOutline, settingsOutline, trashOutline } from 'ionicons/icons';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import type { NotebookItem, NotebookResponse } from '../../../src/web/apiTypes';
import { CaptureDock, CaptureEntry } from '../components/CaptureDock';
import { useCaptureSession } from '../lib/captureSession';
import { Problem } from '../components/Problem';
import { StageGate } from '../components/StageGate';
import { api } from '../lib/api';
import { presentActionSheet } from '../lib/sheets';
import { useRemovalTarget } from '../lib/useRemovalTarget';
import { restoreRemoved, supersedeRestore } from '../lib/detailRemoval';
import { useIntakeRemovalUndo } from '../lib/useIntakeRemovalUndo';
import { IntakeRemovalUndo } from '../components/IntakeRemovalUndo';
import { useLoad, useLocalPreference } from '../lib/hooks';
import { notebookRowText } from '../lib/notebookRow';
import { useGlassEnabled } from '../lib/useGlassEnabled';
import { GlassButton } from '@/components/liquid-glass/glass-button';
import { GlassButtonGroup, GlassButtonGroupItem } from '@/components/liquid-glass/glass-button-group';

function dateLabel(day: string | null, groupKey: string): string {
  if (groupKey === 'today') return '今天';
  const match = day && /^\d{4}-(\d{2})-(\d{2})$/.exec(day);
  return match ? `${Number(match[1])}/${Number(match[2])}` : '';
}


export function HomePage(): ReactNode {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const query = useMemo(() => ({ subject: params.get('subject') ?? '', grade: params.get('grade') ?? '', chapter: params.get('chapter') ?? '', tag: params.get('tag') ?? '', q: params.get('q') ?? '' }), [params]);
  const queryKey = JSON.stringify(query);
  const { data: loaded, error, loading, reload } = useLoad(async () => ({
    ...await api.notebook(query), queryKey,
  }), [queryKey]);
  // 退出搜索后若原条件的请求失败，保留重试入口，避免把搜索结果显示成全部错题。
  const data = error && loaded?.queryKey !== queryKey ? null : loaded;
  useIonViewWillEnter(() => { void reload(); });
  // 还有照片或材料在找题：每 3 秒取一次，和录入页一样。提示和题目不用离开这一页也会出现。失败的任务不占 finding，所以不会一直轮询。
  const finding = (data?.finding ?? 0) > 0;
  useEffect(() => {
    if (!finding) return;
    const timer = setInterval(() => { void reload(); }, 3000);
    return () => clearInterval(timer);
  }, [finding, reload]);
  const [view, setView] = useLocalPreference('sel-notebook-view', 'list');
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [searchOpen, setSearchOpen] = useState(!!query.q);
  // #300: 搜索会话守卫。退出搜索后，仍在防抖窗口里的旧 ionInput（以及取消按钮自身的清空回调）一律丢弃，
  // 不让旧词在取消 / 返回之后回填到地址栏。打开时置真，退出时置假。
  // Ionic 取消会延时清空并 blur 自己的 input。退回时换一份预挂载输入，
  // 防止紧接着的第二次搜索被上次的回调清掉文字和焦点。
  const [searchSession, setSearchSession] = useState(0);
  const searchActive = useRef(!!query.q);
  const searchbarEl = useRef<HTMLIonSearchbarElement | null>(null);
  const searchInputEl = useRef<HTMLInputElement | null>(null);
  const capsuleEl = useRef<HTMLDivElement | null>(null);
  const contentNode = useRef<HTMLIonContentElement | null>(null);
  const scrollerEl = useRef<HTMLElement | null>(null);
  // 进入搜索时记下实际滚动容器的位置与视图；退出后还原。筛选条件由上一条站内历史承载，无需另存。
  const restoreRef = useRef<{ top: number; view: string } | null>(null);
  const composing = useRef(false);
  const revealResults = useRef('');
  // 筛选用的 action sheet 走命令式 present（见 lib/sheets.ts），上一张收起的回调不会把刚打开的这张关掉。
  const [confirming, setConfirming] = useState(false);
  const toastSequence = useRef(0);
  const [toast, setToast] = useState<{ id: number; message: string; undo?: string[] } | null>(null);
  const showToast = (message: string, undo?: string[]): void => setToast({ id: ++toastSequence.current, message, undo });
  const [connected, setConnected] = useState(params.get('paired') === '1' || params.get('login') === '1');
  // 录入页主按钮保存勾选后回首页时，把「已保存选择」的提示带过来：录入页的 toast 随导航消失，
  // 这里显示一次并清掉导航 state，刷新或再次进入不会重复弹。
  const location = useLocation();
  // #300: 本次搜索在站内历史里只占一条带标记的记录。取消 / 系统返回退掉它即回到进入前的浏览上下文。
  const searchMarked = (location.state as { notebookSearch?: boolean } | null)?.notebookSearch === true;
  const intakeNotice = (location.state as { intakeNotice?: string } | null)?.intakeNotice ?? null;
  useEffect(() => {
    if (!intakeNotice) return;
    showToast(intakeNotice);
    navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
  }, [intakeNotice, location.pathname, location.search, navigate]);
  useRemovalTarget('/', showToast, reload);
  // #304：录入页移出的撤销在首页承接同一份剩余时间；只在首页可见时显示，与 #290 的底部提示互不替换。
  const intakeUndo = useIntakeRemovalUndo('/', message => showToast(message), reload);
  const [menuEvent, setMenuEvent] = useState<Event | null>(null);
  const capture = useCaptureSession();
  const glassEnabled = useGlassEnabled();
  const cancelTouch = useRef<{ x: number; y: number; t: number } | null>(null);
  // ionCancel 在 touchstart 就会收起搜索，原处马上变成设置或筛选。按实际落点判断，
  // 不按按钮中心猜测（系统字体可能令取消键变宽）。别处的点击和键盘操作照常响应。
  const rememberCancel = (event: ReactPointerEvent): void => {
    if (event.pointerType === 'touch' && event.target instanceof Element && event.target.closest('.searchbar-cancel-button')) {
      cancelTouch.current = { x: event.clientX, y: event.clientY, t: event.timeStamp };
    }
  };
  const guardCancelTap = (event: ReactMouseEvent): void => {
    const touch = cancelTouch.current;
    if (!touch || event.timeStamp - touch.t > 300 || (event.type === 'click' && event.detail === 0)) return;
    if (Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > 24) return;
    // 同时拦住设置的 pointerup 兜底和普通 click，只影响刚刚露出的工具组。
    event.preventDefault();
    event.stopPropagation();
  };

  // routerLink 会把 ion-button 画成 shadow DOM 里的 <a href>。点在图标上时，iOS 会先给按钮
  // 加上按下态（pointerdown → ion-activated），再把 click 丢掉——可滚动的 ion-content、以及
  // 筛选弹层的全屏遮罩刚收起时都容易这样。筛选按钮是普通 button + onClick，同样的点按能打开菜单。
  // 设置也在 click 时 navigate。若 click 没来，松手后的定时器仍进入设置。
  const settingsPointer = useRef<{ x: number; y: number } | null>(null);
  const settingsFallback = useRef(0);
  const openSettings = useCallback(() => {
    window.clearTimeout(settingsFallback.current);
    settingsFallback.current = 0;
    setMenuEvent(null);
    navigate('/me');
  }, [navigate]);
  useEffect(() => () => window.clearTimeout(settingsFallback.current), []);
  const onSettingsPointerDown = (event: ReactPointerEvent): void => {
    if (event.button !== 0) return;
    settingsPointer.current = { x: event.clientX, y: event.clientY };
  };
  const onSettingsPointerUp = (event: ReactPointerEvent): void => {
    const start = settingsPointer.current;
    settingsPointer.current = null;
    // 触摸的 pointerup 在部分 WebKit 上 button 是 -1，不能据此丢掉这下点按。
    if (!start || (event.pointerType === 'mouse' && event.button !== 0)) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (dx * dx + dy * dy > 144) return;
    // click 通常紧跟着来，由它导航。iOS 把 click 丢掉时，松手后仍进入设置。
    window.clearTimeout(settingsFallback.current);
    settingsFallback.current = window.setTimeout(openSettings, 400);
  };
  const onSettingsClick = (event: ReactMouseEvent): void => {
    event.preventDefault();
    openSettings();
  };
  // 筛选弹层铺满整屏（ion-app 上 z-index 高于页面），齿轮的坐标实际点到的是透明遮罩。
  // 深色底上遮罩几乎看不见，按下态却像落在齿轮上。菜单开着时按坐标认这下点按。
  useEffect(() => {
    if (menuEvent === null) return;
    let start: { x: number; y: number } | null = null;
    const insideSettings = (x: number, y: number): boolean => {
      const button = document.querySelector('[data-testid="settings-link"]');
      if (!button) return false;
      const rect = button.getBoundingClientRect();
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    };
    const down = (event: PointerEvent): void => {
      if (event.button !== 0) return;
      start = insideSettings(event.clientX, event.clientY) ? { x: event.clientX, y: event.clientY } : null;
    };
    const up = (event: PointerEvent): void => {
      const origin = start;
      start = null;
      if (!origin || (event.pointerType === 'mouse' && event.button !== 0)) return;
      const dx = event.clientX - origin.x;
      const dy = event.clientY - origin.y;
      if (dx * dx + dy * dy > 144) return;
      if (!insideSettings(event.clientX, event.clientY)) return;
      openSettings();
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointerup', up, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('pointerup', up, true);
    };
  }, [menuEvent, openSettings]);

  const patch = useCallback((changes: Record<string, string>) => {
    if (changes.q !== undefined) revealResults.current = changes.q;
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) { if (value) next.set(key, value); else next.delete(key); }
    next.delete('paired'); next.delete('login');
    // 输入 / 清空 / 改筛选都用 replace，并保留当前历史的 state（搜索标记），不额外压栈。
    setParams(next, { replace: true, state: location.state });
  }, [params, setParams, location.state]);

  // 真实滚动容器（ion-content 内部 scroller）。就绪后缓存，供记录 / 还原位置使用。
  const setContent = useCallback((node: HTMLIonContentElement | null) => {
    contentNode.current = node;
    if (!node) { scrollerEl.current = null; return; }
    void node.getScrollElement().then(element => { if (contentNode.current === node) scrollerEl.current = element; });
  }, []);
  // 预挂载的搜索条就绪后缓存原生输入，点击手势里才能同步聚焦（不等异步回调）。
  const setSearchbar = useCallback((node: HTMLIonSearchbarElement | null) => {
    searchbarEl.current = node;
    if (!node) { searchInputEl.current = null; composing.current = false; return; }
    void node.getInputElement().then(input => { if (searchbarEl.current === node) searchInputEl.current = input; });
  }, []);
  const focusSearchInput = (): void => {
    const input = searchInputEl.current ?? searchbarEl.current?.querySelector('input');
    input?.focus({ preventScroll: true });
  };
  // #300: 一次点击即进入搜索。在同一用户手势内同步显示搜索条并聚焦原生输入（preventScroll 避免滚动列表）；
  // 已打开时再点只聚焦、保留已有词。仅新增一条带搜索标记的站内历史，并记下进入前的位置与视图。
  const openSearch = (): void => {
    if (searchOpen || query.q) { focusSearchInput(); return; }
    restoreRef.current = { top: scrollerEl.current?.scrollTop ?? 0, view };
    searchActive.current = true;
    searchbarEl.current?.classList.remove('search-premount');
    capsuleEl.current?.classList.add('capsule-hidden');
    focusSearchInput();
    setSearchOpen(true);
    const next = new URLSearchParams(params); next.delete('paired'); next.delete('login');
    setParams(next, { state: { notebookSearch: true } });
  };
  // 取消 / 清除搜索胶囊：只退掉本次搜索。带标记时弹出那条历史（回到原筛选与位置），否则就地清词。
  const exitSearch = (): void => {
    if (!searchOpen && !query.q) return;
    searchActive.current = false;
    setSearchSession(value => value + 1);
    setSearchOpen(false);
    if (searchMarked) navigate(-1);
    else patch({ q: '' });
  };
  // 直链带 q 且无标记：先把当前记录替换为同筛选的无 q 首页，再压入原搜索页一次，保证返回仍留在错题本。
  useEffect(() => {
    if (!query.q || searchMarked) return;
    const base = new URLSearchParams(params); base.delete('paired'); base.delete('login');
    const withoutQ = new URLSearchParams(base); withoutQ.delete('q');
    navigate(`${location.pathname}?${withoutQ.toString()}`, { replace: true, state: null });
    navigate(`${location.pathname}?${base.toString()}`, { state: { notebookSearch: true } });
    searchActive.current = true;
    setSearchOpen(true);
  }, [query.q, searchMarked, params, location.pathname, navigate]);
  // 浏览器前进 / 后退改变搜索标记时同步开关搜索；后退退出时丢弃旧防抖事件。
  const prevMarked = useRef(searchMarked);
  useEffect(() => {
    const was = prevMarked.current;
    prevMarked.current = searchMarked;
    if (searchMarked === was) return;
    if (!searchMarked && searchActive.current) setSearchSession(value => value + 1);
    searchActive.current = searchMarked;
    setSearchOpen(searchMarked);
  }, [searchMarked]);
  // 只在这次输入的结果真正到达时回到第一题。慢请求期间、原词轮询和查看详情回来不抢位置。
  useLayoutEffect(() => {
    if (!searchOpen || !query.q) { revealResults.current = ''; return; }
    if (revealResults.current !== query.q || loaded?.queryKey !== queryKey || !scrollerEl.current) return;
    revealResults.current = '';
    scrollerEl.current.scrollTop = 0;
  }, [loaded?.queryKey, queryKey, query.q, searchOpen]);
  // 退出搜索后，等原条件（无 q）的响应渲染、容器可滚到目标位置后再还原；内容变短则夹到末端。
  useEffect(() => {
    const pending = restoreRef.current;
    if (!pending || searchOpen || query.q) return;
    if (data?.queryKey !== queryKey) return;
    restoreRef.current = null;
    const apply = (): void => {
      const scroller = scrollerEl.current;
      if (!scroller) return;
      const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      scroller.scrollTop = Math.min(pending.top, max);
    };
    if (pending.view !== view) setView(pending.view);
    apply();
    const timer = window.setTimeout(apply, 50);
    return () => window.clearTimeout(timer);
  }, [data, searchOpen, query.q, queryKey, view, setView]);

  const cancel = { text: '取消', role: 'cancel' as const };
  const showSubjectSheet = (): void => { void presentActionSheet({ header: '学科', buttons: [...(data?.subjects ?? []).map(name => ({ text: name, role: name === data?.subject ? 'selected' : undefined, handler: () => patch({ subject: name, grade: '', chapter: '', tag: '', q: '' }) })), cancel] }); };
  const showStageSheet = (): void => { void presentActionSheet({ header: '学段', buttons: [...(data?.stages ?? []).map(name => ({ text: name, role: name === data?.grade ? 'selected' : undefined, handler: () => patch({ grade: name, chapter: '', tag: '' }) })), cancel] }); };
  const showChapterSheet = (): void => { void presentActionSheet({ header: '章节', buttons: [{ text: '全部章节', role: query.chapter ? undefined : 'selected', handler: () => patch({ chapter: '' }) }, ...(data?.chapters ?? []).map(name => ({ text: name, role: name === query.chapter ? 'selected' : undefined, handler: () => patch({ chapter: name }) })), cancel] }); };
  const showTagSheet = (): void => { void presentActionSheet({ header: '知识点', buttons: [{ text: '全部知识点', role: query.tag ? undefined : 'selected', handler: () => patch({ tag: '' }) }, ...(data?.tags ?? []).map(name => ({ text: name, role: name === query.tag ? 'selected' : undefined, handler: () => patch({ tag: name }) })), cancel] }); };

  const items = useMemo(() => (data?.groups ?? []).flatMap(group => group.items), [data]);
  const toggle = (id: string): void => setSelected(current => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const leaveSelect = (): void => { setSelecting(false); setSelected(new Set()); };
  const discard = async (ids: string[]): Promise<void> => {
    try {
      const result = await api.discard(ids);
      for (const id of result.removed) supersedeRestore(id);
      showToast(result.removed.length ? `已移除 ${result.removed.length} 道` : (result.failed[0]?.message ?? '没有移除'), result.removed.length ? result.removed : undefined);
    } catch (caught) { showToast(caught instanceof Error ? caught.message : '没有移除'); }
    leaveSelect();
    await reload();
  };
  // 恢复与失败重试复用同一套逻辑（详情移出的撤销也走它），同步防重避免连点重复恢复。
  const undo = (ids: string[]): Promise<void> => restoreRemoved(ids, api.restore, showToast, reload);

  // #300: 搜索条放进吸顶工具区，替换等高胶囊，列表里不增删占位。无托盘时预挂载（隐藏且不可聚焦），
  // 点击手势里同步显示并聚焦；#291 托盘开着时隐藏浮钮，未搜索不挂载搜索条，已搜索则保留词和筛选。
  const trayOpen = capture.pages.length > 0;
  const searchVisible = searchOpen || !!query.q;
  const mountSearchbar = !trayOpen || searchVisible;

  if (error?.code === 'stage_required') return <StageGate onChosen={() => void reload()} />;

  // 第一份数据还没回来（也没出错）：先画骨架，别让标题和列表空着。之后的刷新保留旧数据，不再闪骨架。
  const first = !data && !error;
  const subtitle = data ? `${data.grade} · ${data.total} 道错题${data.shown !== data.total ? ` · 显示 ${data.shown} 道` : ''}` : '';
  const activeFilters = [
    query.grade ? { key: 'grade', label: `学段：${query.grade}`, clear: () => patch({ grade: '' }) } : null,
    query.chapter ? { key: 'chapter', label: `章节：${query.chapter}`, clear: () => patch({ chapter: '' }) } : null,
    query.tag ? { key: 'tag', label: `知识点：${query.tag}`, clear: () => patch({ tag: '' }) } : null,
    query.q ? { key: 'search', label: `搜索：${query.q}`, clear: () => exitSearch() } : null,
  ].filter((chip): chip is { key: string; label: string; clear: () => void } => chip !== null);
  // #307: 拍摄引导只给真正的空本——当前学科/学段 total=0，且没有找题、待收录或托盘进度。
  // 有进度时让位给 intake-hint / 托盘（新增留在角落）；筛选无结果保留清除筛选，不引导重复拍摄。
  const settledEmpty = data && !items.length && !loading ? data : null;
  const noFilterMatch = settledEmpty !== null && settledEmpty.total > 0;
  const freshEmpty = settledEmpty !== null && !settledEmpty.total && !settledEmpty.finding && !settledEmpty.pendingIntake && capture.pages.length === 0;
  // 每次渲染按列表顺序跨日期组编号，避免为每一行重新扫描整个列表。
  let ordinal = 0;
  const renderRow = (item: NotebookItem): ReactNode => {
    // #294: 题干做主信息（两行截断），章节降为辅助行；浏览与多选共用同一份文字。
    // 题干不用 <p> 也不放 h2：iOS 模式下 ion-label 自带样式会盖掉两行截断，露出第三行的半截。
    const row = notebookRowText(item, ++ordinal);
    const body = <IonLabel className="ion-text-wrap">
      <span className="row-excerpt">{row.primary}</span>
      <span className="row-chapter">{row.chapter}</span>
    </IonLabel>;
    if (selecting) {
      return <IonItem key={item.id} className="notebook-row" button detail={false} onClick={() => toggle(item.id)} data-testid="item-card">
        {/* 圆圈经 ionChange 切换一次（点按、空格、读屏都走它）；同一手势的 click 还会冒到行上再切一次，
            两下抵消等于没选。在圆圈上挡住冒泡，正文仍走行点击，一次手势只切换一次。 */}
        <IonCheckbox slot="start" checked={selected.has(item.id)} aria-label={row.selectLabel} onIonChange={() => toggle(item.id)} onClick={event => event.stopPropagation()} />
        {body}
      </IonItem>;
    }
    return <IonItemSliding key={item.id}>
      <IonItem className="notebook-row" routerLink={`/q/${item.id}`} detail data-testid="item-card">{body}</IonItem>
      <IonItemOptions side="end">
        <IonItemOption color="danger" onClick={() => void discard([item.id])}>移除</IonItemOption>
      </IonItemOptions>
    </IonItemSliding>;
  };
  const renderCard = (item: NotebookItem, groupKey: string): ReactNode => {
    const picked = selected.has(item.id);
    const content = <>
      <span className="card-date">{dateLabel(item.intakeDay, groupKey)}</span>
      <img className="card-crop" src={item.thumb} alt="" loading="lazy" />
      <b>{item.chapter}</b>
      <span className="card-excerpt">{item.excerpt}</span>
    </>;
    return <button key={item.id} type="button" className={`notebook-card${picked ? ' picked' : ''}`} onClick={() => (selecting ? toggle(item.id) : navigate(`/q/${item.id}`))} data-testid="item-card">
      {selecting ? <span className={`pick-mark${picked ? ' on' : ''}`} aria-hidden="true"><IonIcon icon={checkmark} /></span> : null}{content}
    </button>;
  };

  return <IonPage>
    {selecting ? <IonHeader className="select-header" translucent>
      <IonToolbar>
        <IonButtons slot="start"><IonButton onClick={leaveSelect}>取消</IonButton></IonButtons>
        <IonTitle>已选 {selected.size} 道</IonTitle>
      </IonToolbar>
    </IonHeader> : null}
    <IonContent fullscreen className="home" scrollEvents={false} ref={setContent}>
      {!selecting ? <div className={searchVisible ? 'home-top is-searching' : 'home-top'}
        onPointerDownCapture={rememberCancel}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={event => {
          composing.current = false;
          // 部分输入法最后一次 input 仍带 isComposing，只在选词完成时读原生值。
          const input = event.target;
          if (searchActive.current && input instanceof HTMLInputElement && input === searchInputEl.current && input.value !== query.q) {
            patch({ q: input.value });
          }
        }}>
        <div className={`capsule${searchVisible ? ' capsule-hidden' : ''}${glassEnabled ? ' is-glass' : ''}`} ref={capsuleEl}
          onPointerDownCapture={guardCancelTap} onClickCapture={guardCancelTap}>
          {glassEnabled ? <GlassButtonGroup material="clear" deferGlass={first} size="lg" aria-label="错题本工具" className="home-glass-capsule">
            <GlassButtonGroupItem aria-label="视图与筛选" data-testid="notebook-filters" className="home-glass-icon" onClick={event => setMenuEvent(event.nativeEvent)}><IonIcon icon={optionsOutline} /></GlassButtonGroupItem>
            <GlassButtonGroupItem aria-label="设置" data-testid="settings-link" className="home-glass-icon" onPointerDown={onSettingsPointerDown} onPointerUp={onSettingsPointerUp} onClick={onSettingsClick}><IonIcon icon={settingsOutline} /></GlassButtonGroupItem>
          </GlassButtonGroup> : <>
            <IonButton fill="clear" aria-label="视图与筛选" data-testid="notebook-filters" onClick={event => setMenuEvent(event.nativeEvent)}><IonIcon icon={optionsOutline} slot="icon-only" /></IonButton>
            <IonButton fill="clear" type="button" aria-label="设置" data-testid="settings-link" onPointerDown={onSettingsPointerDown} onPointerUp={onSettingsPointerUp} onClick={onSettingsClick}><IonIcon icon={settingsOutline} slot="icon-only" /></IonButton>
          </>}
        </div>
        {/* #300: 等高搜索条替换吸顶胶囊，框和取消都在可见视口。无托盘时预挂载隐藏且不可聚焦，点击手势里同步显示并聚焦。 */}
        {mountSearchbar ? <IonSearchbar key={searchSession} ref={setSearchbar} value={query.q} placeholder="搜索" debounce={300} inputmode="search" showCancelButton="always" cancelButtonText="取消"
          onIonInput={event => {
            const input = event.detail.event;
            if (!searchActive.current || event.target !== searchbarEl.current || composing.current) return;
            if (input instanceof InputEvent && input.isComposing) return;
            const q = String(event.detail.value ?? '');
            if (query.q !== q) patch({ q });
          }} onIonCancel={exitSearch}
          className={`home-search${searchVisible ? '' : ' search-premount'}`} /> : null}
      </div> : null}
      <IonPopover isOpen={menuEvent !== null} event={menuEvent ?? undefined} onDidDismiss={() => setMenuEvent(null)} dismissOnSelect side="bottom" alignment="end" className="filter-popover">
        <IonList lines="none">
          <IonItem button detail={false} onClick={() => setView('grid')}><IonIcon icon={gridOutline} slot="start" /><IonLabel>网格</IonLabel>{view === 'grid' ? <IonIcon icon={checkmark} slot="end" /> : null}</IonItem>
          <IonItem button detail={false} onClick={() => setView('list')}><IonIcon icon={listOutline} slot="start" /><IonLabel>列表</IonLabel>{view === 'list' ? <IonIcon icon={checkmark} slot="end" /> : null}</IonItem>
          <IonItem button detail={false} className="menu-divider" onClick={() => { setSelecting(true); setSelected(new Set()); }} disabled={!items.length}><IonIcon icon={checkmarkCircleOutline} slot="start" /><IonLabel>选择</IonLabel></IonItem>
          {data && data.stages.length > 1 ? <IonItem button detail className="menu-divider" onClick={showStageSheet} data-testid="stage-filter"><IonLabel>学段</IonLabel><IonLabel slot="end" className="muted">{data.grade}</IonLabel></IonItem> : null}
          <IonItem button detail className={data && data.stages.length > 1 ? undefined : 'menu-divider'} onClick={showChapterSheet}><IonLabel>章节</IonLabel><IonLabel slot="end" className="muted">{query.chapter || '全部'}</IonLabel></IonItem>
          <IonItem button detail onClick={showTagSheet} disabled={!data?.tags.length} data-testid="tag-filter"><IonLabel>知识点</IonLabel><IonLabel slot="end" className="muted">{query.tag || '全部'}</IonLabel></IonItem>
        </IonList>
      </IonPopover>
      {!selecting ? <>
        <button type="button" className="home-title" onClick={showSubjectSheet} disabled={!data} aria-label={data ? `切换学科，当前${data.subject}` : '学科'} data-testid="subject-switch">
          {first ? <IonSkeletonText animated className="sk-title" aria-hidden="true" /> : <><span>{data?.subject ?? ' '}</span><IonIcon icon={chevronDown} /></>}
        </button>
        <p className="home-subtitle" role="status" aria-busy={first}>{first ? <IonSkeletonText animated className="sk-subtitle" aria-hidden="true" /> : subtitle}</p>
        {activeFilters.length ? <div className="active-filters" role="group" aria-label="当前筛选">
          {activeFilters.map(chip => (
            <button key={chip.key} type="button" className="active-filter-chip" onClick={chip.clear} data-testid={`clear-${chip.key}-filter`} aria-label={`清除${chip.label}`}>
              <span className="active-filter-pill">
                <span className="active-filter-label">{chip.label}</span>
                <IonIcon icon={closeCircle} aria-hidden="true" />
              </span>
            </button>
          ))}
        </div> : null}
      </> : null}
      {intakeUndo.count > 0 ? <div slot="fixed" className="home-intake-undo"><IntakeRemovalUndo count={intakeUndo.count} onUndo={intakeUndo.undo} /></div> : null}
      {data && (data.finding || data.pendingIntake) ? <IonList inset lines="none" className="intake-hint">
        <IonItem routerLink="/new" detail data-testid="intake-hint"><IonLabel>{data.finding ? `AI 正在找题（${data.finding} 张照片）` : `照片里还有 ${data.pendingIntake} 道没收进错题本`}</IonLabel></IonItem>
      </IonList> : null}
      {error && error.code !== 'stage_required' ? <Problem message={error.message} requestId={error.requestId} onRetry={() => void reload()} /> : null}
      {first ? <div className="sk-list" data-testid="home-skeleton" aria-hidden="true">
        {[0, 1, 2, 3].map(row => <div key={row} className="sk-row"><IonSkeletonText animated /><IonSkeletonText animated /></div>)}
      </div> : null}
      {noFilterMatch || freshEmpty ? <div className="empty" data-testid="empty-notebook">
        <IonIcon icon={cameraOutline} />
        <b>{noFilterMatch ? '没有符合筛选的题' : '这里还没有错题'}</b>
        <p>{noFilterMatch ? '换个筛选条件或搜索词试试。' : '拍下试卷，选出想收进错题本的题。'}</p>
        {noFilterMatch ? <IonButton fill="clear" onClick={() => {
          // 清除全部筛选是一次显式重置：就地替换为无标记首页，丢掉搜索会话与位置还原，避免叠出第二条搜索历史。
          searchActive.current = false;
          setSearchSession(value => value + 1);
          restoreRef.current = null;
          setSearchOpen(false);
          const next = new URLSearchParams(params);
          for (const key of ['grade', 'chapter', 'tag', 'q', 'paired', 'login']) next.delete(key);
          setParams(next, { replace: true, state: null });
        }}>清除筛选</IonButton> : <div className="empty-actions">
          <CaptureEntry className="pick-button pick-solid" testId="capture-add" inputId="home-capture-input">新增</CaptureEntry>
        </div>}
      </div> : null}
      {data?.groups.map(group => <section key={group.key} className="group">
        <h2 className="group-label">{group.title}</h2>
        {view === 'grid'
          ? <div className="notebook-grid">{group.items.map(item => renderCard(item, group.key))}</div>
          : <IonList inset lines="inset" className="notebook-list">{group.items.map(renderRow)}</IonList>}
      </section>)}
      <div className={capture.pages.length ? 'bottom-space tall' : 'bottom-space'} />
      {!selecting ? <>
        {/* #291: 托盘开着时「新增」占住左下角，搜索浮钮连同焦点入口一起让位（条件渲染，不是 CSS 隐藏），托盘收起后恢复。搜索条与筛选条件不受影响。 */}
        {capture.pages.length === 0 ? <IonFab vertical="bottom" horizontal="start" slot="fixed">
          {glassEnabled
            ? <GlassButton material="clear" deferGlass={first} size="lg" pull={false} className="corner corner-search home-glass-search" aria-label="搜索" data-testid="corner-search" onClick={openSearch}><IonIcon icon={searchOutline} /></GlassButton>
            : <IonFabButton size="small" className="corner corner-search" aria-label="搜索" data-testid="corner-search" onClick={openSearch}><IonIcon icon={searchOutline} /></IonFabButton>}
        </IonFab> : null}
        <CaptureDock placement="corner" showAdd={!freshEmpty} />
      </> : <IonFab vertical="bottom" horizontal="end" slot="fixed"><IonFabButton color="danger" className="corner" aria-label="移除所选" data-testid="discard-selected" disabled={!selected.size} onClick={() => setConfirming(true)}><IonIcon icon={trashOutline} /></IonFabButton></IonFab>}
      <IonActionSheet isOpen={confirming} onDidDismiss={() => setConfirming(false)} header={`把这 ${selected.size} 道移出错题本？`} subHeader="原图保留，移出后可以撤销。"
        buttons={[{ text: '移除', role: 'destructive', handler: () => { void discard([...selected]); } }, { text: '取消', role: 'cancel' }]} />
      {toast && <IonToast key={toast.id} isOpen message={toast.message} duration={6000} position="bottom"
        onDidDismiss={() => setToast(current => current === toast ? null : current)}
        buttons={toast.undo ? [{ text: '撤销', handler: () => { void undo(toast.undo!); } }] : []} />}
      <IonToast isOpen={connected} message="已连接 ✓" duration={2000} position="top" onDidDismiss={() => { setConnected(false); patch({}); }} />
    </IonContent>
  </IonPage>;
}

export type { NotebookResponse };
