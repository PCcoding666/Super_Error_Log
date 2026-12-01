import { describe, expect, it } from 'vitest';
import type { IntakePhoto, IntakePhotoState } from '../../src/web/apiTypes.js';
import {
  intakeActionableCounts, intakeCountsText, intakeStatusText, isActionablePhoto, partitionIntakePhotos,
  type IntakeStatusInput,
} from '../../client/src/lib/intakeGrouping.js';

/** Minimal photo row; ids and numbers are distinctive per case so a wrong fold is obvious. */
function photo(id: string, number: number, takenAt: string, state: IntakePhotoState): IntakePhoto {
  return { id, number, takenAt, thumb: '', full: '', state, statusText: '', questions: [], candidates: [], failure: null };
}

function statusInput(overrides: Partial<IntakeStatusInput> = {}): IntakeStatusInput {
  return {
    pendingUploads: 0, uploadsRemaining: 0, listReady: true, dayFilter: false, busy: false,
    counts: { failed: 0, finding: 0 }, found: 0, expanded: 0, dayTotal: 0,
    ...overrides,
  };
}

describe('intake partition (never fold actionable photos)', () => {
  it('reopen with no session batch expands failed and finding photos and folds only the exact rest', () => {
    // Server order is newest-first. The batch is gone (batchSize 0).
    const photos = [
      photo('reopen-done-new', 91, '2026-11-07T10:00:00Z', 'done'),
      photo('reopen-finding', 92, '2026-11-06T10:00:00Z', 'finding'),
      photo('reopen-failed', 93, '2026-11-05T10:00:00Z', 'failed'),
      photo('reopen-done-old', 94, '2026-11-01T10:00:00Z', 'done'),
    ];
    const result = partitionIntakePhotos(photos, new Set(), 0);
    // Newest photo still expands as before; the actionable extras follow newest-first.
    expect(result.current.map(p => p.id)).toEqual(['reopen-done-new', 'reopen-finding', 'reopen-failed']);
    expect(result.earlier.map(p => p.id)).toEqual(['reopen-done-old']);
    expect(result.earlier.length).toBe(1);
    expect(result.batchCount).toBe(1);
    expect([...result.extraIds].sort()).toEqual(['reopen-failed', 'reopen-finding']);
  });

  it('expands a failed photo older than the current batch instead of folding it', () => {
    const photos = [
      photo('batch-b', 12, '2026-11-07T09:05:00Z', 'needsPick'),
      photo('batch-a', 11, '2026-11-07T09:00:00Z', 'done'),
      photo('old-failed', 7, '2026-11-03T08:00:00Z', 'failed'),
      photo('old-done', 6, '2026-11-02T08:00:00Z', 'done'),
    ];
    const result = partitionIntakePhotos(photos, new Set(['batch-a', 'batch-b']), 2);
    // Batch keeps capture order (ascending); the older failed photo is appended, not folded.
    expect(result.current.map(p => p.id)).toEqual(['batch-a', 'batch-b', 'old-failed']);
    expect(result.earlier.map(p => p.id)).toEqual(['old-done']);
    expect(result.batchCount).toBe(2);
    expect(result.extraIds.has('old-failed')).toBe(true);
  });

  it('expands a whole multi-page group when one page failed', () => {
    const photos = [
      photo('top-done', 25, '2026-11-07T10:00:00Z', 'done'),
      photo('grp-page-1', 21, '2026-11-05T10:00:00Z', 'done'),
      photo('grp-page-2', 22, '2026-11-05T10:01:00Z', 'failed'),
      photo('grp-page-3', 23, '2026-11-05T10:02:00Z', 'done'),
      photo('solo-done', 24, '2026-11-04T10:00:00Z', 'done'),
    ];
    const groups = [{ photoIds: ['grp-page-1', 'grp-page-2', 'grp-page-3'] }];
    const result = partitionIntakePhotos(photos, new Set(), 0, groups);
    const currentIds = new Set(result.current.map(p => p.id));
    for (const id of ['grp-page-1', 'grp-page-2', 'grp-page-3']) expect(currentIds.has(id)).toBe(true);
    // None of the group's pages may land in the folded list; the folded count stays exact.
    expect(result.earlier.map(p => p.id)).toEqual(['solo-done']);
    expect(result.earlier.length).toBe(1);
    expect(result.extraIds.has('grp-page-1')).toBe(true);
    expect(result.extraIds.has('grp-page-3')).toBe(true);
  });

  it('orders extras newest-first with a number tiebreak, and keeps a pending batch from folding actionable photos', () => {
    const photos = [
      photo('tie-newest-done', 34, '2026-11-07T10:00:00Z', 'done'),
      photo('tie-failed-low', 31, '2026-11-06T10:00:00Z', 'failed'),
      photo('tie-failed-high', 32, '2026-11-06T10:00:00Z', 'failed'),
      photo('tie-done', 33, '2026-11-05T10:00:00Z', 'done'),
    ];
    const result = partitionIntakePhotos(photos, new Set(), 0);
    // Newest done photo is the fallback base; the two tied failed extras sort by number descending.
    expect(result.current.map(p => p.id)).toEqual(['tie-newest-done', 'tie-failed-high', 'tie-failed-low']);
    expect(result.earlier.map(p => p.id)).toEqual(['tie-done']);

    // Batch present but its ids are not listed yet (still uploading): actionable photos still expand.
    const pending = [
      photo('pending-finding', 41, '2026-11-07T10:00:00Z', 'finding'),
      photo('pending-done', 42, '2026-11-06T10:00:00Z', 'done'),
    ];
    const pendingResult = partitionIntakePhotos(pending, new Set(['not-listed-yet']), 1);
    expect(pendingResult.current.map(p => p.id)).toEqual(['pending-finding']);
    expect(pendingResult.earlier.map(p => p.id)).toEqual(['pending-done']);
    expect(pendingResult.batchCount).toBe(0);
  });

  it('treats failed and the three processing states as actionable, not needsPick/done/unsupported', () => {
    expect(isActionablePhoto({ state: 'failed' })).toBe(true);
    expect(isActionablePhoto({ state: 'finding' })).toBe(true);
    expect(isActionablePhoto({ state: 'located' })).toBe(true);
    expect(isActionablePhoto({ state: 'enriching' })).toBe(true);
    expect(isActionablePhoto({ state: 'needsPick' })).toBe(false);
    expect(isActionablePhoto({ state: 'done' })).toBe(false);
    expect(isActionablePhoto({ state: 'unsupported' })).toBe(false);
  });
});

