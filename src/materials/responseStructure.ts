import { canonicalQuestionNumber, isBareHeaderShell, normalizeSubpart } from './answerSheet.js';
import type { Fragment } from './contracts.js';
import { isResponseGuide, partPath } from './paperParts.js';
import { buildPaperStructure, printedNumber, type PaperPage, type PaperQuestion } from './paperStructure.js';
import { responseConflicts } from './responseConflicts.js';

export type ResponseIssue =
  | 'missing_sheet' | 'missing_work' | 'missing_page' | 'unavailable_page' | 'partial_page'
  | 'unknown_side' | 'missing_number' | 'unknown_number' | 'number_conflict' | 'part_conflict'
  | 'uncertain_region' | 'unconfirmed_drawing' | 'competing_work' | 'duplicate_page' | 'page_conflict'
  | 'stale_region' | 'unknown_role' | 'unscoped_work' | 'subject_conflict';
export type ResponseKind = 'formal' | 'drawing' | 'draft' | 'mark' | 'correction';
export type ResponseFragment = Fragment & { role: Exclude<Fragment['role'], 'question' | 'reference_answer'> };
type Assigned<T> = T & { part: string | null; kind: ResponseKind };
type ResponseQuestion<T> = {
  number: string;
  regions: Assigned<T>[];
  missingParts: string[];
  issues: ResponseIssue[];
};
export type ResponseStructure<T = ResponseFragment> = {
  questions: ResponseQuestion<T>[];
  pending: (T & { reason: ResponseIssue; lookupNumber: string | null })[];
  issues: ResponseIssue[];
};

const checked = (f: Fragment) => f.check === 'passed' && !f.uncertainties.length;
const isWork = (row: { kind: ResponseKind }) => row.kind === 'formal' || row.kind === 'drawing';
const isResponse = (f: Fragment): f is ResponseFragment => f.role !== 'question' && f.role !== 'reference_answer';
const foldWidth = (s: string) => s.replace(/[（）０-９]/gu, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
const bodyOf = (text: string) => foldWidth(text.trimStart())
  .replace(/^(?:第\s*\d+\s*题\s*[.．、:：]?|\d+[.．、](?!\d))\s*/u, '')
  .replace(/^(?:解答|解|答|证明)\s*[:：]\s*/u, '');
const partPrefix = /^\(([1-9]\d?)\)\s*([①-⑳])?\s*/u;
const continuation = /^[(【]?(?:续上页|接上页|续前页|上页续|续题|续(?=[)】])|continued\b)[)】]?[\s,，、:：。]*/iu;
const continued = (text: string) => continuation.test(bodyOf(text).replace(partPrefix, ''));
// A continuation can appear before the question number, between it and the
// subpart, or immediately after both. Check the labels before comparing values.
const withoutContinuation = (text: string) => foldWidth(text.trimStart()).replace(continuation, '');
const labelledBody = (text: string) => bodyOf(withoutContinuation(text)).replace(continuation, '');
const answerBody = (text: string) => labelledBody(text).replace(partPrefix, '').replace(continuation, '');

