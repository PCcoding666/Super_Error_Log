import { describe, expect, it } from 'vitest';
import type { IntakePhoto, IntakePhotoState } from '../../src/web/apiTypes.js';
import {
  intakeActionableCounts, intakeCountsText, intakeExtraNumbers, intakeStatusText, isActionablePhoto, partitionIntakePhotos,
  type IntakeStatusInput,
} from '../../client/src/lib/intakeGrouping.js';

/** Minimal photo row; ids and numbers are distinctive per case so a wrong fold is obvious. */
function photo(id: string, number: number, takenAt: string, state: IntakePhotoState): IntakePhoto {
  return { id, number, takenAt, thumb: '', full: '', state, statusText: '', questions: [], candidates: [], failure: null };
}

/** A failed photo with an explicit retryable flag (round 2, point 4). */
function failedPhoto(id: string, number: number, takenAt: string, retryable: boolean): IntakePhoto {
  return { ...photo(id, number, takenAt, 'failed'), failure: { title: '没整理成功', detail: '失败详情', retryable } };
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

  it('expands shared answer-sheet groups to a fixpoint: no grouped page stays in earlier', () => {
    // The same answer sheet S sits in every question group. The batch is only [P5] (failed),
    // and the group that expands S is visited LAST, so a single pass would leave P1..P4 folded
    // while the page renders them inside expanded groups (「更早的 4 张」 with an empty body).
    const photos = [
      photo('sheet', 100, '2026-11-01T09:00:00Z', 'done'),
      photo('p1', 101, '2026-11-01T09:01:00Z', 'done'),
      photo('p2', 102, '2026-11-01T09:02:00Z', 'done'),
      photo('p3', 103, '2026-11-01T09:03:00Z', 'done'),
      photo('p4', 104, '2026-11-01T09:04:00Z', 'done'),
      photo('p5', 105, '2026-11-01T09:05:00Z', 'failed'),
      photo('unrelated', 106, '2026-10-30T09:00:00Z', 'done'),
    ];
    const groups = [
      { photoIds: ['sheet', 'p1'] },
      { photoIds: ['sheet', 'p2'] },
      { photoIds: ['sheet', 'p3'] },
      { photoIds: ['sheet', 'p4'] },
      { photoIds: ['sheet', 'p5'] },
    ];
    const result = partitionIntakePhotos(photos, new Set(['p5']), 1, groups);
    const earlierIds = result.earlier.map(p => p.id);
    for (const id of ['sheet', 'p1', 'p2', 'p3', 'p4', 'p5']) expect(earlierIds).not.toContain(id);
    expect(result.earlier.map(p => p.id)).toEqual(['unrelated']);
    expect(result.earlier.length).toBe(1);
    expect(result.batchCount).toBe(1);
  });

  it('folds a non-retryable failure outside the batch instead of expanding it', () => {
    const photos = [
      photo('batch-done', 111, '2026-11-07T09:00:00Z', 'done'),
      failedPhoto('old-nonretryable', 110, '2026-11-03T09:00:00Z', false),
      photo('old-done', 109, '2026-11-02T09:00:00Z', 'done'),
    ];
    const result = partitionIntakePhotos(photos, new Set(['batch-done']), 1);
    expect(result.current.map(p => p.id)).toEqual(['batch-done']);
    expect(result.earlier.map(p => p.id)).toEqual(['old-nonretryable', 'old-done']);
    expect(result.extraIds.size).toBe(0);
  });

  it('keeps a non-retryable failure inside the batch expanded', () => {
    const photos = [
      failedPhoto('batch-nonretryable', 113, '2026-11-07T09:05:00Z', false),
      photo('batch-done', 112, '2026-11-07T09:00:00Z', 'done'),
    ];
    const batch = new Set(['batch-nonretryable', 'batch-done']);
    const result = partitionIntakePhotos(photos, batch, 2);
    expect(result.current.map(p => p.id)).toEqual(['batch-done', 'batch-nonretryable']);
    expect(result.earlier).toEqual([]);
  });

  it('still expands a retryable failure outside the batch (round-1 behaviour)', () => {
    const photos = [
      photo('batch-done', 115, '2026-11-07T09:00:00Z', 'done'),
      failedPhoto('old-retryable', 114, '2026-11-03T09:00:00Z', true),
    ];
    const result = partitionIntakePhotos(photos, new Set(['batch-done']), 1);
    expect(result.current.map(p => p.id)).toEqual(['batch-done', 'old-retryable']);
    expect(result.earlier).toEqual([]);
    expect(result.extraIds.has('old-retryable')).toBe(true);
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

  it('treats a non-retryable failure as actionable only inside the batch', () => {
    expect(isActionablePhoto({ state: 'failed', failure: { retryable: false } })).toBe(false);
    expect(isActionablePhoto({ state: 'failed', failure: { retryable: false } }, true)).toBe(true);
    expect(isActionablePhoto({ state: 'failed', failure: { retryable: true } })).toBe(true);
    expect(isActionablePhoto({ state: 'failed', failure: null })).toBe(true);
    expect(isActionablePhoto({ state: 'finding', failure: { retryable: false } })).toBe(true);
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

  it('counts a non-retryable failure only inside the batch; retryable always counts', () => {
    const photos = [
      failedPhoto('nr-outside', 121, '2026-11-03T09:00:00Z', false),
      failedPhoto('nr-inside', 122, '2026-11-07T09:00:00Z', false),
      failedPhoto('retryable-outside', 123, '2026-11-02T09:00:00Z', true),
      photo('done', 124, '2026-11-07T09:00:00Z', 'done'),
    ];
    const batch = new Set(['nr-inside', 'done']);
    // Without the batch the non-retryable failure is not counted at all.
    expect(intakeActionableCounts(photos)).toEqual({ failed: 1, finding: 0 });
    // With the batch: nr-inside counts, nr-outside still does not, retryable-outside counts.
    expect(intakeActionableCounts(photos, batch)).toEqual({ failed: 2, finding: 0 });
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
  it('shows the counts first, keeping the found result; busy shows counts only', () => {
    // Round 2: counts no longer drop the result text — it is appended without the delete tail.
    expect(intakeStatusText(statusInput({ counts: { failed: 3, finding: 2 }, busy: true, found: 5, expanded: 4 })))
      .toBe('3 张没整理成功 · 2 张正在找题');
    expect(intakeStatusText(statusInput({ counts: { failed: 3, finding: 0 }, found: 5, expanded: 4 })))
      .toBe('3 张没整理成功 · 找到 5 道，已加入错题本');
    expect(intakeStatusText(statusInput({ counts: { failed: 0, finding: 2 }, found: 5, expanded: 4 })))
      .toBe('2 张正在找题 · 找到 5 道，已加入错题本');
  });

  it('keeps today\'s texts when nothing is failed or finding', () => {
    expect(intakeStatusText(statusInput({ found: 4, expanded: 2 })))
      .toBe('找到 4 道，已加入错题本 · 不相关的可以删掉');
    expect(intakeStatusText(statusInput({ found: 0, expanded: 2 }))).toBe('这一批没有新增错题');
    expect(intakeStatusText(statusInput({ found: 0, expanded: 0 }))).toBe('还没有录入');
    // busy with zero counts (e.g. a just-finished upload not yet listed) keeps the old busy copy.
    expect(intakeStatusText(statusInput({ busy: true }))).toBe('AI 正在找题');
  });

  it('#216: unfiled wrong rows say 加入 is still needed; 已加入错题本 only describes filed rows', () => {
    // Nothing filed yet, two recognised-wrong rows waiting for a pick.
    expect(intakeStatusText(statusInput({ found: 0, pendingWrong: 2, expanded: 1 })))
      .toBe('2 道错题勾选后点「加入」才会进错题本');
    // Filed rows keep the old copy; the delete tail stays only when nothing is pending.
    expect(intakeStatusText(statusInput({ found: 1, pendingWrong: 0, expanded: 1 })))
      .toBe('找到 1 道，已加入错题本 · 不相关的可以删掉');
    // Both: the filed part and the pending part, no delete tail.
    expect(intakeStatusText(statusInput({ found: 1, pendingWrong: 2, expanded: 1 })))
      .toBe('找到 1 道，已加入错题本 · 2 道错题勾选后点「加入」才会进错题本');
    // Counts combine with the pending part too.
    expect(intakeStatusText(statusInput({ counts: { failed: 1, finding: 0 }, found: 0, pendingWrong: 3, expanded: 2 })))
      .toBe('1 张没整理成功 · 3 道错题勾选后点「加入」才会进错题本');
    // Busy keeps counts only; the day-filter texts are unchanged.
    expect(intakeStatusText(statusInput({ counts: { failed: 0, finding: 1 }, busy: true, pendingWrong: 3, expanded: 2 })))
      .toBe('1 张正在找题');
    expect(intakeStatusText(statusInput({ dayFilter: true, dayTotal: 2, pendingWrong: 3 }))).toBe('这一天上传了 2 张');
  });

  it('keeps the uploading and loading texts unchanged', () => {
    expect(intakeStatusText(statusInput({ pendingUploads: 2, uploadsRemaining: 1, counts: { failed: 3, finding: 2 } })))
      .toBe('正在上传 · 还剩 1 张');
    expect(intakeStatusText(statusInput({ listReady: false, counts: { failed: 3, finding: 2 } }))).toBe('正在查找…');
  });

  it('#382: a failed load says 暂时没读到录入记录; loading keeps 正在查找…; ready empty still 还没有录入; uploading wins', () => {
    // Not ready and not failed: still loading (initial load or day-filter switch).
    expect(intakeStatusText(statusInput({ listReady: false, loadFailed: false }))).toBe('正在查找…');
    // Not ready and failed: report the failure instead of pretending to search or claiming empty.
    expect(intakeStatusText(statusInput({ listReady: false, loadFailed: true }))).toBe('暂时没读到录入记录');
    expect(intakeStatusText(statusInput({ listReady: false, loadFailed: true, counts: { failed: 3, finding: 2 }, expanded: 4 })))
      .toBe('暂时没读到录入记录');
    // A ready (successful) empty list is never overridden by a stale loadFailed flag.
    expect(intakeStatusText(statusInput({ listReady: true, loadFailed: true, expanded: 0 }))).toBe('还没有录入');
    expect(intakeStatusText(statusInput({ listReady: true, loadFailed: true, expanded: 2 }))).toBe('这一批没有新增错题');
    // Uploading still takes priority over the failure copy.
    expect(intakeStatusText(statusInput({ pendingUploads: 1, uploadsRemaining: 1, listReady: false, loadFailed: true })))
      .toBe('正在上传 · 还剩 1 张');
    // Backward compatibility: callers that omit loadFailed keep the old loading copy.
    expect(intakeStatusText(statusInput({ listReady: false }))).toBe('正在查找…');
  });

  it('status precedence: uploading beats counts; counts+found combine; counts+busy stay counts only', () => {
    // Uploading wins even with counts and a found result present.
    expect(intakeStatusText(statusInput({ pendingUploads: 2, uploadsRemaining: 1, counts: { failed: 1, finding: 0 }, found: 3, expanded: 4 })))
      .toBe('正在上传 · 还剩 1 张');
    // Counts + found: the result is appended, without the 「不相关的可以删掉」 tail.
    expect(intakeStatusText(statusInput({ counts: { failed: 1, finding: 0 }, found: 3, expanded: 4 })))
      .toBe('1 张没整理成功 · 找到 3 道，已加入错题本');
    // Counts + busy: only the counts, even with a found result (no 「AI 正在找题」 append).
    expect(intakeStatusText(statusInput({ counts: { failed: 0, finding: 2 }, busy: true, found: 3, expanded: 4 })))
      .toBe('2 张正在找题');
  });

  it('uses the same counts for the day-filter page and keeps the day texts when zero', () => {
    expect(intakeStatusText(statusInput({ dayFilter: true, busy: true, dayTotal: 6, counts: { failed: 2, finding: 1 } })))
      .toBe('2 张没整理成功 · 1 张正在找题');
    expect(intakeStatusText(statusInput({ dayFilter: true, busy: false, dayTotal: 6 }))).toBe('这一天上传了 6 张');
    expect(intakeStatusText(statusInput({ dayFilter: true, busy: false, dayTotal: 0 }))).toBe('这一天没有上传的材料');
    expect(intakeStatusText(statusInput({ dayFilter: true, busy: true }))).toBe('AI 正在找题');
  });
});

describe('intake extras numbering', () => {
  it('numbers extras continuing after the batch, not with their global number', () => {
    // Batch of 2 (numbers 11, 12) then two extras whose global numbers (91, 92) would
    // interleave with the batch's 1..2. They must become 3 and 4 (batchCount + position).
    const current = [
      photo('batch-a', 11, '2026-11-07T09:00:00Z', 'done'),
      photo('batch-b', 12, '2026-11-07T09:05:00Z', 'done'),
      photo('extra-new', 91, '2026-11-06T09:00:00Z', 'failed'),
      photo('extra-old', 92, '2026-11-05T09:00:00Z', 'failed'),
    ];
    const numbers = intakeExtraNumbers(current, 2);
    expect(numbers.get('extra-new')).toBe(3);
    expect(numbers.get('extra-old')).toBe(4);
    // Batch photos are numbered by their render position, not in this map.
    expect(numbers.has('batch-a')).toBe(false);
    expect(numbers.has('batch-b')).toBe(false);
    expect(numbers.size).toBe(2);
  });

  it('returns an empty map when there are no extras', () => {
    const current = [photo('batch-only', 11, '2026-11-07T09:00:00Z', 'done')];
    expect(intakeExtraNumbers(current, 1).size).toBe(0);
  });
});
