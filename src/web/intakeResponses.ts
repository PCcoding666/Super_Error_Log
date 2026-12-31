import { canonicalQuestionNumber, questionSubpart } from '../materials/answerSheet.js';
import type { Fragment, QuestionBundle } from '../materials/contracts.js';
import { assetImageUrl, fragmentCropUrl } from '../materials/displayDerivatives.js';
import { partPath } from '../materials/paperParts.js';
import { buildPaperStructure } from '../materials/paperStructure.js';
import { captureSnapshot, multiCaptureId, readPaperCapture } from '../materials/paperCapture.js';
import { buildResponseStructure, type ResponseFragment } from '../materials/responseStructure.js';
import type { MaterialStore } from '../materials/store.js';
import type { IntakeCandidateDetail, IntakeResponses, ResponseRegion } from './apiTypes.js';

function region(f: ResponseFragment): ResponseRegion {
  return {
    assetId: f.assetId, fragmentId: f.fragmentId, role: f.role,
    number: f.number, revision: f.revision, subpart: f.subpart, check: f.check,
    uncertain: f.check !== 'passed' || f.uncertainties.length !== 0,
    text: f.text, crop: fragmentCropUrl(f, 'big'),
  };
}

/** Original print stays separately readable. Whitelist evidence, never reference answers or model traces. */
export function readIntakeResponses(store: MaterialStore, photoId: string): IntakeResponses | null {
  const pages = readPaperCapture(store, photoId);
  if (!pages) return null;
  const result = buildResponseStructure(pages);
  return {
    snapshot: captureSnapshot(pages),
    issues: result.issues,
    pending: result.pending.map(f => ({ ...region(f), reason: f.reason, lookupNumber: f.lookupNumber })),
    questions: result.questions.map(q => ({
      ...q, regions: q.regions.map(f => ({ ...region(f), part: f.part, kind: f.kind })),
    })),
  };
}

type Traces = Pick<IntakeCandidateDetail, 'work' | 'marks' | 'responseNotice'> & {
  /** For assembling the candidate only. Never expose the set to the client. */
  paperDiagrams?: Set<string>;
};

function singlePage(question: QuestionBundle): Traces {
  return {
    work: question.attempts.flatMap(attempt => attempt.fragments.flatMap((fragment): IntakeCandidateDetail['work'] => {
      if (!fragment.text.trim()) return [];
      if (fragment.role === 'student_work') return [{ text: fragment.text, label: null }];
      if (fragment.role === 'correction') return [{ text: fragment.text, label: '订正' }];
      return [];
    })),
    marks: question.teacherMarks.filter(fragment => fragment.text.trim()).map(fragment => ({ text: fragment.text })),
  };
}

/** A candidate still represents a particular scope. Show its verified continuations
 * without copying answers across siblings, changing a selection or re-grading it. */
