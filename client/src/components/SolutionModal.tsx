import { IonButton, IonButtons, IonContent, IonHeader, IonModal, IonTitle, IonToolbar } from '@ionic/react';
import { lazy, Suspense, type ReactNode } from 'react';
import type { ItemAnswerPhoto, ItemInsight, ItemTrace } from '../../../src/web/apiTypes';
import type { ImageLoadsApi } from '../lib/imageRetry';
import { AnswerPhotoThumb } from './ItemImages';
import { FigureFrame } from './FigureFrame';

const Markdown = lazy(() => import('./Markdown'));
/** 公式渲染器按需加载；加载前先显示原文。 */
export function Md(props: { text: string; inline?: boolean }): ReactNode {
  return <Suspense fallback={<div className="md md-fallback">{props.text}</div>}><Markdown text={props.text} inline={props.inline} /></Suspense>;
}

const answerTextChunk = () => import('../../../src/shared/answerText');
const AnswerText = lazy(() => answerTextChunk().then(m => ({ default: m.AnswerText })));
/** #329：识别文字/参考答案走 AnswerText——公式排成 MathML、文字逐字保留（「查看原文」兜底），不再 <pre> 直显 $…$。按需加载，加载前先显示原文。 */
export function TraceAnswer(props: { text: string }): ReactNode {
  return <Suspense fallback={<pre>{props.text}</pre>}><AnswerText text={props.text} /></Suspense>;
}
/** 审查 #333：详情页挂载即预载排版 chunk，冷缓存慢网下打开弹层不再先露 $…$ 原文。 */
export function preloadAnswerText(): void { void answerTextChunk(); }

const PHOTO_STATUS: Record<ItemAnswerPhoto['status'], string> = { reading: '正在找这道题的答案…', done: '', not_found: '照片里没找到这道题的答案，可以自己填。', failed: '没认出来，可以重新识别或自己填。' };

