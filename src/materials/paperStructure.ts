import { canonicalQuestionNumber, isBareHeaderShell } from './answerSheet.js';
import type { CapturePageKind, Fragment } from './contracts.js';
import { isChoice, isResponseGuide, paperParts, partPath, startsWithPart, type PaperPart } from './paperParts.js';
import { isOptionOnlyText, isRejectedQuestion } from './regionPolicy.js';

export type PaperPage = {
  assetId: string;
  sourceHash: string;
  pageIndex: number;
  printedPage: number | null;
  pageKind: CapturePageKind | null;
  fragments: readonly Fragment[];
  unavailable?: boolean;
  partial?: boolean;
  pageCount?: number;
  inferred?: boolean;
  documentId?: string | null;
  subject?: string | null;
  scopeConflicts?: string[];
  stale?: boolean;
};

export type PaperIssue =
  | 'unavailable_page' | 'partial_page' | 'unknown_side' | 'missing_page' | 'page_conflict'
  | 'missing_number' | 'number_gap' | 'number_conflict' | 'no_paper' | 'no_stem'
  | 'uncertain_part' | 'uncertain_region' | 'missing_diagram' | 'orphan_diagram'
  | 'stale_region' | 'duplicate_page' | 'unknown_order' | 'uncertain_continuation' | 'duplicate_region';

export type PaperQuestion<T = Fragment> = {
  number: string;
  stems: T[];
  diagrams: T[];
  parts: PaperPart[];
  issues: PaperIssue[];
};
export type PaperStructure<T = Fragment> = {
  questions: PaperQuestion<T>[];
  pending: (T & { reason: PaperIssue })[];
  issues: PaperIssue[];
};

const choice = (f: Fragment) => isChoice(f.subpart) || isOptionOnlyText(f.text);
export const printedNumber = (text: string) => {
  const s = text.trimStart().slice(0, 32).replace(/[０-９]/gu, d => String.fromCharCode(d.charCodeAt(0) - 0xfee0));
  const match = /^(?:第\s*(\d{1,4})\s*题|(\d{1,4})[.．、](?!\d))/u.exec(s);
  return match?.[1] ?? match?.[2];
};
const sameText = (a: Fragment, b: Fragment) => a.text.trim() === b.text.trim();
const continuation = (f: Fragment) => /^(?:[（(【]?(?:续上页|接上页|续前页|上页续|续题|续[)）】])|continued\b)/iu
  .test(f.text.trim().replace(/^(?:第\s*[0-9０-９]+\s*题|[0-9０-９]+[.．、])\s*/u, ''));
const usableStem = (f: Fragment) => f.role === 'question' && !choice(f) && !isBareHeaderShell(f.text)
  && !isResponseGuide(f.text) && !/^[0-9０-９]{1,4}$/u.test(f.text.trim());
const uncertain = (f: Fragment) => f.check !== 'passed' || f.uncertainties.length > 0;

/** An explicit question heading outranks a continuation, but never another independent heading. */
function rootsConflict(roots: readonly Fragment[], pages: ReadonlyMap<string, PaperPage>): boolean {
  const headings = roots.filter(f => printedNumber(f.text));
  if (headings.length > 1 && headings.some(h => !sameText(h, headings[0]!))) return true;
  const first = headings[0] ?? roots[0]!;
  const from = pages.get(first.sourceHash)!;
  return roots.some(f => {
    if (f === first || sameText(f, first)) return false;
    if (f.assetId === first.assetId) return !headings.length;
    const to = pages.get(f.sourceHash)!;
    // A split sentence straddling consecutive printed pages may carry the
    // original number in the locator even though it has no new heading.
    return !(headings.length === 1 && from.printedPage && to.printedPage === from.printedPage + 1
      && first.box.y + first.box.height >= 0.8 && f.box.y <= 0.2
      && !/[。！？?!]$/u.test(first.text.trim()) && !printedNumber(f.text)
      && !from.fragments.some(r => usableStem(r) && r.order > first.order && canonicalQuestionNumber(r.number) !== canonicalQuestionNumber(first.number))
      && !to.fragments.some(r => usableStem(r) && r.order < f.order && canonicalQuestionNumber(r.number) !== canonicalQuestionNumber(f.number)));
  });
}

