import { describe, expect, it } from 'vitest';
import type { IntakePhoto, IntakePhotoState } from '../../src/web/apiTypes.js';
import {
  intakeActionableCounts,
  intakeCountsText,
  intakeStatusText,
  partitionIntakePhotos,
  type IntakeStatusInput,
} from '../../client/src/lib/intakeGrouping.js';

/** One intake row; every case uses its own id / number / timestamp range so a wrong fold stands out. */
function row(id: string, number: number, takenAt: string, state: IntakePhotoState): IntakePhoto {
  return { id, number, takenAt, thumb: '', full: '', state, statusText: '', questions: [], candidates: [], failure: null };
}

function ids(photos: readonly IntakePhoto[]): string[] {
  return photos.map(photo => photo.id);
}

const noBatch: ReadonlySet<string> = new Set();

function statusInput(overrides: Partial<IntakeStatusInput> = {}): IntakeStatusInput {
  return {
    pendingUploads: 0,
    uploadsRemaining: 0,
    listReady: true,
    dayFilter: false,
    busy: false,
    counts: { failed: 0, finding: 0 },
    found: 0,
    expanded: 0,
    dayTotal: 0,
    ...overrides,
  };
}

function expectExactCover(
  photos: readonly IntakePhoto[],
  partition: { current: IntakePhoto[]; earlier: IntakePhoto[] },
): void {
  const all = photos.map(photo => photo.id);
  const union = [...ids(partition.current), ...ids(partition.earlier)];
  expect(union).toHaveLength(all.length);
  expect(new Set(union).size).toBe(all.length);
  expect([...union].sort()).toEqual([...all].sort());
  for (const id of ids(partition.current)) expect(ids(partition.earlier)).not.toContain(id);
}

describe('requirement 1 — reopen without a session batch', () => {
  it('expands failed, finding, located and enriching pages and folds exactly the rest', () => {
    const photos = [
      row('r1-newest-done', 510, '2026-10-09T10:00:00Z', 'done'),
      row('r1-unsupported', 509, '2026-10-08T10:00:00Z', 'unsupported'),
      row('r1-located', 508, '2026-10-07T10:00:00Z', 'located'),
      row('r1-needs-pick', 507, '2026-10-06T10:00:00Z', 'needsPick'),
      row('r1-enriching', 506, '2026-10-05T10:00:00Z', 'enriching'),
      row('r1-failed', 505, '2026-10-04T10:00:00Z', 'failed'),
      row('r1-old-done', 504, '2026-10-03T10:00:00Z', 'done'),
      row('r1-finding', 503, '2026-10-02T10:00:00Z', 'finding'),
    ];
    const partition = partitionIntakePhotos(photos, noBatch, 0);
    expect(ids(partition.current)).toEqual([
      'r1-newest-done', 'r1-located', 'r1-enriching', 'r1-failed', 'r1-finding',
    ]);
    expect(ids(partition.earlier)).toEqual(['r1-unsupported', 'r1-needs-pick', 'r1-old-done']);
    expect(partition.earlier).toHaveLength(3);
    expect(partition.batchCount).toBe(1);
    expect([...partition.extraIds].sort()).toEqual(['r1-enriching', 'r1-failed', 'r1-finding', 'r1-located']);
  });

  it('expands an actionable newest page while older finished pages fold', () => {
    const photos = [
      row('r1b-newest-failed', 520, '2026-10-09T10:00:00Z', 'failed'),
      row('r1b-unsupported', 519, '2026-10-08T10:00:00Z', 'unsupported'),
      row('r1b-needs-pick', 518, '2026-10-07T10:00:00Z', 'needsPick'),
      row('r1b-old-done', 517, '2026-10-06T10:00:00Z', 'done'),
    ];
    const partition = partitionIntakePhotos(photos, noBatch, 0);
    expect(ids(partition.current)).toEqual(['r1b-newest-failed']);
    expect(ids(partition.earlier)).toEqual(['r1b-unsupported', 'r1b-needs-pick', 'r1b-old-done']);
    expect(partition.earlier).toHaveLength(3);
    expect(partition.extraIds.size).toBe(0);
  });
});

