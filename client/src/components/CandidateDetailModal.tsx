import { IonButton, IonButtons, IonCheckbox, IonContent, IonHeader, IonModal, IonSpinner, IonTitle, IonToolbar } from '@ionic/react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { CandidateTrace, IntakeCandidateDetail, IntakeCandidateFragment } from '../../../src/web/apiTypes.js';
import { EvidenceImage } from './PaperEvidence.js';
import { originalImageUrl, withDisplaySize } from '../../../src/web/materialImageUrls.js';
import { detailLead } from '../lib/intakeVerdict.js';
import { StemText } from './StemText.js';

const GRADE_RESULT: Record<IntakeCandidateDetail['grades'][number]['result'], string> = {
  correct: '正确', partial: '部分正确', incorrect: '错误', uncertain: '无法确定',
};

function answerLabel(answer: IntakeCandidateDetail['answers'][number]): string {
  if (answer.source === 'manual') return '你手填的';
  if (answer.source === 'ai') return 'AI 给的';
  return answer.fromPhoto ? '照片里的' : '粘贴的';
}

/** Machine codes stay in the API response. The page only shows words a student can read. */
function readableUncertainties(stem: IntakeCandidateFragment[]): string[] {
  const notes: string[] = [];
  for (const fragment of stem) {
    for (const item of fragment.uncertainties) {
      const text = item.trim();
      if (!text || text.includes('不确定') || /^[a-z0-9_]+$/i.test(text) || notes.includes(text)) continue;
      notes.push(text);
    }
  }
  return notes;
}

function questionText(stem: IntakeCandidateFragment[]): string {
  return stem.filter(fragment => fragment.role === 'question').map(fragment => fragment.text.trim()).filter(Boolean).join('\n\n');
}

/** The list may already have painted this stem crop. Swap to the same crop at `s=big` once loaded. */
function QuestionCrop(props: { preview: string | null; detail: string | null; pending: boolean }): ReactNode {
  const detail = withDisplaySize(props.detail, 'big');
  const [src, setSrc] = useState(props.preview ?? detail);
  useEffect(() => { setSrc(props.preview ?? detail); }, [props.preview, detail]);
  useEffect(() => {
    if (!detail || !props.preview || detail === props.preview) return;
    let cancelled = false;
    const image = new Image();
    image.onload = () => { if (!cancelled) setSrc(detail); };
    image.src = detail;
    return () => { cancelled = true; };
  }, [detail, props.preview]);
  if (!src) return props.pending ? null : <p className="muted">没有题目裁图。</p>;
  return <figure><figcaption>题目裁图</figcaption><img src={src} alt="题目裁图" /></figure>;
}

/** The source page stays in the sheet at display size. It is fetched on tap, or after the sheet is scrolled. */
function SourceFigure(props: { url: string; defer: boolean }): ReactNode {
  const display = withDisplaySize(props.url, 'big');
  const original = originalImageUrl(display);
  const [open, setOpen] = useState(!props.defer);
  const ref = useRef<HTMLElement | null>(null);
  useEffect(() => { setOpen(!props.defer); }, [display, props.defer]);
  useEffect(() => {
    if (!props.defer || open) return;
    const content = ref.current?.closest('ion-content') as (HTMLElement & { getScrollElement?: () => Promise<HTMLElement> }) | null;
    if (!content?.getScrollElement) return;
    let scrollEl: HTMLElement | null = null;
    let initial = 0;
    let disposed = false;
    const onScroll = () => { if (scrollEl && scrollEl.scrollTop > initial + 24) setOpen(true); };
    void content.getScrollElement().then(element => {
      if (disposed) return;
      scrollEl = element;
      initial = element.scrollTop;
      element.addEventListener('scroll', onScroll, { passive: true });
    }).catch(() => undefined);
    return () => { disposed = true; scrollEl?.removeEventListener('scroll', onScroll); };
  }, [props.defer, open, display]);
  if (!display) return null;
  return <figure ref={ref}>
    <figcaption>来源页</figcaption>
    {open ? <img src={display} alt="来源页" /> : <button type="button" className="candidate-source-toggle" data-testid="candidate-source-toggle" onClick={() => setOpen(true)}>查看来源页</button>}
    {original ? <a className="candidate-source-link" href={original} target="_blank" rel="noreferrer">查看原图</a> : null}
  </figure>;
}

