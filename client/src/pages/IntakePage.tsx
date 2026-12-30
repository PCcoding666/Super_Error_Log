import { IonButton, IonButtons, IonCheckbox, IonContent, IonHeader, IonIcon, IonItem, IonItemOption, IonItemOptions, IonItemSliding, IonLabel, IonList, IonPage, IonSpinner, IonTitle, IonToast, IonToggle, IonToolbar } from '@ionic/react';
import { checkmark, chevronBack, chevronForward } from 'ionicons/icons';
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { initialUploadDayFilter, intakeListParams, intakeResponseMatches, intakeWaitsForUpload, reduceUploadDayFilter } from '../../../src/materials/dayFilter';
import type { IntakeCandidate, IntakeCandidateDetail, IntakeGroup, IntakePhoto, IntakeResponse } from '../../../src/web/apiTypes';
import { INTAKE_SELECT_LIMIT, intakePickKey, pagePickState, prunePhotoPicks, selectDisplayedPage, selectionTotals } from '../../../src/web/intakeSelection';
import { intakeSelectedLine } from '../lib/intakeBottomBar';
import { applyCandidateHide, createDeleteQueue, deleteFailureMessage, matchDismissResult, reconcileHidden, restoreCandidateHide, type CandidateDeleteBatch } from '../lib/intakeDelete';
import { createSubmitGate, finishButtonAriaLabel, finishButtonLabel, finishIntake, finishPlanCount, intakeFinishPlan, localSubmitLabel, lockedWhileFinishing, stagedPagesNotice, terminalLookup } from '../lib/intakeFinish';
import { canAddCandidate, failedGroupPhotos, focusScrollPlan, isFocusVerdict, orderCandidates, processLabel, readVerdict, showsVerdictGroups, verdictGroups, type OrderedCandidate } from '../lib/intakeVerdict';
import { intakeActionableCounts, intakeExtraNumbers, intakeStatusText, partitionIntakePhotos } from '../lib/intakeGrouping';
import { migratePhotoPicks, preselectBatchPicks, stablePickKey, uniqueSourceKeys } from '../lib/intakePreselect';
import { intakePickMemory } from '../lib/intakePickMemory';
import { listedCandidate, rowVisual } from '../lib/intakeRow';
import { CandidateDetailModal } from '../components/CandidateDetailModal';
import { PaperDirectories } from '../components/PaperDirectories';
import { CaptureDock } from '../components/CaptureDock';
import { captureSession, useCaptureSession } from '../lib/captureSession';
import { Problem } from '../components/Problem';
import { StageGate } from '../components/StageGate';
import { TraceBadge } from '../components/TraceBadge';
import { api, RequestError } from '../lib/api';
import { useRemovalTarget } from '../lib/useRemovalTarget';
import { restoreRemoved } from '../lib/detailRemoval';
import { stageIntakeRemoval } from '../lib/intakeRemoval';
import { useIntakeRemovalUndo } from '../lib/useIntakeRemovalUndo';
import { IntakeRemovalUndo } from '../components/IntakeRemovalUndo';
import { presentActionSheet } from '../lib/sheets';
import { useLoad, useUploads } from '../lib/hooks';
import { useHeaderCollapse } from '../lib/useHeaderCollapse';
import { uploader } from '../lib/uploader';
import { createIntakeRefresh } from '../lib/intakeRefresh';