describe('requirement 2 — session batch order and actionable extras', () => {
  it('keeps the batch in capture order and appends an older failed page instead of folding it', () => {
    const photos = [
      row('r2-newer-done-outside', 610, '2026-10-12T10:00:00Z', 'done'),
      row('r2-batch-second', 607, '2026-10-10T09:06:00Z', 'needsPick'),
      row('r2-batch-first', 606, '2026-10-10T09:01:00Z', 'done'),
      row('r2-failed-before-batch', 602, '2026-10-08T08:00:00Z', 'failed'),
      row('r2-old-done', 601, '2026-10-07T08:00:00Z', 'done'),
    ];
    const partition = partitionIntakePhotos(photos, new Set(['r2-batch-first', 'r2-batch-second']), 2);
    expect(ids(partition.current)).toEqual(['r2-batch-first', 'r2-batch-second', 'r2-failed-before-batch']);
    expect(ids(partition.earlier)).toEqual(['r2-newer-done-outside', 'r2-old-done']);
    expect(partition.batchCount).toBe(2);
    expect([...partition.extraIds]).toEqual(['r2-failed-before-batch']);
  });

  it('sorts the batch by takenAt then number when the server order is scrambled', () => {
    const photos = [
      row('r2b-batch-high', 33, '2026-10-11T09:00:00Z', 'done'),
      row('r2b-batch-low', 31, '2026-10-11T09:00:00Z', 'done'),
      row('r2b-batch-mid', 32, '2026-10-11T08:00:00Z', 'needsPick'),
    ];
    const batch = new Set(['r2b-batch-high', 'r2b-batch-low', 'r2b-batch-mid']);
    const partition = partitionIntakePhotos(photos, batch, 3);
    expect(ids(partition.current)).toEqual(['r2b-batch-mid', 'r2b-batch-low', 'r2b-batch-high']);
    expect(partition.earlier).toHaveLength(0);
    expect(partition.batchCount).toBe(3);
  });

  it('appends actionable extras newest-first, breaking ties by number', () => {
    const photos = [
      row('r2c-batch', 650, '2026-10-13T10:00:00Z', 'done'),
      row('r2c-extra-newest', 660, '2026-10-15T10:00:00Z', 'failed'),
      row('r2c-extra-tie-low', 661, '2026-10-14T10:00:00Z', 'failed'),
      row('r2c-extra-tie-high', 662, '2026-10-14T10:00:00Z', 'enriching'),
      row('r2c-extra-oldest', 658, '2026-10-12T10:00:00Z', 'finding'),
    ];
    const partition = partitionIntakePhotos(photos, new Set(['r2c-batch']), 1);
    expect(ids(partition.current)).toEqual([
      'r2c-batch', 'r2c-extra-newest', 'r2c-extra-tie-high', 'r2c-extra-tie-low', 'r2c-extra-oldest',
    ]);
    expect(partition.earlier).toHaveLength(0);
  });
});

describe('requirement 3 — multi-page groups are never split', () => {
  it('expands every page of the set when one page failed', () => {
    const photos = [
      row('r3-newest-done', 710, '2026-10-20T10:00:00Z', 'done'),
      row('r3-set-page-one', 703, '2026-10-18T10:00:00Z', 'done'),
      row('r3-set-page-two', 704, '2026-10-18T10:01:00Z', 'failed'),
      row('r3-set-page-three', 705, '2026-10-18T10:02:00Z', 'needsPick'),
      row('r3-loner-done', 702, '2026-10-17T10:00:00Z', 'done'),
    ];
    const groups = [{ photoIds: ['r3-set-page-one', 'r3-set-page-two', 'r3-set-page-three'] }];
    const partition = partitionIntakePhotos(photos, noBatch, 0, groups);
    expect(ids(partition.current)).toEqual([
      'r3-newest-done', 'r3-set-page-three', 'r3-set-page-two', 'r3-set-page-one',
    ]);
    expect(ids(partition.earlier)).toEqual(['r3-loner-done']);
    expect(partition.earlier).toHaveLength(1);
    for (const id of ['r3-set-page-one', 'r3-set-page-two', 'r3-set-page-three']) {
      expect(partition.extraIds.has(id)).toBe(true);
    }
  });

  it('pulls the set pages left out of the batch into current', () => {
    const photos = [
      row('r3b-set-page-two', 722, '2026-10-22T10:01:00Z', 'done'),
      row('r3b-set-page-three', 723, '2026-10-22T10:02:00Z', 'needsPick'),
      row('r3b-set-page-one', 721, '2026-10-22T10:00:00Z', 'done'),
      row('r3b-other-done', 720, '2026-10-21T10:00:00Z', 'done'),
    ];
    const groups = [{ photoIds: ['r3b-set-page-one', 'r3b-set-page-two', 'r3b-set-page-three'] }];
    const partition = partitionIntakePhotos(photos, new Set(['r3b-set-page-two']), 1, groups);
    expect(ids(partition.current)).toEqual(['r3b-set-page-two', 'r3b-set-page-three', 'r3b-set-page-one']);
    expect(ids(partition.earlier)).toEqual(['r3b-other-done']);
    expect(partition.batchCount).toBe(1);
  });

  it('folds a finished set as a whole when no page is expanded', () => {
    const photos = [
      row('r3c-newest-done', 730, '2026-10-25T10:00:00Z', 'done'),
      row('r3c-set-page-one', 727, '2026-10-24T10:00:00Z', 'done'),
      row('r3c-set-page-two', 728, '2026-10-24T10:01:00Z', 'needsPick'),
      row('r3c-set-page-three', 729, '2026-10-24T10:02:00Z', 'unsupported'),
      row('r3c-loner-done', 726, '2026-10-23T10:00:00Z', 'done'),
    ];
    const groups = [{ photoIds: ['r3c-set-page-one', 'r3c-set-page-two', 'r3c-set-page-three'] }];
    const partition = partitionIntakePhotos(photos, noBatch, 0, groups);
    expect(ids(partition.current)).toEqual(['r3c-newest-done']);
    expect(ids(partition.earlier)).toEqual([
      'r3c-set-page-one', 'r3c-set-page-two', 'r3c-set-page-three', 'r3c-loner-done',
    ]);
    expect(partition.earlier).toHaveLength(4);
    expect(partition.extraIds.size).toBe(0);
  });
});

