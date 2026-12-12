import { describe, expect, it } from 'vitest';
import {
  migratePhotoPicks, preselectBatchPicks, stablePickKey, uniqueSourceKeys,
} from '../../client/src/lib/intakePreselect.js';

/** #288 regression: default suggestions are scoped to the active batch and respect the student's decisions. */

const wrong = (id: string, sourceKey?: string) => ({ id, verdict: 'wrong', preselected: true, sourceKey });
const picksOf = (picks: Record<string, Set<string>>, photoId: string): string[] => [...(picks[photoId] ?? [])].sort();

describe('intake preselect scoping (#288)', () => {
  it('only auto-checks photos confirmed in the active batch, never folded history', () => {
    const oldPhoto = { id: 'photo-old-288', candidates: [wrong('q-old-288:1', 'photo-old-288\u0000mfr_old')] };
    const newPhoto = { id: 'photo-new-288', candidates: [wrong('q-new-288:3', 'photo-new-288\u0000mfr_new')] };
    // Only the new photo earned eligibility from this batch's upload receipt.
    const result = preselectBatchPicks({}, [oldPhoto, newPhoto], new Set(['photo-new-288']), new Set(), new Set(), 120);
    expect(picksOf(result, 'photo-new-288')).toEqual(['q-new-288:3']);
    expect(picksOf(result, 'photo-old-288')).toEqual([]);
  });

  it('does not re-check a source the student explicitly unchecked, even across a revision bump', () => {
    // The student unchecked the row while it was q-288:1; the decision is recorded against the stable source.
    const oldPhoto = { id: 'photo-288', candidates: [wrong('q-288:1', 'photo-288\u0000mfr_stem')] };
    const touched = new Set([stablePickKey('photo-288', oldPhoto.candidates[0]!, uniqueSourceKeys(oldPhoto.candidates))]);
    // A later poll offers the same source as q-288:2; it must not be checked again.
    const newPhoto = { id: 'photo-288', candidates: [wrong('q-288:2', 'photo-288\u0000mfr_stem')] };
    const result = preselectBatchPicks({}, [newPhoto], new Set(['photo-288']), touched, new Set(), 120);
    expect(picksOf(result, 'photo-288')).toEqual([]);
  });

  it('never auto-checks an ambiguous (split / merged) source, and respects hidden and submitted rows', () => {
    const shared = 'photo-288\u0000mfr_shared';
    const photo = { id: 'photo-288', candidates: [
      wrong('q-split-a:1', shared),
      wrong('q-split-b:1', shared),
      { id: 'q-hidden:1', verdict: 'wrong', preselected: true, sourceKey: 'photo-288\u0000mfr_hidden' },
      { id: 'q-submitted:1', verdict: 'wrong', preselected: true, submitted: true, sourceKey: 'photo-288\u0000mfr_submitted' },
      wrong('q-ok:1', 'photo-288\u0000mfr_ok'),
    ] };
    const result = preselectBatchPicks({}, [photo], new Set(['photo-288']), new Set(), new Set(['q-hidden:1']), 120);
    expect(picksOf(result, 'photo-288')).toEqual(['q-ok:1']);
  });

  it('honors the per-photo cap and returns the same object when nothing changes', () => {
    const photo = { id: 'photo-288', candidates: [wrong('q-a:1'), wrong('q-b:1'), wrong('q-c:1')] };
    const capped = preselectBatchPicks({}, [photo], new Set(['photo-288']), new Set(), new Set(), 2);
    expect(picksOf(capped, 'photo-288')).toHaveLength(2);
    const untouched = { 'photo-288': new Set(['q-a:1']) };
    expect(preselectBatchPicks(untouched, [photo], new Set(), new Set(), new Set(), 120)).toBe(untouched);
  });
});

describe('stable source keys (#288)', () => {
  it('maps a source to its candidate only when unique, and keys decisions by the source then', () => {
    const candidates = [
      { id: 'q-one:1', sourceKey: 'photo\u0000mfr_one' },
      { id: 'q-two:1', sourceKey: 'photo\u0000mfr_two' },
      { id: 'q-two:2', sourceKey: 'photo\u0000mfr_two' },
    ];
    const unique = uniqueSourceKeys(candidates);
    expect(unique.get('photo\u0000mfr_one')).toBe('q-one:1');
    expect(unique.has('photo\u0000mfr_two')).toBe(false);
    expect(stablePickKey('photo', candidates[0]!, unique)).toBe('photo\u0000photo\u0000mfr_one');
    // Ambiguous source falls back to the concrete id.
    expect(stablePickKey('photo', candidates[1]!, unique)).toBe('photo\u0000q-two:1');
  });
});

describe('pick migration across id changes (#288)', () => {
  const source = 'photo\u0000mfr_stem';
  const transition = (oldIds: string[], ids: string[], nextSource = source) =>
    migratePhotoPicks({ photo: new Set([oldIds[0]!]) },
      [{ id: 'photo', candidates: ids.map(id => wrong(id, nextSource)) }],
      new Map([['photo', oldIds.map(id => wrong(id, source))]]));

  it.each([['q-288:1', 'q-288:2'], ['mfr_stem:3', 'q-288:1'], ['q-288:2', 'other:5']])(
    'carries a pick from %s to %s when both snapshots have a unique source', (from, to) => {
      const result = transition([from], [to]);
      expect(result.changed).toBe(true);
      expect([...result.picks.photo!]).toEqual([to]);
      expect(result.ambiguous).toEqual([]);
    },
  );

  it.each([
    [['mfr_stem:3'], ['q-split-a:1', 'q-split-b:1']],
    [['q:1'], ['q:2', 'r:1']],
    [['q:1'], ['q:1', 'r:1']],
    [['q:1', 'r:1'], ['q:1']],
    [['q:1', 'r:1'], ['q:2']],
  ])('drops picks on a split or merge and prevents the next auto-check', (from, to) => {
    const result = transition(from, to);
    expect([...result.picks.photo!]).toEqual([]);
    expect(result.ambiguous).toEqual([{ photoId: 'photo', key: source }]);
    const after = preselectBatchPicks(result.picks, [{ id: 'photo', candidates: to.map(id => wrong(id, source)) }],
      new Set(['photo']), result.blocked, new Set(), 120);
    expect([...after.photo!]).toEqual([]);
  });

  it('retains an explicit re-pick when a split has not changed since the previous poll', () => {
    const result = transition(['q:1', 'r:1'], ['r:1', 'q:1']);
    expect([...result.picks.photo!]).toEqual(['q:1']);
    expect(result.ambiguous).toEqual([]);
  });

  it('does not carry an old pick to a new source that reused the id prefix', () => {
    const result = transition(['q:1'], ['q:2'], 'other');
    expect([...result.picks.photo!]).toEqual([]);
    expect(result.blocked.has('photo\u0000other')).toBe(true);
  });

  it('keeps picks on other days, drops missing rows, and never files submitted rows again', () => {
    const picks = { otherDay: new Set(['elsewhere']), photo: new Set(['q:1', 'gone:1']) };
    const result = migratePhotoPicks(picks, [{ id: 'photo', candidates: [{ ...wrong('q:2', source), submitted: true }] }],
      new Map([['photo', [wrong('q:1', source), wrong('gone:1', 'missing')]]]));
    expect([...result.picks.otherDay!]).toEqual(['elsewhere']);
    expect([...result.picks.photo!]).toEqual([]);
    expect(result.ambiguous).toEqual([{ photoId: 'photo', key: 'missing' }]);
  });
});
