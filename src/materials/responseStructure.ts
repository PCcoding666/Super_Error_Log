import { canonicalQuestionNumber, isBareHeaderShell, normalizeSubpart } from './answerSheet.js';
import type { Fragment } from './contracts.js';
import { isResponseGuide, paperParts, partPath } from './paperParts.js';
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
// A continuation can appear before the question number, between it and the
// subpart, or immediately after both. Check the labels before comparing values.
const withoutContinuation = (text: string) => foldWidth(text.trimStart()).replace(continuation, '');
function labelledBody(f: ResponseFragment): string {
  const raw = bodyOf(withoutContinuation(f.text)).replace(continuation, '')
    .replace(/\([ \t\u3000]*([1-9]\d?)[ \t\u3000]*\)/gu, '($1)');
  // A printed caption may precede the first labelled answer. Validate that
  // heading against the metadata; never skip an earlier marker to find one.
  const first = f.subpart ? raw.search(/\([1-9]\d?\)|[①-⑳]/u) : -1;
  return first > 0 && /[:：]\s*$/u.test(raw.slice(0, first)) ? raw.slice(first) : raw;
}
const continued = (f: ResponseFragment) => continuation.test(bodyOf(f.text))
  || continuation.test(labelledBody(f).replace(partPrefix, ''));
const answerBody = (f: ResponseFragment) => labelledBody(f).replace(partPrefix, '').replace(continuation, '');

