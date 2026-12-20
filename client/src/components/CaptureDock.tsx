import { IonIcon, useIonViewWillEnter, useIonViewWillLeave } from '@ionic/react';
import { camera, documentOutline, documentsOutline } from 'ionicons/icons';
import { useNavigate } from 'react-router-dom';
import { flushSync } from 'react-dom';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CAPTURE_MODE_NOTE, captureEntryAction, captureModeControlLocked, captureSheet, pickerLease, showCaptureModeControl, type CaptureRouteKind } from '../lib/captureEntry';
import { MAX_SET_PAGES, captureSession, trayDoneLabel, traySeparateShown, trayUploadCalls, useCaptureSession, type CaptureMode } from '../lib/captureSession';
import { uploader } from '../lib/uploader';
import { PickLabel } from './CaptureInput';

function useCaptureRoute(): CaptureRouteKind | null {
  const [route, setRoute] = useState<CaptureRouteKind | null>(() => uploader.knownRoute()?.kind ?? null);
  useEffect(() => {
    let live = true;
    void uploader.route().then(mode => { if (live) setRoute(mode.kind); }).catch(() => { if (live) setRoute('legacy'); });
    return () => { live = false; };
  }, []);
  return route;
}

/**
 * The explicit mode control (#111): a compact chip on the corner dock, a quiet text link on the inline
 * intake dock. It shows the remembered mode and opens the single/multi sheet on tap. While a set is open
 * it is disabled with a hint — changing mode must wait for upload or 放弃这组, and never discards or submits.
 * This is not an always-on mode bar over the idle list.
 */
function CaptureModeControl(props: { placement: 'corner' | 'inline'; pageCount: number }): ReactNode {
  const { mode } = useCaptureSession();
  const locked = captureModeControlLocked(props.pageCount);
  const label = mode === 'multi' ? '多页' : '单页';
  const open = (): void => { if (!locked) captureSheet.show(); };
  const ariaLabel = locked ? `拍摄模式：${label}，先上传或放弃这组` : `拍摄模式：${label}，点按更改`;
  const control = props.placement === 'corner'
    ? <button type="button" className="capture-mode-chip" data-testid="capture-mode-control" disabled={locked} aria-disabled={locked} aria-label={ariaLabel} onClick={open}>{label} <span aria-hidden="true">▾</span></button>
    : <button type="button" className="capture-mode-link" data-testid="capture-mode-control" disabled={locked} aria-disabled={locked} aria-label={ariaLabel} onClick={open}>{label} · 更改</button>;
  return <div className="capture-mode-control">
    {control}
    {locked ? <p id="capture-mode-hold" className="capture-mode-hold" data-testid="capture-mode-hold" role="status">先上传或放弃这组</p> : null}
  </div>;
}

/**
 * 新增. Always a real file label opened by the student's own tap (#111): the remembered mode decides
 * where the file goes, so a routine shot needs no mode-selection tap. Legacy and an open multi-page tray
 * are handled at file-arrival time. Do not script a click on a hidden file input.
 *
 * The default input id belongs to the dock. The empty-notebook body entry on HomePage passes its own
 * (home-capture-input): Ionic keeps HomePage mounted while /s/new is shown, so the two must not share
 * one id.
 */
export function CaptureEntry(props: {
  className?: string;
  testId?: string;
  inputId?: string;
  children: ReactNode;
}): ReactNode {
  const { mode } = useCaptureSession();
  const leaseEnd = useRef<(() => void) | null>(null);
  const arm = (): void => {
    if (leaseEnd.current) return;
    leaseEnd.current = pickerLease.begin();
  };
  const disarm = (): void => {
    leaseEnd.current?.();
    leaseEnd.current = null;
  };
  useEffect(() => () => { leaseEnd.current?.(); leaseEnd.current = null; }, []);
  return <PickLabel
    kind="album"
    combined
    className={props.className}
    testId={props.testId}
    inputId={props.inputId ?? 'camera-input'}
    inputLabel="新增"
    mode={mode}
    onArm={arm}
    onPicked={disarm}
    onCancel={disarm}
  >{props.children}</PickLabel>;
}