describe('requirement 4 — partition is a disjoint exact cover', () => {
  it('covers every photo exactly once with an exact folded count in reopen, batch and group scenarios', () => {
    const reopen = [
      row('r4a-newest', 801, '2026-10-30T10:00:00Z', 'done'),
      row('r4a-failed', 802, '2026-10-29T10:00:00Z', 'failed'),
      row('r4a-enriching', 803, '2026-10-28T10:00:00Z', 'enriching'),
      row('r4a-done', 804, '2026-10-27T10:00:00Z', 'done'),
      row('r4a-unsupported', 805, '2026-10-26T10:00:00Z', 'unsupported'),
    ];
    const batchPhotos = [
      row('r4b-batch-new', 811, '2026-10-30T09:02:00Z', 'done'),
      row('r4b-batch-old', 810, '2026-10-30T09:01:00Z', 'needsPick'),
      row('r4b-set-page-one', 812, '2026-10-29T10:00:00Z', 'done'),
      row('r4b-set-page-two', 813, '2026-10-29T10:01:00Z', 'failed'),
      row('r4b-failed-old', 808, '2026-10-25T10:00:00Z', 'failed'),
      row('r4b-done-old', 807, '2026-10-24T10:00:00Z', 'done'),
    ];
    const groupOnly = [
      row('r4c-newest', 821, '2026-10-30T10:00:00Z', 'done'),
      row('r4c-set-page-one', 822, '2026-10-29T10:00:00Z', 'done'),
      row('r4c-set-page-two', 823, '2026-10-29T10:01:00Z', 'located'),
      row('r4c-done', 824, '2026-10-28T10:00:00Z', 'done'),
    ];

    const scenarios = [
      { photos: reopen, partition: partitionIntakePhotos(reopen, noBatch, 0), folded: 2 },
      {
        photos: batchPhotos,
        partition: partitionIntakePhotos(
          batchPhotos,
          new Set(['r4b-batch-new', 'r4b-batch-old']),
          2,
          [{ photoIds: ['r4b-set-page-one', 'r4b-set-page-two'] }],
        ),
        folded: 1,
      },
      {
        photos: groupOnly,
        partition: partitionIntakePhotos(groupOnly, noBatch, 0, [
          { photoIds: ['r4c-set-page-one', 'r4c-set-page-two'] },
        ]),
        folded: 1,
      },
    ];

    for (const scenario of scenarios) {
      expectExactCover(scenario.photos, scenario.partition);
      expect(scenario.partition.earlier).toHaveLength(scenario.folded);
    }
    expect(ids(scenarios[0]!.partition.earlier)).toEqual(['r4a-done', 'r4a-unsupported']);
    expect(ids(scenarios[1]!.partition.earlier)).toEqual(['r4b-done-old']);
    expect(ids(scenarios[2]!.partition.earlier)).toEqual(['r4c-done']);
  });
});

