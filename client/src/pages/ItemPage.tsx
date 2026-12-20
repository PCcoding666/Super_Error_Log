import {
  IonActionSheet, IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonIcon, IonInput, IonItem, IonLabel, IonList, IonModal, IonPage, IonPopover, IonSelect, IonSelectOption,
  IonSkeletonText, IonSpinner, IonTextarea, IonTitle, IonToast, IonToolbar,
} from '@ionic/react';
import { alertCircleOutline, cameraOutline, chevronBack, createOutline, ellipsisHorizontal } from 'ionicons/icons';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ItemPhotoPreview, ItemPhotoThumb, PhotoViewerBody } from '../components/ItemImages';
import { Problem } from '../components/Problem';
import { StageGate } from '../components/StageGate';
import { TraceBadge } from '../components/TraceBadge';
import type { ItemAnswerPhoto, ItemExplainer, ItemImage, ItemInsight, ItemTrace } from '../../../src/web/apiTypes';
import { preloadAnswerText, SolutionModal, TraceAnswer } from '../components/SolutionModal';
import { StemText } from '../components/StemText';
import { TextEditModal, type TextEdit } from '../components/TextEditModal';
import { VoiceButton } from '../components/VoiceButton';
import { api, RequestError } from '../lib/api';
import { detailOrigin, stageRemoval } from '../lib/detailRemoval';
import { useLoad } from '../lib/hooks';
import { RemarkSaver, type RemarkStatus } from '../lib/remarkSave';
import { useImageLoads } from '../lib/imageRetry';
import { compareSources } from '../lib/questionCompare';
import { useHeaderCollapse } from '../lib/useHeaderCollapse';
import { prepare } from '../lib/uploader';

/** 讲解视频播放器按需加载：学生点开才下载这一块（动画引擎 + 音频解码）。 */
const ExplainerPlayer = lazy(() => import('../explainer/ExplainerPlayer'));

/** 解答在后台排队生成：打开着详情页就每 4 秒看一眼，最多看 10 分钟。 */
const POLL_MS = 4000;
const MAX_POLLS = 150;
const PENDING = new Set<ItemInsight['state']>(['none', 'queued', 'generating']);
const REMARK_STATUS: Record<RemarkStatus, string> = { idle: '', dirty: '未保存', saving: '保存中…', saved: '已保存', failed: '未保存' };
const WORK_HINT = '只能把认错的字改回纸上实际写的，不能改成正确答案。';
const TEXT_HINT = '对照照片，把认错的地方改过来。改完 AI 会按新的内容重新解。';

/**
 * 题目详情：可靠纯文字题（服务端 textOnly 正面确认）题干在前，原卷收成紧邻的小缩略入口，点一次进整页大图；
 * 依赖图形、低置信、缺字或证据不足的题保持整张原图在前（点开是应用内大图，左上角返回），题干在后（识别错了可以改）。下面几块：
 * 你写的、批改痕迹（点开看转写、逐段改）；章节与知识点（点按修改分类）；
 * 正确答案（AI 在后台解好的答案、Markdown 解题过程、交互图；也可以拍照录入答案）；讲解视频；
 * AI 判断（收录批改的对错和理由，只读、仅供参考，没有结果时不显示，历史判断单独标注）；
 * 我的笔记（学生自己写的自由笔记，打字或「按一下说」都行；AI 不推测错因、不代写、不写进笔记）。
 * 右上角「…」里是修改分类、材料来源、移除。
 */