function blankOrInstruction(text: string): boolean {
  return isResponseGuide(text)
    || /^(?:图中|本题|此处)?[(【\[]?(?:学生|考生)?(?:未见(?:学生)?(?:手绘|作图|笔迹|作答)|未作图|未作答|未填涂|没有作答|空白|备用图|无作答|无明显笔迹)/u.test(text)
    || /^请.{0,12}(?:手绘|绘制|作图|画出|作答)/u.test(text);
}

function evidenceKind(f: ResponseFragment, page: PaperPage): ResponseKind | null {
  if (f.role === 'teacher_mark') return 'mark';
  if (f.role === 'correction') return 'correction';
  if (f.role === 'unknown') return null;
  const body = answerBody(f);
  // A caption can itself be a blank indicator or an instruction. Check it
  // before trimming the caption as well as the text after each label.
  if (!body.trim() || isBareHeaderShell(f.text) || blankOrInstruction(body) || blankOrInstruction(f.text.trim())
    || f.text.split(/[:：\n]/u).some(line => blankOrInstruction(bodyOf(withoutContinuation(line))
      .replace(continuation, '').replace(partPrefix, '')))) return null;
  if (page.pageKind === 'paper') return 'draft';
  // A printed grid, figure or spare diagram on a sheet is not proof of a drawing.
  const drawn = /学生(?:所)?(?:手绘|画|作图|绘制|作的图)|手绘|手画|画出(?:了|的)|作图痕迹/u.test(f.text)
    && !/空白|备用图|未(?:见|作图|画)|无(?:学生|手绘|作图)|请|要求|没有|示例/u.test(f.text);
  return drawn ? 'drawing' : f.role === 'student_work' ? 'formal' : null;
}

// OCR can concatenate answers, even two conflicting copies of the same
// heading. The next heading may be blank. Exclude operands and references,
// including a chain such as 联立(1)(2), but never extend it across a line.
function anotherHeading(body: string): boolean {
  let cursor = 0, reference = false;
  for (const m of body.matchAll(/\([1-9]\d?\)/gu)) {
    const before = body.slice(cursor, m.index);
    cursor = m.index + m[0].length;
    reference = /(?:由|根据|结合|代入|将|把|见|利用|参照|依据|参看|联立|式)[ \t]*$/u.test(before)
      || (reference && /^[ \t]*[、，,和与及]?[ \t]*$/u.test(before));
    if (reference) continue;
    const after = body.slice(cursor);
    if (/[有为是共][ \t]*$/u.test(before) && /^[ \t]*[个只位件张次种本组人条名台道]/u.test(after)) continue;
    // Check both sides: g(2)=3 is a function, but g(2)h or A×(2)B can
    // be adjacent answers with a grading cross. Do not infer multiplication.
    const operand = /(?:[=<>÷*/^+−-]|[\d)][ \t]*×)[ \t]*$/u.test(before);
    const fn = /(?:[fgh]|sin|cos|tan|log|ln)[ \t]*$/u.test(before);
    if ((operand || fn) && /^[ \t]*(?:$|[\r\n=<>≤≥≠()÷×*/^+−²³，,。；;-]|的|是|为)/u.test(after)) continue;
    if (operand && /^[ \t]*[xyz]/u.test(after)) continue;
    return true;
  }
  return false;
}

function writtenPart(body: string, explicit: string | null): string | null {
  const prefix = partPrefix.exec(body);
  if (prefix) return partPath(prefix[1]! + (prefix[2] ?? ''));
  // A circled digit can check an existing child label, but cannot supply its parent.
  return explicit?.includes('.') && /^[①-⑳]/u.test(body) ? partPath(body[0]!, explicit.split('.')[0]) : null;
}

// A blank notice may be followed by a real correction. A printed score,
// a run of labels or punctuation alone is not a conflicting response.
function hasHeadingContent(f: ResponseFragment): boolean {
  return answerBody(f).replace(/[①-⑳]/gu, '').split(/[，,；;。！？!?\r\n]+/u).some(piece => {
    const text = piece.trim();
    return /[\p{L}\p{N}\p{S}]/u.test(text) && !isBareHeaderShell(text) && !blankOrInstruction(text);
  });
}

// An extractor may split a solution into several rows, assigning the same
// incorrect part to each. A contradictory heading discredits both labels
// on this sheet for this question, including rows scanned before the heading.
// A row with an independent, matching heading need not rely on that metadata.
function disputedSteps(page: PaperPage, evidence: ResponseFragment[]): Set<string> {
  const disputed = new Map<string, Set<string>>();
  const dependent: { id: string; number: string; part: string }[] = [];
  for (const f of evidence) {
    if (!checked(f) || page.scopeConflicts?.includes(f.fragmentId)
      || (f.page && page.printedPage && f.page !== page.printedPage)) continue;
    const number = canonicalQuestionNumber(f.number), part = partPath(f.subpart);
    if (!number || !part) continue;
    const body = labelledBody(f), written = writtenPart(body, part);
    const parent = part.split('.')[0]!;
    if (written === part && partPrefix.test(body)) continue;
    // A standalone circled digit still depends on its parent.
    dependent.push({ id: f.fragmentId, number, part: written === part ? parent : part });
    if (!written || written === part || part.startsWith(written + '.') || written.startsWith(part + '.')) continue;
    const heading = printedNumber(withoutContinuation(f.text));
    if ((heading && heading !== number) || !evidenceKind(f, page)) continue;
    // A drawing, correction or mark may introduce the same block. A bare
    // label, blank or printed instruction cannot discredit nearby work.
    if (!hasHeadingContent(f)) continue;
    const scopes = disputed.get(number) ?? new Set<string>();
    const other = written.split('.')[0]!;
    scopes.add(parent === other ? part : parent);
    scopes.add(parent === other ? written : other);
    disputed.set(number, scopes);
  }
  const held = new Set<string>();
  for (const { id, number, part } of dependent) {
    for (const scope of disputed.get(number) ?? []) {
      if (part === scope || part.startsWith(scope + '.')) held.add(id);
    }
  }
  return held;
}

/** Do not infer a child from its neighbours, the order of photos or the shape of a formula. */
function responsePart(f: ResponseFragment, question: PaperQuestion): string | null | false {
  const label = normalizeSubpart(f.subpart);
  const explicit = partPath(label);
  if (label && !explicit) return false;
  const body = labelledBody(f);
  const prefix = partPrefix.exec(body);
  const marker = writtenPart(body, explicit);
  if (marker && explicit && marker !== explicit && !explicit.startsWith(marker + '.')) return false;
  const key = explicit ?? (question.parts.length ? marker : null);
  const rest = body.slice(prefix?.[0].length ?? 0);
  if ((prefix || explicit || question.parts.length) && anotherHeading(rest)) return false;
  if (prefix?.[2] && /[①-⑳]/u.test(rest)) return false;
  if (!key) return null;
  const parent = key.split('.')[0]!;
  // A leading circled index may repeat a checked child label without its
  // parent. It cannot contradict that label or span two printed children.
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
// region (for example the parent diagram) failed verification. Since #399 a
// checked answer with a matching heading also anchors under a low-confidence
// stem (stem doubt stays a question warning); a whole-question formal/drawing
// answer still requires a trusted root, and marks/corrections carry their number.
function anchorIssue(q: PaperQuestion, part: string | null, conflicts: Set<string>, kind: ResponseKind): ResponseIssue | undefined {
  const root = q.stems[0]!;
  const rootConflicted = conflicts.has(root.fragmentId);
  if (!part) {
    // Marks and corrections carry their own printed number; a doubtful stem
    // warns about the question but does not hold them (#399). Whole-question
    // formal/drawing answers still require a trusted root (conservative).
    if (kind === 'mark' || kind === 'correction') return rootConflicted ? 'part_conflict' : undefined;
    const trustedRoot = checked(root) && !rootConflicted;
    return trustedRoot ? undefined : rootConflicted ? 'part_conflict' : 'uncertain_region';
  }
  const ids = q.parts.find(p => p.key === part)!.fragmentIds;
  if (ids.some(id => conflicts.has(id))) return 'part_conflict';
  // A checked answer whose heading matches a printed part anchors independently
  // of a low-confidence or missing-diagram stem (#399). The stem doubt is kept
  // as a question-level warning by the caller, never silently dropped.
  return undefined;
}

// Whether the printed stem backing this assignment is itself verified. Used to
// surface a question-level warning when a checked answer is associated despite
// stem doubt; it never vetoes the assignment on its own.
function stemTrusted(q: PaperQuestion, part: string | null, conflicts: Set<string>): boolean {
  const root = q.stems[0]!;
  if (!part) return checked(root) && !conflicts.has(root.fragmentId);
  const ids = q.parts.find(p => p.key === part)!.fragmentIds;
  return !ids.some(id => conflicts.has(id))
    && ids.some(id => { const f = q.stems.find(s => s.fragmentId === id); return !!f && checked(f); });
}

// Intersection over the smaller box area: near-1 means the two crops describe the
// same physical region, not merely neighbouring answers.
function boxOverlapRatio(a: Fragment['box'], b: Fragment['box']): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  const smaller = Math.min(a.width * a.height, b.width * b.height);
  return smaller > 0 ? (w * h) / smaller : 0;
}

// A part-less correction that geometrically duplicates a checked, part-scoped
// mark/correction of the same number inherits that part. Only the part is
// inherited (never a number), only from trusted same-number evidence, and only
// when the crops essentially coincide — distinct-part corrections are untouched.
function inheritedCorrectionPart(f: ResponseFragment, question: PaperQuestion, pool: ResponseFragment[]): string | null {
  const num = canonicalQuestionNumber(f.number);
  let best: string | null = null;
  for (const m of pool) {
    if (m === f || (m.role !== 'correction' && m.role !== 'teacher_mark')) continue;
    if (!checked(m) || canonicalQuestionNumber(m.number) !== num) continue;
    const part = partPath(m.subpart);
    if (!part || !question.parts.some(p => p.key === part)) continue;
    if (boxOverlapRatio(f.box, m.box) < 0.9) continue;
    if (best === null || part.length > best.length) best = part;
  }
  return best;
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
function finalValue(f: ResponseFragment): { variable: string; value: string } | null {
  const s = answerBody(f)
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
    const literal = row.kind === 'formal' && finalValue(row);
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
      if (!previous && continued(row)) competing.set(part, 'missing_page');
      if (previous && (!continued(row) || !previous.printedPage || page.printedPage !== previous.printedPage + 1))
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
  const printedConflicts = new Set(paper.questions.filter(q => q.issues.includes('uncertain_part'))
    .flatMap(q => [...paperParts(q.stems).conflicts]));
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
    if (conflicts) {
      for (const id of disputedSteps(page, unique)) if (!conflicts.has(id)) conflicts.set(id, 'part_conflict');
    }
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
      let part = responsePart(f, question);
      if (part === false) { hold(f, 'part_conflict'); continue; }
      // #399 fix ④: a correction crop that duplicates a trusted, part-scoped
      // mark/correction of the same number inherits that part instead of standing
      // alone as an unscoped claim (which would spuriously flag wrong_part).
      if (part === null && kind === 'correction') part = inheritedCorrectionPart(f, question, unique);
      const issue = anchorIssue(question, part, printedConflicts, kind);
      if (issue) { hold(f, issue); continue; }
      if (!stemTrusted(question, part, printedConflicts)) alerts.get(number)!.add('uncertain_region');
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