// A matching locator number alone does not link an isolated child across a
// gap, a later question, or two competing copies of a printed page.
function connectedRows(rows: Fragment[], root: Fragment, pages: Map<string, PaperPage>,
  disputed: Set<number>, hold: (f: Fragment, reason: PaperIssue) => void): Fragment[] {
  const start = pages.get(root.sourceHash)!;
  let last = start;
  const result: Fragment[] = [];
  for (const f of rows) {
    const page = pages.get(f.sourceHash)!;
    if (page !== start && page !== last) {
      if (!page.printedPage || !last.printedPage) { hold(f, 'unknown_order'); continue; }
      if (page.printedPage === last.printedPage) { hold(f, 'page_conflict'); continue; }
      const adjacent = page.printedPage === last.printedPage + 1
        && !disputed.has(page.printedPage) && !disputed.has(last.printedPage);
      const crossed = last.fragments.some(r => usableStem(r) && r.order > (result.at(-1) ?? root).order
        && canonicalQuestionNumber(r.number) !== canonicalQuestionNumber(root.number));
      if (!adjacent || crossed) { hold(f, 'uncertain_continuation'); continue; }
    }
    if (page !== start) {
      const afterNext = page.fragments.some(r => usableStem(r) && r.order < f.order
        && canonicalQuestionNumber(r.number) !== canonicalQuestionNumber(root.number));
      if (afterNext) { hold(f, 'uncertain_continuation'); continue; }
    }
    if (continuation(f) && page === start && f.order <= root.order) { hold(f, 'uncertain_continuation'); continue; }
    const path = partPath(f.subpart);
    if (f.role === 'question' && path && startsWithPart(f) && result.some(r => r.role === 'question'
      && r.assetId !== f.assetId && partPath(r.subpart) === path && startsWithPart(r))) {
      hold(f, 'uncertain_part');
      continue;
    }
    if (result.some(r => f.role === r.role && f.subpart === r.subpart && sameText(f, r)
      && (f.assetId === r.assetId ? f.box.x === r.box.x && f.box.y === r.box.y
        : f.role === 'question' && (!!printedNumber(f.text) || continuation(f))))) {
      hold(f, 'duplicate_region');
      continue;
    }
    result.push(f);
    last = page;
  }
  return result;
}

function gaps(numbers: number[]): boolean {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  return sorted.some((n, i) => n > (sorted[i - 1] ?? 0) + 1);
}

// Choose a single snapshot per photo before processing printed page order.
// Comparing only within each hash keeps an unrelated partial page in sequence.
function preferredCopies(ordered: readonly PaperPage[]): Map<string, PaperPage> {
  const best = new Map<string, PaperPage>();
  const quality = (p: PaperPage) => {
    const rows = p.fragments.filter(f => f.assetId === p.assetId && f.sourceHash === p.sourceHash
      && (f.role === 'diagram' || (usableStem(f) && !isRejectedQuestion(f))));
    return {
      hasStem: Number(rows.some(f => f.role === 'question' && canonicalQuestionNumber(f.number))),
      complete: Number(rows.length > 0 && !p.partial),
      verified: rows.filter(f => !uncertain(f)).length,
      total: rows.length,
    };
  };
  for (const page of ordered) {
    if (page.pageKind !== 'paper' || page.unavailable) continue;
    const previous = best.get(page.sourceHash);
    if (previous) {
      const a = quality(page), b = quality(previous);
      const improvement = a.hasStem - b.hasStem || a.complete - b.complete || a.verified - b.verified || a.total - b.total;
      if (improvement <= 0) continue;
    }
    best.set(page.sourceHash, page);
  }
  return best;
}

/**
 * Read-only index of printed evidence for ONE capture. It deliberately has no
 * answer, grade, selection or persistence input. A matching number on a sheet
 * (or the largest number in the capture) cannot create a question.
 */