function Images(props: { preview?: string | null; crop: string | null; source: string | null; figures?: { crop: string }[]; deferSource?: boolean; pending?: boolean }): ReactNode {
  const figures = (props.figures ?? []).map(figure => withDisplaySize(figure.crop, 'big')).filter((url): url is string => !!url);
  const crop = withDisplaySize(props.crop, 'big');
  const preview = props.preview ?? null;
  if (!preview && !crop && !props.source && !figures.length && !props.pending) return <p className="muted">没有可看的题目图片。</p>;
  return <div className="candidate-images">
    <QuestionCrop preview={preview} detail={props.crop} pending={props.pending === true && !preview && !crop} />
    {figures.map(url => <figure key={url}><figcaption>题目图形</figcaption><img src={url} alt="题目图形" data-testid="candidate-figure" /></figure>)}
    {props.source ? <SourceFigure url={props.source} defer={props.deferSource === true} /> : null}
  </div>;
}

function TracePhoto({ row }: { row: CandidateTrace }): ReactNode {
  if (!row.crop || !row.source) return null;
  const full = originalImageUrl(row.source);
  return <details className="candidate-trace">
    <summary>对照{row.page}照片</summary>
    <EvidenceImage src={row.crop} label={(row.label ?? '笔迹') + '照片'} />
    {full && <a className="candidate-source-link" href={full} target="_blank" rel="noreferrer">查看整页原图</a>}
  </details>;
}

/** 详情正文（题目、你写的、答案与判断）。导出供聚焦单测直接渲染，弹层外壳仍是 Ionic。 */
export function Recognized(props: { detail: IntakeCandidateDetail }): ReactNode {
  const text = questionText(props.detail.stem);
  const notes = readableUncertainties(props.detail.stem);
  const lead = detailLead(props.detail.status);
  const diagram = props.detail.figures.length > 0 || props.detail.stem.some(fragment => fragment.role === 'diagram' || fragment.requiresDiagram);
  return <>
    {lead ? <div className="sheet-lead-banner"><p className="item-hint">{lead}</p></div> : null}
    <section className="sheet-card">
      <h3>题目</h3>
      {text ? <div className="item-stem candidate-stem" data-testid="candidate-stem"><StemText text={text} /></div> : <p className="muted" data-testid="candidate-stem-empty">还没有读出题目文字。</p>}
      {diagram ? <p className="muted">{props.detail.figures.length ? '这道题有图，请对照上面的题目裁图、题目图形和来源页。' : '这道题有图，请对照上面的裁图和来源页。'}</p> : null}
      {notes.map(note => <p key={note} className="muted">{note}</p>)}
    </section>
    <section className="sheet-card">
      {props.detail.responseNotice && <p className="muted">{props.detail.responseNotice}</p>}
      {props.detail.work.length ? <div data-testid="candidate-work"><h3>{props.detail.responseNotice ? '作答和笔迹' : '你写的'}</h3>{props.detail.work.map((line, index) => <div key={line.fragmentId ?? index} className="candidate-work-line">
        {line.label ? <p className={line.pending ? 'tone-orange' : 'candidate-work-label'}>{line.label}{line.part && ' · 第 ' + line.part + ' 小问'}：</p> : null}
        {line.text && <StemText text={line.text} looseBlanks />}
        <TracePhoto row={line} />
      </div>)}</div> : null}
      {props.detail.marks.length ? <div data-testid="candidate-mark"><h3>批改痕迹</h3>{props.detail.marks.map((line, index) => <div key={line.fragmentId ?? index}>
        {line.pending && <span className="tone-orange">批改待核</span>}<p>{line.text}</p><TracePhoto row={line} />
      </div>)}</div> : null}
      {!props.detail.responseNotice && !props.detail.work.length && !props.detail.marks.length ? <p className="muted" data-testid="candidate-traces-empty">{props.detail.unanswered ? '未作答。' : '还没有作答或批改记录。'}</p> : null}
    </section>
    <section className="sheet-card">
      <h3>已有的答案和判断</h3>
      {props.detail.answers.map((answer, index) => <div key={`${answer.source}-${index}`} className="candidate-judgment-entry" data-testid="candidate-answer">
        <p>{answerLabel(answer)}{answer.stale ? <span className="candidate-stale"> · 依据已过期</span> : null}</p>
        <div className="candidate-stem"><StemText text={answer.text} looseBlanks /></div>
        {answer.claimedSource ? <p className="muted">来源：{answer.claimedSource}</p> : null}
      </div>)}
      {props.detail.grades.map((grade, index) => <div key={index} className="candidate-judgment-entry" data-testid="candidate-grade">
        <p>判断：{GRADE_RESULT[grade.result]}{grade.stale ? <span className="candidate-stale"> · 依据已过期</span> : null}{grade.score ? ` · ${grade.score.earned} / ${grade.score.total} 分` : ''}</p>
        {grade.findings.map(finding => <p key={finding}>{finding}</p>)}
      </div>)}
      {!props.detail.answers.length && !props.detail.grades.length ? <p className="muted" data-testid="candidate-judgment-empty">还没有答案或判断。</p> : null}
    </section>
  </>;
}

