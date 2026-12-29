import type { CaptureHints, CapturePageKind, Fragment, QuestionBundle } from './contracts.js';
import type { MaterialStore } from './store.js';

/** The minimal fragment shape needed for cross-page stem-length comparison. */
export type PairingFragment = {
  role: string;
  number?: string | null;
  subpart?: string | null;
  text?: string | null;
  uncertainties?: readonly string[];
};

/** A page the student tagged, or a page whose extracted roles make the kind obvious.
 * `fragments` is optional so existing `{ pageKind, roles }` callers keep compiling; when
 * present it enables cross-page stem-asymmetry side inference. */
export type PairingPage = {
  pageKind: CapturePageKind | null;
  roles: readonly string[];
  fragments?: readonly PairingFragment[];
};

export type SetPairing = 'paired' | 'worksheet';

/** Trim, fold fullwidth parentheses and digits, and drop spaces. The stored subpart text is left unchanged. */
export function normalizeSubpart(value: string | null | undefined): string | null {
  if (value == null) return null;
  const text = value.trim()
    .replace(/（/gu, '(')
    .replace(/）/gu, ')')
    .replace(/[０-９]/gu, digit => String.fromCharCode(digit.charCodeAt(0) - 0xFEE0))
    .replace(/\s+/gu, '');
  return text.length ? text : null;
}

/**
 * Canonical printed question number for comparisons, grouping keys and label display only.
 * The raw `fragment.number` / `question.number` stays in storage unchanged.
 * Folds fullwidth digits, strips trailing punctuation, and unwraps 第 N 题.
 * Distinct numbers (1 vs 10, (1) vs 1) never collide; empty/absent reads as null.
 *
 * Distinct from `normalizeQuestionNumber` in `src/v2/printService.ts`, which applies
 * different print-note prose rules; do not reuse or merge the two.
 */
export function normalizePrintedNumber(value: string | null | undefined): string | null {
  if (value == null) return null;
  let text = value.trim().replace(/[０-９]/gu, digit => String.fromCharCode(digit.charCodeAt(0) - 0xFEE0));
  text = text.replace(/[.．、。:：\s]+$/u, '');
  const wrapped = /^第\s*([0-9]+)\s*题$/u.exec(text);
  if (wrapped) text = wrapped[1]!;
  return text.length ? text : null;
}

/** Alias retained for the #381 regression tests and existing comparison call sites. */
export const canonicalQuestionNumber = normalizePrintedNumber;

function hasRole(roles: readonly string[], role: string): boolean {
  return roles.includes(role);
}

/** Printed stems and no teacher mark: a paper page, not a marked worksheet. */
export function pageLooksLikePaper(roles: readonly string[]): boolean {
  return hasRole(roles, 'question') && !hasRole(roles, 'teacher_mark');
}

/** Marks or filled answers and no printed stem: an answer sheet. */
export function pageLooksLikeSheet(roles: readonly string[]): boolean {
  return !hasRole(roles, 'question') && (hasRole(roles, 'teacher_mark') || hasRole(roles, 'student_work'));
}

/**
 * Linear non-backtracking check for bare printed answer-sheet headers (e.g. "16.（9分）", "17.（6分）（1）", "(2)").
 * Never uses nested quantifiers and never treats plain digit-only text as a header.
 */
export function isBareHeaderShell(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (/^[0-9０-９]+$/u.test(trimmed)) return false;
  const stripped = trimmed
    .replace(/[（(]\s*[0-9０-９]+\s*分\s*[)）]/gu, ' ')
    .replace(/第\s*[0-9０-９]+\s*题/gu, ' ')
    .replace(/[（(]\s*[0-9０-９一二三四五六七八九十①-⑩]{1,4}\s*[)）]/gu, ' ')
    .replace(/[①-⑩]/gu, ' ')
    .replace(/^[0-9０-９]{1,3}\s*[.．、:：]/u, ' ')
    .replace(/[.．、:：\s]+/gu, '');
  return stripped.length === 0;
}

