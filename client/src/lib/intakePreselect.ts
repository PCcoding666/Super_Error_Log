/**
 * #288: default suggestions are scoped to the current open batch, and the student's own decisions
 * are respected across polls, remounts and candidate-id changes.
 *
 * These helpers are pure so the scoping can be unit-tested without rendering:
 * - `preselectBatchPicks` only auto-checks rows on photos the uploader confirmed in the active batch
 *   (never history folded under 「更早」, never a photo restored from a copied sessionStorage batch).
 * - `stablePickKey` / `uniqueSourceKeys` associate a row with its source stem so an uncheck survives
 *   preview → formal and revision bumps; ambiguous (split / merged) sources are never auto-checked.
 * - `migratePhotoPicks` carries an existing pick to its one-to-one successor when the id changes, and
 *   reports ambiguous associations so the page can ask the student to pick again instead of guessing.
 */
import { intakePickKey } from '../../../src/web/intakeSelection.js';
import { sourceKeyFragment } from '../../../src/web/intakeSourceKey.js';
import { orderCandidates, shouldPreselect } from './intakeVerdict.js';

export interface PreselectCandidate {
  id: string;
  verdict?: unknown;
  preselected?: unknown;
  submitted?: boolean;
  sourceKey?: string;
}
export interface PreselectPhoto {
  id: string;
  candidates: readonly PreselectCandidate[];
}

/** sourceKey → candidateId, kept only when exactly one candidate on the photo carries that source. */
export function uniqueSourceKeys(candidates: readonly { id: string; sourceKey?: string }[]): Map<string, string> {
  const seen = new Map<string, { id: string; count: number }>();
  for (const candidate of candidates) {
    if (!candidate.sourceKey) continue;
    const current = seen.get(candidate.sourceKey);
    if (current) current.count += 1;
    else seen.set(candidate.sourceKey, { id: candidate.id, count: 1 });
  }
  const unique = new Map<string, string>();
  for (const [key, { id, count }] of seen) if (count === 1) unique.set(key, id);
  return unique;
}

/** Remember a decision against the stable source when it is unambiguous, else against the concrete id. */
export function stablePickKey(
  photoId: string,
  candidate: { id: string; sourceKey?: string },
  unique: ReadonlyMap<string, string> | undefined,
): string {
  if (candidate.sourceKey && unique?.get(candidate.sourceKey) === candidate.id) return intakePickKey(photoId, candidate.sourceKey);
  return intakePickKey(photoId, candidate.id);
}

/**
 * Auto-check the offered rows of the active batch only. A row is checked when the server preselects it,
 * the student has not touched its source, it is not hidden / submitted, and the per-photo cap has room.
 * Returns the same object when nothing changed so React can bail out.
 */
export function preselectBatchPicks(
  picks: Record<string, Set<string>>,
  photos: readonly PreselectPhoto[],
  eligible: ReadonlySet<string>,
  touched: ReadonlySet<string>,
  hidden: ReadonlySet<string>,
  limit: number,
): Record<string, Set<string>> {
  let changed = false;
  const next: Record<string, Set<string>> = { ...picks };
  for (const photo of photos) {
    if (!eligible.has(photo.id)) continue;
    const unique = uniqueSourceKeys(photo.candidates);
    const set = new Set(next[photo.id] ?? []);
    let photoChanged = false;
    for (const row of orderCandidates(photo.candidates)) {
      const candidate = row.candidate;
      if (hidden.has(candidate.id)) continue;
      // 拆分 / 合并 / 归属不明（同一来源对应多行）：不自动选中，交给学生重新勾选。
      if (candidate.sourceKey && unique.get(candidate.sourceKey) !== candidate.id) continue;
      if (!shouldPreselect(candidate, touched.has(stablePickKey(photo.id, candidate, unique)))) continue;
      if (set.has(candidate.id) || set.size >= limit) continue;
      set.add(candidate.id);
      photoChanged = true;
    }
    if (photoChanged) {
      next[photo.id] = set;
      changed = true;
    }
  }
  return changed ? next : picks;
}

export interface PickMigrationPhoto {
  id: string;
  candidates: readonly { id: string; sourceKey?: string }[];
}
export interface PickMigrationResult {
  picks: Record<string, Set<string>>;
  changed: boolean;
  /** Associations that could not be mapped one-to-one (split / merge): the student must pick again. */
  ambiguous: { photoId: string; key: string }[];
}

/** The stable part of a versioned candidate id (`questionId:revision` / `fragmentId:sourceRevision`). */
function idPrefix(id: string): string | null {
  const index = id.lastIndexOf(':');
  return index > 0 ? id.slice(0, index) : null;
}

/**
 * Carry picks whose id vanished to the one new candidate that is the same source. Only a one-to-one
 * mapping migrates; a split / merge / unknown attribution drops the pick and is reported so the page
 * can ask the student to re-select. Photos absent from this response are untouched (cross-day picks stay).
 */
export function migratePhotoPicks(
  picks: Record<string, Set<string>>,
  photos: readonly PickMigrationPhoto[],
): PickMigrationResult {
  let changed = false;
  const ambiguous: { photoId: string; key: string }[] = [];
  const next: Record<string, Set<string>> = { ...picks };
  for (const photo of photos) {
    const current = next[photo.id];
    if (!current || !current.size) continue;
    const offered = new Set(photo.candidates.map(candidate => candidate.id));
    const vanished = [...current].filter(id => !offered.has(id) && idPrefix(id) !== null);
    if (!vanished.length) continue;
    const matches = new Map<string, string[]>();
    for (const old of vanished) {
      const prefix = idPrefix(old)!;
      const possible = photo.candidates
        .filter(candidate => idPrefix(candidate.id) === prefix || (candidate.sourceKey ? sourceKeyFragment(candidate.sourceKey) === prefix : false))
        .map(candidate => candidate.id);
      matches.set(old, possible);
    }
    const claims = new Map<string, number>();
    for (const ids of matches.values()) for (const id of ids) claims.set(id, (claims.get(id) ?? 0) + 1);
    const set = new Set(current);
    let photoChanged = false;
    for (const old of vanished) {
      const possible = matches.get(old)!;
      if (possible.length === 1 && claims.get(possible[0]!) === 1) {
        set.delete(old);
        set.add(possible[0]!);
        photoChanged = true;
      } else {
        ambiguous.push({ photoId: photo.id, key: idPrefix(old)! });
      }
    }
    if (photoChanged) {
      next[photo.id] = set;
      changed = true;
    }
  }
  return { picks: next, changed, ambiguous };
}
