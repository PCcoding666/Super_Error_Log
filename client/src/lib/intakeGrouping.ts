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
import type { IntakePhoto, IntakePhotoState } from '../../../src/web/apiTypes.js';

/** States where the server is still working on the photo (the row shows a spinner). */
const PROCESSING_STATES: readonly IntakePhotoState[] = ['finding', 'located', 'enriching'];

/** A photo the student can still act on: it failed, or the server is still finding/processing it. */
export function isActionablePhoto(photo: { state: IntakePhotoState }): boolean {
  return photo.state === 'failed' || PROCESSING_STATES.includes(photo.state);
}

export interface IntakeActionableCounts {
  failed: number;
  finding: number;
}

/** Count failed and still-finding photos. `needsPick`, `done` and `unsupported` are neither. */
export function intakeActionableCounts(photos: readonly { state: IntakePhotoState }[]): IntakeActionableCounts {
  let failed = 0;
  let finding = 0;
  for (const photo of photos) {
    if (photo.state === 'failed') failed += 1;
    else if (PROCESSING_STATES.includes(photo.state)) finding += 1;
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
  for (const group of groups) {
    if (group.photoIds.some(id => expandedIds.has(id))) for (const id of group.photoIds) expandedIds.add(id);
  }
  const extras = photos
    .filter(photo => expandedIds.has(photo.id) && !baseIds.has(photo.id))
    .slice()
    .sort((a, b) => Date.parse(b.takenAt) - Date.parse(a.takenAt) || b.number - a.number);
  const current = [...base, ...extras];
  const earlier = photos.filter(photo => !expandedIds.has(photo.id));
  return { current, earlier, batchCount: base.length, extraIds: new Set(extras.map(photo => photo.id)) };
}

export interface IntakeStatusInput {
  /** Uploads still waiting for a server id (the upload list is showing). */
  pendingUploads: number;
  /** Of those, the ones not failed — the 「还剩 N 张」 count. */
  uploadsRemaining: number;
  listReady: boolean;
  dayFilter: boolean;
  busy: boolean;
  counts: IntakeActionableCounts;
  /** Questions already filed from the expanded photos. */
  found: number;
  /** Expanded photo count (batch + actionable extras). */
  expanded: number;
  /** Day-filter total from the server (0 when absent). */
  dayTotal: number;
}

/**
 * The intake status line. Uploading and 「正在查找…」 keep their old copy. Otherwise the
 * failed / finding counts win (scoped to the day's photos when the day filter is on);
 * with nothing failed or finding we fall back to today's texts.
 */
export function intakeStatusText(input: IntakeStatusInput): string {
  if (input.pendingUploads > 0) return `正在上传 · 还剩 ${input.uploadsRemaining} 张`;
  if (!input.listReady) return '正在查找…';
  const counts = intakeCountsText(input.counts);
  if (counts) return counts;
  if (input.dayFilter) {
    if (input.busy) return 'AI 正在找题';
    return input.dayTotal > 0 ? `这一天上传了 ${input.dayTotal} 张` : '这一天没有上传的材料';
  }
  if (input.busy) return 'AI 正在找题';
  if (input.found > 0) return `找到 ${input.found} 道，已加入错题本 · 不相关的可以删掉`;
  return input.expanded > 0 ? '这一批没有新增错题' : '还没有录入';
}