/** Mode sheet. 单页 / 多页 pick a draft; 开始 is the real file label. The mode is saved only when a file arrives. */
export function CaptureModeSheet(): ReactNode {
  const route = useCaptureRoute();
  const [open, setOpen] = useState(captureSheet.open);
  const [picking, setPicking] = useState(false);
  const [draft, setDraft] = useState<CaptureMode>('single');
  useEffect(() => captureSheet.subscribe(() => {
    setOpen(captureSheet.open);
    if (captureSheet.open) {
      setDraft(captureSession.mode);
      setPicking(false);
    }
  }), []);
  if (route !== 'materials' || (!open && !picking)) return null;
  const finish = (): void => {
    setPicking(false);
    captureSheet.hide();
  };
  return createPortal(<div
    className={picking ? 'capture-sheet-parked' : 'capture-choice-backdrop'}
    data-testid={picking ? undefined : 'capture-mode-sheet'}
    role={picking ? undefined : 'dialog'}
    aria-modal={picking ? undefined : true}
    aria-label={picking ? undefined : '新增'}
    onClick={() => { if (!picking) captureSheet.hide(); }}
  >
    <div className="capture-choice-sheet" onClick={event => event.stopPropagation()}>
      {picking ? null : <>
        <div className="sheet-grabber" aria-hidden="true" />
        <div className="capture-sheet-copy">
          <div className="capture-mode-bar" role="radiogroup" aria-label="拍摄模式" data-testid="capture-mode-bar">
            <button type="button" role="radio" aria-checked={draft === 'single'} data-testid="capture-mode-single" onClick={() => setDraft('single')}><IonIcon icon={documentOutline} aria-hidden="true" /><span>单页</span></button>
            <button type="button" role="radio" aria-checked={draft === 'multi'} data-testid="capture-mode-multi" onClick={() => setDraft('multi')}><IonIcon icon={documentsOutline} aria-hidden="true" /><span>多页</span></button>
          </div>
          <p className="capture-mode-note" data-testid="capture-mode-note">{CAPTURE_MODE_NOTE[draft]}</p>
        </div>
      </>}
      <PickLabel
        kind="album"
        combined
        className="pick-button pick-solid capture-sheet-go"
        testId="capture-start"
        inputId="capture-start-input"
        inputLabel="开始"
        mode={draft}
        onArm={() => {
          flushSync(() => setPicking(true));
          captureSheet.hide();
        }}
        onPicked={finish}
        onCancel={finish}
      >开始</PickLabel>
      {picking ? null : <button type="button" className="capture-choice-cancel" data-testid="capture-mode-cancel" onClick={() => captureSheet.hide()}>取消</button>}
    </div>
  </div>, document.body);
}

/**
 * Bottom capture control. One 新增 on every phone, opened directly in the remembered mode (#111).
 * The mode chip / link is the only way to reach the single/multi sheet; there is no mode bar over the idle list.
 */
