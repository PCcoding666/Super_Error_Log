import { IonButton, IonButtons, IonContent, IonHeader, IonIcon, IonItem, IonLabel, IonList, IonModal, IonSpinner, IonTitle, IonToolbar } from '@ionic/react';
import { documentsOutline } from 'ionicons/icons';
import { useEffect, useState, type ReactNode } from 'react';
import type { IntakePaper, IntakePhoto, PaperRegion } from '../../../src/web/apiTypes';
import { api } from '../lib/api';
import { StemText } from './StemText';

type Page = IntakePaper['pages'][number];
const reasons: Record<IntakePaper['issues'][number], string> = {
  unavailable_page: '有页面还没有可用的识别结果，可回到录入页查看进度或重试。',
  partial_page: '有页面只读出了一部分，请对照原图。',
  unknown_side: '有照片还分不清是原卷还是答题卡。',
  missing_page: '页码不连续，可能缺页。',
  page_conflict: '多张不同的照片标有相同页码。',
  missing_number: '没有读到明确的题号。',
  number_gap: '题号有缺口，只列出了能找到原题的题号。',
  number_conflict: '题号和题干有冲突，暂未合并。',
  no_paper: '暂时找不到可用的原卷页。',
  no_stem: '没有找到对应的主问题。',
  uncertain_part: '小问的层级需要核对。',
  uncertain_region: '有内容未通过核验，请对照原图。',
  missing_diagram: '题干提到了图，暂未找到对应的配图。',
  orphan_diagram: '未确定配图对应哪一题或哪一问。',
  stale_region: '有片段和当前原图不一致。',
  duplicate_page: '重复上传的原卷页只统计一次。',
  unknown_order: '缺少印刷页码，暂时不能确认续题顺序。',
  uncertain_continuation: '没有足够的相邻页证据确认这段续题。',
  duplicate_region: '可能重复拍到了同一段内容，只保留一份。',
};

function pageName(page: Page): string {
  const side = page.pageKind === 'paper' ? '原卷' : page.pageKind === 'answer_sheet' ? '答题卡' : '页别待核';
  const name = page.printedPage ? side + '第 ' + page.printedPage + ' 页' :
    page.pageIndex ? side + ' · 照片 ' + page.pageIndex : '页码待核';
  return page.inferred ? name + '（页别推断）' : name;
}

function EvidenceImage({ src, label }: { src: string; label: string }): ReactNode {
  const [failed, setFailed] = useState(false);
  if (failed) return <button type="button" className="paper-retry" onClick={() => setFailed(false)}>{label}未加载，点此重试</button>;
  return <img src={src} alt={label} loading="lazy" onError={() => setFailed(true)} />;
}

function PrintedRegion({ row, page }: { row: PaperRegion; page: Page }): ReactNode {
  const kind = row.role === 'diagram' ? '配图' : '题干';
  return <div className="paper-region">
    <p className="muted">{pageName(page)} · {kind} {row.subpart}
      {row.uncertain ? <span className="tone-orange"> · 待核对</span> : null}
    </p>
    {row.role === 'question' && row.text ? <StemText text={row.text} looseBlanks /> : null}
    {row.role === 'diagram' ? <EvidenceImage src={row.crop} label={kind} /> :
      <details><summary>对照题干照片</summary><EvidenceImage src={row.crop} label={kind} /></details>}
  </div>;
}

function PaperContents({ paper, refresh, active, setActive }: {
  paper: IntakePaper; refresh: () => void; active: string | null; setActive: (value: string | null) => void;
}): ReactNode {
  const pages = new Map(paper.pages.map(p => [p.assetId, p]));
  const render = (row: PaperRegion) => <PrintedRegion key={row.fragmentId} row={row} page={pages.get(row.assetId)!} />;
  const flagged = paper.questions.filter(q => q.issues.length).length;
  return <>
    <h2>找到 {paper.questions.length} 道原题</h2>
    <p className="muted">{flagged ? flagged + ' 道题待核对。' : ''}查看不影响作答、评分或收录。</p>
    {paper.issues.map(code => <p className="tone-orange" key={code}>{reasons[code]}</p>)}
    {paper.pages.some(p => p.status !== 'ready') || paper.issues.includes('missing_page') ?
      <IonButton fill="clear" onClick={refresh}>刷新目录</IonButton> : null}
    {paper.questions.length > 0 ? <section className="sheet-card paper-questions">
      {paper.questions.map(q => {
        const sources = [...new Set([...q.stems, ...q.diagrams].map(f => f.assetId))];
        const open = active === q.number;
        const parts = q.parts.filter(p => !p.key.includes('.'));
        return <div key={q.number}>
          <button type="button" aria-expanded={open} onClick={() => setActive(open ? null : q.number)}>
            <b>第 {q.number} 题</b>
            <span>{[parts.length && parts.length + ' 小问', q.diagrams.length && q.diagrams.length + ' 幅图',
              sources.length > 1 && '跨页'].filter(Boolean).join(' · ')}</span>
            {q.issues.length > 0 && <span className="tone-orange">待核对</span>}
          </button>
          {open && <div className="paper-evidence">
            {q.issues.map(code => <p className="tone-orange" key={code}>
              {code === 'page_conflict' ? '同页码的其他内容见下方「暂未归题的片段」。' : reasons[code]}
            </p>)}
            {q.parts.length > 0 && <p className="muted">小问顺序　{q.parts.map(p => p.key).join('、')}</p>}
            {q.stems.map(render)}
            {q.diagrams.map(render)}
          </div>}
        </div>;
      })}
    </section> : null}
    {paper.pending.length > 0 && <details className="sheet-card paper-sources">
      <summary>暂未归题的片段 · {paper.pending.length}</summary>
      {paper.pending.map(p => <div key={p.fragmentId}>
        <p className="tone-orange">{p.number && '识别题号 ' + p.number + ' · '}{reasons[p.reason]}</p>{render(p)}
      </div>)}
    </details>}
    <section className="sheet-card paper-sources">
      <h3>整页照片</h3>
      {paper.pages.map(p => <details key={p.assetId}>
        <summary>{p.printedPage && p.pageIndex ? '照片 ' + p.pageIndex + ' · ' : ''}{pageName(p)}
          {p.status === 'ready' ? '' : p.status === 'partial' ? ' · 只识别了部分内容' : ' · 识别结果暂不可用'}
        </summary>
        <EvidenceImage src={p.source} label={pageName(p)} />
      </details>)}
    </section>
  </>;
}