export function candidateResponses(store: MaterialStore, question: QuestionBundle): Traces {
  const own = [...question.attempts.flatMap(a => a.fragments), ...question.teacherMarks,
    ...question.stem.filter(f => f.role === 'diagram')];
  const anchor = question.stem[0] ?? own[0];
  if (!anchor) return singlePage(question);
  // A student can explicitly assign a set to another document. Capture
  // membership, not a document ID prefix, determines which read path to use.
  const pages = readPaperCapture(store, anchor.assetId);
  if (!pages && !multiCaptureId(store, anchor.assetId)) return singlePage(question);
  const work: Traces['work'] = [], marks: Traces['marks'] = [];
  if (!pages || !pages.some(p => p.assetId === anchor.assetId && p.documentId === question.documentId)) {
    return { work, marks, paperDiagrams: new Set(), responseNotice: '当前材料有变化，请刷新后对照照片。' };
  }
  // Compute candidate scope only from the very same surviving revisions.
  // A moved row can be the first item of an otherwise valid attempt.
  const live = new Map(pages.flatMap(p => p.fragments.map(f => [f.fragmentId, f.revision] as const)));
  const current = (f: Fragment) => live.get(f.fragmentId) === f.revision;
  const actual = {
    ...question, stem: question.stem.filter(current), teacherMarks: question.teacherMarks.filter(current),
    attempts: question.attempts.map(a => ({ ...a, fragments: a.fragments.filter(current) })),
  };
  if ((question.stem.some(f => f.role === 'question') && !actual.stem.some(f => f.role === 'question'))
    || (!actual.stem.length && !own.some(current)))
    return { work, marks, paperDiagrams: new Set(), responseNotice: '当前材料有变化，请刷新后对照照片。' };
  const paper = buildPaperStructure(pages);
  const index = buildResponseStructure(pages, paper);
  const number = canonicalQuestionNumber(question.number);
  const printed = paper.questions.find(q => q.number === number);
  const paperDiagrams = new Set(printed?.diagrams.map(f => f.fragmentId));
  // A previously linked print-only candidate may consist of a single
  // verified diagram whose subpart P1 could not establish. Keep its original
  // source visible, without promoting the diagram to an answer or an anchor.
  for (const page of pages) {
    if (page.pageKind !== 'paper' || pages.some(p => p.sourceHash === page.sourceHash && p.pageKind === 'answer_sheet')) continue;
    for (const f of page.fragments) {
      if (f.role === 'diagram' && f.check === 'passed' && !f.uncertainties.length
        && !page.scopeConflicts?.includes(f.fragmentId) && canonicalQuestionNumber(f.number) === number)
        paperDiagrams.add(f.fragmentId);
    }
  }
  const scope = questionSubpart(actual);
  const part = partPath(scope);
  const match = index.questions.find(q => q.number === number);
  const sources = new Map(pages.map(p => [p.assetId, p]));
  const trace = (f: ResponseFragment, label: string, key: string | null, pending: boolean) => {
    const p = sources.get(f.assetId)!;
    const side = p.pageKind === 'answer_sheet' ? '答题卡' : p.pageKind === 'paper' ? '原卷' : '页别待核';
    const page = side + (p.printedPage ? '第 ' + p.printedPage + ' 页' : ' · 照片 ' + p.pageIndex)
      + (p.inferred ? '（页别推断）' : '');
    const line = {
      text: f.text, label, fragmentId: f.fragmentId, pageKind: p.pageKind, part: key,
      role: f.role, revision: f.revision,
      page, crop: fragmentCropUrl(f, 'big'), source: assetImageUrl(p.assetId, p.sourceHash, 'big'), pending,
    };
    if (f.role === 'teacher_mark') marks.push(line);
    else work.push(line);
  };
  const labels = { formal: '正式作答', draft: '原卷草稿', correction: '订正', mark: '批改痕迹', drawing: '作图' };
  const ids = new Set(own.filter(current).map(f => f.fragmentId));
  // Only an actual P1 stem can expand across siblings. A provisional
  // candidate with a verified link to a specific child may still show that
  // child's other pages, but the printed number alone cannot authorize it.
  const anchorIds = new Set(printed?.stems.map(f => f.fragmentId));
  const hasPrint = actual.stem.some(f => anchorIds.has(f.fragmentId) && f.check === 'passed'
    && !f.uncertainties.length && partPath(f.subpart) === part);
  const hasPartLink = part && match?.regions.some(r => r.part === part && ids.has(r.fragmentId));
  let hasWork = false;
  for (const r of match?.regions ?? []) {
    if (sources.get(r.assetId)?.documentId !== question.documentId) continue;
    if (scope && (!part || part !== r.part)) continue;
    if (!hasPrint && !hasPartLink && !ids.has(r.fragmentId)) continue;
    trace(r, labels[r.kind], r.part, false);
    if (r.kind === 'formal' || r.kind === 'drawing') hasWork = true;
  }
  // Never replace an unavailable current link with a stale, moved or detached bundle row.
  const held = { teacher_mark: '批改待核', correction: '订正待核', diagram: '图形待核',
    unknown: '用途待核', student_work: '笔迹待核' };
  for (const f of index.pending) {
    if (!ids.has(f.fragmentId)) continue;
    trace(f, held[f.role], null, true);
  }
  const responseNotice = hasWork ? '作答按原卷归题，原有判断未重新计算。'
    : match?.regions.some(r => r.kind === 'formal' || r.kind === 'drawing')
      ? '本题还有其他作答，请到原卷目录按小问核对。'
      : '暂未核实对应的正式作答，可在原卷目录查看整页和待核片段。';
  return { work, marks, responseNotice, paperDiagrams };
}