export function ItemPage(): ReactNode {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { data, error, reload } = useLoad(() => api.item(id), [id]);
  const [contentEl, setContentEl] = useState<HTMLIonContentElement | null>(null);
  const [titleEl, setTitleEl] = useState<HTMLElement | null>(null);
  const headerCollapsed = useHeaderCollapse(contentEl, titleEl);
  const [sheet, setSheet] = useState<'confirm' | null>(null);
  const [editing, setEditing] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [values, setValues] = useState<{ grade: string; subject: string; chapter: string } | null>(null);
  // 正在编辑的学段 × 学科对应的章节候选；换了学段或学科，原来填的章节若不在新候选里就清空，免得把数学章节存成物理的。
  const chapters = values ? data?.category.chapterOptions.find(option => option.grade === values.grade && option.subject === values.subject)?.chapters ?? [] : [];
  const retarget = (next: { grade: string; subject: string; chapter: string }): void => {
    const options = data?.category.chapterOptions.find(option => option.grade === next.grade && option.subject === next.subject)?.chapters ?? [];
    setValues(options.includes(next.chapter) ? next : { ...next, chapter: '' });
  };
  const [traceKind, setTraceKind] = useState<'work' | 'marking' | null>(null);
  // 关闭引导时保留原内容，避免收起动画中闪出答案。
  const [solution, setSolution] = useState({ open: false, guided: false });
  const [textEdit, setTextEdit] = useState<TextEdit | null>(null);
  const [deleting, setDeleting] = useState<ItemAnswerPhoto | null>(null);
  const [menuEvent, setMenuEvent] = useState<Event | null>(null);
  // 大图：关闭时只收起弹层、保留 viewing，收起动画里图片不会先消失。
  const [viewing, setViewing] = useState<ItemImage | null>(null);
  const [viewerOpen, setViewerOpen] = useState(false);
  const view = (image: ItemImage): void => { setViewing(image); setViewerOpen(true); };
  // #303 每张原图/答案照片按题目×预览/全屏×原始地址独立记录加载失败与重试，后台轮询不清除、不主动重发。
  const imageLoads = useImageLoads(id);
  // 同组件切 /s/q/:id 时 useLoad 还留着上一题的数据：编辑会话和大图都属于上一题，换题立即收起，
  // 旧 save 闭包不会拿着新题的图片出现；同题轮询刷新不触发（编辑对象保持稳定）。取消/保存成功仍走 onClose。
  useEffect(() => {
    setTextEdit(null);
    setViewerOpen(false);
  }, [id]);
  // Ionic 会把离开的详情页继续挂在 outlet 里：旧实例的 useParams/ref 仍停在旧题，靠它们拦不住旧 save。
  // 只有浏览器当前地址能说明这页是不是学生正在看的详情（尾斜杠可有可无，query/hash 无关）。
  // useLoad 只有一个共享代数计数，旧闭包的 stale reload 会把旧题数据顶到新路由上，换题后必须拦住。
  const isActiveDetail = (): boolean => window.location.pathname.replace(/\/$/, '') === `/s/q/${encodeURIComponent(id)}`;

  // AI 解答：服务器在后台排队做。打开时还没轮到就请它排到最前（不会马上调用模型）；还没好就隔一会儿看一眼，离开页面就停。
  const [insight, setInsight] = useState<ItemInsight | null>(null);
  const [tick, setTick] = useState(0);
  const requestedFor = useRef('');
  const polls = useRef(0);
  useEffect(() => { if (data) setInsight(data.insight); }, [data]);
  useEffect(() => { preloadAnswerText(); }, []);
  useEffect(() => {
    // 没轮到或排着（含失败后等自动再试）都告诉服务器一声：服务器重启过也能接着排。
    if ((insight?.state !== 'none' && insight?.state !== 'queued') || requestedFor.current === id) return;
    requestedFor.current = id;
    api.requestInsight(id).then(setInsight, () => undefined);
  }, [insight, id]);
  const readingPhotos = data?.answerPhotos.some(photo => photo.status === 'reading') ?? false;
  const pending = !!insight && PENDING.has(insight.state);
  useEffect(() => {
    if ((!pending && !readingPhotos) || polls.current >= MAX_POLLS) return;
    const timer = setTimeout(() => {
      polls.current += 1;
      // 拍的答案还在识别就整页刷新（识别完会影响解答）；否则只问解答。网络抖一下就下一轮再问。
      if (readingPhotos) void reload().finally(() => setTick(value => value + 1));
      else api.insight(id).then(setInsight, () => setTick(value => value + 1));
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [pending, readingPhotos, insight, data, id, reload, tick]);
  const retryInsight = (): void => {
    polls.current = 0;
    setInsight({ state: 'queued' });
    api.requestInsight(id, true).then(setInsight, () => setInsight({ state: 'failed', message: '暂时连不上，稍后再试。', retryable: true }));
  };

  // 讲解视频：服务器在后台排队写脚本、配音。和解答一样每 4 秒看一眼，最多看 10 分钟；学生点开才加载播放器。
  const [explainer, setExplainer] = useState<ItemExplainer | null>(null);
  const [playerOpen, setPlayerOpen] = useState(false);
  const explainerPolls = useRef(0);
  // 解答就绪前讲解块是「AI 解答好了才能生成」；解答一旦就绪要再问一次讲解状态，否则停在旧状态。
  const insightReady = insight?.state === 'ready';
  useEffect(() => {
    if (!data) return;
    explainerPolls.current = 0;
    api.explainer(id).then(setExplainer, () => undefined);
  }, [data, id, insightReady]);
  const explainerPending = explainer?.state === 'queued' || explainer?.state === 'generating';
  useEffect(() => {
    if (!explainerPending || explainerPolls.current >= MAX_POLLS) return;
    const timer = setTimeout(() => {
      explainerPolls.current += 1;
      api.explainer(id).then(setExplainer, () => setTick(value => value + 1));
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [explainerPending, explainer, id, tick]);
  const requestExplainer = (retry: boolean): void => {
    explainerPolls.current = 0;
    api.requestExplainer(id, retry).then(setExplainer, () => setExplainer({ state: 'failed', message: '暂时连不上，稍后再试。', retryable: true, remainingToday: 0 }));
  };

  // 我的笔记：停笔 1 秒、失焦、语音追加或点「重试」都交给串行保存器；失败保留草稿、可原地重试（#302）。
  const [remark, setRemark] = useState('');
  const [remarkStatus, setRemarkStatus] = useState<RemarkStatus>('idle');
  const saverRef = useRef<RemarkSaver | null>(null);
  if (!saverRef.current) saverRef.current = new RemarkSaver({ save: (itemId, text) => api.remark(itemId, text), onStatus: setRemarkStatus });
  const saver = saverRef.current;
  useEffect(() => {
    // 只在数据确实属于当前题目时绑定；换题才重置草稿，同题 refetch / 重渲染不覆盖学生正在写的内容。
    if (!data || data.item.id !== id) return;
    if (saver.bind(id, data.remark.text)) setRemark(data.remark.text);
  }, [data, id, saver]);
  const editRemark = (text: string): void => { setRemark(text); saver.edit(text); };
  // 语音转出来的文字接在已有笔记后面，马上存。
  const appendSpoken = (text: string): void => {
    const current = saver.latestText;
    const next = (current.trim() ? `${current.replace(/\s+$/, '')}\n${text}` : text).slice(0, 1000);
    editRemark(next);
    saver.flush();
  };
  // 离开页面时还有没存好（尚未提交或已失败）的就补发一次。
  useEffect(() => () => saver.leave(), [saver]);

  // 改识别出的文字：题干或某一段笔迹。改完整页刷新，解答会按新内容重新排队。
  const editRecognized = (title: string, target: string, value: string, hint: string): void => setTextEdit({
    // 绑定开弹层这份数据的题目：短暂旧数据窗口里开的编辑也不会在新的路由下呈现。
    itemId: data?.item.id ?? id,
    title, value, hint, maxLength: 4000, target,
    save: async text => {
      if (!data?.revision) return '这道题现在不能改。';
      try {
        await api.editText(id, data.revision, target, text);
        // 修改已被接受：同题即使弹层已取消也要刷新让学生看到；真换题后旧闭包不再 reload/提示。
        if (isActiveDetail()) {
          polls.current = 0;
          await reload();
          // reload 期间学生也可能已经离开：成功提示前再看一眼当前地址。
          if (isActiveDetail()) setToast('改好了，AI 会按新的内容重新解');
        }
        return null;
      }
      catch (caught) { return caught instanceof Error ? caught.message : '没改成功，再试一次。'; }
    },
  });
  const editTrace = (trace: ItemTrace, title: string): void => editRecognized(title, trace.id, trace.text, traceKind === 'work' && trace.label === null ? WORK_HINT : TEXT_HINT);

  // 拍照录入答案：转成 JPEG 上传，后台找出这道题的答案转写。
  const [uploadingAnswer, setUploadingAnswer] = useState(false);
  const addAnswer = async (file: File): Promise<void> => {
    setUploadingAnswer(true);
    try { await api.addAnswerPhoto(id, await prepare(file)); polls.current = 0; await reload(); setToast('答案照片收到了，稍后识别好'); }
    catch (caught) {
      // #301: 丢响应（断网等）时写入结果不明，服务器可能已经收下。提示先核对答案照片列表，不自动重传，免得重复登记。
      if (caught instanceof RequestError && (caught.status === 0 || caught.code === 'not_json' || caught.status >= 500)) {
        setToast('这张可能已经传上去了。先核对答案照片列表，没有再重拍。');
      } else setToast(caught instanceof Error ? caught.message : '没传上去，再试一次。');
    }
    finally { setUploadingAnswer(false); }
  };
  const photoAction = async (action: () => Promise<unknown>, done: string): Promise<void> => {
    try { await action(); polls.current = 0; await reload(); setToast(done); }
    catch (caught) { setToast(caught instanceof Error ? caught.message : '没成功，再试一次。'); }
  };
  const editPhoto = (photo: ItemAnswerPhoto): void => setTextEdit({
    itemId: data?.item.id ?? id,
    title: '你拍的答案', value: photo.text ?? '', maxLength: 8000, hint: '对照照片改；照片里没认出来的话自己填上这道题的答案。',
    save: async text => {
      try {
        await api.editAnswerPhoto(id, photo.id, text);
        // 同 editRecognized：同题（含已取消的会话）刷新，换题后旧闭包不 reload。
        if (isActiveDetail()) { polls.current = 0; await reload(); }
        return null;
      }
      catch (caught) { return caught instanceof Error ? caught.message : '没保存成功，再试一次。'; }
    },
  });

  // 移出同步防重：连续确认只发一次请求。只有服务器确认移出了这道题才登记撤销并返回；
  // 请求异常或 200 但没移出目标题，留在详情显示原因，允许重试。
  const removing = useRef(false);
  const remove = async (): Promise<void> => {
    if (removing.current) return;
    removing.current = true;
    const from = detailOrigin();
    const detailPath = window.location.pathname;
    try {
      const result = await api.discard([id]);
      if (!result.removed.includes(id)) { setToast(result.failed[0]?.message ?? '没有移除'); return; }
      // A student may have gone back while the request was in flight. Never navigate a second time
      // or leave a pending toast for a destination they have already left.
      const here = window.location.pathname;
      const target = from ?? '/';
      if (here !== detailPath) {
        if ((here.replace(/\/$/, '') || '/') === ('/s' + target.split('?')[0]).replace(/\/$/, '')) stageRemoval(id, target);
        return;
      }
      stageRemoval(id, target);
      // 有可信站内来源就回到那一页（保留筛选 / 录入勾选）；直链没有站内上一页，用 replace 回错题本。
      if (from) navigate(-1);
      else navigate('/', { replace: true });
    }
    catch (caught) { setToast(caught instanceof Error ? caught.message : '没有移除'); }
    finally { removing.current = false; }
  };
  const save = async (): Promise<void> => {
    if (!values) return;
    try { await api.category(id, values); setEditing(false); setToast('分类已更新'); await reload(); }
    catch (caught) { setToast(caught instanceof Error ? caught.message : '没保存成功'); }
  };
  const editCategory = (): void => {
    setValues(data ? { grade: data.category.grade, subject: data.category.subject, chapter: data.category.chapter } : null);
    setEditing(true);
  };
  const item = data?.item;
  // 对照来源只认当前路由的这份数据：换题后 useLoad 短暂留着旧题，旧题图片不能进新题的对照。
  const compareData = data && data.item.id === id ? data : null;
  // 旧响应没有 textOnly。即使收到展示提示，也不能收起存疑或空白题的原图。
  const stemFirst = data?.textOnly === true && data.badge === 'ok' && !!data.questionText.trim();
  const photos = data?.images ?? [];
  const missingText = photos.length ? '还没有可读的识别文字，请打开原图查看。' : '还没有可读的识别文字。';
  const stemBlock = data ? <div className="item-stem" data-testid="question-text">
    <StemText text={data.questionText.trim() ? data.questionText : missingText} />
    {data.editable ? (
      <div className="item-stem-actions">
        <IonButton size="small" fill="clear" className="action-pill stem-edit-pill" onClick={() => editRecognized('题目文字', 'question', data.questionText, TEXT_HINT)} data-testid="stem-edit">
          <IonIcon slot="start" icon={createOutline} aria-hidden="true" />
          识别错了？改
        </IonButton>
      </div>
    ) : null}
  </div> : null;
  const photoButtons = photos.map((image, index) => {
    const number = photos.length > 1 ? `第 ${index + 1} 张` : '';
    const label = number ? `原卷 · ${number}` : '查看原卷';
    return stemFirst
      ? <ItemPhotoThumb key={image.url} image={image} label={label} loads={imageLoads} onOpen={() => view(image)} openLabel={label}
          note={photos.length === 1 ? <span className="item-photo-note" data-testid="item-photo-note">你拍的整张照片</span> : null} />
      : <ItemPhotoPreview key={image.url} image={image} loads={imageLoads} onOpen={() => view(image)}
          openLabel={`${image.title}${number}，查看大图`} contentEl={contentEl} />;
  });
  const photoNote = !photos.length ? '这道题没有保存的原图。'
    : photos.length > 1 ? `共 ${photos.length} 张原图，点开可以放大。`
    : photos[0]?.title === '原图' ? '这是你拍的整张照片，点开可以放大。' : '';
  const judgmentHistory = data?.intakeJudgmentHistory ?? [];
  const ready = insight?.state === 'ready' ? insight : null;
  const traceEntries = traceKind === 'work' ? data?.work ?? [] : traceKind === 'marking' ? data?.marking ?? [] : [];
  const traceTitle = traceKind === 'work' ? '你写的' : '批改痕迹';
  const traceRow = (title: string, kind: 'work' | 'marking', entries: ItemTrace[], testId: string): ReactNode => entries.length
    ? <IonItem button detail onClick={() => setTraceKind(kind)} data-testid={testId}><IonLabel>{title}</IonLabel></IonItem>
    : <IonItem data-testid={testId}><IonLabel>{title}</IonLabel><IonLabel slot="end" className="muted">没识别到</IonLabel></IonItem>;
  // 还没好只是淡淡一句，不强调；没解出来才给醒目的「重试」。
  const answerNote = ready ? 'AI 解答，仅供参考' : insight?.state === 'failed' || insight?.state === 'unavailable' ? insight.message : '稍后就好';
  if (error?.code === 'stage_required') return <StageGate onChosen={() => void reload()} />;

  return <IonPage>
    <IonHeader className={`ios-nav-header ion-no-border${headerCollapsed ? ' is-scrolled' : ''}`}>
      <IonToolbar>
        <IonButtons slot="start"><IonBackButton defaultHref="/" text="" data-testid="back-link" /></IonButtons>
        <IonTitle className="ios-nav-title">{data?.item.chapter ?? ''}</IonTitle>
        <IonButtons slot="end"><IonButton aria-label="更多" data-testid="item-more" onClick={event => setMenuEvent(event.nativeEvent)}><IonIcon icon={ellipsisHorizontal} slot="icon-only" /></IonButton></IonButtons>
      </IonToolbar>
    </IonHeader>
    <IonContent fullscreen className="item" ref={(node: HTMLIonContentElement | null) => setContentEl(node)}>
      <IonPopover isOpen={menuEvent !== null} event={menuEvent ?? undefined} onDidDismiss={() => setMenuEvent(null)} dismissOnSelect side="bottom" alignment="end">
        <IonList lines="none">
          <IonItem button detail={false} onClick={editCategory}><IonLabel>修改分类</IonLabel></IonItem>
          {data?.editable ? <IonItem button detail={false} onClick={() => editRecognized('题目文字', 'question', data.questionText, TEXT_HINT)}><IonLabel>改题目文字</IonLabel></IonItem> : null}
          {data?.materialUrl ? <IonItem button detail={false} href={data.materialUrl}><IonLabel>查看材料与批改来源</IonLabel></IonItem> : null}
          {data?.canDiscard ? <IonItem button detail={false} onClick={() => setSheet('confirm')}><IonLabel color="danger">不是错题，移除</IonLabel></IonItem> : null}
        </IonList>
      </IonPopover>
      {error ? <Problem message={error.message} requestId={error.requestId} onRetry={() => void reload()} /> : null}
      {/* 数据返回前先画出页面的形状：标题、题目卡片、一组列表行。出错时让位给上面的 Problem。
          这一页加载时没有别的文字，所以占位本身带一句读屏能念出来的状态。 */}
      {!data && !error ? <div className="sk-item" data-testid="item-skeleton" role="status" aria-label="正在加载题目">
        <IonSkeletonText animated className="sk-item-title" />
        <IonSkeletonText animated className="sk-item-subtitle" />
        <div className="sk-card"><IonSkeletonText animated /><IonSkeletonText animated /><IonSkeletonText animated /></div>
        <div className="sk-card"><IonSkeletonText animated /><IonSkeletonText animated /></div>
      </div> : null}
      {data && item ? <>
        <h1 className="item-title" ref={setTitleEl}>{item.chapter}</h1>
        <p className="item-subtitle" data-testid="item-category">{[item.shortId, item.grade, item.subject].filter(Boolean).join(' · ')}</p>
        {data.badge === 'low' ? (
          <div className="item-warning-banner item-photo-warning" role="note" data-testid="item-low-confidence-banner">
            <IonIcon icon={alertCircleOutline} aria-hidden="true" />
            <span>{photos.length ? '字可能认错了，以照片为准。' : '识别结果可能不准确。'}</span>
          </div>
        ) : null}
        {stemFirst && photos.length ? <div className="item-source" data-testid="item-source">
          {stemBlock}
          {photoButtons}
          {photos.length > 1 && photoNote ? <p className="item-photo-note" data-testid="item-photo-note">{photoNote}</p> : null}
        </div> : <>
          {photoButtons}
          {photoNote ? <p className="item-photo-note" data-testid="item-photo-note">{photoNote}</p> : null}
          {stemBlock}
        </>}

        <IonList inset lines="full" className="item-rows">
          {traceRow('你写的', 'work', data.work, 'item-work')}
          {traceRow('批改痕迹', 'marking', data.marking, 'item-marking')}
        </IonList>

        <h2 className="item-section-title">章节与知识点</h2>
        <IonList inset lines="none" className="item-section">
          <IonItem button detail onClick={editCategory} data-testid="item-chapter">
            <IonLabel className="ion-text-wrap">
              <div className="item-chapter-name">{data.category.chapter}</div>
              <div className="item-tags" data-testid="item-tags">
                {item.knowledgeTags.length ? item.knowledgeTags.map(tag => <span key={tag} className="item-tag">{tag}</span>) : <span className="muted">还没有知识点</span>}
              </div>
            </IonLabel>
          </IonItem>
        </IonList>

        <h2 className="item-section-title">正确答案</h2>
        <IonList inset lines="full" className="item-section">
          {ready?.nextSteps?.length ? <IonItem className="detail-status" button detail onClick={() => setSolution({ open: true, guided: true })} data-testid="item-guide">
            <IonLabel className="ion-text-wrap">下一步怎么想？<p><span className="detail-note">从已知步骤开始，按需看提示</span></p></IonLabel>
          </IonItem> : null}
          <IonItem className="detail-status" button detail onClick={() => setSolution({ open: true, guided: false })} data-testid="item-answer">
            <IonLabel className="ion-text-wrap">查看答案和解题过程<p><span className="detail-note">{answerNote}</span></p><TraceBadge trace={insight?.trace} label="解答" /></IonLabel>
            {insight?.state === 'failed' && insight.retryable ? <IonButton slot="end" size="small" onClick={event => { event.stopPropagation(); retryInsight(); }} data-testid="insight-retry">重试</IonButton> : null}
          </IonItem>
          {/* #301: 真实文件输入覆盖整行（含左右内边距），手指直接点在输入上，和首页一样可靠；
              不再用 0×0 隐藏输入加脚本 click() 转点。转换和上传期间禁用输入本身，连点不会开第二次选择器。 */}
          <div className={`answer-photo-row${uploadingAnswer ? ' is-uploading' : ''}`} data-testid="answer-photo-add">
            <IonItem detail={false}>
              <IonIcon icon={cameraOutline} slot="start" color="primary" />
              <IonLabel color="primary">{uploadingAnswer ? '正在上传…' : '拍照录入答案'}</IonLabel>
              {data.answerPhotos.length ? <IonLabel slot="end" className="muted">已录 {data.answerPhotos.length} 张</IonLabel> : null}
            </IonItem>
            <input type="file" accept="image/*" className="file-hit" data-testid="answer-photo-input"
              aria-label="拍照录入答案" disabled={uploadingAnswer}
              onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void addAnswer(file); }} />
          </div>
        </IonList>

        <h2 className="item-section-title">讲解视频</h2>
        <IonList inset lines="full" className="item-section">
          <IonItem className="detail-status" data-testid="item-explainer">
            <IonLabel className="ion-text-wrap">
              {/* #306 状态文字放在段内 span 上自带语义色：Ionic 会给 ion-label 的直接子段落刷灰，盖掉段上的 .muted / .tone-orange。 */}
              {explainer === null ? <p className="muted" data-testid="explainer-status"><span className="detail-note">稍后就好</span></p>
                : explainer.state === 'unavailable' ? <p className="muted" data-testid="explainer-status"><span className="detail-note">{explainer.message}</span></p>
                : explainer.state === 'none' ? <>
                  <IonButton size="small" onClick={() => requestExplainer(false)} data-testid="explainer-generate">生成讲解视频</IonButton>
                  <p className="muted" data-testid="explainer-status"><span className="detail-note">今天还能生成 {explainer.remainingToday} 条</span></p>
                </>
                : explainer.state === 'queued' || explainer.state === 'generating' ? <p className="explainer-progress" data-testid="explainer-status"><IonSpinner name="dots" aria-hidden /> <span className="detail-note">{explainer.stage === 'voice' ? '正在配音…' : '正在写讲解稿…'}</span></p>
                : explainer.state === 'ready' ? <>
                  <IonButton size="small" onClick={() => setPlayerOpen(true)} data-testid="explainer-play">播放讲解视频</IonButton>
                  {explainer.warnings.map(warning => <p key={warning} className="item-hint"><span className="tone-orange">{warning}</span></p>)}
                  <p className="muted" data-testid="explainer-status"><span className="detail-note">AI 讲解，仅供参考</span></p>
                </>
                : explainer.state === 'failed' ? <>
                  <p data-testid="explainer-status"><span className="detail-note">{explainer.message}</span></p>
                  {explainer.retryable ? <IonButton size="small" onClick={() => requestExplainer(true)} data-testid="explainer-retry">重试</IonButton> : null}
                </>
                : explainer.state === 'limit' ? <p className="muted" data-testid="explainer-status"><span className="detail-note">{explainer.message}</span></p> : null}
              <TraceBadge trace={explainer?.trace} label="讲解" />
            </IonLabel>
          </IonItem>
        </IonList>

        {/* AI 判断：只读的对错和理由，与下面学生可编辑的「我的笔记」分开；没有结果时整块不显示。 */}
        {data.intakeJudgment || judgmentHistory.length > 0 ? <>
          <h2 className="item-section-title">AI 判断</h2>
          <IonList inset lines="full" className="item-section" data-testid="item-intake-judgment">
            {data.intakeJudgment ? <IonItem lines="none">
              <IonLabel className="ion-text-wrap">
                <div className="item-judgment-text" data-testid="intake-judgment-current">{data.intakeJudgment}</div>
                <p className="muted">收录时的判断，仅供参考。</p>
              </IonLabel>
            </IonItem> : null}
            {judgmentHistory.map(text => <IonItem key={text} lines="none">
              <IonLabel className="ion-text-wrap">
                <div className="item-field-label muted">历史判断</div>
                <div className="item-judgment-text" data-testid="intake-judgment-history">{text}</div>
              </IonLabel>
            </IonItem>)}
          </IonList>
        </> : null}

        <h2 className="item-section-title">我的笔记</h2>
        <IonList inset lines="full" className="item-section" data-testid="item-cause">
          <IonItem lines="none">
            <IonTextarea aria-label="我的笔记" autoGrow rows={2} maxlength={1000} placeholder="写下想记的内容" value={remark}
              onIonInput={event => editRemark(String(event.detail.value ?? ''))} onIonBlur={() => saver.flush()} data-testid="item-remark" />
          </IonItem>
        </IonList>
        <div className="item-remark-actions">
          <VoiceButton onText={appendSpoken} onError={setToast} />
          <span className="muted" data-testid="remark-status" aria-live="polite">{REMARK_STATUS[remarkStatus]}</span>
          {remarkStatus === 'failed' ? <>
            <span className="muted" aria-hidden="true">·</span>
            <IonButton size="small" fill="clear" className="remark-retry" onClick={() => saver.flush()} data-testid="remark-retry">重试</IonButton>
          </> : null}
        </div>
        {data.canDiscard ? <IonButton fill="clear" color="danger" expand="block" className="item-remove" onClick={() => setSheet('confirm')} data-testid="discard">不是错题，移除</IonButton> : null}
        <TraceBadge trace={data.trace} label="最近记录" className="trace-badge-item" />
      </> : null}
      <IonModal isOpen={traceKind !== null} onDidDismiss={() => setTraceKind(null)} initialBreakpoint={0.6} breakpoints={[0, 0.6, 1]} expandToScroll={false} data-testid="trace-sheet">
        <IonContent><div className="note-sheet">
          <h2>{traceTitle}</h2>
          {traceEntries.map(entry => <section key={entry.id}>
            {entry.label ? <h3>{entry.label}</h3> : null}
            <div className="trace-entry">
              <TraceAnswer text={entry.text} />
              {data?.editable ? <IonButton size="small" fill="clear" onClick={() => editTrace(entry, entry.label ?? traceTitle)} data-testid="trace-edit">改</IonButton> : null}
            </div>
          </section>)}
        </div></IonContent>
      </IonModal>
      <SolutionModal open={solution.open} guided={solution.guided} onContinue={() => setSolution({ open: true, guided: false })}
        onClose={() => setSolution(current => ({ ...current, open: false }))} insight={insight} sourceAnswers={data?.sourceAnswers ?? []} answerPhotos={data?.answerPhotos ?? []}
        imageLoads={imageLoads}
        onEditSource={data?.editable ? trace => editRecognized('参考答案', trace.id, trace.text, TEXT_HINT) : undefined}
        onViewPhoto={photo => view({ url: photo.imageUrl, fullUrl: photo.imageUrl, title: '答案照片' })}
        onEditPhoto={editPhoto}
        onRetryPhoto={photo => void photoAction(() => api.retryAnswerPhoto(id, photo.id), '重新识别了，稍后就好')}
        onDeletePhoto={setDeleting}
        onRetryInsight={retryInsight} />
      {playerOpen && explainer?.state === 'ready' ? <Suspense fallback={null}><ExplainerPlayer state={explainer} onClose={() => setPlayerOpen(false)} /></Suspense> : null}
      {/* onClose 带上这份渲染的会话：保存成功回调若迟到，只关自己那份编辑，不会把后来重开的会话收掉。 */}
      <TextEditModal edit={textEdit && textEdit.itemId === id ? textEdit : null} onClose={() => setTextEdit(current => (current === textEdit ? null : current))} itemId={id}
        compare={{ sources: compareSources(compareData?.item.thumb, compareData?.images ?? []), loads: imageLoads, onView: view }} />
      <IonModal isOpen={viewerOpen} onDidDismiss={() => setViewerOpen(false)} className="photo-viewer" data-testid="photo-viewer">
        <IonHeader className="ion-no-border"><IonToolbar>
          <IonButtons slot="start"><IonButton aria-label="返回" data-testid="photo-back" onClick={() => setViewerOpen(false)}><IonIcon icon={chevronBack} slot="icon-only" /></IonButton></IonButtons>
          <IonTitle>{viewing?.title}</IonTitle>
        </IonToolbar></IonHeader>
        <IonContent>
          <PhotoViewerBody viewing={viewing} loads={imageLoads} open={viewerOpen} />
        </IonContent>
      </IonModal>
      <IonModal isOpen={editing} onDidDismiss={() => setEditing(false)}>
        <IonHeader><IonToolbar>
          <IonButtons slot="start"><IonButton onClick={() => setEditing(false)}>取消</IonButton></IonButtons>
          <IonTitle>修改分类</IonTitle>
          <IonButtons slot="end"><IonButton strong onClick={() => void save()}>保存</IonButton></IonButtons>
        </IonToolbar></IonHeader>
        <IonContent>
          {values ? <IonList inset>
            <IonItem><IonSelect label="学段" value={values.grade} interface="action-sheet" onIonChange={event => retarget({ ...values, grade: String(event.detail.value) })}>{data?.category.stages.map(stage => <IonSelectOption key={stage} value={stage}>{stage}</IonSelectOption>)}</IonSelect></IonItem>
            <IonItem><IonSelect label="学科" value={values.subject} interface="action-sheet" cancelText="取消" onIonChange={event => retarget({ ...values, subject: String(event.detail.value) })}>{(data?.category.subjects ?? []).map(name => <IonSelectOption key={name} value={name}>{name}</IonSelectOption>)}</IonSelect></IonItem>
            {/* 章节：从现有章节里选（候选随上面的学段、学科变；列表很长，用 modal 界面，action-sheet 超过 6 项会退化成 alert），或者自己填；选了就填进下面的输入框，保存时以输入框为准。 */}
            <IonItem><IonSelect label="从现有章节选" placeholder={chapters.length ? '选一个' : '这个学科还没有章节'} disabled={!chapters.length} value={chapters.includes(values.chapter) ? values.chapter : undefined} interface="modal" interfaceOptions={{ header: '章节' }} cancelText="取消" data-testid="chapter-picker"
              onIonChange={event => { const next = String(event.detail.value ?? ''); if (next) setValues({ ...values, chapter: next }); }}>
              {chapters.map(name => <IonSelectOption key={name} value={name}>{name}</IonSelectOption>)}
            </IonSelect></IonItem>
            <IonItem><IonInput label="章节" labelPlacement="fixed" value={values.chapter} maxlength={100} placeholder="也可以自己填" onIonInput={event => setValues({ ...values, chapter: String(event.detail.value ?? '') })} /></IonItem>
          </IonList> : null}
          {data?.item.knowledgeTags.length ? <p className="item-hint muted">知识点（AI 识别）：{data.item.knowledgeTags.join('、')}</p> : null}
        </IonContent>
      </IonModal>
      <IonActionSheet isOpen={deleting !== null} onDidDismiss={() => setDeleting(null)} header="删掉这张答案照片？"
        buttons={[{ text: '删除', role: 'destructive', handler: () => { const photo = deleting; if (photo) void photoAction(() => api.deleteAnswerPhoto(id, photo.id), '删掉了'); } }, { text: '取消', role: 'cancel' }]} />
      <IonActionSheet isOpen={sheet === 'confirm'} onDidDismiss={() => setSheet(null)} header="把这道题移出错题本？" subHeader="原图保留，返回后可撤销。"
        buttons={[{ text: '移除', role: 'destructive', handler: () => { void remove(); } }, { text: '取消', role: 'cancel' }]} />
      <IonToast isOpen={!!toast} message={toast ?? ''} duration={3000} onDidDismiss={() => setToast(null)} />
    </IonContent>
  </IonPage>;
}