function timeLabel(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '';
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return sameDay ? `今天 ${time}` : `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

const MATERIALS_CANDIDATE = /^([A-Za-z0-9_-]{1,80}):([0-9]{1,9})$/;

type DetailRequest = {
  photoId: string;
  candidateId: string;
  label: string;
  mode: 'legacy' | 'materials';
  crop: string | null;
  source: string | null;
  addable?: boolean;
};


/** 录入态：一次上传算一个批次，按照片分段。#216：识别为错题的题排在前面，其他题在分隔线下面；
 * 每道题都可以勾选，只有勾了的题在点「加入 / 完成」时才进错题本。已加入的题显示「已加入」，可以点删除或左滑去掉。
 * #292：候选行题干优先，勾选与查看详情分开；单题删除收进详情，仍走原确认与删除队列。 */

type PendingDelete =
  | { kind: 'question'; id: string }
  | { kind: 'candidates'; batches: CandidateDeleteBatch[] };

/** One dismiss request is photo-scoped. A grouped card can select rows from several photos. */
function batchesByPhoto(selected: readonly { id: string; photoId?: string }[]): CandidateDeleteBatch[] {
  const byPhoto = new Map<string, string[]>();
  for (const candidate of selected) {
    const photoId = candidate.photoId ?? '';
    if (!photoId) continue;
    const ids = byPhoto.get(photoId);
    if (ids) ids.push(candidate.id);
    else byPhoto.set(photoId, [candidate.id]);
  }
  return [...byPhoto].map(([photoId, ids]) => ({ photoId, ids }));
}

/** After a 409, the candidate id may carry a newer revision. Keep the same question on the same photo. */
function refreshedCandidateId(photoId: string, id: string, fresh: IntakeResponse): string {
  const parsed = MATERIALS_CANDIDATE.exec(id);
  if (!parsed) return id;
  const prefix = `${parsed[1]}:`;
  const onPhoto = fresh.photos.find(photo => photo.id === photoId)?.candidates.find(candidate => candidate.id.startsWith(prefix));
  if (onPhoto) return onPhoto.id;
  const onGroup = fresh.groups?.flatMap(group => group.candidates).find(candidate => (candidate.photoId ?? '') === photoId && candidate.id.startsWith(prefix));
  return onGroup?.id ?? id;
}

function CandidateVisual({ candidate }: { candidate: IntakeCandidate }): ReactNode {
  const [failed, setFailed] = useState<string>();
  const visual = rowVisual(candidate);
  const src = candidate.figureCrop ?? candidate.crop;
  if (visual.crop && src && src !== failed) {
    return <img className="intake-candidate-crop" src={src} alt={candidate.label + (candidate.figureCrop ? '的题目图形' : '的题目裁图')}
      loading="lazy" onError={() => setFailed(src)} data-testid="intake-crop" />;
  }
  if (!visual.missing && !visual.crop) return null;
  return <p className="intake-candidate-note" data-testid="intake-crop-missing">裁图暂不可用，请点「查看详情」核对原图。</p>;
}

export function IntakePage(): ReactNode {
  const navigate = useNavigate();
  const uploads = useUploads();
  const [filter, dispatchFilter] = useReducer(reduceUploadDayFilter, undefined, () => initialUploadDayFilter());
  const listParams = intakeListParams(filter);
  const filterKey = `${listParams.date ?? ''}\0${listParams.page ?? ''}`;
  const loadGeneration = useRef(0);
  // #393: 定时刷新交给 intakeRefresh 调度：在途读 / 串行上传占线时让路。reload 经 ref 永远取当前筛选。
  const reloadRef = useRef<() => Promise<void>>(async () => {});
  const [refresh] = useState(() => createIntakeRefresh({ reload: () => reloadRef.current() }));
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const { data, error, reload } = useLoad(async () => {
    const requested = filterKey;
    const ticket = ++loadGeneration.current;
    refresh.loadStarted();
    try {
      const next = await api.intake(listParams);
      if (loadGeneration.current === ticket) setErrorKey(null);
      return next;
    } catch (caught) {
      if (loadGeneration.current === ticket) setErrorKey(requested);
      throw caught;
    } finally {
      refresh.loadEnded();
    }
  }, [filterKey]);
  reloadRef.current = reload;
  // #288: 重进录入页沿用本次应用内存里学生自己的勾选；硬刷新 / 新标签从空开始，旧题不会被自动勾回。
  const [storedPicks, setPicked] = useState(() => intakePickMemory.picksSnapshot());
  const namespace = data?.mode === 'materials' ? data.draftNamespace : data?.mode;
  const switched = !!namespace && !intakePickMemory.belongsTo(namespace);
  const picked: Record<string, Set<string>> = switched ? {} : storedPicks;
  const [earlierOpen, setEarlierOpen] = useState(false);
  const [hiddenCandidates, setHiddenCandidates] = useState<Set<string>>(() => new Set());
  const [hiddenQuestions, setHiddenQuestions] = useState<Set<string>>(() => new Set());
  const [deletePending, setDeletePending] = useState(0);
  const hiddenCandidatesRef = useRef(hiddenCandidates);
  const hiddenQuestionsRef = useRef(hiddenQuestions);
  const picksRef = useRef(picked);
  const dataRef = useRef(data);
  hiddenCandidatesRef.current = hiddenCandidates;
  hiddenQuestionsRef.current = hiddenQuestions;
  picksRef.current = picked;
  dataRef.current = data;
  // #288: 把学生自己的勾选写回本次应用内存，重进时沿用；主动操作记录在 intakePickMemory 里跨挂载保留。
  useLayoutEffect(() => {
    if (!namespace) return;
    intakePickMemory.bind(namespace);
    if (switched) setPicked({});
    else intakePickMemory.replacePicks(storedPicks);
  }, [namespace, switched, storedPicks]);
  const inFlightCandidateIds = useRef(new Set<string>());
  const inFlightQuestionIds = useRef(new Set<string>());
  const deleteQueue = useRef(createDeleteQueue());
  const [toast, setToast] = useState<string | null>(null);
  const [toastMs, setToastMs] = useState(3000);
  const [finishing, setFinishing] = useState(false);
  // 局部加入和全局完成共用同步锁。React 状态只负责展示，连点和旧回调也要读到当前锁。
  const [submitGate] = useState(createSubmitGate);
  const submit = (work: () => Promise<void>) => submitGate.run(async () => {
    setFinishing(true);
    try { await work(); } finally { setFinishing(false); }
  });
  function guard<A extends unknown[]>(handler: (...args: A) => void): (...args: A) => void {
    return lockedWhileFinishing(submitGate.busy, handler);
  }
  const notify = (message: string, duration = 3000): void => {
    setToastMs(duration);
    setToast(message);
  };
  // #290：详情移出后回到录入页，一次性承接撤销；恢复与失败重试复用首页那套逻辑，同步防重。
  const undoSequence = useRef(0);
  const [undoToast, setUndoToast] = useState<{ id: number; message: string; undo?: string[] } | null>(null);
  const showUndo = (message: string, undo?: string[]): void => setUndoToast({ id: ++undoSequence.current, message, undo });
  const undo = (ids: string[]): Promise<void> => restoreRemoved(ids, api.restore, showUndo, reload);
  useRemovalTarget('/new', showUndo, reload);
  // #304：本页移出已入本题后的就地撤销；与 #290 的底部提示互不替换，首页承接同一份剩余时间。
  const intakeUndo = useIntakeRemovalUndo('/new', notify, reload);
  const [detailRequest, setDetailRequest] = useState<DetailRequest | null>(null);
  const [detailBody, setDetailBody] = useState<IntakeCandidateDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const contentRef = useRef<HTMLIonContentElement>(null);
  const [headerContent, setHeaderContent] = useState<HTMLIonContentElement | null>(null);
  const [headerTitle, setHeaderTitle] = useState<HTMLElement | null>(null);
  const headerCollapsed = useHeaderCollapse(headerContent, headerTitle);
  const bottomRef = useRef<HTMLDivElement>(null);
  const [dockPad, setDockPad] = useState(0);
  const seenFocus = useRef(new Set<string>());
  // #288: 拆分 / 合并导致无法一一对应时，提示重新选择；同一来源只提示一次。
  const ambiguousNotified = useRef(new Set<string>());
  const scrollerRef = useRef<HTMLElement | null>(null);
  const liveScroll = useRef(0);
  const savedScroll = useRef(0);
  // Freeze only while the sheet is open. A press that turns into a scroll must keep updating.
  const scrollFrozen = useRef(false);
  const detailToken = useRef(0);
  const setContent = useCallback((node: HTMLIonContentElement | null) => {
    contentRef.current = node;
    setHeaderContent(node);
    if (!node) return;
    let scroller: HTMLElement | undefined;
    let stop = false;
    const onScroll = (): void => { if (scroller && !scrollFrozen.current) liveScroll.current = scroller.scrollTop; };
    void node.getScrollElement().then(element => {
      if (stop || contentRef.current !== node) return;
      scroller = element;
      scrollerRef.current = element;
      liveScroll.current = element.scrollTop;
      element.addEventListener('scroll', onScroll, { passive: true });
    });
    return () => { stop = true; scroller?.removeEventListener('scroll', onScroll); };
  }, []);
  const uploading = uploads.some(entry => entry.state !== 'succeeded' && entry.state !== 'failed');
  const uploadedIds = useMemo(() => new Set(uploader.batchIds), [uploads]);
  // #288: 展开仍用 uploader.batchIds；自动预选另用上传队列持有的「当前活动批次」资格（内存态）。
  // 回执 / 完成 / 重试都会换这份快照的标识，配合 useUploads 的重渲染让预选效应跟着跑。
  const preselectIds = uploader.preselectPhotoIds;
  // 每张照片上「来源 → 唯一候选」的映射：主动勾选 / 取消按稳定来源记录，跨预览、正式与版本变更沿用。
  const sourceKeys = useMemo(() => {
    const map = new Map<string, Map<string, string>>();
    for (const photo of data?.photos ?? []) map.set(photo.id, uniqueSourceKeys(photo.candidates));
    return map;
  }, [data]);
  const pickKeyOf = (photoId: string, candidate: { id: string; sourceKey?: string }): string => stablePickKey(photoId, candidate, sourceKeys.get(photoId));

  useLayoutEffect(() => {
    if (!data) return;
    uploader.setMode(data.mode === 'materials' && data.draftNamespace ? { kind: 'materials', namespace: data.draftNamespace } : { kind: 'legacy' });
  }, [data]);
  // 还在找题、还在上传、或刚传完还没登记：每 3 秒取一次，只换数据不整页刷新。
  // 传完的照片会留在队列里直到点「完成」。只有全部列表或今天的第一页一定会收录它。
  const awaitingUpload = intakeWaitsForUpload(filter) && uploads.some(entry => entry.state === 'succeeded' && !!entry.photoId && !data?.photos.some(photo => photo.id === entry.photoId));
  const busy = !!data?.busy || uploading || awaitingUpload;
  // #393: 串行上传阶段（哪怕只剩一张）定时刷新让路给 POST；backoff / failed 不占线，重试间隙照常刷新。
  const sending = uploads.some(entry => entry.state === 'queued' || entry.state === 'preparing' || entry.state === 'uploading');
  useEffect(() => { refresh.update({ busy, sending }); }, [refresh, busy, sending]);
  useEffect(() => () => refresh.dispose(), [refresh]);
  useEffect(() => {
    const onVisibility = (): void => { if (document.visibilityState === 'visible') refresh.foreground(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [refresh]);
  // 上传拿到回执的那一刻要一份新读；首份快照不算，避免挂载时重复读。
  const seenSucceeded = useRef<Set<string> | null>(null);
  useEffect(() => {
    const current = new Set(uploads.filter(entry => entry.state === 'succeeded').map(entry => entry.key));
    const previous = seenSucceeded.current;
    seenSucceeded.current = current;
    if (!previous) return;
    for (const key of current) if (!previous.has(key)) { refresh.uploadSettled(); break; }
  }, [uploads, refresh]);

  const batchSize = uploadedIds.size + uploads.filter(entry => !entry.photoId).length;
  // 筛选切换后，上一份结果（全部或另一天）先不要当成这一次的列表。
  const listReady = intakeResponseMatches(filter, data);
  // #382: 列表没就绪时区分「还在加载」和「加载失败」。error 按当前筛选键归属，避免旧查询的错误污染新筛选；
  // retrying 按重试序号守卫，连点「再试一次」不会提前清除；3 秒后台轮询不走这里，不引起状态行闪烁。
  const retryTicket = useRef(0);
  const [retrying, setRetrying] = useState(false);
  const currentError = error && errorKey === filterKey ? error : null;
  const loadFailed = !listReady && !!currentError && !retrying;
  const retryLoad = (): void => {
    const ticket = ++retryTicket.current;
    setRetrying(true);
    void reload().finally(() => { if (retryTicket.current === ticket) setRetrying(false); });
  };
  const sourcePhotos: IntakePhoto[] = (listReady ? data?.photos : []) ?? [];
  const photos: IntakePhoto[] = hiddenCandidates.size || hiddenQuestions.size
    ? sourcePhotos.map(photo => {
      const candidates = hiddenCandidates.size ? photo.candidates.filter(candidate => !hiddenCandidates.has(candidate.id)) : photo.candidates;
      const questions = hiddenQuestions.size ? photo.questions.filter(question => !hiddenQuestions.has(question.id)) : photo.questions;
      return candidates.length === photo.candidates.length && questions.length === photo.questions.length ? photo : { ...photo, candidates, questions };
    })
    : sourcePhotos;
  // The session batch comes first; failed and still-finding photos stay expanded even when the
  // batch is gone (reopen in another browser). Only the remaining history folds away.
  // The batch keeps capture order; without one the newest photo expands, extras newest-first.
  // A multi-page group expands whole when any member is actionable. With the day filter the
  // server already sorted and paged that day's photos, so there is no batch/earlier split.
  const partition = filter.enabled
    ? { current: photos, earlier: [] as IntakePhoto[], batchCount: 0, extraIds: new Set<string>() }
    : partitionIntakePhotos(photos, uploadedIds, batchSize, listReady ? data?.groups ?? [] : []);
  const { current, earlier, batchCount, extraIds } = partition;
  // Expanded extras keep numbering monotonic: they continue after the batch (batchCount + position).
  const extraNumbers = intakeExtraNumbers(current, batchCount);
  const found = current.reduce((n, photo) => n + photo.questions.length, 0);
  // #216: recognised-wrong rows that are still waiting for an explicit pick are NOT filed yet;
  // the subtitle must say so instead of claiming 已加入错题本.
  const pendingWrong = current.reduce((n, photo) => n + photo.candidates.filter(candidate => !candidate.submitted && isFocusVerdict(readVerdict(candidate.verdict))).length, 0);
  const pendingUploads = uploads.filter(entry => !entry.photoId);
  // #382: 初次加载（或筛选切换）还没结果、也没失败时给一个加载指示，不再误报「还没有录入」。
  const initialLoading = !listReady && !loadFailed && pendingUploads.length === 0;
  const statusText = intakeStatusText({
    pendingUploads: pendingUploads.length,
    uploadsRemaining: pendingUploads.filter(entry => entry.state !== 'failed').length,
    listReady,
    loadFailed,
    dayFilter: filter.enabled,
    busy,
    counts: intakeActionableCounts(photos, uploadedIds),
    found,
    pendingWrong,
    expanded: current.length,
    dayTotal: data?.total ?? 0,
  });
  const capture = useCaptureSession();
  const selectLimit = data?.mode === 'legacy' ? INTAKE_SELECT_LIMIT.legacy : INTAKE_SELECT_LIMIT.materials;
  // #288: 只有展开的照片算「在当前列表」。折叠在「更早」里、或被日期筛选藏起的勾选都计入隐藏数，
  // 底栏提示行据此说明「其中 N 题不在当前列表，仍会保留」；数量与主按钮用的是同一份提交计划。
  useEffect(() => { if (!earlier.length) setEarlierOpen(false); }, [earlier.length]);
  const visiblePhotos = earlierOpen ? [...current, ...earlier] : current;
  const visibleKeys = new Set(visiblePhotos.flatMap(photo => photo.candidates.map(candidate => intakePickKey(photo.id, candidate.id))));
  // 「已选 N 题」和主按钮数的是同一份未提交勾选：已提交的在卡片上已有状态，不再计入；
  // 换日期筛选后看不见的照片上的勾选仍在计划里，仍会保留并提交。
  const finishPlan = intakeFinishPlan(picked, listReady ? data?.photos ?? [] : []);
  const finishCount = finishPlanCount(finishPlan);
  const totals = selectionTotals(Object.fromEntries(finishPlan.map(batch => [batch.photoId, batch.ids])), visibleKeys);
  // #128: the count lives in the main button; the separate line only shows for hidden picks.
  const selectedLine = intakeSelectedLine(totals.total, listReady ? totals.hidden : 0);
  const selectedText = selectedLine.text;
  // #357: 托盘里还有未上传的照片时，全局完成明确禁用并说明张数与出路；勾选状态行照常保留，局部加入不受影响。
  const stagedNotice = stagedPagesNotice(capture.pages.length);

  // 只丢掉这份列表里已经对不上的勾选。换筛选时看不见的照片留着，避免把别的页悄悄取消。
  // #288: 候选 id 变了（预览 → 正式、版本刷新）先把勾选按一一对应的来源迁过去；拆分 / 合并迁不动的提示重新勾选。
  useEffect(() => {
    if (!listReady || !data) return;
    const migrated = migratePhotoPicks(picksRef.current, data.photos, intakePickMemory.sources);
    for (const key of migrated.blocked) intakePickMemory.touch(key);
    for (const photo of data.photos) {
      intakePickMemory.sources.set(photo.id, photo.candidates.map(({ id, sourceKey }) => ({ id, sourceKey })));
    }
    for (const { photoId, key } of migrated.ambiguous) {
      const token = `${photoId}\u0000${key}`;
      if (ambiguousNotified.current.has(token)) continue;
      ambiguousNotified.current.add(token);
      notify('这道题有更新，请重新勾选。');
    }
    const flat = Object.fromEntries(Object.entries(migrated.picks).map(([id, set]) => [id, [...set]]));
    const result = prunePhotoPicks(flat, data.photos.map(photo => ({ id: photo.id, candidateIds: photo.candidates.map(candidate => candidate.id) })), !data.filter);
    if (!migrated.changed && !result.changed) return;
    setPicked(Object.fromEntries(Object.entries(result.picks).map(([id, ids]) => [id, new Set(ids)])));
  }, [data, listReady]);

  // #288: 默认建议只作用于当前未结束批次里成功回执确认的新照片；学生主动取消过的来源不再勾回。
  useEffect(() => {
    if (!listReady || !data) return;
    if (switched) return;
    setPicked(currentPicks => preselectBatchPicks(currentPicks, data.photos, preselectIds, intakePickMemory.touchedKeys(), hiddenCandidates, selectLimit));
  }, [data, hiddenCandidates, listReady, selectLimit, preselectIds, switched]);

  // A reload that still lists an id shows it again, except while that id's delete is in flight.
  // Ids the server dropped stay hidden so a slow list cannot paint them back.
  useEffect(() => {
    if (!data) return;
    const presentCandidates = new Set<string>();
    const presentQuestions = new Set<string>();
    for (const photo of data.photos) {
      for (const candidate of photo.candidates) presentCandidates.add(candidate.id);
      for (const question of photo.questions) presentQuestions.add(question.id);
    }
    for (const group of data.groups ?? []) {
      for (const candidate of group.candidates) presentCandidates.add(candidate.id);
      for (const question of group.questions) presentQuestions.add(question.id);
    }
    setHiddenCandidates(current => {
      const next = reconcileHidden(current, presentCandidates, inFlightCandidateIds.current);
      if (!next) return current;
      hiddenCandidatesRef.current = next;
      return next;
    });
    setHiddenQuestions(current => {
      const next = reconcileHidden(current, presentQuestions, inFlightQuestionIds.current);
      if (!next) return current;
      hiddenQuestionsRef.current = next;
      return next;
    });
  }, [data]);

  useLayoutEffect(() => {
    const node = bottomRef.current;
    if (!node) return;
    const apply = (): void => {
      const height = Math.ceil(node.getBoundingClientRect().height);
      const pad = height > 0 ? height + 12 : 0;
      setDockPad(current => current === pad ? current : pad);
      contentRef.current?.style.setProperty('--intake-dock', `${Math.max(pad, 320)}px`);
    };
    apply();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(apply);
    // Border box includes padding, so safe-area changes are measured. Content-box would miss them.
    try { observer.observe(node, { box: 'border-box' }); }
    catch { observer.observe(node); }
    return () => observer.disconnect();
  }, [capture.pages.length, deletePending, selectedText, listReady]);

  useEffect(() => {
    if (!listReady) return;
    const rows = [...document.querySelectorAll<HTMLElement>('[data-intake-focus="wrong"]')];
    const plan = focusScrollPlan(rows.map(row => row.dataset.candidateId ?? ''), seenFocus.current);
    for (const id of plan.remember) seenFocus.current.add(id);
    const row = plan.target ? rows.find(item => item.dataset.candidateId === plan.target) : undefined;
    if (!row) return;
    const bar = document.querySelector('.intake-bottom');
    const barTop = bar?.getBoundingClientRect().top ?? window.innerHeight;
    const box = row.getBoundingClientRect();
    const visible = box.height > 0 && box.top >= 0 && box.bottom <= barTop - 4;
    if (!visible) row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [data, listReady, dockPad]);

  const dismissBatch = async (photoId: string, ids: string[]): Promise<{ removed: string[]; failed: { id: string; message: string }[]; sent: string[] }> => {
    try {
      const result = await api.dismissCandidates(photoId, ids);
      return { ...result, sent: ids };
    } catch (caught) {
      // A busy list often bumps the revision. Retry once with the id the server now lists.
      if (!(caught instanceof RequestError) || caught.status !== 409 || caught.code !== 'revision_conflict' || !busy) throw caught;
      const fresh = await api.intake(listParams);
      const sent = ids.map(id => refreshedCandidateId(photoId, id, fresh));
      const result = await api.dismissCandidates(photoId, sent);
      return { ...result, sent };
    }
  };
  const enqueueDelete = (task: () => Promise<void>): void => {
    setDeletePending(count => count + 1);
    void deleteQueue.current.enqueue(task).finally(() => setDeletePending(count => Math.max(0, count - 1)));
  };
  const beginQuestionDelete = guard((id: string): void => {
    if (!id || inFlightQuestionIds.current.has(id)) return;
    inFlightQuestionIds.current.add(id);
    const next = new Set(hiddenQuestionsRef.current);
    next.add(id);
    hiddenQuestionsRef.current = next;
    setHiddenQuestions(next);
    enqueueDelete(async () => {
      let removed = false;
      try {
        const result = await api.discard([id]);
        if (result.failed[0]) notify(result.failed[0].message);
        removed = result.removed.includes(id);
        // #304：只有服务器确认移出了这道题才登记撤销，成功时刻起 6 秒，每题独立到期。
        if (removed) stageIntakeRemoval(id, Date.now());
      } catch (caught) {
        notify(caught instanceof Error ? caught.message : '没有移除');
      } finally {
        if (!removed) {
          setHiddenQuestions(current => {
            if (!current.has(id)) return current;
            const restored = new Set(current);
            restored.delete(id);
            hiddenQuestionsRef.current = restored;
            return restored;
          });
        }
        inFlightQuestionIds.current.delete(id);
      }
      await reload();
    });
  });
  const beginCandidateDelete = guard((requested: readonly CandidateDeleteBatch[]): void => {
    const batches = requested
      .map(batch => ({ photoId: batch.photoId, ids: batch.ids.filter(id => id && !inFlightCandidateIds.current.has(id)) }))
      .filter(batch => batch.photoId && batch.ids.length);
    if (!batches.length) return;
    const applied = applyCandidateHide(hiddenCandidatesRef.current, picksRef.current, batches);
    hiddenCandidatesRef.current = applied.hidden;
    picksRef.current = applied.picks;
    for (const batch of batches) for (const id of batch.ids) inFlightCandidateIds.current.add(id);
    setHiddenCandidates(applied.hidden);
    setPicked(applied.picks);
    const restorePicks = applied.restorePicks;
    enqueueDelete(async () => {
      const removed = new Set<string>();
      const failed = new Set<string>();
      const hideAlso: string[] = [];
      const failures: string[] = [];
      try {
        for (const batch of batches) {
          try {
            const result = await dismissBatch(batch.photoId, batch.ids);
            const matched = matchDismissResult(batch.ids, result.sent, result.removed);
            for (const id of matched.kept) removed.add(id);
            for (const id of matched.failed) failed.add(id);
            hideAlso.push(...matched.hideAlso);
            // HTTP 200 with nothing removed is the usual miss. Do not treat it as success.
            if (result.failed.length) failures.push(result.failed[0]?.message || '没有去掉');
          } catch (caught) {
            for (const id of batch.ids) failed.add(id);
            failures.push(caught instanceof Error ? caught.message : '没有去掉');
          }
        }
        if (failed.size || hideAlso.length) {
          setHiddenCandidates(current => {
            const next = new Set(current);
            for (const id of failed) next.delete(id);
            for (const id of hideAlso) next.add(id);
            hiddenCandidatesRef.current = next;
            return next;
          });
        }
        if (failed.size) {
          setPicked(current => {
            const next = restoreCandidateHide(new Set(), current, restorePicks, failed).picks;
            picksRef.current = next;
            return next;
          });
        }
        if (failures.length) notify(deleteFailureMessage(removed.size, failures), 8000);
      } finally {
        for (const batch of batches) for (const id of batch.ids) inFlightCandidateIds.current.delete(id);
      }
      await reload();
    });
  });
  const confirmDelete = guard((pending: PendingDelete, onConfirmed?: () => void): void => {
    const count = pending.kind === 'candidates' ? pending.batches.reduce((sum, batch) => sum + batch.ids.length, 0) : 0;
    if (pending.kind === 'candidates' && !count) return;
    const several = count > 1;
    void presentActionSheet({
      header: pending.kind === 'question' ? '把这道题移出错题本？' : several ? `去掉这 ${count} 道还没加入的题？` : '去掉这道还没加入的题？',
      subHeader: pending.kind === 'question' ? '原图保留，移出后可立即撤销。' : '只从录入列表移除，不会加入错题本。',
      buttons: [
        {
          text: pending.kind === 'question' ? '移出错题本' : '删除',
          role: 'destructive',
          handler: () => {
            onConfirmed?.();
            if (pending.kind === 'question') beginQuestionDelete(pending.id);
            else beginCandidateDelete(pending.batches);
          },
        },
        { text: '取消', role: 'cancel' },
      ],
    });
  });
  // 同一题组可以跨照片。每张成功后立即清除对应选择，不能等整组成功才清，也不能清掉同页其他题。
  const clearSubmitted = (photoId: string, ids: readonly string[]): void => {
    const gone = new Set(ids);
    for (const candidate of dataRef.current?.photos.find(photo => photo.id === photoId)?.candidates ?? []) {
      if (gone.has(candidate.id)) intakePickMemory.touch(pickKeyOf(photoId, candidate));
    }
    setPicked(current => ({
      ...current, [photoId]: new Set([...(current[photoId] ?? [])].filter(id => !gone.has(id))),
    }));
  };
  const include = guard((photo: IntakePhoto) => submit(async () => {
    const addable = new Set(orderCandidates(photo.candidates).filter(row => canAddCandidate(row.verdict) && !row.candidate.submitted).map(row => row.candidate.id));
    const ids = [...(picked[photo.id] ?? [])].filter(id => addable.has(id));
    if (!ids.length) return;
    if (ids.length > selectLimit) {
      notify(`一次最多加入 ${selectLimit} 道，多出来的请分批加入。`);
      return;
    }
    try {
      const result = await api.select(photo.id, ids);
      if (result.pending) notify(photo.progress?.stage === 'done' || photo.state === 'failed' ? '已保存选择；未通过校验的题暂未收录，请重试或补拍清楚的照片。' : `已保存 ${result.pending} 道选择，校验通过后会加入错题本。`);
      else if (result.skipped) notify(`${result.skipped} 道未加入，请查看更新后的题目再试。`);
      clearSubmitted(photo.id, ids);
    }
    catch (caught) { notify(caught instanceof Error ? caught.message : '没加进去'); }
    await reload();
  }));
  // 主按钮：先把没提交的勾选按照片逐张交给现有的 api.select，全部成功才 finishBatch 回首页。
  // 任何一张失败就留在录入页，保留那一张的勾选并提示原因。pending 照常算成功，提示带到首页显示。
  const finish = (): Promise<void | undefined> => submit(async () => {
    // #357: 托盘交给上传（take）后会被清空，只看托盘会漏掉请求中途交出去的照片：
    // 记下开跑时的上传 key，收尾前出现任何新 key（哪怕已传完）都留在录入页，不关批、不跳转。
    const uploadKeys = new Set(uploader.entries.map(entry => entry.key));
    const outcome = await finishIntake({
      plan: intakeFinishPlan(picksRef.current, listReady ? data?.photos ?? [] : []),
      selectLimit,
      select: (photoId, ids) => api.select(photoId, ids),
      // 校验什么时候结束由最新列表说了算：运行中刚校验完的照片要用「暂未收录」的文案，不能用按下按钮那一刻的旧状态。
      isTerminal: terminalLookup(() => dataRef.current?.photos),
      clearPicks: (photoId, ids) => {
        // #288: 这张已成功提交：撤销它的预选资格。部分失败时只保留未完成部分的建议，成功的不会又被勾回。
        uploader.revokePreselect(photoId);
        clearSubmitted(photoId, ids);
      },
      notify,
      finishBatch: () => {
        uploader.finishBatch();
        intakePickMemory.reset();
        setPicked({});
      },
      goHome: notice => navigate('/', { replace: true, state: notice ? { intakeNotice: notice } : null }),
      // #357: 读实时托盘而不是按下按钮那一刻的快照：请求中途新拍的照片也不能被完成/跳转丢下。
      stagedPages: () => captureSession.pages.length,
      uploadsAdded: () => uploader.entries.some(entry => !uploadKeys.has(entry.key)),
    });
    if (!outcome.finished) await reload();
  });
  const setPick = guard((photoId: string, id: string, selected: boolean): void => {
    const candidate = listedCandidate(dataRef.current, photoId, id);
    intakePickMemory.touch(pickKeyOf(photoId, candidate ?? { id }));
    const prev = picked[photoId] ?? new Set<string>();
    if (selected && !prev.has(id) && prev.size >= selectLimit) {
      notify(`一次最多加入 ${selectLimit} 道，多出来的请分批加入。`);
      return;
    }
    setPicked(currentPicks => {
      const set = currentPicks[photoId] ?? new Set<string>();
      if (set.has(id) === selected) return currentPicks;
      if (selected && set.size >= selectLimit) return currentPicks;
      const next = new Set(set);
      if (selected) next.add(id); else next.delete(id);
      return { ...currentPicks, [photoId]: next };
    });
  });
  const togglePage = guard((photo: IntakePhoto): void => {
    const rows = orderCandidates(photo.candidates).filter(row => canAddCandidate(row.verdict) && !row.candidate.submitted);
    const displayed = rows.map(row => row.candidate.id);
    for (const row of rows) intakePickMemory.touch(pickKeyOf(photo.id, row.candidate));
    const selected = [...(picked[photo.id] ?? [])];
    const result = selectDisplayedPage(selected, displayed, selectLimit, pagePickState(selected, displayed) === 'all' ? 'none' : 'all');
    if (result.truncated) notify(`一次最多加入 ${selectLimit} 道，多出来的请分批加入。`);
    setPicked(currentPicks => ({ ...currentPicks, [photo.id]: new Set(result.ids) }));
  });
  const openDetail = guard((photoId: string, candidate: IntakeCandidate, addable: boolean, source: string | null): void => {
    if (scrollerRef.current) liveScroll.current = scrollerRef.current.scrollTop;
    savedScroll.current = liveScroll.current;
    scrollFrozen.current = true;
    const token = ++detailToken.current;
    const mode = data?.mode === 'legacy' ? 'legacy' : 'materials';
    setDetailRequest({ photoId, candidateId: candidate.id, label: candidate.label, mode, crop: candidate.crop, source, addable });
    setDetailBody(null);
    setDetailError(null);
    if (mode === 'legacy') { setDetailLoading(false); return; }
    const parsed = MATERIALS_CANDIDATE.exec(candidate.id);
    if (!parsed) { setDetailLoading(false); setDetailError('这道题的识别信息不可用，请刷新后再试。'); return; }
    setDetailLoading(true);
      void (async () => {
        try {
          const body = await api.candidateDetail(parsed[1]!, Number(parsed[2]));
          if (token !== detailToken.current) return;
          if (body.id !== parsed[1] || body.revision !== Number(parsed[2])) throw new Error('题目已更新，请刷新后再试。');
          setDetailBody(body);
          setDetailLoading(false);
        } catch (caught) {
          if (token !== detailToken.current) return;
          setDetailError(caught instanceof Error ? caught.message : '没有读到这道题。');
          setDetailLoading(false);
        }
      })();
  });
  const requestCloseDetail = (): void => {
    detailToken.current += 1;
    setDetailRequest(null);
    setDetailLoading(false);
  };
  const detailCandidate = detailRequest ? listedCandidate(data, detailRequest.photoId, detailRequest.candidateId) : undefined;
  const detailSubmitted = detailCandidate?.submitted === true;
  // An already-open sheet must never apply the old version's toggle to a different row.
  useEffect(() => {
    if (!detailRequest || !listReady || !data || detailCandidate) return;
    requestCloseDetail();
    notify('题目已更新，请重新打开查看。');
  }, [data, detailRequest, detailCandidate, listReady]);
  const closeDetail = (): void => {
    requestCloseDetail();
    const top = savedScroll.current;
    scrollFrozen.current = false;
    const apply = (): void => { void contentRef.current?.getScrollElement().then(element => { element.scrollTop = top; }); };
    apply();
    window.setTimeout(apply, 50);
  };
  // #292: 单题删除收进详情底部。只有确认了题目身份才允许删：材料流程要详情读成功，旧流程要行仍在列表。
  // 加载中、加载失败或行已不在列表时禁止删除；关闭始终可用。确认后回列表，仍走原队列的乐观隐藏与失败恢复。
  const detailDeleteReady = !!detailRequest && !detailLoading && !detailError
    && (detailRequest.mode === 'legacy' || !!detailBody)
    && !!detailCandidate;
  const deleteDetailCandidate = guard((): void => {
    if (!detailRequest || !detailDeleteReady) return;
    const { photoId, candidateId } = detailRequest;
    confirmDelete({ kind: 'candidates', batches: [{ photoId, ids: [candidateId] }] }, requestCloseDetail);
  });

  /** One offered row, shared by the per-photo list and the grouped question card. #292: the stem leads —
   * a light first line carries the number, the verdict tag and 查看详情; the excerpt follows on up to two
   * lines at the full body width. The left checkbox alone expresses the pick. Rows whose text is missing,
   * reference a figure or are flagged for review get a readable crop on its own line; single delete lives
   * in the detail. #216: wrong/partial rows keep a restrained 错题 tag, right rows a muted 判为对 tag. */
  const renderCandidateRow = (row: OrderedCandidate<IntakeCandidate>, photoId: string, photo?: IntakePhoto): ReactNode => {
    const candidate = row.candidate;
    const process = processLabel(candidate.status);
    const addableRow = canAddCandidate(row.verdict);
    const checked = candidate.submitted || (picked[photoId]?.has(candidate.id) ?? false);
    const excerpt = candidate.excerpt.trim();
    return <div
      key={candidate.id}
      className={['intake-candidate', row.focus ? 'intake-candidate-focus' : '', row.verdict === 'right' ? 'intake-candidate-right' : ''].filter(Boolean).join(' ')}
      data-testid="pick-candidate"
      data-candidate-id={candidate.id}
      data-verdict={row.verdict ?? 'none'}
      data-intake-focus={row.focus ? 'wrong' : undefined}
    >
      <div className="intake-candidate-check">
        {addableRow ? <IonCheckbox
          className="intake-check"
          checked={checked}
          disabled={finishing || candidate.submitted}
          aria-label={`选择${candidate.label}`}
          data-testid="pick-checkbox"
          onIonChange={event => { if (event.detail.checked !== checked) setPick(photoId, candidate.id, event.detail.checked); }}
        /> : <span className="intake-check-spacer" aria-hidden="true" />}
      </div>
      <div className="intake-candidate-body">
        <div className="intake-candidate-head">
          <span className="intake-number" data-testid="intake-number">{candidate.label}</span>
          {row.focus ? <span className="intake-tag intake-tag-wrong" data-testid="intake-tag-wrong">错题</span> : null}
          {row.verdict === 'right' ? <span className="intake-tag intake-tag-right" data-testid="intake-tag-right">判为对</span> : null}
          {!row.focus && row.verdict !== 'right' && candidate.unanswered ? <span className="intake-tag intake-tag-unanswered" data-testid="intake-tag-unanswered">未作答</span> : null}
          <button type="button" className="intake-detail-button" data-testid="candidate-detail" aria-label={`查看${candidate.label}的详情`} disabled={finishing || !photoId} onClick={() => openDetail(photoId, candidate, addableRow, photo?.full ?? null)}>查看详情</button>
        </div>
        {excerpt ? <p className="intake-candidate-excerpt" data-testid="intake-excerpt">{excerpt}</p> : null}
        {process ? <p className="intake-candidate-note">{process}</p> : null}
        {candidate.submitted ? <p className="intake-candidate-note">{(photo?.progress?.stage === 'done' || photo?.state === 'failed') && candidate.status !== 'verified' ? '已选，暂未收录；请重试或补拍清楚的照片。' : '已选，校验通过后加入'}</p> : null}
        <CandidateVisual candidate={candidate} />
      </div>
    </div>;
  };

  /** #216: 「识别为错题」 first, a divider, then 「其他题」. An empty group omits its heading and the
   * divider; a page with no decided verdict yet (in progress, or no marks) keeps the flat list. */
  const renderCandidateGroups = (candidates: readonly IntakeCandidate[], photoIdOf: (candidate: IntakeCandidate) => string, photoOf: (photoId: string) => IntakePhoto | undefined): ReactNode => {
    const groups = verdictGroups(candidates);
    const rows = (list: OrderedCandidate<IntakeCandidate>[]) => list.map(row => {
      const photoId = photoIdOf(row.candidate);
      return renderCandidateRow(row, photoId, photoOf(photoId));
    });
    if (!showsVerdictGroups(groups)) return rows([...groups.wrong, ...groups.other]);
    return <>
      {groups.wrong.length ? <div className="intake-group-heading intake-group-heading-wrong" data-testid="intake-group-wrong">识别为错题</div> : null}
      {rows(groups.wrong)}
      {groups.wrong.length && groups.other.length ? <div className="intake-group-divider" data-testid="intake-group-divider" role="separator" aria-orientation="horizontal" /> : null}
      {groups.other.length ? <div className="intake-group-heading" data-testid="intake-group-other">其他题</div> : null}
      {rows(groups.other)}
    </>;
  };

  const renderPhoto = (photo: IntakePhoto, index: number): ReactNode => {
    // Batch photos are numbered in capture order; expanded extras continue after the batch
    // (batchCount + position) so the headings stay monotonic. data-testid keeps photo.number.
    const shownNumber = filter.enabled || batchCount <= 1
      ? photo.number
      : extraIds.has(photo.id) ? (extraNumbers.get(photo.id) ?? photo.number) : index + 1;
    const ordered = orderCandidates(photo.candidates);
    const displayed = ordered.filter(row => canAddCandidate(row.verdict) && !row.candidate.submitted).map(row => row.candidate.id);
    const addable = new Set(ordered.filter(row => canAddCandidate(row.verdict) && !row.candidate.submitted).map(row => row.candidate.id));
    const selected = [...(picked[photo.id] ?? [])].filter(id => addable.has(id));
    const pickState = pagePickState(selected, displayed);
    return <section key={photo.id} className="intake-photo" data-testid={`photo-row-${photo.number}`} data-state={photo.state}>
      <IonList inset lines="full">
        <IonItem lines="full" className="intake-head" detail={false}>
          <a slot="start" className="intake-thumb" href={photo.full} target="_blank" rel="noreferrer" aria-label="查看原图"><img src={photo.thumb} alt="" loading="lazy" /></a>
          <IonLabel><h2>第 {shownNumber} 张{photo.questions.length ? ` · ${photo.questions.length} 道` : ''}</h2><p>{timeLabel(photo.takenAt)} · {photo.statusText}</p></IonLabel>
          {displayed.length ? <button
            slot="end"
            type="button"
            className="intake-page-toggle"
            disabled={finishing}
            data-testid="pick-page"
            aria-pressed={pickState === 'all' ? 'true' : pickState === 'some' ? 'mixed' : 'false'}
            aria-label={pickState === 'all' ? `取消全选第 ${shownNumber} 张` : `全选第 ${shownNumber} 张`}
            onClick={() => togglePage(photo)}
          >{pickState === 'all' ? '取消全选' : '全选本页'}</button> : null}
          {['finding', 'located', 'enriching'].includes(photo.state) || photo.grading === true ? <IonSpinner slot="end" name="lines-small" /> : null}
        </IonItem>
        {photo.questions.map(question => <IonItemSliding key={question.id}>
          <IonItem button detail={false} className="intake-row" data-testid="intake-question" onClick={() => navigate(`/q/${question.id}`)}>
            <img slot="start" className="row-thumb" src={question.thumb} alt="" loading="lazy" />
            <IonLabel><h3>{question.label ? <span className="intake-number" data-testid="intake-number">{question.label}</span> : null}{question.excerpt || '题目文字暂不可用'}</h3><p>{question.chapter} <span className="intake-tag intake-tag-filed" data-testid="intake-filed-tag">已加入</span></p></IonLabel>
            <button slot="end" type="button" className="intake-delete-button" data-testid="question-delete" aria-label={`移出错题本：${question.excerpt || '这道题'}`}
              onClick={event => { event.preventDefault(); event.stopPropagation(); confirmDelete({ kind: 'question', id: question.id }); }}>移出</button>
          </IonItem>
          <IonItemOptions side="end"><IonItemOption color="danger" data-testid="question-swipe-delete" aria-label="移出错题本" onClick={() => beginQuestionDelete(question.id)}>移出</IonItemOption></IonItemOptions>
        </IonItemSliding>)}
        {photo.candidates.length ? <>
          <div className="intake-candidates">
            {renderCandidateGroups(photo.candidates, () => photo.id, () => photo)}
          </div>
          <div className="intake-actions">
            <IonButton fill="clear" color="danger" size="default" disabled={finishing || !selected.length} data-testid="candidate-delete-selected" onClick={() => confirmDelete({ kind: 'candidates', batches: [{ photoId: photo.id, ids: selected }] })}>删除所选</IonButton>
            <IonButton fill="clear" size="default" className="intake-local-submit" disabled={finishing || !selected.length} onClick={() => void include(photo)} data-testid="pick-submit">{localSubmitLabel('page', selected.length)}</IonButton>
          </div>
        </> : null}
        {photo.failure ? <IonItem lines="none" className="intake-failure">
          <IonLabel className="ion-text-wrap"><p className="tone-red">{photo.failure.detail}</p><TraceBadge trace={photo.trace} /></IonLabel>
          {photo.failure.retryable ? <IonButton slot="end" fill="clear" onClick={() => { void api.retry(photo.id).then(reload).catch(caught => notify(caught instanceof Error ? caught.message : '没重试成功')); }}>重试</IonButton> : null}
          {data?.mode === 'legacy' ? <IonButton slot="end" fill="clear" color="medium" onClick={guard(() => { void api.dismiss(photo.id).then(reload); })}>不要了</IonButton> : null}
        </IonItem> : <TraceBadge trace={photo.trace} className="trace-badge-row" />}
      </IonList>
    </section>;
  };

  const renderGroup = (group: IntakeGroup): ReactNode => {
    const ordered = orderCandidates(group.candidates);
    const addable = ordered.filter(row => canAddCandidate(row.verdict) && !row.candidate.submitted).map(row => row.candidate);
    const selected = addable.filter(candidate => picked[candidate.photoId ?? '']?.has(candidate.id));
    const displayed = addable.map(candidate => candidate.id);
    const pickState = pagePickState(selected.map(candidate => candidate.id), displayed);
    const failedPhotos = failedGroupPhotos(group.photoIds, photos);
    const toggleGroup = guard((): void => {
      const clearing = pickState === 'all';
      const byPhoto = new Map<string, string[]>();
      for (const candidate of addable) {
        if (!candidate.photoId) continue;
        intakePickMemory.touch(pickKeyOf(candidate.photoId, candidate));
        byPhoto.set(candidate.photoId, [...(byPhoto.get(candidate.photoId) ?? []), candidate.id]);
      }
      setPicked(currentPicks => {
        const next = { ...currentPicks };
        for (const [photoId, ids] of byPhoto) {
          const result = selectDisplayedPage([...(currentPicks[photoId] ?? [])], ids, selectLimit, clearing ? 'none' : 'all');
          if (result.truncated) notify(`一次最多加入 ${selectLimit} 道，多出来的请分批加入。`);
          next[photoId] = new Set(result.ids);
        }
        return next;
      });
    });
    const includeGroup = guard(() => submit(async () => {
      const byPhoto = new Map<string, string[]>();
      for (const candidate of selected) {
        if (!candidate.photoId) continue;
        byPhoto.set(candidate.photoId, [...(byPhoto.get(candidate.photoId) ?? []), candidate.id]);
      }
      if ([...byPhoto.values()].some(ids => ids.length > selectLimit)) {
        notify(`一次最多加入 ${selectLimit} 道，多出来的请分批加入。`);
        return;
      }
      try {
        for (const [photoId, ids] of byPhoto) {
          const result = await api.select(photoId, ids);
          if (result.pending) notify(`已保存 ${result.pending} 道选择，校验通过后会加入错题本。`);
          else if (result.skipped) notify(`${result.skipped} 道未加入，请查看更新后的题目再试。`);
          clearSubmitted(photoId, ids);
        }
      } catch (caught) { notify(caught instanceof Error ? caught.message : '没加进去'); }
      await reload();
    }));
    // #372：1–2 张缩略图仍内联在标题行；≥3 张时同一条 .intake-thumbs 移到标题行正下方、失败提示之上，
    // 成为可触摸横滑的独立条（键盘可聚焦），320px 下 15 张也不挤占标题/状态/全选本题。顺序与尺寸不变。
    const manyThumbs = group.thumbs.length >= 3;
    const thumbs = group.thumbs.length ? <div
      slot={manyThumbs ? undefined : 'start'}
      className={manyThumbs ? 'intake-thumbs intake-thumbs-strip' : 'intake-thumbs'}
      tabIndex={manyThumbs ? 0 : undefined}
      role={manyThumbs ? 'group' : undefined}
      aria-label={manyThumbs ? `本题照片，共 ${group.thumbs.length} 张，可左右滑动查看` : undefined}
    >{group.thumbs.map(thumb => <img key={thumb.src} src={thumb.src} alt="" />)}</div> : null;
    return <section key={group.id} className="intake-photo" data-testid="intake-question-card" data-question={group.title}>
      <IonList inset lines="full">
        <IonItem lines="full" className="intake-head" detail={false}>
          {manyThumbs ? null : thumbs}
          <IonLabel><h2>{group.title}</h2><p data-testid="intake-group-status">{group.grading ? `${group.status} · AI 正在批改` : group.status}</p></IonLabel>
          {displayed.length ? <button
            slot="end"
            type="button"
            className="intake-page-toggle"
            disabled={finishing}
            data-testid="pick-page"
            aria-pressed={pickState === 'all' ? 'true' : pickState === 'some' ? 'mixed' : 'false'}
            aria-label={pickState === 'all' ? `取消全选${group.title}` : `全选${group.title}`}
            onClick={toggleGroup}
          >{pickState === 'all' ? '取消全选' : '全选本题'}</button> : null}
          {group.grading === true ? <IonSpinner slot="end" name="lines-small" /> : null}
        </IonItem>
        {manyThumbs ? thumbs : null}
        {failedPhotos.map(photo => <IonItem key={photo.id} lines="none" className="intake-failure" data-testid="intake-group-failure">
          <IonLabel className="ion-text-wrap"><p className="tone-red">{photo.failure?.detail}</p><TraceBadge trace={photo.trace} /></IonLabel>
          {photo.failure?.retryable ? <IonButton slot="end" fill="clear" data-testid="intake-group-retry" onClick={() => { void api.retry(photo.id).then(reload).catch(caught => notify(caught instanceof Error ? caught.message : '没重试成功')); }}>重试</IonButton> : null}
        </IonItem>)}
        {group.questions.map(question => <IonItemSliding key={question.id}>
          <IonItem button detail={false} className="intake-row" data-testid="intake-question" onClick={() => navigate(`/q/${question.id}`)}>
            <img slot="start" className="row-thumb" src={question.thumb} alt="" loading="lazy" />
            <IonLabel><h3>{question.label ? <span className="intake-number" data-testid="intake-number">{question.label}</span> : null}{question.excerpt || '题目文字暂不可用'}</h3><p>{question.chapter} <span className="intake-tag intake-tag-filed" data-testid="intake-filed-tag">已加入</span></p></IonLabel>
          </IonItem>
        </IonItemSliding>)}
        {group.candidates.length ? <>
          <div className="intake-candidates">
            {renderCandidateGroups(group.candidates, candidate => candidate.photoId ?? '', photoId => photos.find(item => item.id === photoId))}
          </div>
          <div className="intake-actions">
            <IonButton fill="clear" color="danger" size="default" disabled={finishing || !selected.length} data-testid="candidate-delete-selected" onClick={() => {
              const batches = batchesByPhoto(selected);
              if (!batches.length) return;
              if (batches.some(batch => batch.ids.length > selectLimit)) {
                notify(`一次最多去掉 ${selectLimit} 道，多出来的请分批去掉。`);
                return;
              }
              confirmDelete({ kind: 'candidates', batches });
            }}>删除所选</IonButton>
            <IonButton fill="clear" size="default" className="intake-local-submit" disabled={finishing || !selected.length} onClick={() => void includeGroup()} data-testid="pick-submit">{localSubmitLabel('group', selected.length)}</IonButton>
          </div>
        </> : null}
      </IonList>
    </section>;
  };

  const groups = (listReady ? data?.groups ?? [] : []).map(group => {
    if (!hiddenCandidates.size) return group;
    const candidates = group.candidates.filter(candidate => !hiddenCandidates.has(candidate.id));
    return candidates.length === group.candidates.length ? group : { ...group, candidates };
  });
  const groupedPhotoIds = new Set(groups.flatMap(group => group.photoIds));
  const currentIds = new Set(current.map(photo => photo.id));
  const currentGroups = groups.filter(group => group.photoIds.some(id => currentIds.has(id)));
  const earlierGroups = groups.filter(group => !currentGroups.includes(group) && group.photoIds.some(id => earlier.some(photo => photo.id === id)));

  if (error?.code === 'stage_required') return <StageGate onChosen={() => void reload()} />;

  return <IonPage>
    <IonHeader className={`ios-nav-header intake-floating-header ion-no-border${headerCollapsed ? ' is-scrolled' : ''}`} aria-hidden={!headerCollapsed}>
      <IonToolbar>
        <IonButtons slot="start"><IonButton fill="clear" onClick={() => navigate('/')} aria-label="返回错题本" data-testid="intake-back"><IonIcon icon={chevronBack} slot="start" />错题本</IonButton></IonButtons>
        <IonTitle className="ios-nav-title">录入</IonTitle>
      </IonToolbar>
    </IonHeader>
    <IonContent fullscreen className="intake" ref={setContent}>
      <div className="intake-top">
        <h1 ref={setHeaderTitle}>录入</h1>
        <p className="muted intake-status" role="status">
          {initialLoading ? <IonSpinner name="lines-small" aria-hidden="true" data-testid="intake-loading-spinner" /> : null}
          <span>{statusText}</span>
        </p>
      </div>
      <IonList inset lines="full" className="intake-filter">
        <IonItem>
          <IonLabel>按日期筛选</IonLabel>
          <IonToggle slot="end" checked={filter.enabled} aria-label="按日期筛选" data-testid="day-filter-toggle"
            onIonChange={event => { if (event.detail.checked !== filter.enabled) dispatchFilter({ type: 'toggle', enabled: event.detail.checked }); }} />
        </IonItem>
        {filter.enabled ? <IonItem lines="none">
          <IonLabel>上传日</IonLabel>
          <input slot="end" type="date" value={filter.day} aria-label="上传日期" data-testid="day-filter-date"
            onChange={event => dispatchFilter({ type: 'day', day: event.target.value })} />
        </IonItem> : null}
      </IonList>
      {pendingUploads.length ? <IonList inset lines="full" className="upload-list">
        {pendingUploads.map(entry => <IonItem key={entry.key} className="intake-head" detail={false} data-upload-state={entry.state}>
          {entry.previewUrl ? <img slot="start" className="intake-thumb" src={entry.previewUrl} alt="" /> : null}
          <IonLabel><h2>{entry.name}</h2><p className={entry.state === 'failed' ? 'tone-red' : undefined}>{entry.message}</p></IonLabel>
          {entry.state === 'preparing' || entry.state === 'uploading' || entry.state === 'backoff' ? <IonSpinner slot="end" name="lines-small" /> : null}
        </IonItem>)}
        {pendingUploads.some(entry => entry.state === 'failed' && entry.retryable) ? <IonItem lines="none"><IonButton slot="end" fill="clear" onClick={() => uploader.retry()} data-testid="upload-retry">再试一次</IonButton></IonItem> : null}
      </IonList> : null}
      {currentError ? <Problem message={currentError.message} requestId={currentError.requestId} onRetry={retryLoad} /> : null}
      {filter.enabled && listReady && !busy && !photos.length && !currentError ? <div className="intake-day-empty" data-testid="day-filter-empty">
        <b>这一天没有上传的材料</b>
        <p>换一天看看，或关掉筛选看全部。</p>
      </div> : null}
      <PaperDirectories photos={current} />
      {currentGroups.map(renderGroup)}
      {current.filter(photo => !groupedPhotoIds.has(photo.id)).map(renderPhoto)}
      {filter.enabled && listReady && ((data?.page ?? 0) > 0 || data?.hasMore) ? <div className="intake-pager">
        <IonButton fill="clear" disabled={!filter.page} data-testid="day-filter-prev" onClick={() => dispatchFilter({ type: 'page', page: filter.page - 1 })}>上一页</IonButton>
        <IonButton fill="clear" disabled={!data?.hasMore} data-testid="day-filter-next" onClick={() => dispatchFilter({ type: 'page', page: filter.page + 1 })}>下一页</IonButton>
      </div> : null}
      {earlier.length ? <details className="intake-earlier" open={earlierOpen} onToggle={event => setEarlierOpen(event.currentTarget.open)}><summary><span>更早的 {earlier.length} 张</span><IonIcon icon={chevronForward} className="intake-earlier-chevron" aria-hidden="true" /></summary>
        <PaperDirectories photos={earlier} alreadyShown={current} />
        {earlierGroups.map(renderGroup)}{earlier.filter(photo => !groupedPhotoIds.has(photo.id)).map(renderPhoto)}</details> : null}
      <div className="bottom-space intake-space" data-testid="intake-scroll-pad" style={dockPad > 0 ? { height: dockPad } : undefined} />
      <div className="intake-bottom" ref={bottomRef}>
        {deletePending > 0 ? <p className="intake-delete-progress" role="status" aria-live="polite" aria-busy="true" data-testid="intake-delete-progress"><IonSpinner name="lines-small" /> 正在删除…</p> : null}
        {finishing ? <p className="intake-delete-progress" role="status" aria-live="polite" aria-busy="true" data-testid="intake-finish-progress"><IonSpinner name="lines-small" /> 正在加入…</p> : null}
        {intakeUndo.count > 0 ? <IntakeRemovalUndo count={intakeUndo.count} onUndo={intakeUndo.undo} /> : null}
        <p className={selectedLine.visible ? 'intake-selected' : 'intake-selected intake-selected-quiet'} role="status" data-testid="intake-selected">{selectedText}</p>
        {stagedNotice ? <p className="intake-selected" role="status" data-testid="intake-staged-notice">{stagedNotice}</p> : null}
        <div className="intake-bar">
          <CaptureDock placement="inline" />
          <IonButton shape="round" size="large" className="intake-done" disabled={finishing || !!stagedNotice} onClick={() => { void finish(); }} data-testid="intake-done" aria-label={finishButtonAriaLabel(finishCount, capture.pages.length)}><IonIcon icon={checkmark} slot="start" />{finishButtonLabel(finishCount)}</IonButton>
        </div>
      </div>
      <IonToast isOpen={!!toast} message={toast ?? ''} duration={toastMs} onDidDismiss={() => setToast(null)} />
      {/* #290：详情移出后返回这里的一次性撤销，6 秒、从可见时开始计时；恢复失败再给一次重试入口。 */}
      {undoToast && <IonToast key={undoToast.id} isOpen message={undoToast.message} duration={6000} position="bottom"
        onDidDismiss={() => setUndoToast(current => current === undoToast ? null : current)}
        buttons={undoToast.undo ? [{ text: '撤销', handler: () => { void undo(undoToast.undo!); } }] : []} />}
      <CandidateDetailModal
        open={!!detailRequest}
        title={detailRequest?.label ?? '题目'}
        loading={detailLoading}
        error={detailError}
        detail={detailBody}
        previewCrop={detailRequest?.mode === 'materials' ? detailRequest.crop : null}
        legacy={detailRequest?.mode === 'legacy' ? { crop: detailRequest.crop, source: detailRequest.source } : null}
        selected={detailSubmitted || !!(detailRequest && picked[detailRequest.photoId]?.has(detailRequest.candidateId))}
        terminal={!!detailRequest && photos.some(p => p.id === detailRequest.photoId && (p.progress?.stage === 'done' || p.state === 'failed'))}
        submitted={detailSubmitted}
        addable={detailRequest?.addable !== false}
        onToggleSelected={selected => { if (detailRequest) setPick(detailRequest.photoId, detailRequest.candidateId, selected); }}
        onDelete={deleteDetailCandidate}
        deleteDisabled={!detailDeleteReady}
        onRequestClose={requestCloseDetail}
        onClosed={closeDetail}
      />
    </IonContent>
  </IonPage>;
}