/**
 * Cross-page stem-length / bare-header asymmetry for untagged pages in a capture.
 * Compares matching (canonicalNumber, normalizedSubpart) keys using max stem length per key
 * (excluding rejected role_mismatch fragments), and requires every numbered stem on a candidate
 * answer-sheet page to be covered by another page so mixed worksheet pages stay conservative.
 * Uses only raw pageKind, roles, and extracted fragments (never effectivePageKindOf) so both
 * recognizePairing and effectivePageKindOf share it without recursion.
 */
export function inferCrossPageSides(pages: readonly PairingPage[]): Array<CapturePageKind | null> {
  const stats = pages.map(page => {
    const stemMaxChars = new Map<string, number>();
    const bareOnly = new Map<string, boolean>();
    for (const fragment of page.fragments ?? []) {
      if (fragment.role !== 'question') continue;
      if (fragment.uncertainties?.includes('role_mismatch')) continue;
      const num = canonicalQuestionNumber(fragment.number);
      if (num === null) continue;
      const key = `${num}\0${normalizeSubpart(fragment.subpart) ?? ''}`;
      const text = (fragment.text ?? '').trim();
      stemMaxChars.set(key, Math.max(stemMaxChars.get(key) ?? 0, text.length));
      bareOnly.set(key, (bareOnly.get(key) ?? true) && isBareHeaderShell(text));
    }
    const hasWorkOrMark = page.roles.some(role => role === 'student_work' || role === 'teacher_mark' || role === 'correction');
    return { stemMaxChars, bareOnly, hasWorkOrMark };
  });

  const clearlyShorter = (aIndex: number, bIndex: number, key: string): boolean => {
    const aChars = stats[aIndex]!.stemMaxChars.get(key);
    const bChars = stats[bIndex]!.stemMaxChars.get(key);
    if (aChars === undefined || bChars === undefined) return false;
    if (bChars >= aChars * 2 && bChars - aChars >= 15) return true;
    return Boolean(stats[aIndex]!.bareOnly.get(key)) && !stats[bIndex]!.bareOnly.get(key) && bChars > aChars;
  };

  return pages.map((page, index) => {
    if (page.pageKind !== null || !page.fragments?.length) return null;
    const own = stats[index]!;
    if (!own.stemMaxChars.size) return null;
    let shorterKeys = 0;
    let longerKeys = 0;
    const coveredKeys = new Set<string>();
    for (const key of own.stemMaxChars.keys()) {
      let isShorter = false;
      let isLonger = false;
      const sep = key.indexOf('\0');
      const num = key.slice(0, sep);
      const subpart = key.slice(sep + 1);
      const allowParentCover = subpart !== '' && Boolean(own.bareOnly.get(key));
      for (let other = 0; other < pages.length; other++) {
        if (other === index || !pages[other]!.fragments?.length) continue;
        if (stats[other]!.stemMaxChars.has(key) || (allowParentCover && stats[other]!.stemMaxChars.has(`${num}\0`))) {
          coveredKeys.add(key);
        }
        if (clearlyShorter(index, other, key)) isShorter = true;
        if (clearlyShorter(other, index, key)) isLonger = true;
      }
      if (isShorter) shorterKeys++;
      if (isLonger) longerKeys++;
    }
    const allKeysCovered = coveredKeys.size === own.stemMaxChars.size;
    if (own.hasWorkOrMark && allKeysCovered && shorterKeys > 0 && longerKeys === 0) return 'answer_sheet';
    if (longerKeys > 0 && shorterKeys === 0) return 'paper';
    return null;
  });
}

/**
 * Paper plus answer sheet, from the student's tags when they exist.
 * Explicit two-sided tags are never vetoed by an untagged mixed page; likewise an
 * additional mixed page (stems + marks) does not veto unambiguous two-sided evidence.
 * When page fragments are provided, untagged answer sheets that reprint bare question headers
 * or short stems alongside work/marks are also recognized against longer paper stems.
 * Without such evidence the set stays a worksheet and keeps today's same-page join.
 */
