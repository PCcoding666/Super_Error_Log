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
      if (candidate.sourceKey === '' || (candidate.sourceKey && unique.get(candidate.sourceKey) !== candidate.id)) continue;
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
  candidates: readonly { id: string; sourceKey?: string; submitted?: boolean }[];
}
export interface PickMigrationResult {
  picks: Record<string, Set<string>>;
  changed: boolean;
  blocked: Set<string>;
  /** Associations that could not be mapped one-to-one (split / merge): the student must pick again. */
  ambiguous: { photoId: string; key: string }[];
}

type Snapshot = ReadonlyMap<string, PickMigrationPhoto['candidates']>;

/**
 * Match both snapshots by source, never by a question id prefix alone. A revision can
 * change both the id and the mapping. Do not let the next poll undo an ambiguous match.
 * Photos missing from a filtered response keep their previous snapshot and selections.
 */
export function migratePhotoPicks(
  picks: Record<string, Set<string>>,
  photos: readonly PickMigrationPhoto[],
  previous: Snapshot,
): PickMigrationResult {
  const ambiguous: PickMigrationResult['ambiguous'] = [];
  const blocked = new Set<string>();
  let changed = false;
  const next = { ...picks };
  for (const photo of photos) {
    const before = previous.get(photo.id);
    if (!before) continue;
    const oldUnique = uniqueSourceKeys(before);
    const newUnique = uniqueSourceKeys(photo.candidates);
    const byId = new Map(photo.candidates.map(row => [row.id, row]));
    const oldSources = new Set(before.map(row => row.sourceKey));
    const oldByBase = new Map(before.map(row => [row.id.replace(/:\d+$/, ''), row.sourceKey]));
    for (const row of photo.candidates) {
      const base = row.id.replace(/:\d+$/, '');
      const source = row.sourceKey;
      // A previous split that has merged again, or an id reused with another source,
      // is not a new suggestion. Keep the student's choice explicit.
      if ((source && oldSources.has(source) && !oldUnique.has(source))
        || (oldByBase.has(base) && oldByBase.get(base) !== source)) {
        blocked.add(stablePickKey(photo.id, row, newUnique));
      }
    }
    const selected = picks[photo.id];
    if (!selected?.size) continue;
    const revised = new Set<string>();
    for (const id of selected) {
      const old = before.find(row => row.id === id);
      const key = old?.sourceKey;
      // The server can retain one complete id when a stem splits. An explicit re-pick
      // within an unchanged group of siblings should survive subsequent polls.
      const sameRows = !key || (oldUnique.has(key) && newUnique.has(key)) || (
        before.filter(row => row.sourceKey === key).every(row => byId.get(row.id)?.sourceKey === key)
        && photo.candidates.filter(row => row.sourceKey === key).every(row => before.some(old => old.id === row.id && old.sourceKey === key))
      );
      if (sameRows && byId.has(id) && byId.get(id)?.sourceKey === key) {
        if (!byId.get(id)?.submitted) revised.add(id);
        continue;
      }
      const replacement = key && oldUnique.get(key) === id ? newUnique.get(key) : undefined;
      if (replacement) {
        if (!byId.get(replacement)?.submitted) revised.add(replacement);
      } else {
        if (key) blocked.add(intakePickKey(photo.id, key));
        ambiguous.push({ photoId: photo.id, key: key || id });
      }
    }
    if (revised.size === selected.size && [...revised].every(id => selected.has(id))) continue;
    next[photo.id] = revised;
    changed = true;
  }
  return { picks: next, changed, ambiguous, blocked };
}