function evidenceKind(f: ResponseFragment, page: PaperPage): ResponseKind | null {
  if (f.role === 'teacher_mark') return 'mark';
  if (f.role === 'correction') return 'correction';
  if (f.role === 'unknown') return null;
  const body = answerBody(f.text);
  if (!body.trim()) return null;
  if (isBareHeaderShell(f.text) || isResponseGuide(body) || /^(?:图中|本题|此处)?[(【\[]?(?:学生|考生)?(?:未见(?:学生)?(?:手绘|作图|笔迹|作答)|未作图|未作答|未填涂|没有作答|空白|备用图|无作答|无明显笔迹)/u.test(body)
    || /^请.{0,12}(?:手绘|绘制|作图|画出|作答)/u.test(body)) return null;
  if (page.pageKind === 'paper') return 'draft';
  // A printed grid, figure or spare diagram on a sheet is not proof of a drawing.
  const drawn = /学生(?:所)?(?:手绘|画|作图|绘制|作的图)|手绘|手画|画出(?:了|的)|作图痕迹/u.test(f.text)
    && !/空白|备用图|未(?:见|作图|画)|无(?:学生|手绘|作图)|请|要求|没有|示例/u.test(f.text);
  return drawn ? 'drawing' : f.role === 'student_work' ? 'formal' : null;
}

/** Do not infer a child from its neighbours, the order of photos or the shape of a formula. */
function responsePart(f: ResponseFragment, question: PaperQuestion): string | null | false {
  const label = normalizeSubpart(f.subpart);
  const explicit = partPath(label);
  if (label && !explicit) return false;
  const body = labelledBody(f.text);
  const prefix = partPrefix.exec(body);
  const marker = prefix ? partPath(prefix[1]! + (prefix[2] ?? '')) : null;
  if (marker && explicit && marker !== explicit && !explicit.startsWith(marker + '.')) return false;
  // Mixed boxes must stay intact for review. An adjacent marker can appear
  // without whitespace after OCR, even when only the first leaf is labelled.
  if (prefix && (explicit || question.parts.length)) {
    const rest = body.slice(prefix[0].length);
    if (/\([1-9]\d?\)/u.test(rest) || (prefix[2] && /[①-⑳]/u.test(rest))) return false;
  }
  if (!prefix && !explicit && question.parts.length && /\n[ \t]*\([1-9]\d?\)[ \t]*[\p{Letter}\d]/u.test(body)) return false;
  if (!prefix && explicit) {
    // The first answer can start without a marker. A following sibling
    // heading is a veto, unlike a reference such as “由（2）可知”.
    for (const m of body.matchAll(/[\s，,。；;:：\d]\(([1-9]\d?)\)(?=\s*[\p{Letter}\d])/gu)) {
      if (m[1] !== explicit.split('.')[0] && question.parts.some(p => p.key === m[1])) return false;
    }
  }
  const key = explicit ?? (question.parts.length ? marker : null);
  if (!key) return null;
  // A leading circled index may repeat a checked child label without its
  // parent. It cannot contradict that label or span two printed children.
  const parent = key.split('.')[0]!;
  if (question.parts.some(p => p.key.startsWith(parent + '.'))) {
    const bodyWithoutParent = body.replace(/^\([1-9]\d?\)\s*/u, '');
    const children = new Set<string>();
    for (const m of bodyWithoutParent.matchAll(/(?:^|\s)([①-⑳])/gu)) {
      const child = partPath(m[1]!, parent)!;
      if (!question.parts.some(p => p.key === child)) continue;
      if (key.includes('.') && key !== child && !key.startsWith(child + '.')) return false;
      children.add(child);
    }
    if (children.size > 1) return false;
  }
  const part = question.parts.find(p => p.key === key);
  if (!part) return false;
  return key;
}

// A verified printed subquestion anchors its own answer even if another
// region (for example the parent diagram) failed verification. A low-confidence
// parent can never anchor a whole-question answer or a different child.
function hasAnchor(q: PaperQuestion, part: string | null): boolean {
  if (!part) return checked(q.stems[0]!);
  const ids = q.parts.find(p => p.key === part)!.fragmentIds;
  return q.stems.some(s => ids.includes(s.fragmentId) && (checked(s) ||
    (checked(q.stems[0]!) && s.check === 'low' && s.uncertainties.length > 0
      && s.uncertainties.every(reason => reason === 'missing_diagram') && partPath(s.subpart) === part)));
}

type PageIndex = Map<string, PaperPage>;
function comparePages(a: PaperPage, b: PaperPage): number {
  return (a.printedPage ?? a.pageIndex) - (b.printedPage ?? b.pageIndex)
    || a.pageIndex - b.pageIndex || a.assetId.localeCompare(b.assetId);
}

function copies(pages: readonly PaperPage[], originalAssets: Set<string>): PaperPage[] {
  // Choose one actual photograph. A successful retake outranks a partial or failed extraction.
  const quality = (p: PaperPage) => p.fragments.filter(f => isResponse(f) && checked(f)).length;
  const best = [...pages].sort((a, b) => Number(originalAssets.has(b.assetId)) - Number(originalAssets.has(a.assetId))
    || Number(!!a.unavailable) - Number(!!b.unavailable) || Number(!!a.partial) - Number(!!b.partial)
    || quality(b) - quality(a) || comparePages(a, b));
  const byHash = new Map<string, PaperPage>();
  for (const page of best) if (!byHash.has(page.sourceHash)) byHash.set(page.sourceHash, page);
  return [...byHash.values()].sort(comparePages);
}

// Two standalone answers may disagree even on the same page. Several steps
// of a derivation or a drawing accompanying a calculation are not rival answers.
function finalValue(text: string): { variable: string; value: string } | null {
  const s = answerBody(text)
    .normalize('NFKC').replace(/\s+/gu, '')
    .replace(/^(?:答(?:案)?|结果)(?:为|是|:)?/u, '').replace(/[。.]$/u, '').replace(/−/gu, '-');
  const m = /^(?:([a-z]\d?)=)?([A-H]|[+-]?√?\d+(?:[./]\d+)?[%π°]?(?:[\p{Letter}]{1,6}[23]?(?:\/[a-z]+)?)?)$/iu.exec(s);
  return m ? { variable: m[1] ?? '', value: m[2]! } : null;
}

function competingParts(rows: Assigned<ResponseFragment>[], pages: PageIndex): Map<string | null, ResponseIssue> {
  const byPart = new Map<string | null, Map<string, Assigned<ResponseFragment>>>();
  const values = new Map<string, string>();
  const competing = new Map<string | null, ResponseIssue>();
  for (const row of rows.filter(isWork)) {
    const literal = row.kind === 'formal' && finalValue(row.text);
    if (literal) {
      const key = JSON.stringify([row.part, literal.variable]);
      if (values.has(key) && values.get(key) !== literal.value) competing.set(row.part, 'competing_work');
      values.set(key, literal.value);
    }
    if (!byPart.has(row.part)) byPart.set(row.part, new Map());
    const first = byPart.get(row.part)!;
    if (!first.has(row.assetId)) first.set(row.assetId, row);
  }
  for (const [part, groups] of byPart) {
    let previous: PaperPage | undefined;
    for (const row of groups.values()) {
      const page = pages.get(row.assetId)!;
      if (!previous && continued(row.text)) competing.set(part, 'missing_page');
      if (previous && (!continued(row.text) || !previous.printedPage || page.printedPage !== previous.printedPage + 1))
        competing.set(part, 'competing_work');
      previous = page;
    }
  }
  return competing;
}

// The capture document id is shared even when a user accidentally mixes
// subjects. Only explicit subject names count, in either language.
function subjectConflict(pages: (PaperPage | undefined)[]): boolean {
  const subjects = new Set<number>();
  for (const p of pages) {
    if (!p?.subject) continue;
    [/数学|math/iu, /物理|physic/iu, /化学|chemi/iu].forEach((re, i) => {
      if (re.test(p.subject!)) subjects.add(i);
    });
  }
  return subjects.size > 1;
}

/** Match only to existing P1 roots. This index never creates attempts or changes a verdict. */
export function buildResponseStructure(pages: readonly PaperPage[], paper = buildPaperStructure(pages)): ResponseStructure {
  const issues = new Set<ResponseIssue>();
  const pending: ResponseStructure['pending'] = [];
  const pageById = new Map(pages.map(p => [p.assetId, p]));
  const originals = new Map(paper.questions.map(q => [q.number, q]));
  const rows = new Map(paper.questions.map(q => [q.number, [] as Assigned<ResponseFragment>[]]));
  const alerts = new Map(paper.questions.map(q => [q.number, new Set<ResponseIssue>()]));
  const disputed = new Set(paper.pending.filter(f => f.reason === 'number_conflict')
    .flatMap(f => [canonicalQuestionNumber(f.number), printedNumber(f.text)]));
  const originalAssets = new Set(paper.questions.flatMap(q => [...q.stems, ...q.diagrams].map(f => f.assetId)));
  const selected = copies(pages, originalAssets);
  const sheets = selected.filter(p => p.pageKind === 'answer_sheet' && !p.unavailable);
  const hasSheet = pages.some(p => p.pageKind === 'answer_sheet');
  if (!sheets.length) issues.add('missing_sheet');
  if (paper.issues.includes('missing_page') || pages.some(p => p.pageCount && p.pageCount > pages.length))
    issues.add('missing_page');
  if (selected.length < pages.length) issues.add('duplicate_page');
  for (const page of pages) {
    if (page.unavailable) issues.add('unavailable_page');
    if (page.partial) issues.add('partial_page');
    if (page.stale) issues.add('stale_region');
  }
  const printed = sheets.flatMap(p => p.printedPage ? [p.printedPage] : []);
  if (printed.some((n, i) => i > 0 && n > printed[i - 1]! + 1)) issues.add('missing_page');
  const hold = (f: ResponseFragment, reason: ResponseIssue) => {
    const lookupNumber = canonicalQuestionNumber(f.number);
    pending.push({ ...f, reason, lookupNumber });
    alerts.get(lookupNumber ?? '')?.add(reason);
  };
  for (const page of selected) {
    if (page.unavailable) continue;
    const unknown = !page.pageKind || pages.some(p => p.sourceHash === page.sourceHash && p.pageKind && p.pageKind !== page.pageKind);
    const duplicateNumber = page.pageKind === 'answer_sheet' && page.printedPage &&
      sheets.some(p => p !== page && p.printedPage === page.printedPage);
    if (unknown) issues.add('unknown_side');
    if (duplicateNumber) issues.add('page_conflict');
    const evidence = page.fragments.filter(isResponse)
      .sort((a, b) => a.order - b.order || a.box.y - b.box.y || a.box.x - b.box.x || a.fragmentId.localeCompare(b.fragmentId));
    const seen = new Set<string>();
    const unique = evidence.filter(f => {
      if (f.assetId !== page.assetId || f.sourceHash !== page.sourceHash) { issues.add('stale_region'); return false; }
      const { x, y, width, height } = f.box;
      const key = JSON.stringify([f.role, canonicalQuestionNumber(f.number) ?? f.number, normalizeSubpart(f.subpart),
        foldWidth(f.text.trim()).replace(/\s+/gu, ' '), x, y, width, height, f.page, f.check, f.uncertainties,
        page.scopeConflicts?.includes(f.fragmentId)]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const conflicts = page.pageKind === 'answer_sheet'
      ? responseConflicts([...page.fragments.filter(f => f.role === 'question'), ...unique]) : null;
    for (const f of unique) {
      if (page.scopeConflicts?.includes(f.fragmentId)) { hold(f, 'part_conflict'); continue; }
      if (f.role === 'diagram' && page.pageKind !== 'answer_sheet') continue;
      if (unknown) { hold(f, 'unknown_side'); continue; }
      if (duplicateNumber || (f.page && page.printedPage && f.page !== page.printedPage)) { hold(f, 'page_conflict'); continue; }
      const number = canonicalQuestionNumber(f.number);
      if (!number) { hold(f, 'missing_number'); continue; }
      const heading = f.role === 'student_work' || f.role === 'correction'
        ? printedNumber(withoutContinuation(f.text)) : undefined;
      if (disputed.has(number) || (heading && heading !== number)) { hold(f, 'number_conflict'); continue; }
      const question = originals.get(number);
      if (!question) { hold(f, 'unknown_number'); continue; }
      const root = question.stems[0]!;
      if (page.documentId !== pageById.get(root.assetId)?.documentId || question.issues.includes('page_conflict')) {
        hold(f, 'page_conflict'); continue;
      }
      if (subjectConflict([page, ...question.stems.map(s => pageById.get(s.assetId))])) {
        hold(f, 'subject_conflict'); continue;
      }
      if (!checked(f)) { hold(f, 'uncertain_region'); continue; }
      const conflict = conflicts?.get(f.fragmentId);
      if (conflict) { hold(f, conflict); continue; }
      if (page.pageKind === 'paper' && !hasSheet && f.role === 'student_work') { hold(f, 'missing_sheet'); continue; }
      const kind = evidenceKind(f, page);
      if (!kind) { hold(f, f.role === 'unknown' ? 'unknown_role' : f.role === 'diagram' ? 'unconfirmed_drawing' : 'uncertain_region'); continue; }
      const part = responsePart(f, question);
      if (part === false) { hold(f, 'part_conflict'); continue; }
      if (!hasAnchor(question, part)) { hold(f, 'uncertain_region'); continue; }
      rows.get(number)!.push({ ...f, part, kind });
    }
  }
  const questions = paper.questions.map(q => {
    const all = rows.get(q.number)!;
    const warnings = alerts.get(q.number)!;
    const competing = competingParts(all, pageById);
    const regions = all.filter(row => {
      if (row.kind === 'draft' || !competing.has(row.part)) return true;
      const reason = competing.get(row.part)!;
      if (reason === 'missing_page') issues.add(reason);
      hold(row, reason);
      return false;
    });
    const work = regions.filter(isWork);
    if (!work.length) warnings.add('missing_work');
    const leaves = q.parts.filter(p => !q.parts.some(c => c.key.startsWith(p.key + '.')));
    const missingParts = leaves.filter(p => !work.some(f => f.part === p.key)).map(p => p.key);
    if (missingParts.length) warnings.add('unscoped_work');
    return { number: q.number, regions, missingParts, issues: [...warnings] };
  });
  return { questions, pending, issues: [...issues] };
}