/** 正确答案：照片里资料自带的答案、学生拍照录入的答案，再是 AI 的答案、解题过程和交互图。 */
export function SolutionModal(props: {
  open: boolean;
  guided: boolean;
  onContinue: () => void;
  onClose: () => void;
  insight: ItemInsight | null;
  sourceAnswers: ItemTrace[];
  answerPhotos: ItemAnswerPhoto[];
  /** #303 答案照片缩略图与共用查看器共享的加载失败/重试状态。 */
  imageLoads: ImageLoadsApi;
  /** 识别结果能改时才有。 */
  onEditSource?: (trace: ItemTrace) => void;
  onViewPhoto: (photo: ItemAnswerPhoto) => void;
  onEditPhoto: (photo: ItemAnswerPhoto) => void;
  onRetryPhoto: (photo: ItemAnswerPhoto) => void;
  onDeletePhoto: (photo: ItemAnswerPhoto) => void;
  onRetryInsight: () => void;
}): ReactNode {
  const { insight } = props;
  const ready = insight?.state === 'ready' ? insight : null;
  const warnings = ready?.warnings.length ? <div className="sheet-warning-banner" role="note">
    {ready.warnings.map(warning => <p key={warning} className="item-hint tone-orange">{warning}</p>)}
  </div> : null;
  const answer = ready ? <section className="sheet-card solution-answer-card" data-testid="solution-answer">
    <div className="sheet-card-head">
      <h3>答案</h3>
      <span className="solution-badge">AI 解答，仅供参考</span>
    </div>
    <Md text={ready.answer} />
  </section> : null;
  const content = props.guided ? <>
    <p className="solution-badge">AI 提示，仅供参考</p>
    {warnings}
    {ready?.nextSteps?.map((step, index) => <section className="sheet-card solution-guide" key={index}>
      <h3>{step.part}</h3>
      <Md text={step.start} />
      <Md text={step.question} />
      <details><summary>为什么这样想？</summary><Md text={step.why} /></details>
    </section>)}
    <IonButton expand="block" onClick={props.onContinue}>查看完整推导和答案</IonButton>
  </> : <>
    {props.sourceAnswers.length ? <section className="sheet-card">
      <h3>照片里的参考答案</h3>
      {props.sourceAnswers.map(trace => <div key={trace.id} className="trace-entry">
        <TraceAnswer text={trace.text} />
        {props.onEditSource ? <IonButton size="small" fill="clear" onClick={() => props.onEditSource!(trace)}>改</IonButton> : null}
      </div>)}
    </section> : null}
    {props.answerPhotos.length ? <section className="sheet-card" data-testid="answer-photos">
      <h3>你拍的答案</h3>
      {props.answerPhotos.map(photo => <div key={photo.id} className="answer-photo" data-testid="answer-photo">
        <AnswerPhotoThumb imageUrl={photo.imageUrl} loads={props.imageLoads} onOpen={() => props.onViewPhoto(photo)} />
        <div className="answer-photo-body">
          {photo.status === 'done' && photo.text ? <Md text={photo.text} /> : <p className="muted">{PHOTO_STATUS[photo.status]}</p>}
          <div>
            {photo.status !== 'reading' ? <IonButton size="small" fill="clear" onClick={() => props.onEditPhoto(photo)}>{photo.status === 'done' ? '改' : '自己填'}</IonButton> : null}
            {photo.status === 'failed' || photo.status === 'not_found' ? <IonButton size="small" fill="clear" onClick={() => props.onRetryPhoto(photo)}>重新识别</IonButton> : null}
            <IonButton size="small" fill="clear" color="danger" onClick={() => props.onDeletePhoto(photo)}>删除</IonButton>
          </div>
        </div>
      </div>)}
    </section> : null}
    {ready ? <>
      {warnings}
      {!ready.nextSteps?.length ? answer : null}
      {/* #331 每一小问各一张「看图理解」卡片：kind none 的小问只显示一句理由，不占 iframe。 */}
      {ready.figures.map((figure, index) => <section key={`${figure.part}-${index}`} className="sheet-card solution-figure-card" data-testid="solution-figure-card">
        <h3>{figure.kind === 'motion' ? '动手试一试' : '看图理解'} · {figure.part}</h3>
        {figure.kind === 'motion' && figure.caption ? <p className="item-hint">{figure.caption}</p> : null}
        {figure.url ? <FigureFrame src={figure.url} /> : <p className="muted" data-testid="solution-figure-none">{figure.caption}</p>}
        {/* solid 的说明已在 FigureFrame 内 #cap 显示，外层不重复；旧部署无 kind 时照旧显示。 */}
        {figure.url && figure.caption && figure.kind !== 'solid' && figure.kind !== 'motion' ? <p className="muted">{figure.caption}</p> : null}
      </section>)}
      <section className="sheet-card solution-steps-card" data-testid="solution-steps"><h3>解题过程</h3><Md text={ready.solution} /></section>
      {ready.nextSteps?.length ? answer : null}
    </> : insight?.state === 'failed' ? <section className="sheet-card insight-failed">
      <p>{insight.message}</p>
      {insight.retryable ? <IonButton size="small" onClick={props.onRetryInsight} data-testid="insight-retry-sheet">重试</IonButton> : null}
    </section> : insight?.state === 'unavailable' ? <section className="sheet-card"><p className="muted">{insight.message}</p></section>
      : <section className="sheet-card"><p className="muted">AI 解答稍后就好。</p></section>}
  </>;
  return <IonModal isOpen={props.open} onDidDismiss={props.onClose} className="solution-modal" data-testid="solution-sheet">
    <IonHeader className="modal-glass-header"><IonToolbar>
      <IonTitle>{props.guided ? '下一步怎么想？' : '正确答案'}</IonTitle>
      <IonButtons slot="end"><IonButton strong onClick={props.onClose} data-testid="solution-close">完成</IonButton></IonButtons>
    </IonToolbar></IonHeader>
    <IonContent fullscreen key={props.guided ? 'guide' : 'full'}><div className="solution">
      {content}
    </div></IonContent>
  </IonModal>;
}
