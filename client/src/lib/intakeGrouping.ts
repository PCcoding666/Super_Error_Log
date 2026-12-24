/**
 * Intake list grouping and status line (issue #119).
 *
 * The expanded "current" set used to come only from the uploader's sessionStorage
 * batch. After a student leaves and comes back (WeChat -> Safari, a new tab) that
 * batch is gone, so failed and still-processing photos folded away with their retry
 * controls. These pure helpers keep every actionable photo expanded regardless of the
 * batch, and build a status line that surfaces the failed / finding counts. They are
 * shared by the materials and legacy intake modes and unit-tested without rendering.
 */
// `.js` is required here even though other client imports of apiTypes are extensionless: the
// unit tests pull this file into the root NodeNext typecheck, which mandates explicit extensions
// on ESM relative imports (TS2835). api.ts / IntakePage.tsx are only checked under Bundler.
import type { IntakePhoto, IntakePhotoState } from '../../../src/web/apiTypes.js';

/** States where the server is still working on the photo (the row shows a spinner). */
const PROCESSING_STATES: readonly IntakePhotoState[] = ['finding', 'located', 'enriching'];

/**
 * A photo the student can still act on: the server is still finding/processing it, or it
 * failed with a retryable failure. A non-retryable failure has no action for the student,
 * so outside the current batch it folds like a finished page; inside the batch it stays
 * visible and counted. A missing `failure` is treated as retryable (round-1 behaviour).
 * `needsPick` is intentionally NOT "actionable": old unpicked pages would otherwise never
 * fold into 「更早」.
 */
export function isActionablePhoto(photo: { state: IntakePhotoState; failure?: { retryable: boolean } | null }, inBatch = false): boolean {
  if (photo.state === 'failed') return inBatch || photo.failure?.retryable !== false;
  return PROCESSING_STATES.includes(photo.state);
}

export interface IntakeActionableCounts {
  failed: number;
  finding: number;
}

/**
 * Count failed and still-finding photos. `needsPick`, `done` and `unsupported` are neither;
 * a non-retryable failure only counts when the photo is in the current batch (`batchIds`).
 */
export function intakeActionableCounts(photos: readonly { id: string; state: IntakePhotoState; failure?: { retryable: boolean } | null }[], batchIds: ReadonlySet<string> = new Set()): IntakeActionableCounts {
  let failed = 0;
  let finding = 0;
  for (const photo of photos) {
    if (photo.state === 'failed') {
      if (isActionablePhoto(photo, batchIds.has(photo.id))) failed += 1;
    } else if (PROCESSING_STATES.includes(photo.state)) finding += 1;
  }
  return { failed, finding };
}

/** 「3 张没整理成功 · 2 张正在找题」, omitting zero parts; null when nothing is failed or finding. */
export function intakeCountsText(counts: IntakeActionableCounts): string | null {
  const parts: string[] = [];
  if (counts.failed > 0) parts.push(`${counts.failed} 张没整理成功`);
  if (counts.finding > 0) parts.push(`${counts.finding} 张正在找题`);
  return parts.length ? parts.join(' · ') : null;
}

export interface IntakePartition {
  /** Expanded photos: the session batch first, then every other actionable photo (and its group mates). */
  current: IntakePhoto[];
  /** Photos folded under 「更早的 N 张」. Never includes an actionable photo or a member of an expanded group. */
  earlier: IntakePhoto[];
  /** Size of the session-batch portion at the head of `current` (0 when the batch is gone). */
  batchCount: number;
  /** ids expanded beyond the batch: actionable photos and the group mates pulled in with them. */
  extraIds: Set<string>;
}

/**
 * Split photos into expanded / folded without ever folding an actionable photo.
 *
 * - The batch (when present) keeps its capture order (takenAt then number, ascending).
 *   With no batch we still expand the newest photo, as before.
 * - Every failed / still-processing photo anywhere in the list is expanded too. These
 *   extras follow the batch newest-first (takenAt then number, descending).
 * - A multi-page group is never split: if any member is expanded, all its members are.
 * - `earlier` is exactly the photos left over, so the folded count is exact.
 */