function OpenPaper({ photoId, version }: { photoId: string; version: string }): ReactNode {
  // A failed refresh hides the old snapshot. Remember only the expanded
  // number across the error panel and show its evidence from the next read.
  const [active, setActive] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<{ paper: IntakePaper; version: string; attempt: number }>();
  const [failure, setFailure] = useState('');
  const [attempt, retry] = useState(0);
  function refresh(): void {
    setFailure('');
    retry(n => n + 1);
  }
  useEffect(() => {
    const controller = new AbortController();
    setFailure('');
    const deadline = setTimeout(() => {
      controller.abort();
      setLoaded(undefined);
      setFailure('读取原卷目录超时了。');
    }, 10_000);
    void api.paper(photoId, controller.signal).then(paper => {
      if (!controller.signal.aborted) setLoaded({ paper, version, attempt });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setLoaded(undefined);
      setFailure(error instanceof Error ? error.message : '暂时读不到原卷目录。');
    }).finally(() => clearTimeout(deadline));
    return () => { clearTimeout(deadline); controller.abort(); };
  }, [photoId, version, attempt]);
  if (failure) return <section className="sheet-card">
    <p role="alert">{failure}</p>
    <IonButton fill="clear" onClick={refresh}>重新读取</IonButton>
  </section>;
  if (!loaded) return <p role="status"><IonSpinner name="lines-small" /> 正在读取原卷目录…</p>;
  // Refresh the snapshot in place when a photo finishes. Remounting the
  // directory here would close the question the student is reading.
  return <>
    {(loaded.version !== version || loaded.attempt !== attempt) &&
      <p role="status">正在更新，下方仍是上次读取的目录。</p>}
    <PaperContents paper={loaded.paper} refresh={refresh} active={active} setActive={setActive} />
  </>;
}

/** One entry per visible multi-page capture, even if its photos span lists or days. */
export function PaperDirectories({ photos, alreadyShown = [] }: { photos: IntakePhoto[]; alreadyShown?: IntakePhoto[] }): ReactNode {
  const [chosen, choose] = useState<string | null>(null);
  const shown = new Set(alreadyShown.map(p => p.paperSet));
  const entries = new Map<string, IntakePhoto>();
  for (const p of photos) if (p.paperSet && !shown.has(p.paperSet) && !entries.has(p.paperSet)) entries.set(p.paperSet, p);
  if (!entries.size) return null;
  const active = chosen ? entries.get(chosen) : null;
  const version = active ? photos.filter(p => p.paperSet === chosen).map(p => p.id + ':' + p.state).join(',') : '';
  return <>
    <IonList inset className="paper-directories">
      {[...entries].map(([set, p]) => <IonItem button detail key={set} data-testid="paper-directory" onClick={() => choose(set)}>
        <IonIcon icon={documentsOutline} color="primary" slot="start" />
        <IonLabel>原卷目录<p>查看题干、小问和配图{entries.size > 1 ? ' · 照片 ' + p.number + ' 所在组' : ''}</p></IonLabel>
      </IonItem>)}
    </IonList>
    <IonModal isOpen={!!active} className="candidate-detail-modal" onDidDismiss={() => choose(null)}>
      <IonHeader className="modal-glass-header"><IonToolbar>
        <IonTitle>原卷目录</IonTitle>
        <IonButtons slot="end"><IonButton strong onClick={() => choose(null)}>完成</IonButton></IonButtons>
      </IonToolbar></IonHeader>
      <IonContent><div className="candidate-detail paper-directory" data-testid="paper-contents">
        {active && <OpenPaper key={chosen} photoId={active.id} version={version} />}
      </div></IonContent>
    </IonModal>
  </>;
}