export function recognizePairing(pages: readonly PairingPage[]): SetPairing {
  if (pages.length < 2) return 'worksheet';
  const taggedPaper = pages.some(page => page.pageKind === 'paper');
  const taggedSheet = pages.some(page => page.pageKind === 'answer_sheet');
  if (taggedPaper && taggedSheet) return 'paired';
  const crossSides = inferCrossPageSides(pages);
  const paperLike = pages.some((page, index) =>
    page.pageKind === null && (crossSides[index] === 'paper' || (crossSides[index] === null && pageLooksLikePaper(page.roles))));
  const sheetLike = pages.some((page, index) =>
    page.pageKind === null && (crossSides[index] === 'answer_sheet' || pageLooksLikeSheet(page.roles)));
  if ((taggedPaper || paperLike) && (taggedSheet || sheetLike)) return 'paired';
  return 'worksheet';
}

type AssetRow = { id: string; capture_id: string; hints_json: string };

function assetRow(store: MaterialStore, assetId: string): AssetRow | undefined {
  return store.db.prepare('SELECT id, capture_id, hints_json FROM material_asset WHERE owner_id=? AND id=?').get(store.studentId, assetId) as AssetRow | undefined;
}

export function pageKindOf(store: MaterialStore, assetId: string): CapturePageKind | null {
  const row = assetRow(store, assetId);
  if (!row) return null;
  try {
    const hints = JSON.parse(row.hints_json) as CaptureHints;
    return hints.pageKind ?? null;
  } catch { return null; }
}

function pageFragments(store: MaterialStore, assetId: string): Fragment[] {
  const rows = store.db.prepare(`SELECT content_json FROM material_fragment f WHERE f.owner_id=? AND f.asset_id=?
    AND NOT EXISTS (SELECT 1 FROM material_fragment n WHERE n.owner_id=f.owner_id AND n.id=f.id AND n.revision>f.revision)`).all(store.studentId, assetId) as { content_json: string }[];
  return rows.map(item => JSON.parse(item.content_json) as Fragment);
}

/** Explicit page kind tag when present; otherwise inferred from extracted fragment roles and cross-page stem asymmetry. */
export function effectivePageKindOf(store: MaterialStore, assetId: string, lookup?: PairingLookup): CapturePageKind | null {
  if (lookup) return lookup.effectivePageKindOf(assetId);
  const explicit = pageKindOf(store, assetId);
  if (explicit) return explicit;
  const fragments = pageFragments(store, assetId);
  if (!fragments.length) return null;
  const roles = fragments.map(item => item.role);
  if (pageLooksLikeSheet(roles)) return 'answer_sheet';
  const row = assetRow(store, assetId);
  if (row) {
    const capture = capturePagesWithIds(store, row.capture_id);
    if (capture.length >= 2) {
      const idx = capture.findIndex(item => item.assetId === assetId);
      const crossSide = idx >= 0 ? inferCrossPageSides(capture)[idx] ?? null : null;
      if (crossSide) return crossSide;
    }
  }
  if (pageLooksLikePaper(roles)) return 'paper';
  // An untagged mixed page (stems + marks) is only decided inside a paired capture.
  // capturePairing reads raw roles, fragments and explicit tags, never effectivePageKindOf: no recursion.
  if (!row || capturePairing(store, row.capture_id) !== 'paired') return null;
  return mixedPageKind(store, row.capture_id, assetId, fragments);
}

/**
 * Side of an untagged mixed page in a paired set, from its numbered fragments.
 * Stemless work/marks outweighing stems means an answer sheet; a page whose stems are
 * all covered by paper siblings and are worked/marked (or shorter reprints) is also a sheet.
 * A page with only stray marks over full paper stems is paper. Anything else stays null.
 */