export function partitionIntakePhotos(
  photos: readonly IntakePhoto[],
  batchIds: ReadonlySet<string>,
  batchSize: number,
  groups: readonly { photoIds: readonly string[] }[] = [],
): IntakePartition {
  const base = (batchSize > 0 ? photos.filter(photo => batchIds.has(photo.id)) : photos.slice(0, 1))
    .slice()
    .sort((a, b) => Date.parse(a.takenAt) - Date.parse(b.takenAt) || a.number - b.number);
  const baseIds = new Set(base.map(photo => photo.id));
  const expandedIds = new Set(baseIds);
  for (const photo of photos) if (isActionablePhoto(photo)) expandedIds.add(photo.id);
  // Groups share photos (the same answer-sheet page sits in every question group), so one
  // pass is not enough: a group visited later can pull in a shared page that groups visited
  // earlier also contain. Repeat until nothing changes (fixpoint); otherwise `earlier` keeps
  // pages that the list renders inside expanded groups, leaving 「更早的 N 张」 empty-bodied.
  let changed = true;
  while (changed) {
    changed = false;
    for (const group of groups) {
      if (!group.photoIds.some(id => expandedIds.has(id))) continue;
      for (const id of group.photoIds) {
        if (!expandedIds.has(id)) {
          expandedIds.add(id);
          changed = true;
        }
      }
    }
  }
  const extras = photos
    .filter(photo => expandedIds.has(photo.id) && !baseIds.has(photo.id))
    .slice()
    .sort((a, b) => Date.parse(b.takenAt) - Date.parse(a.takenAt) || b.number - a.number);
  const current = [...base, ...extras];
  const earlier = photos.filter(photo => !expandedIds.has(photo.id));
  return { current, earlier, batchCount: base.length, extraIds: new Set(extras.map(photo => photo.id)) };
}

/**
 * Heading numbers for the expanded extras (the photos after the batch in `current`):
 * they continue after the batch (`batchCount + position`, 1-based) instead of showing
 * their global registration number, which would interleave with the batch's 1..n.
 * Batch photos are not in the map; `data-testid` keeps the global number everywhere.
 */
export function intakeExtraNumbers(current: readonly { id: string; number: number }[], batchCount: number): Map<string, number> {
  const numbers = new Map<string, number>();
  current.slice(batchCount).forEach((photo, position) => numbers.set(photo.id, batchCount + position + 1));
  return numbers;
}

export interface IntakeStatusInput {
  /** Uploads still waiting for a server id (the upload list is showing). */
  pendingUploads: number;
  /** Of those, the ones not failed — the 「还剩 N 张」 count. */
  uploadsRemaining: number;
  listReady: boolean;
  /** #382: the list request failed and no manual retry is in flight. Defaults to false. */
  loadFailed?: boolean;
  dayFilter: boolean;
  busy: boolean;
  counts: IntakeActionableCounts;
  /** Questions already filed from the expanded photos. */
  found: number;
  /** #216: recognised-wrong rows still waiting for an explicit pick; they are NOT filed yet. */
  pendingWrong?: number;
  /** Expanded photo count (batch + actionable extras). */
  expanded: number;
  /** Day-filter total from the server (0 when absent). */
  dayTotal: number;
}

/**
 * The intake status line. Uploading and 「正在查找…」 keep their old copy. Otherwise the
 * failed / finding counts come first (scoped to the day's photos when the day filter is on),
 * followed by the filed result 「找到 N 道，已加入错题本」 when there is one — without the
 * 「不相关的可以删掉」 tail, to keep it short. #216: unfiled recognised-wrong rows add
 * 「N 道错题勾选后点「加入」才会进错题本」 instead of pretending they are filed. While busy the
 * counts alone already say something is being found, so no extra copy is appended then. With
 * nothing failed or finding we fall back to today's texts. #382: while the list is not ready,
 * a failed load says 「暂时没读到录入记录」 instead of pretending to still be finding;
 * 「还没有录入」 is only reached once a ready (successful) response lists nothing.
 */
export function intakeStatusText(input: IntakeStatusInput): string {
  if (input.pendingUploads > 0) return `正在上传 · 还剩 ${input.uploadsRemaining} 张`;
  if (!input.listReady) return input.loadFailed === true ? '暂时没读到录入记录' : '正在查找…';
  const counts = intakeCountsText(input.counts);
  const pendingWrong = input.pendingWrong ?? 0;
  // #216: 「已加入错题本」 only describes rows that are actually filed. Recognised-wrong rows that
  // still wait for a pick say so instead; nothing is filed until the student presses 加入 / 完成.
  const results: string[] = [];
  if (input.found > 0) results.push(`找到 ${input.found} 道，已加入错题本`);
  if (pendingWrong > 0) results.push(`${pendingWrong} 道错题勾选后点「加入」才会进错题本`);
  const result = results.join(' · ');
  if (counts) {
    if (!input.busy && result) return `${counts} · ${result}`;
    return counts;
  }
  if (input.dayFilter) {
    if (input.busy) return 'AI 正在找题';
    return input.dayTotal > 0 ? `这一天上传了 ${input.dayTotal} 张` : '这一天没有上传的材料';
  }
  if (input.busy) return 'AI 正在找题';
  if (result) return pendingWrong === 0 ? `${result} · 不相关的可以删掉` : result;
  return input.expanded > 0 ? '这一批没有新增错题' : '还没有录入';
}
