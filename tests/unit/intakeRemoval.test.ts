import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  INTAKE_UNDO_TTL_MS, clearIntakeRemovals, intakeRemovalSnapshot, stageIntakeRemoval,
  subscribeIntakeRemoval, takeIntakeRemoval,
} from '../../client/src/lib/intakeRemoval.js';

afterEach(() => { clearIntakeRemovals(); });

describe('intake removal undo registry (#304)', () => {
  it('registers an op, the exact item and a 6s deadline from the success moment', () => {
    expect(INTAKE_UNDO_TTL_MS).toBe(6000);
    const opA = stageIntakeRemoval('itm_tap_a', 10_000);
    const opB = stageIntakeRemoval('itm_swipe_b', 12_000);
    expect(opB).toBeGreaterThan(opA);
    expect(intakeRemovalSnapshot(12_000)).toEqual([
      { op: opA, itemId: 'itm_tap_a', expiresAt: 16_000 },
      { op: opB, itemId: 'itm_swipe_b', expiresAt: 18_000 },
    ]);
  });

  it('each item expires on its own deadline; the count shrinks without extending the rest', () => {
    stageIntakeRemoval('itm_first', 1_000);   // expires 7000
    stageIntakeRemoval('itm_second', 3_000);  // expires 9000
    expect(intakeRemovalSnapshot(6_999).map(entry => entry.itemId)).toEqual(['itm_first', 'itm_second']);
    expect(intakeRemovalSnapshot(7_000).map(entry => entry.itemId)).toEqual(['itm_second']);
    expect(intakeRemovalSnapshot(8_999).map(entry => entry.itemId)).toEqual(['itm_second']);
    expect(intakeRemovalSnapshot(9_000)).toEqual([]);
  });

  it('one undo claims exactly the ids valid at click time and never replays them', () => {
    stageIntakeRemoval('itm_claim_a', 0);
    stageIntakeRemoval('itm_claim_b', 2_000);
    expect(takeIntakeRemoval(3_000)).toEqual(['itm_claim_a', 'itm_claim_b']);
    // 取走即清空：连点、再进页面都拿不到，不会重复恢复。
    expect(takeIntakeRemoval(3_001)).toEqual([]);
    expect(intakeRemovalSnapshot(3_001)).toEqual([]);
  });

  it('an expired op is never restored; only the still-valid one is claimed', () => {
    stageIntakeRemoval('itm_expired', 0);      // expires 6000
    stageIntakeRemoval('itm_alive', 2_000);    // expires 8000
    expect(takeIntakeRemoval(7_000)).toEqual(['itm_alive']);
    expect(takeIntakeRemoval(7_001)).toEqual([]);
  });

  it('a success arriving after an undo is counted separately', () => {
    stageIntakeRemoval('itm_early', 0);
    expect(takeIntakeRemoval(1_000)).toEqual(['itm_early']);
    stageIntakeRemoval('itm_late', 1_500);
    expect(intakeRemovalSnapshot(2_000).map(entry => entry.itemId)).toEqual(['itm_late']);
    expect(takeIntakeRemoval(2_000)).toEqual(['itm_late']);
  });

  it('removing the same item again replaces its entry with a fresh op and deadline', () => {
    const first = stageIntakeRemoval('itm_again', 0);
    takeIntakeRemoval(1_000);
    const second = stageIntakeRemoval('itm_again', 20_000);
    expect(second).toBeGreaterThan(first);
    expect(intakeRemovalSnapshot(20_000)).toEqual([{ op: second, itemId: 'itm_again', expiresAt: 26_000 }]);
  });

  it('notifies subscribers on stage, claim, expiry prune and clear', () => {
    let events = 0;
    const stop = subscribeIntakeRemoval(() => { events += 1; });
    stageIntakeRemoval('itm_notify', 0);
    expect(events).toBe(1);
    takeIntakeRemoval(1_000);
    expect(events).toBe(2);
    stageIntakeRemoval('itm_prune', 0);
    intakeRemovalSnapshot(6_000); // prunes the expired entry
    expect(events).toBe(4);
    clearIntakeRemovals();
    expect(events).toBe(5);
    stop();
    stageIntakeRemoval('itm_after_stop', 0);
    expect(events).toBe(5);
  });

  it('clearing (account boundary) drops every pending undo', () => {
    stageIntakeRemoval('itm_student_a', 0);
    clearIntakeRemovals();
    expect(intakeRemovalSnapshot(0)).toEqual([]);
    expect(takeIntakeRemoval(0)).toEqual([]);
  });

  it('a fresh module instance (page reload / account switch) starts empty', async () => {
    stageIntakeRemoval('itm_reload', 0);
    vi.resetModules();
    const fresh = await import('../../client/src/lib/intakeRemoval.js');
    expect(fresh.intakeRemovalSnapshot(0)).toEqual([]);
    expect(fresh.takeIntakeRemoval(0)).toEqual([]);
  });
});