function mixedPageKind(store: MaterialStore, captureId: string, assetId: string, fragments: readonly Fragment[]): CapturePageKind | null {
  const byNumber = new Map<string, Fragment[]>();
  const byKey = new Map<string, Fragment[]>();
  for (const fragment of fragments) {
    const number = canonicalQuestionNumber(fragment.number);
    if (number === null) continue;
    byNumber.set(number, [...(byNumber.get(number) ?? []), fragment]);
    const key = `${number}\0${normalizeSubpart(fragment.subpart) ?? ''}`;
    byKey.set(key, [...(byKey.get(key) ?? []), fragment]);
  }
  const stemNumbers = [...byNumber.entries()].filter(([, items]) => items.some(f => f.role === 'question')).map(([number]) => number);
  const withStem = stemNumbers.length;
  const stemlessWorkOrMark = [...byNumber.values()].filter(items =>
    !items.some(f => f.role === 'question') && items.some(f => f.role === 'student_work' || f.role === 'teacher_mark' || f.role === 'correction')).length;
  const markedNumbers = [...byNumber.values()].filter(items => items.some(f => f.role === 'teacher_mark')).length;
  if (stemlessWorkOrMark > withStem) return 'answer_sheet';
  if (!(withStem > 0 && stemlessWorkOrMark === 0)) return null;
  const stemKeys = [...byKey.entries()]
    .filter(([, items]) => items.some(f => f.role === 'question' && !f.uncertainties?.includes('role_mismatch')))
    .map(([key]) => key);
  if (!stemKeys.length) return null;
  // Collect question stems from paper siblings (tagged paper, or untagged paper-like roles), keyed by (number, normalizedSubpart).
  const paperStems = new Map<string, string[]>();
  const siblings = store.db.prepare('SELECT id, hints_json FROM material_asset WHERE owner_id=? AND capture_id=? AND id!=?').all(store.studentId, captureId, assetId) as { id: string; hints_json: string }[];
  for (const sibling of siblings) {
    let pageKind: CapturePageKind | null = null;
    try { pageKind = (JSON.parse(sibling.hints_json) as CaptureHints).pageKind ?? null; } catch { pageKind = null; }
    const siblingFragments = pageFragments(store, sibling.id);
    const isPaper = pageKind === 'paper' || (pageKind === null && pageLooksLikePaper(siblingFragments.map(f => f.role)));
    if (!isPaper) continue;
    for (const fragment of siblingFragments) {
      if (fragment.role !== 'question' || fragment.uncertainties?.includes('role_mismatch')) continue;
      const number = canonicalQuestionNumber(fragment.number);
      if (number === null) continue;
      const key = `${number}\0${normalizeSubpart(fragment.subpart) ?? ''}`;
      paperStems.set(key, [...(paperStems.get(key) ?? []), fragment.text]);
    }
  }
  const paperTextsFor = (key: string): string[] => {
    const exact = paperStems.get(key);
    if (exact?.length) return exact;
    const sep = key.indexOf('\0');
    const num = key.slice(0, sep);
    const subpart = key.slice(sep + 1);
    if (subpart === '') return [];
    const ownQuestions = (byKey.get(key) ?? []).filter(f => f.role === 'question' && !f.uncertainties?.includes('role_mismatch'));
    if (ownQuestions.length > 0 && ownQuestions.every(f => isBareHeaderShell(f.text))) {
      return paperStems.get(`${num}\0`) ?? [];
    }
    return [];
  };
  const overlaps = stemKeys.filter(key => paperTextsFor(key).length > 0);
  const allOverlap = overlaps.length === stemKeys.length;
  const workedOrMarked = (key: string) => {
    const sep = key.indexOf('\0');
    const num = key.slice(0, sep);
    const subpart = key.slice(sep + 1);
    const items = subpart === '' ? (byNumber.get(num) ?? []) : (byKey.get(key) ?? []);
    return items.some(f => f.role === 'student_work' || f.role === 'teacher_mark');
  };
  const allWorked = stemKeys.every(workedOrMarked);
  const shorterReprint = (key: string) => {
    const paperTexts = paperTextsFor(key);
    if (!paperTexts.length) return false;
    const longest = Math.max(...paperTexts.map(text => text.trim().length));
    return (byKey.get(key) ?? [])
      .filter(f => f.role === 'question' && !f.uncertainties?.includes('role_mismatch'))
      .every(f => f.text.trim().length < longest);
  };
  const allShorterReprints = overlaps.length > 0 && overlaps.every(shorterReprint);
  if (allOverlap && (allWorked || allShorterReprints)) return 'answer_sheet';
  const anyShorterReprint = overlaps.some(shorterReprint);
  if (markedNumbers < withStem && !(allWorked && anyShorterReprint)) return 'paper';
  return null;
}

