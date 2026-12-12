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
  it('carries a pick across a revision bump (one-to-one)', () => {
    const picks = { photo: new Set(['q-288:1']) };
    const photos = [{ id: 'photo', candidates: [{ id: 'q-288:2', sourceKey: 'photo\u0000mfr_stem' }] }];
    const result = migratePhotoPicks(picks, photos);
    expect(result.changed).toBe(true);
    expect([...result.picks.photo!]).toEqual(['q-288:2']);
    expect(result.ambiguous).toEqual([]);
  });

  it('carries a preview pick to its formal question via the shared source fragment', () => {
    const picks = { photo: new Set(['mfr_stem:3']) };
    const photos = [{ id: 'photo', candidates: [{ id: 'q-288:1', sourceKey: 'photo\u0000mfr_stem' }] }];
    const result = migratePhotoPicks(picks, photos);
    expect([...result.picks.photo!]).toEqual(['q-288:1']);
    expect(result.ambiguous).toEqual([]);
  });

  it('does not migrate a split / merge and reports it for re-selection', () => {
    const picks = { photo: new Set(['mfr_stem:3']) };
    const photos = [{ id: 'photo', candidates: [
      { id: 'q-split-a:1', sourceKey: 'photo\u0000mfr_stem' },
      { id: 'q-split-b:1', sourceKey: 'photo\u0000mfr_stem' },
    ] }];
    const result = migratePhotoPicks(picks, photos);
    expect(result.changed).toBe(false);
    expect([...result.picks.photo!]).toEqual(['mfr_stem:3']);
    expect(result.ambiguous).toEqual([{ photoId: 'photo', key: 'mfr_stem' }]);
  });

  it('leaves picks on photos absent from this response untouched (cross-day retention)', () => {
    const picks = { otherDay: new Set(['q-other:1']), photo: new Set(['q-288:1']) };
    const photos = [{ id: 'photo', candidates: [{ id: 'q-288:2', sourceKey: 'photo\u0000mfr_stem' }] }];
    const result = migratePhotoPicks(picks, photos);
    expect([...result.picks.otherDay!]).toEqual(['q-other:1']);
    expect([...result.picks.photo!]).toEqual(['q-288:2']);
  });

  it('drops a vanished pick with no successor without inventing a selection', () => {
    const picks = { photo: new Set(['q-gone:1']) };
    const photos = [{ id: 'photo', candidates: [{ id: 'q-unrelated:1', sourceKey: 'photo\u0000mfr_other' }] }];
    const result = migratePhotoPicks(picks, photos);
    expect(result.changed).toBe(false);
    expect(result.ambiguous).toEqual([{ photoId: 'photo', key: 'q-gone' }]);
  });
});