export function buildPaperStructure(pages: readonly PaperPage[]): PaperStructure {
  const issues = new Set<PaperIssue>();
  const pending: PaperStructure['pending'] = [];
  const questions: PaperQuestion[] = [];
  const hold = (f: Fragment, reason: PaperIssue) => pending.push({ ...f, reason });
  const paper = new Map<string, PaperPage>();
  const seenPages = new Set<number>();
  const disputed = new Set<number>();
  const sheets = new Set(pages.filter(p => p.pageKind === 'answer_sheet').map(p => p.sourceHash));
  const groups = new Map<string, Fragment[]>();
  const ordered = [...pages].sort((a, b) => Number(!!a.unavailable) - Number(!!b.unavailable)
    || (a.printedPage ?? a.pageIndex) - (b.printedPage ?? b.pageIndex)
    || a.pageIndex - b.pageIndex || a.assetId.localeCompare(b.assetId));
  const preferred = preferredCopies(ordered);
  for (const page of ordered) {
    if (page.pageCount && pages.length < page.pageCount) issues.add('missing_page');
    if (page.pageKind === 'answer_sheet') continue;
    if (page.unavailable) { issues.add('unavailable_page'); continue; }
    const conflictingSide = sheets.has(page.sourceHash);
    if (page.pageKind === null || conflictingSide) issues.add('unknown_side');
    else {
      if (paper.has(page.sourceHash) || preferred.get(page.sourceHash) !== page) { issues.add('duplicate_page'); continue; }
      paper.set(page.sourceHash, page);
      if (page.printedPage !== null) {
        if (seenPages.has(page.printedPage)) { issues.add('page_conflict'); disputed.add(page.printedPage); }
        seenPages.add(page.printedPage);
      }
    }
    if (page.partial) issues.add('partial_page');
    const fragments = [...page.fragments].sort((a, b) => a.order - b.order
      || a.box.y - b.box.y || a.box.x - b.box.x || a.fragmentId.localeCompare(b.fragmentId));
    for (const f of fragments) {
      if ((f.role !== 'question' && f.role !== 'diagram') || isRejectedQuestion(f) || page.scopeConflicts?.includes(f.fragmentId)) continue;
      if (f.assetId !== page.assetId || f.sourceHash !== page.sourceHash) { issues.add('stale_region'); continue; }
      if (!page.pageKind || conflictingSide) { hold(f, 'unknown_side'); continue; }
      if (f.role === 'question' && isResponseGuide(f.text)) { hold(f, 'no_stem'); continue; }
      const number = canonicalQuestionNumber(f.number);
      if (!number || !/^[1-9]\d{0,3}$/u.test(number)) { hold(f, 'missing_number'); continue; }
      const heading = f.role === 'question' && (!f.subpart || /^\s*第/u.test(f.text)) ? printedNumber(f.text) : undefined;
      if (heading && heading !== number) { hold(f, 'number_conflict'); continue; }
      if (!groups.has(number)) groups.set(number, []);
      groups.get(number)!.push(f);
    }
  }
  if (!paper.size) issues.add('no_paper');
  if (gaps([...seenPages])) issues.add('missing_page');
  for (const [number, group] of groups) {
    const printed = group.filter(f => f.role === 'question');
    const roots = printed.filter(f => !continuation(f) && !startsWithPart(f) &&
      ((usableStem(f) && (!f.subpart || printedNumber(f.text) === number))
        || (!f.subpart && printedNumber(f.text) === number && isBareHeaderShell(f.text)
          && printed.some(p => p.assetId === f.assetId && partPath(p.subpart) && usableStem(p)))));
    if (!roots.length || rootsConflict(roots, paper)) {
      for (const f of group) hold(f, roots.length ? 'number_conflict' : f.role === 'diagram' ? 'orphan_diagram' : 'no_stem');
      continue;
    }
    const alerts = new Set<PaperIssue>();
    const root = roots.find(f => printedNumber(f.text)) ?? roots[0]!;
    const rows = connectedRows(group, root, paper, disputed, (f, code) => { hold(f, code); alerts.add(code); });
    const stems = rows.filter(f => f.role === 'question');
    const { parts, uncertain: ambiguous } = paperParts(stems);
    if (ambiguous) alerts.add('uncertain_part');
    const diagrams = rows.filter(f => {
      if (f.role !== 'diagram') return false;
      const path = partPath(f.subpart);
      if (path ? !parts.some(p => p.key === path) : f.subpart && !/^(?:图|圖|示意图|附图|[A-HＡ-Ｈ])/u.test(f.subpart)) {
        hold(f, 'orphan_diagram');
        alerts.add('orphan_diagram');
        return false;
      }
      return true;
    });
    if (rows.some(f => uncertain(f) || (f.role === 'question' && !f.text.trim())))
      alerts.add('uncertain_region');
    if (stems.some(f => f.requiresDiagram && !diagrams.some(d => !uncertain(d) && (
      f.subpart === d.subpart || (partPath(f.subpart) && partPath(f.subpart) === partPath(d.subpart))
      || (!f.subpart && !partPath(d.subpart))))))
      alerts.add('missing_diagram');
    questions.push({ number, stems, diagrams, parts, issues: [...alerts] });
  }
  questions.sort((a, b) => Number(a.number) - Number(b.number));
  if (gaps(questions.map(q => Number(q.number)))) issues.add('number_gap');
  if (!questions.length && paper.size) issues.add('no_stem');
  return { questions, pending, issues: [...issues] };
}
