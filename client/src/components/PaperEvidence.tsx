import { useState, type ReactNode, type RefObject } from 'react';
import type { IntakePaper, IntakeResponses } from '../../../src/web/apiTypes.js';
import { originalImageUrl } from '../../../src/web/materialImageUrls.js';
import { StemText } from './StemText.js';

type Page = IntakePaper['pages'][number];
type Pages = ReadonlyMap<string, Page>;
type Question = IntakeResponses['questions'][number];
type Region = Question['regions'][number];
type Pending = IntakeResponses['pending'][number];

export function pageName(page: Page): string {
  const side = page.pageKind === 'paper' ? '原卷' : page.pageKind === 'answer_sheet' ? '答题卡' : '页别待核';
  const name = page.printedPage ? side + '第 ' + page.printedPage + ' 页' :
    page.pageIndex ? side + ' · 照片 ' + page.pageIndex : side + ' · 页码待核';
  return page.inferred ? name + '（页别推断）' : name;
}

export function EvidenceImage({ src, label }: { src: string; label: string }): ReactNode {
  const [failed, setFailed] = useState(false);
  if (failed) return <button type="button" className="paper-retry" onClick={() => setFailed(false)}>{label}未加载，点此重试</button>;
  return <img src={src} alt={label} loading="lazy" onError={() => setFailed(true)} />;
}

const reasons: Record<IntakeResponses['issues'][number], string> = {
  missing_sheet: '没有找到答题卡，请对照整页照片。',
  missing_work: '暂未找到这道题的正式作答。',
  missing_page: '整卷可能缺页，有些作答还不能归题。',
  unavailable_page: '暂时读不到部分页面，作答可能不全。',
  partial_page: '有页面只读出了一部分作答。',
  unknown_side: '还分不清这张照片是原卷还是答题卡。',
  missing_number: '没有读到作答的题号。',
  unknown_number: '原卷中没找到这个题号。',
  number_conflict: '作答的题号有冲突。',
  part_conflict: '作答的小问与原题对不上。',
  uncertain_region: '这段内容还需要对照照片核对。',
  unconfirmed_drawing: '还不能确定这幅图是不是你的作图。',
  competing_work: '有多份作答，暂时无法确定哪一份是正式作答。',
  duplicate_page: '同一页重复上传，只展示一份作答。',
  page_conflict: '照片的页码或所属试卷需要核对。',
  subject_conflict: '这页与原题的学科不一致，请核对照片。',
  stale_region: '有内容和当前照片不一致，已暂时隐藏。',
  unknown_role: '暂时分不清这段内容的用途。',
  unscoped_work: '暂时无法确定这段作答属于哪一问。',
};

export function ResponseNotes({ issues, missingParts = [] }: { issues: IntakeResponses['issues']; missingParts?: string[] }): ReactNode {
  return issues.map(code => <p key={code} className="tone-orange">
    {code === 'unscoped_work' && missingParts.length ?
      '第 ' + missingParts.join('、') + ' 小问暂未找到对应的正式作答。' : reasons[code]}
  </p>);
}

const kinds: Record<Region['kind'], string> = {
  formal: '正式作答', drawing: '作图', draft: '草稿', mark: '批改痕迹', correction: '订正',
};

function labelFor(row: Region | Pending): string {
  if ('kind' in row) return kinds[row.kind];
  if (row.role === 'teacher_mark') return '批改痕迹';
  if (row.role === 'correction') return '订正';
  if (row.role === 'diagram') return '图形';
  return row.role === 'student_work' ? '笔迹' : '片段';
}

function ResponseRegion({ row, page }: { row: Region | Pending; page: Page }): ReactNode {
  const source = originalImageUrl(page.source);
  const label = labelFor(row);
  return <div className="paper-region paper-response">
    <div className="paper-response-source">
      <span><b>{label}</b> · {pageName(page)}</span>
      {source && <a href={source} target="_blank" rel="noreferrer" aria-label={'查看原图 · ' + pageName(page)}>查看原图</a>}
    </div>
    {row.uncertain && !('reason' in row) && <p className="tone-orange">这段内容待核对。</p>}
    {row.text && <StemText text={row.text} looseBlanks />}
    <EvidenceImage src={row.crop} label={label + '照片'} />
  </div>;
}

/** Use the server's exact part keys. A question-wide mark or draft stays at question level. */
export function QuestionResponses({ question, parts, pages }: {
  question: Question; parts: IntakePaper['questions'][number]['parts']; pages: Pages;
}): ReactNode {
  const render = (row: Region) => <ResponseRegion key={row.crop} row={row} page={pages.get(row.assetId)!} />;
  return <section className="paper-responses" aria-label="作答与批改">
    <h3>作答与批改</h3>
    <ResponseNotes issues={question.issues.filter(code => code !== 'unscoped_work' || !question.issues.includes('missing_work'))}
      missingParts={question.missingParts} />
    {[null, ...parts.map(p => p.key)].map(part => {
      const rows = question.regions.filter(row => row.part === part);
      const missing = part !== null && question.missingParts.includes(part);
      if (!rows.length && !missing) return null;
      const drafts = rows.filter(row => row.kind === 'draft');
      return <div className="paper-response-part" key={part ?? 'whole'}>
        {part ? <h4>第 {part} 小问</h4> : parts.length > 0 && <h4>未分到小问</h4>}
        {missing && <p className="tone-orange">暂未找到这一问的正式作答。</p>}
        {rows.filter(row => row.kind !== 'draft').map(render)}
        {drafts.length > 0 && <details>
          <summary>草稿 · {drafts.length} 段</summary>
          {drafts.map(render)}
        </details>}
      </div>;
    })}
  </section>;
}

export function PendingResponses({ pending, pages, panel, filter, clear }: {
  pending: Pending[]; pages: Pages; panel: RefObject<HTMLDetailsElement | null>; filter: string | null; clear: () => void;
}): ReactNode {
  const [open, setOpen] = useState(false);
  if (!pending.length) return null;
  const rows = filter ? pending.filter(row => row.lookupNumber === filter) : pending;
  return <details className="sheet-card paper-sources" ref={panel} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>暂未归题的作答与批改 · {pending.length}</summary>
    {filter && <>
      <p>只看识别题号为 {filter} 的片段，归属尚未确认。</p>
      <button className="paper-retry" type="button" onClick={clear}>查看全部待核片段</button>
    </>}
    {open && rows.map(row => <div className="paper-response-part" key={row.crop}>
      <p className="tone-orange">
        {[row.number && '识别题号 ' + row.number, row.subpart, reasons[row.reason]].filter(Boolean).join(' · ')}
      </p>
      <ResponseRegion row={row} page={pages.get(row.assetId)!} />
    </div>)}
  </details>;
}