/** Review one intake candidate. Opening this does not select or save it. */
export function CandidateDetailModal(props: {
  open: boolean;
  title: string;
  loading: boolean;
  error: string | null;
  detail: IntakeCandidateDetail | null;
  /** List-sized stem crop. Paint it while the detail JSON is loading. */
  previewCrop?: string | null;
  legacy: { crop: string | null; source: string | null } | null;
  selected: boolean;
  submitted?: boolean;
  terminal?: boolean;
  /** #216: every verdict is offered for the notebook; false only for rows the server no longer offers. */
  addable?: boolean;
  onToggleSelected: (selected: boolean) => void;
  /** #292: single delete lives here, behind the page's original confirm sheet. Omit to hide the action. */
  onDelete?: () => void;
  /** True until the question's identity is confirmed (detail loaded, or a legacy row still listed). */
  deleteDisabled?: boolean;
  /** Hide the sheet. Scroll is restored from `onClosed`, after the sheet has finished leaving. */
  onRequestClose: () => void;
  onClosed: () => void;
}): ReactNode {
  const showLegacy = props.legacy !== null;
  return <IonModal isOpen={props.open} onDidDismiss={props.onClosed} className="candidate-detail-modal" data-testid="candidate-detail-sheet">
    <IonHeader className="modal-glass-header"><IonToolbar>
      <IonTitle>查看详情</IonTitle>
      <IonButtons slot="end"><IonButton strong onClick={props.onRequestClose} data-testid="candidate-detail-close">完成</IonButton></IonButtons>
    </IonToolbar></IonHeader>
    <IonContent fullscreen><div className="candidate-detail">
      <h2>{props.title}</h2>
      {showLegacy ? <>
        <section className="sheet-card"><Images crop={props.legacy!.crop} source={props.legacy!.source} /></section>
        <section className="sheet-card">
          <h3>题目</h3>
          <p className="muted" data-testid="candidate-stem-empty">还没有读出题目文字。</p>
          <p className="muted" data-testid="candidate-traces-empty">还没有作答或批改记录。</p>
        </section>
        <section className="sheet-card">
          <h3>已有的答案和判断</h3>
          <p className="muted" data-testid="candidate-judgment-empty">还没有答案或判断。</p>
        </section>
      </> : <>
        <section className="sheet-card"><Images preview={props.previewCrop} crop={props.detail?.crop ?? null} source={props.detail?.source ?? null} figures={props.detail?.figures} deferSource pending={props.loading && !props.detail} /></section>
        {props.loading && !props.detail ? <section className="sheet-card"><p className="muted candidate-status-line" role="status"><IonSpinner name="lines-small" /> 正在读取这道题…</p></section>
          : props.error ? <section className="sheet-card"><p className="tone-red candidate-status-line" role="alert" data-testid="candidate-detail-error">{props.error}</p></section>
            : props.detail ? <Recognized detail={props.detail} /> : null}
      </>}
      {props.addable === false ? null : <section className="sheet-card candidate-select-card"><div className="candidate-select">
        <IonCheckbox
          checked={props.selected}
          disabled={props.submitted}
          aria-label="勾选这道题"
          data-testid="detail-select"
          onIonChange={event => { if (event.detail.checked !== props.selected) props.onToggleSelected(event.detail.checked); }}
        />
        <div>
          <b>勾选这道题</b>
          <p className="muted">{props.submitted ? (props.terminal && props.detail?.status !== 'verified' ? '已保存选择，但暂未收录。请重试或补拍清楚的照片。' : '已保存选择，校验通过后会加入错题本。') : '只是勾选，还不会加入错题本。'}</p>
          {!showLegacy && !props.loading && !props.error && props.detail && !props.submitted ? <p className="muted">收录后，在错题本打开这道题，到「讲解视频」查看状态。</p> : null}
        </div>
      </div></section>}
      {/* #292: 单题删除与勾选分隔，放在详情底部；题号就在旁边，确认前不会动列表。 */}
      {props.onDelete && props.addable !== false ? <section className="sheet-card candidate-delete-card">
        <IonButton fill="outline" color="danger" expand="block" data-testid="candidate-delete" disabled={props.deleteDisabled === true} onClick={props.onDelete}>删除此题</IonButton>
        <p className="muted">{props.title} · 只从录入列表移除，不会加入错题本。</p>
      </section> : null}
    </div></IonContent>
  </IonModal>;
}