describe('requirement 5 — status copy for failed / finding counts', () => {
  it('shows both counts, or only the non-zero one', () => {
    expect(intakeStatusText(statusInput({ counts: { failed: 3, finding: 2 }, busy: true })))
      .toBe('3 张没整理成功 · 2 张正在找题');
    expect(intakeStatusText(statusInput({ counts: { failed: 3, finding: 0 } }))).toBe('3 张没整理成功');
    expect(intakeStatusText(statusInput({ counts: { failed: 0, finding: 2 } }))).toBe('2 张正在找题');
    expect(intakeCountsText({ failed: 3, finding: 2 })).toBe('3 张没整理成功 · 2 张正在找题');
    expect(intakeCountsText({ failed: 0, finding: 0 })).toBeNull();
  });

  it('counts located and enriching as finding, and unsupported / needsPick as neither', () => {
    const photos = [
      row('r5-failed', 901, '2026-11-01T10:00:00Z', 'failed'),
      row('r5-located', 902, '2026-11-01T10:00:00Z', 'located'),
      row('r5-enriching', 903, '2026-11-01T10:00:00Z', 'enriching'),
      row('r5-unsupported', 904, '2026-11-01T10:00:00Z', 'unsupported'),
      row('r5-needs-pick', 905, '2026-11-01T10:00:00Z', 'needsPick'),
      row('r5-done', 906, '2026-11-01T10:00:00Z', 'done'),
    ];
    const counts = intakeActionableCounts(photos);
    expect(counts).toEqual({ failed: 1, finding: 2 });
    expect(intakeStatusText(statusInput({ counts, expanded: 8 }))).toBe('1 张没整理成功 · 2 张正在找题');

    const quiet = intakeActionableCounts([
      row('r5b-unsupported', 907, '2026-11-02T10:00:00Z', 'unsupported'),
      row('r5b-needs-pick', 908, '2026-11-02T10:00:00Z', 'needsPick'),
    ]);
    expect(quiet).toEqual({ failed: 0, finding: 0 });
    expect(intakeStatusText(statusInput({ counts: quiet, found: 0, expanded: 2 }))).toBe('这一批没有新增错题');
  });

  it('keeps the old copy when both counts are zero', () => {
    expect(intakeStatusText(statusInput({ busy: true }))).toBe('AI 正在找题');
    expect(intakeStatusText(statusInput({ found: 4, expanded: 3 })))
      .toBe('找到 4 道，已加入错题本 · 不相关的可以删掉');
    expect(intakeStatusText(statusInput({ expanded: 3 }))).toBe('这一批没有新增错题');
    expect(intakeStatusText(statusInput())).toBe('还没有录入');
  });

  it('lets uploading and loading copy win over the counts', () => {
    const counts = { failed: 3, finding: 2 };
    expect(intakeStatusText(statusInput({ pendingUploads: 4, uploadsRemaining: 2, counts })))
      .toBe('正在上传 · 还剩 2 张');
    expect(intakeStatusText(statusInput({ pendingUploads: 1, uploadsRemaining: 1, listReady: false, counts })))
      .toBe('正在上传 · 还剩 1 张');
    expect(intakeStatusText(statusInput({ listReady: false, counts, busy: true }))).toBe('正在查找…');
  });
});

describe('requirement 6 — day filter status', () => {
  it('uses non-zero counts, scoped to the day\'s photos, ahead of the day copy', () => {
    const dayPhotos = [
      row('r6-day-failed', 951, '2026-11-05T10:00:00Z', 'failed'),
      row('r6-day-finding', 952, '2026-11-05T10:00:00Z', 'finding'),
      row('r6-day-done', 953, '2026-11-05T10:00:00Z', 'done'),
      row('r6-day-unsupported', 954, '2026-11-05T10:00:00Z', 'unsupported'),
    ];
    const counts = intakeActionableCounts(dayPhotos);
    expect(counts).toEqual({ failed: 1, finding: 1 });
    expect(intakeStatusText(statusInput({ dayFilter: true, busy: true, dayTotal: 30, counts })))
      .toBe('1 张没整理成功 · 1 张正在找题');
    expect(intakeStatusText(statusInput({ dayFilter: true, dayTotal: 9, counts: { failed: 0, finding: 2 } })))
      .toBe('2 张正在找题');
  });

  it('falls back to the day copy or the busy copy when the counts are zero', () => {
    expect(intakeStatusText(statusInput({ dayFilter: true, dayTotal: 6 }))).toBe('这一天上传了 6 张');
    expect(intakeStatusText(statusInput({ dayFilter: true, dayTotal: 0 }))).toBe('这一天没有上传的材料');
    expect(intakeStatusText(statusInput({ dayFilter: true, busy: true, dayTotal: 6 }))).toBe('AI 正在找题');
  });
});