function capturePagesWithIds(store: MaterialStore, captureId: string): Array<PairingPage & { assetId: string }> {
  const rows = store.db.prepare(`SELECT a.id, a.hints_json FROM material_asset a
    WHERE a.owner_id=? AND a.capture_id=?`).all(store.studentId, captureId) as { id: string; hints_json: string }[];
  return rows.map(row => {
    let pageKind: CapturePageKind | null = null;
    try { pageKind = (JSON.parse(row.hints_json) as CaptureHints).pageKind ?? null; } catch { pageKind = null; }
    const parsed = pageFragments(store, row.id);
    const roles = parsed.map(item => item.role);
    const fragments: PairingFragment[] = parsed.map(item => ({ role: item.role, number: item.number, subpart: item.subpart, text: item.text, uncertainties: item.uncertainties }));
    return { assetId: row.id, pageKind, roles, fragments };
  });
}

function capturePages(store: MaterialStore, captureId: string): PairingPage[] {
  return capturePagesWithIds(store, captureId);
}

export function capturePairing(store: MaterialStore, captureId: string, lookup?: PairingLookup): SetPairing {
  if (lookup) return lookup.capturePairing(captureId);
  const count = store.db.prepare('SELECT count(*) AS n FROM material_asset WHERE owner_id=? AND capture_id=?').get(store.studentId, captureId) as { n: number };
  if (count.n < 2) return 'worksheet';
  return recognizePairing(capturePages(store, captureId));
}

export function pairingForAsset(store: MaterialStore, assetId: string, lookup?: PairingLookup): SetPairing {
  const row = assetRow(store, assetId);
  if (!row) return 'worksheet';
  return lookup ? lookup.capturePairing(row.capture_id) : capturePairing(store, row.capture_id);
}

function captureIdOfDocument(store: MaterialStore, documentId: string | null): string | null {
  if (!documentId?.startsWith('set_')) return null;
  const captureId = documentId.slice(4);
  const row = store.db.prepare('SELECT 1 FROM material_capture WHERE owner_id=? AND id=?').get(store.studentId, captureId);
  return row ? captureId : null;
}

export function questionInPairedSet(store: MaterialStore, question: { documentId: string | null }, lookup?: PairingLookup): boolean {
  if (lookup) return lookup.questionInPairedSet(question);
  const captureId = captureIdOfDocument(store, question.documentId);
  if (!captureId) return false;
  return capturePairing(store, captureId) === 'paired';
}

/**
 * Request-scoped, read-only memoization of the pairing lookups above (#383).
 * A lookup lives only for one request: it is never persisted and never shared across
 * requests, so a mutation between requests is always seen by the next lookup. Within
 * one read-only request every memoized value equals a fresh uncached query.
 */
export interface PairingLookup {
  captureIdOfDocument(documentId: string | null): string | null;
  capturePairing(captureId: string): SetPairing;
  questionInPairedSet(question: { documentId: string | null }): boolean;
  effectivePageKindOf(assetId: string): CapturePageKind | null;
}