export function CaptureDock(props: {
  placement: 'corner' | 'inline';
  /** Empty notebook already shows 新增 in the page body. */
  showAdd?: boolean;
}): ReactNode {
  const navigate = useNavigate();
  const { pages, overflow } = useCaptureSession();
  // Ionic keeps the previous page mounted. A second dock would cover this one and duplicate the file input.
  const [active, setActive] = useState(true);
  const route = useCaptureRoute();
  useIonViewWillEnter(() => setActive(true));
  useIonViewWillLeave(() => { setActive(false); captureSheet.hide(); });
  useEffect(() => {
    if (!active || route !== 'legacy') return;
    // Legacy is single-only and must not overwrite the remembered mode. A tray staged before we knew this
    // server is legacy must not sit here as 多页: upload those photos as single pages.
    if (captureSession.pages.length === 0) return;
    const staged = captureSession.take();
    uploader.add(staged.map(page => page.file));
    navigate('/new');
  }, [active, route, navigate]);
  const action = captureEntryAction(route, pages.length, captureSession.mode);
  if (!active) return null;
  const tray = pages.length > 0;
  // #358: take() empties the tray synchronously, so a double tap — or 合为一卷上传 followed by
  // 分别上传 — plans nothing the second time. Neither action writes the remembered mode: only a
  // file arrival does. Combined keeps today's one shared set; separate files each page as a single.
  const submit = (action: 'combined' | 'separate'): void => {
    const staged = captureSession.take();
    if (!staged.length) return;
    for (const call of trayUploadCalls(staged, action, crypto.randomUUID())) uploader.add(call.files, call.detail);
    navigate('/new');
  };
  // #128: the inline intake entry is a compact 44×44 icon button. It stays the same real
  // combined file label (#camera-input, data-testid capture-add) from #111 — one input that opens
  // the system camera/album sheet — only its appearance changes. 「新增」 is kept as visually-hidden
  // text so the accessible label and existing text assertions are unchanged.
  const add = props.showAdd === false && !tray ? null : (props.placement === 'inline'
    ? <CaptureEntry className="pick-button intake-capture-button" testId="capture-add">
      <IonIcon icon={camera} aria-hidden="true" />
      <span className="intake-capture-text">新增</span>
    </CaptureEntry>
    : <CaptureEntry className="pick-button pick-solid capture-add-fab" testId="capture-add">新增</CaptureEntry>);
  const control = showCaptureModeControl(route, pages.length) ? <CaptureModeControl placement={props.placement} pageCount={pages.length} /> : null;
  const trayBlock = tray ? <div className="capture-tray" data-testid="capture-tray">
    <div className="capture-tray-head">
      <p data-testid="capture-count">已拍 {pages.length} 张</p>
      <button type="button" className="capture-discard" data-testid="capture-set-discard" onClick={() => captureSession.discard()}>放弃这组</button>
    </div>
    <div className="capture-tray-actions">
      {traySeparateShown(pages.length) ? <button type="button" className="capture-separate" data-testid="capture-set-separate" onClick={() => submit('separate')}>分别上传</button> : null}
      <button type="button" className="capture-done" data-testid="capture-set-done" onClick={() => submit('combined')}>{trayDoneLabel(pages.length)}</button>
    </div>
    <ul className="capture-film" aria-label="这次拍的页">
      {pages.map((page, index) => <li key={page.id} data-testid="capture-page">
        {page.previewUrl ? <img src={page.previewUrl} alt="" /> : <span className="capture-film-fallback" aria-hidden="true" />}
        <button type="button" className="capture-page-delete" aria-label={`删除第 ${index + 1} 张`} data-testid="capture-page-delete" onClick={() => captureSession.remove(page.id)}>×</button>
        <div className="capture-kinds" role="group" aria-label={`第 ${index + 1} 张是`}>
          <button type="button" aria-pressed={page.kind === 'paper'} onClick={() => captureSession.setKind(page.id, page.kind === 'paper' ? null : 'paper')}>试卷</button>
          <button type="button" aria-pressed={page.kind === 'answer_sheet'} onClick={() => captureSession.setKind(page.id, page.kind === 'answer_sheet' ? null : 'answer_sheet')}>答题卡</button>
        </div>
      </li>)}
    </ul>
    {overflow ? <p className="capture-overflow" data-testid="capture-overflow">一次最多 {MAX_SET_PAGES} 页</p> : null}
  </div> : null;
  // Inline (#128): tray full-width on top, the small mode link above the icon button; the intake
  // page places the main button beside this column. Corner keeps its original stack unchanged.
  const dock = props.placement === 'inline'
    ? <div className={`capture-inline${tray ? ' has-tray' : ''}`} data-testid="capture-dock" data-capture-route={route ?? 'pending'} data-capture-choice={action}>{trayBlock}{control}{add}</div>
    : <div className={`capture-dock${tray ? ' has-tray' : ''}`} slot="fixed" data-testid="capture-dock" data-capture-route={route ?? 'pending'} data-capture-choice={action}>{trayBlock}{control}{add}</div>;
  return <>
    <CaptureModeSheet />
    {dock}
  </>;
}
