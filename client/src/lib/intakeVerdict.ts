/** How an intake row is offered. The server owns `verdict` and `preselected`. */

export type IntakeVerdict = 'wrong' | 'partial' | 'right' | 'confirm';

const VERDICTS: readonly IntakeVerdict[] = ['wrong', 'partial', 'right', 'confirm'];

export function readVerdict(value: unknown): IntakeVerdict | null {
  return typeof value === 'string' && (VERDICTS as readonly string[]).includes(value) ? value as IntakeVerdict : null;
}

/** Wrong and partial are the rows a student should land on first. */
export function isFocusVerdict(verdict: IntakeVerdict | null): boolean {
  return verdict === 'wrong' || verdict === 'partial';
}

/** #216: every question is offered until it is filed — wrong, right or undecided. The student decides. */
export function canAddCandidate(_verdict: IntakeVerdict | null): boolean {
  return true;
}

/** In-progress copy only. A finished row stays blank; a verdict is not written onto the row. */
export function processLabel(status: string | undefined): string | null {
  if (status === 'preliminary') return '可以先看图勾选';
  if (status === 'verifying') return '还在整理，可以先勾选';
  return null;
}

/** A same-page worksheet. A card that has joined marks uses `groupNote` instead. */
export function pageNote(hasProgress: boolean, hasFocus: boolean, hasRight = false): string {
  if (hasFocus) return '做错的题排在前面，勾上就能加入错题本。';
  if (hasProgress) return '可以先看图勾出做错的题，整理完成后加入错题本。';
  // #216: a page whose rows the teacher ticked is not a page without marks.
  if (hasRight) return '老师判为对的题也能勾上加入错题本。';
  return '这页没有批改痕迹，勾出做错的题';
}

/** A question card. Joined marks are not described as having no mark. */
export function groupNote(hasFocus: boolean): string {
  return hasFocus ? '做错的题排在前面，勾上就能加入错题本。' : '勾出做错的题';
}

/** Detail only repeats in-progress copy. A verdict is not announced in the sheet. */
export function detailLead(status: string | undefined): string | null {
  const process = processLabel(status);
  return process ? `${process}。` : null;
}

/** A grouped photo card is hidden, so its failure and retry stay on the question card. */
export function failedGroupPhotos<T extends { id: string; failure: unknown }>(photoIds: readonly string[], photos: readonly T[]): T[] {
  const ids = new Set(photoIds);
  return photos.filter(photo => ids.has(photo.id) && photo.failure != null);
}

export interface OrderedCandidate<T> {
  candidate: T;
  verdict: IntakeVerdict | null;
  focus: boolean;
}

/** Keep printed order until the page has a wrong or partial verdict. Those rows then move first, stably. */
export function orderCandidates<T extends { id: string; verdict?: unknown }>(candidates: readonly T[]): OrderedCandidate<T>[] {
  const rows = candidates.map((candidate, index) => {
    const verdict = readVerdict(candidate.verdict);
    return { candidate, index, verdict, focus: isFocusVerdict(verdict) };
  });
  const ordered = rows.some(row => row.focus)
    ? rows.slice().sort((a, b) => Number(b.focus) - Number(a.focus) || a.index - b.index)
    : rows;
  return ordered.map(({ candidate, verdict, focus }) => ({ candidate, verdict, focus }));
}

/**
 * Scroll to the first focus id that this screen has not already shown.
 * Every id from the current paint is remembered, so a later poll or dock resize does not walk down the same list.
 */
export function focusScrollPlan(ids: readonly string[], seen: ReadonlySet<string>): { target: string | null; remember: string[] } {
  const remember = ids.filter(id => id.length > 0);
  return { target: remember.find(id => !seen.has(id)) ?? null, remember };
}

/** Honor a server preselection until the student toggles that row. Right rows are offered but never preselected. */
export function shouldPreselect(
  candidate: { id?: string; verdict?: unknown; preselected?: unknown; submitted?: boolean },
  touched: boolean,
): boolean {
  if (touched || candidate.submitted === true || candidate.preselected !== true) return false;
  return readVerdict(candidate.verdict) !== 'right';
}

export interface VerdictGroups<T> {
  /** Recognised as wrong: verdict wrong or partial, in printed order. */
  wrong: OrderedCandidate<T>[];
  /** Everything else: right, confirm or no verdict, in printed order. */
  other: OrderedCandidate<T>[];
}

/** #216: split the offered rows into 「识别为错题」 and 「其他题」, keeping printed order inside each group. */
export function verdictGroups<T extends { id: string; verdict?: unknown }>(candidates: readonly T[]): VerdictGroups<T> {
  const ordered = orderCandidates(candidates);
  return { wrong: ordered.filter(row => row.focus), other: ordered.filter(row => !row.focus) };
}

/** Headings and the divider only appear once the page has a decided verdict (wrong/partial/right).
 * While nothing is decided yet — an in-progress photo or an unmarked page — the flat list stays as it was. */
export function showsVerdictGroups<T>(groups: VerdictGroups<T>): boolean {
  return groups.wrong.length > 0 || groups.other.some(row => row.verdict === 'right');
}