export function createPairingLookup(store: MaterialStore): PairingLookup {
  const captureIds = new Map<string | null, string | null>();
  const pairings = new Map<string, SetPairing>();
  const pageKinds = new Map<string, CapturePageKind | null>();
  const lookup: PairingLookup = {
    captureIdOfDocument(documentId) {
      if (!captureIds.has(documentId)) captureIds.set(documentId, captureIdOfDocument(store, documentId));
      return captureIds.get(documentId) ?? null;
    },
    capturePairing(captureId) {
      if (!pairings.has(captureId)) pairings.set(captureId, capturePairing(store, captureId));
      return pairings.get(captureId)!;
    },
    questionInPairedSet(question) {
      const captureId = lookup.captureIdOfDocument(question.documentId);
      if (!captureId) return false;
      return lookup.capturePairing(captureId) === 'paired';
    },
    effectivePageKindOf(assetId) {
      if (!pageKinds.has(assetId)) pageKinds.set(assetId, effectivePageKindOf(store, assetId));
      return pageKinds.get(assetId) ?? null;
    },
  };
  return lookup;
}

/** The printed subpart of the stem, or of the mark/work when the stem was not in the upload. */
export function questionSubpart(question: QuestionBundle): string | null {
  const stem = question.stem.find(fragment => fragment.role === 'question');
  if (stem) return normalizeSubpart(stem.subpart);
  const mark = question.teacherMarks[0];
  if (mark) return normalizeSubpart(mark.subpart);
  const work = question.attempts.flatMap(attempt => attempt.fragments)[0];
  return normalizeSubpart(work?.subpart ?? null);
}

function isProperSubpartPrefix(parent: string, child: string): boolean {
  if (child === parent || !child.startsWith(parent)) return false;
  // Do not let bare numeric subpart "1" swallow "10" (digits continuing into a larger number).
  if (/[0-9]$/.test(parent) && /^[0-9]/.test(child.slice(parent.length))) return false;
  return true;
}

/**
 * A stem that only introduces a more specific blank: no mark and no answer of its own.
 * It stays linked, and it is not its own checkbox.
 */
export function isContextQuestion(question: QuestionBundle, siblings: readonly QuestionBundle[]): boolean {
  if (question.teacherMarks.length || question.attempts.some(attempt => attempt.fragments.length)) return false;
  if (!question.stem.some(fragment => fragment.role === 'question')) return false;
  const canonical = canonicalQuestionNumber(question.number);
  if (canonical === null) return false;
  const subpart = questionSubpart(question);
  return siblings.some(other => {
    if (other.id === question.id || canonicalQuestionNumber(other.number) !== canonical || other.documentId !== question.documentId) return false;
    const otherSubpart = questionSubpart(other);
    if (otherSubpart === null || otherSubpart === subpart) return false;
    if (subpart === null) return true;
    return isProperSubpartPrefix(subpart, otherSubpart);
  });
}

/** Parent stems whose subpart is a proper prefix of this blank, nearest last is not required. */
export function contextQuestions(question: QuestionBundle, siblings: readonly QuestionBundle[]): QuestionBundle[] {
  const canonical = canonicalQuestionNumber(question.number);
  if (canonical === null) return [];
  const subpart = questionSubpart(question);
  return siblings.filter(other => {
    if (other.id === question.id || canonicalQuestionNumber(other.number) !== canonical || other.documentId !== question.documentId) return false;
    if (!other.stem.some(fragment => fragment.role === 'question')) return false;
    const parent = questionSubpart(other);
    if (parent === subpart) return false;
    if (parent === null) return subpart !== null;
    return subpart !== null && isProperSubpartPrefix(parent, subpart);
  }).sort((a, b) => (questionSubpart(a)?.length ?? 0) - (questionSubpart(b)?.length ?? 0));
}