describe('intake actionable counts', () => {
  it('counts failed and finding/located/enriching separately', () => {
    const photos = [
      photo('count-failed-1', 51, '2026-11-07T10:00:00Z', 'failed'),
      photo('count-failed-2', 52, '2026-11-07T10:00:00Z', 'failed'),
      photo('count-failed-3', 53, '2026-11-07T10:00:00Z', 'failed'),
      photo('count-finding-1', 54, '2026-11-07T10:00:00Z', 'finding'),
      photo('count-finding-2', 55, '2026-11-07T10:00:00Z', 'finding'),
      photo('count-located', 56, '2026-11-07T10:00:00Z', 'located'),
      photo('count-enriching', 57, '2026-11-07T10:00:00Z', 'enriching'),
      photo('count-done', 58, '2026-11-07T10:00:00Z', 'done'),
      photo('count-needsPick', 59, '2026-11-07T10:00:00Z', 'needsPick'),
      photo('count-unsupported', 60, '2026-11-07T10:00:00Z', 'unsupported'),
    ];
    expect(intakeActionableCounts(photos)).toEqual({ failed: 3, finding: 4 });
  });

  it('scopes counts to the photos it is given (the day-filter page)', () => {
    const dayPhotos = [
      photo('day-failed', 71, '2026-11-07T10:00:00Z', 'failed'),
      photo('day-finding', 72, '2026-11-07T10:00:00Z', 'finding'),
      photo('day-done', 73, '2026-11-07T10:00:00Z', 'done'),
    ];
    expect(intakeActionableCounts(dayPhotos)).toEqual({ failed: 1, finding: 1 });
  });
});

describe('intake counts text', () => {
  it('joins both parts, omits zero parts, and is null when nothing is actionable', () => {
    expect(intakeCountsText({ failed: 3, finding: 2 })).toBe('3 张没整理成功 · 2 张正在找题');
    expect(intakeCountsText({ failed: 3, finding: 0 })).toBe('3 张没整理成功');
    expect(intakeCountsText({ failed: 0, finding: 2 })).toBe('2 张正在找题');
    expect(intakeCountsText({ failed: 0, finding: 0 })).toBeNull();
  });
});

describe('intake status line', () => {
  it('shows the counts ahead of busy/found copy when something is failed or finding', () => {
    expect(intakeStatusText(statusInput({ counts: { failed: 3, finding: 2 }, busy: true, found: 5, expanded: 4 })))
      .toBe('3 张没整理成功 · 2 张正在找题');
    expect(intakeStatusText(statusInput({ counts: { failed: 3, finding: 0 }, found: 5, expanded: 4 })))
      .toBe('3 张没整理成功');
    expect(intakeStatusText(statusInput({ counts: { failed: 0, finding: 2 }, found: 5, expanded: 4 })))
      .toBe('2 张正在找题');
  });

  it('keeps today\'s texts when nothing is failed or finding', () => {
    expect(intakeStatusText(statusInput({ found: 4, expanded: 2 })))
      .toBe('找到 4 道，已加入错题本 · 不相关的可以删掉');
    expect(intakeStatusText(statusInput({ found: 0, expanded: 2 }))).toBe('这一批没有新增错题');
    expect(intakeStatusText(statusInput({ found: 0, expanded: 0 }))).toBe('还没有录入');
    // busy with zero counts (e.g. a just-finished upload not yet listed) keeps the old busy copy.
    expect(intakeStatusText(statusInput({ busy: true }))).toBe('AI 正在找题');
  });

  it('keeps the uploading and loading texts unchanged', () => {
    expect(intakeStatusText(statusInput({ pendingUploads: 2, uploadsRemaining: 1, counts: { failed: 3, finding: 2 } })))
      .toBe('正在上传 · 还剩 1 张');
    expect(intakeStatusText(statusInput({ listReady: false, counts: { failed: 3, finding: 2 } }))).toBe('正在查找…');
  });

  it('uses the same counts for the day-filter page and keeps the day texts when zero', () => {
    expect(intakeStatusText(statusInput({ dayFilter: true, busy: true, dayTotal: 6, counts: { failed: 2, finding: 1 } })))
      .toBe('2 张没整理成功 · 1 张正在找题');
    expect(intakeStatusText(statusInput({ dayFilter: true, busy: false, dayTotal: 6 }))).toBe('这一天上传了 6 张');
    expect(intakeStatusText(statusInput({ dayFilter: true, busy: false, dayTotal: 0 }))).toBe('这一天没有上传的材料');
    expect(intakeStatusText(statusInput({ dayFilter: true, busy: true }))).toBe('AI 正在找题');
  });
});
