/**
 * The bottom primary button (完成 / 加入 N 道并完成) must save every unsubmitted pick
 * before it finishes the batch and goes home. These helpers keep that decision pure:
 * what to submit, what the button says, and what a select result means.
 */
import { canAddCandidate, readVerdict } from './intakeVerdict.js';

/** One api.select call: all unsubmitted picks of a single photo. */
export interface IntakeFinishBatch {
  photoId: string;
  ids: string[];
}

/** The parts of an intake photo the plan needs; the latest list may not contain every picked photo. */
export interface IntakeFinishPhoto {
  id: string;
  candidates: readonly { id: string; submitted?: boolean; verdict?: unknown }[];
}

export interface IntakeSelectResult {
  pending?: number;
  skipped: number;
}

/**
 * Group the unsubmitted picks per photo, in pick order.
 * A photo the latest list still offers drops ids that are gone, already submitted, or not addable.
 * A photo the list does not show (hidden by the day filter) keeps its picks: they were validated
 * when ticked, and the status line promises they are retained.
 */
export function intakeFinishPlan(
  picks: Record<string, Iterable<string>>,
  photos: readonly IntakeFinishPhoto[],
): IntakeFinishBatch[] {
  const byId = new Map(photos.map(photo => [photo.id, photo]));
  const plan: IntakeFinishBatch[] = [];
  for (const [photoId, ids] of Object.entries(picks)) {
    const photo = byId.get(photoId);
    let kept: string[];
    if (!photo) {
      // Hidden-photo picks are submitted unvalidated on purpose: the server answers skipped/already for stale ones, so the count may overstate what lands.
      kept = [...ids];
    } else {
      const offered = new Map(photo.candidates.map(candidate => [candidate.id, candidate]));
      kept = [...ids].filter(id => {
        const candidate = offered.get(id);
        return !!candidate && candidate.submitted !== true && canAddCandidate(readVerdict(candidate.verdict));
      });
    }
    if (kept.length) plan.push({ photoId, ids: kept });
  }
  return plan;
}

export function finishPlanCount(plan: readonly IntakeFinishBatch[]): number {
  return plan.reduce((sum, batch) => sum + batch.ids.length, 0);
}

/** 完成 with nothing left to submit; otherwise the count is exactly what the press will submit. */
export function finishButtonLabel(count: number): string {
  return count > 0 ? `加入 ${count} 道并完成` : '完成';
}

/** The same copy the in-card 加入 button shows for a select result. */
export function selectNotice(result: IntakeSelectResult, terminal: boolean): string | null {
  if (result.pending) {
    return terminal
      ? '已保存选择；未通过校验的题暂未收录，请重试或补拍清楚的照片。'
      : `已保存 ${result.pending} 道选择，校验通过后会加入错题本。`;
  }
  if (result.skipped) return `${result.skipped} 道未加入，请查看更新后的题目再试。`;
  return null;
}

/**
 * While the main finish run is submitting, the page is locked: a pick added mid-run would never be
 * submitted (lost on navigation), a pick removed mid-run would still be submitted, and a parallel
 * select/delete would race the run. Wrap every pick/submit/delete handler so it no-ops until the run
 * ends; a failed finish unlocks the page again. The flag is read at call time, never at wrap time.
 */
export function lockedWhileFinishing<A extends unknown[]>(
  isFinishing: () => boolean,
  handler: (...args: A) => void,
): (...args: A) => void {
  return (...args: A): void => {
    if (isFinishing()) return;
    handler(...args);
  };
}

/** The parts of a photo the terminal check needs; always read from the latest list, not a press-time snapshot. */
export interface IntakeTerminalPhoto {
  id: string;
  state?: string;
  progress?: { stage?: string } | null;
}

/** A photo missing from the latest list is unknown, not failed: keep the non-terminal copy. */
export function photoIsTerminal(photos: readonly IntakeTerminalPhoto[] | undefined, photoId: string): boolean {
  const photo = photos?.find(item => item.id === photoId);
  return photo?.progress?.stage === 'done' || photo?.state === 'failed';
}

/** isTerminal for finishIntake: resolves the latest photos on every call, so a photo that finishes verifying mid-run gets the recovery copy. */
export function terminalLookup(getPhotos: () => readonly IntakeTerminalPhoto[] | undefined): (photoId: string) => boolean {
  return photoId => photoIsTerminal(getPhotos(), photoId);
}

export interface FinishIntakeDeps {
  plan: readonly IntakeFinishBatch[];
  selectLimit: number;
  select: (photoId: string, ids: string[]) => Promise<IntakeSelectResult>;
  /** A photo whose verification already ended: pending picks there need the recovery copy. */
  isTerminal?: (photoId: string) => boolean;
  /** Drop exactly the ids a successful select submitted; the photo may have gained new picks meanwhile. */
  clearPicks: (photoId: string, ids: readonly string[]) => void;
  notify: (message: string) => void;
  finishBatch: () => void;
  /** notice is the last pending/skipped message; the home page must keep it visible after navigation. */
  goHome: (notice: string | null) => void;
}

/**
 * Submit photo by photo; only when every select succeeds, finish the batch and go home.
 * A failure stops the run: the failed photo keeps its picks, the reason is shown, and the
 * student stays on intake. Over-limit photos keep the existing prompt instead of auto-splitting.
 */
export async function finishIntake(deps: FinishIntakeDeps): Promise<{ finished: boolean }> {
  const { plan, selectLimit, select, isTerminal, clearPicks, notify, finishBatch, goHome } = deps;
  if (!plan.length) {
    finishBatch();
    goHome(null);
    return { finished: true };
  }
  if (plan.some(batch => batch.ids.length > selectLimit)) {
    notify(`一次最多加入 ${selectLimit} 道，多出来的请分批加入。`);
    return { finished: false };
  }
  let notice: string | null = null;
  for (const batch of plan) {
    let result: IntakeSelectResult;
    try {
      result = await select(batch.photoId, batch.ids);
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : '没加进去');
      return { finished: false };
    }
    const message = selectNotice(result, isTerminal?.(batch.photoId) ?? false);
    if (message) notice = message;
    clearPicks(batch.photoId, batch.ids);
  }
  finishBatch();
  goHome(notice);
  return { finished: true };
}