/** Marks that decide right/wrong. In a paired set the answer sheet wins when it has a mark. */
export function decisiveMarks(store: MaterialStore, question: QuestionBundle, lookup?: PairingLookup): Fragment[] {
  const marks = question.teacherMarks;
  if (!questionInPairedSet(store, question, lookup)) return marks;
  const sheet = marks.filter(mark => effectivePageKindOf(store, mark.assetId, lookup) === 'answer_sheet');
  return sheet.length ? sheet : marks;
}

/**
 * Attempt used for intake auto-grading. Determine the authoritative attempt from ALL available
 * attempts BEFORE checking readability: in a paired set where the paper has scratch work and the
 * answer sheet has a formal attempt, answer-sheet precedence applies even when the sheet attempt
 * is unreadable (so scratch work can never substitute for an unreadable formal answer).
 */
export function decisiveIntakeAttempt(
  store: MaterialStore | undefined,
  question: QuestionBundle,
  readableWork: (fragment: Fragment) => boolean,
  lookup?: PairingLookup,
): QuestionBundle['attempts'][number] | null {
  const withWork = question.attempts.filter(attempt =>
    attempt.fragments.some(fragment => fragment.role === 'student_work'),
  );
  if (!withWork.length) return null;
  let chosen: QuestionBundle['attempts'][number] | null = null;
  if (store && questionInPairedSet(store, question, lookup)) {
    const sheetAttempts = withWork.filter(attempt =>
      attempt.fragments.some(fragment => fragment.role === 'student_work' && effectivePageKindOf(store, fragment.assetId, lookup) === 'answer_sheet'),
    );
    if (sheetAttempts.length > 0) chosen = sheetAttempts.length === 1 ? sheetAttempts[0]! : null;
    else chosen = withWork.length === 1 ? withWork[0]! : null;
  } else {
    chosen = withWork.length === 1 ? withWork[0]! : null;
  }
  if (!chosen) return null;
  const studentWork = chosen.fragments.filter(fragment => fragment.role === 'student_work');
  if (!studentWork.length || studentWork.some(fragment => !readableWork(fragment))) return null;
  return chosen;
}

/**
 * In a paired set, prefer the paper stem over an answer-sheet reprint of the same question.
 * When a paper question fragment is present, drop answer-sheet question fragments (keep all
 * non-question fragments such as diagrams from either side). Without a paper stem the raw
 * stem is returned unchanged, so an answer-sheet-only reprint is preserved as fallback.
 */
export function preferredQuestionStem(
  store: MaterialStore,
  question: { documentId: string | null },
  stem: readonly Fragment[],
  sourceStem: readonly Fragment[] = stem,
  lookup?: PairingLookup,
): Fragment[] {
  if (!questionInPairedSet(store, question, lookup)) return [...stem];
  const hasPaperStem = sourceStem.some(fragment => fragment.role === 'question' && effectivePageKindOf(store, fragment.assetId, lookup) === 'paper');
  if (!hasPaperStem) return [...stem];
  return stem.filter(fragment => !(fragment.role === 'question' && effectivePageKindOf(store, fragment.assetId, lookup) === 'answer_sheet'));
}

export function assembledQuestionTexts(store: MaterialStore, question: QuestionBundle, allQuestions?: readonly QuestionBundle[], lookup?: PairingLookup): string[] {
  const own = preferredQuestionStem(store, question, question.stem, question.stem, lookup).filter(fragment => fragment.role === 'question' && fragment.text.trim()).map(fragment => fragment.text.trim());
  if (!questionInPairedSet(store, question, lookup)) return own;
  const parents = contextQuestions(question, allQuestions ?? store.listQuestions(lookup));
  const seen = new Set<string>();
  const texts: string[] = [];
  for (const text of [...parents.flatMap(parent => preferredQuestionStem(store, parent, parent.stem, parent.stem, lookup).filter(fragment => fragment.role === 'question' && fragment.text.trim()).map(fragment => fragment.text.trim())), ...own]) {
    if (seen.has(text)) continue;
    seen.add(text);
    texts.push(text);
  }
  return texts;
}
