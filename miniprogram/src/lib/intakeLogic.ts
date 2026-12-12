import type { IntakePhoto, IntakePhotoState, IntakeVerdict } from './types.js';

const VERDICTS: readonly IntakeVerdict[] = ['wrong', 'partial', 'right', 'confirm'];
const PROCESSING_STATES: readonly IntakePhotoState[] = ['finding', 'located', 'enriching'];

export function readVerdict(value: unknown): IntakeVerdict | null {
  return typeof value === 'string' && (VERDICTS as readonly string[]).includes(value) ? (value as IntakeVerdict) : null;
}

export function isFocusVerdict(verdict: IntakeVerdict | null): boolean {
  return verdict === 'wrong' || verdict === 'partial';
}

export function processLabel(status: string | undefined): string | null {
  if (status === 'preliminary') return '可以先看图勾选';
  if (status === 'verifying') return '还在整理，可以先勾选';
  return null;
}

export interface OrderedCandidate<T> {
  candidate: T;
  verdict: IntakeVerdict | null;
  focus: boolean;
}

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

export function shouldPreselect(
  candidate: { id?: string; verdict?: unknown; preselected?: unknown; submitted?: boolean },
  touched: boolean,
): boolean {
  if (touched || candidate.submitted === true || candidate.preselected !== true) return false;
  return readVerdict(candidate.verdict) !== 'right';
}

export interface VerdictGroups<T> {
  wrong: OrderedCandidate<T>[];
  other: OrderedCandidate<T>[];
}

export function verdictGroups<T extends { id: string; verdict?: unknown }>(candidates: readonly T[]): VerdictGroups<T> {
  const ordered = orderCandidates(candidates);
  return { wrong: ordered.filter(row => row.focus), other: ordered.filter(row => !row.focus) };
}

export function showsVerdictGroups<T>(groups: VerdictGroups<T>): boolean {
  return groups.wrong.length > 0 || groups.other.some(row => row.verdict === 'right');
}

export function otherGroupTitle<T>(other: readonly OrderedCandidate<T>[]): string {
  return other.length > 0 && other.every(row => row.verdict === 'right') ? '识别为不是错题' : '其他题';
}

export function isActionablePhoto(photo: { state: IntakePhotoState; failure?: { retryable: boolean } | null }, inBatch = false): boolean {
  if (photo.state === 'failed') return inBatch || photo.failure?.retryable !== false;
  return PROCESSING_STATES.includes(photo.state);
}

export interface IntakeActionableCounts {
  failed: number;
  finding: number;
}

export function intakeActionableCounts(
  photos: readonly { id: string; state: IntakePhotoState; failure?: { retryable: boolean } | null }[],
  batchIds: ReadonlySet<string> = new Set(),
): IntakeActionableCounts {
  let failed = 0;
  let finding = 0;
  for (const photo of photos) {
    if (photo.state === 'failed') {
      if (isActionablePhoto(photo, batchIds.has(photo.id))) failed += 1;
    } else if (PROCESSING_STATES.includes(photo.state)) {
      finding += 1;
    }
  }
  return { failed, finding };
}

export function intakeCountsText(counts: IntakeActionableCounts): string | null {
  const parts: string[] = [];
  if (counts.failed > 0) parts.push(`${counts.failed} 张没整理成功`);
  if (counts.finding > 0) parts.push(`${counts.finding} 张正在找题`);
  return parts.length ? parts.join(' · ') : null;
}

export function partitionIntakePhotos(
  photos: readonly IntakePhoto[],
  batchIds: ReadonlySet<string>,
  batchSize: number,
  groups: readonly { photoIds: readonly string[] }[] = [],
): { current: IntakePhoto[]; earlier: IntakePhoto[]; batchCount: number } {
  const base = (batchSize > 0 ? photos.filter(photo => batchIds.has(photo.id)) : photos.slice(0, 1))
    .slice()
    .sort((a, b) => Date.parse(a.takenAt) - Date.parse(b.takenAt) || a.number - b.number);
  const baseIds = new Set(base.map(photo => photo.id));
  const expandedIds = new Set(baseIds);
  for (const photo of photos) if (isActionablePhoto(photo)) expandedIds.add(photo.id);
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
  return { current, earlier, batchCount: base.length };
}

export interface IntakeStatusInput {
  pendingUploads: number;
  uploadsRemaining: number;
  listReady: boolean;
  dayFilter: boolean;
  busy: boolean;
  counts: IntakeActionableCounts;
  found: number;
  pendingWrong?: number;
  expanded: number;
  dayTotal: number;
}

export function intakeStatusText(input: IntakeStatusInput): string {
  if (input.pendingUploads > 0) return `正在上传 · 还剩 ${input.uploadsRemaining} 张`;
  if (!input.listReady) return '正在查找…';
  const counts = intakeCountsText(input.counts);
  const pendingWrong = input.pendingWrong ?? 0;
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

export interface IntakeFinishBatch {
  photoId: string;
  ids: string[];
}

export function intakeFinishPlan(
  picks: Record<string, Iterable<string>>,
  photos: readonly { id: string; candidates: readonly { id: string; submitted?: boolean; verdict?: unknown }[] }[],
): IntakeFinishBatch[] {
  const byId = new Map(photos.map(photo => [photo.id, photo]));
  const plan: IntakeFinishBatch[] = [];
  for (const [photoId, ids] of Object.entries(picks)) {
    const photo = byId.get(photoId);
    let kept: string[];
    if (!photo) {
      kept = [...ids];
    } else {
      const offered = new Map(photo.candidates.map(candidate => [candidate.id, candidate]));
      kept = [...ids].filter(id => {
        const candidate = offered.get(id);
        return !!candidate && candidate.submitted !== true;
      });
    }
    if (kept.length) plan.push({ photoId, ids: kept });
  }
  return plan;
}

export function finishPlanCount(plan: readonly IntakeFinishBatch[]): number {
  return plan.reduce((sum, batch) => sum + batch.ids.length, 0);
}

export function finishButtonLabel(count: number): string {
  return count > 0 ? `加入 ${count} 道并完成` : '完成';
}

export function intakePickKey(photoId: string, candidateId: string): string {
  return `${photoId}::${candidateId}`;
}

export const INTAKE_SELECT_LIMIT = { legacy: 20, materials: 20 } as const;
