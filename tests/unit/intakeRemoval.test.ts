import { afterEach, describe, expect, it, vi } from 'vitest';
import { restoreRemoved } from '../../client/src/lib/detailRemoval.js';
import {
  INTAKE_UNDO_TTL_MS, clearIntakeRemovals, intakeRemovalSnapshot, stageIntakeRemoval,
  subscribeIntakeRemoval, subscribeIntakeChange, notifyIntakeChange, takeIntakeRemoval, finishIntakeRemoval,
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

  it('notifies mounted pages of writes separately from undo state and cleans up after navigation', () => {
    const home = vi.fn();
    const intake = vi.fn();
    const stopHome = subscribeIntakeChange(home);
    const stopIntake = subscribeIntakeChange(intake);
    try {
      stageIntakeRemoval('removed', 0);
      const entries = intakeRemovalSnapshot(1);
      takeIntakeRemoval(2, entries);
      finishIntakeRemoval(entries, ['removed'], 3);
      intakeRemovalSnapshot(7_000);
      expect(home.mock.calls).toEqual([['removed']]);
      expect(intake.mock.calls).toEqual([['removed']]);
      stopIntake();
      notifyIntakeChange('restored');
      expect(home.mock.calls).toEqual([['removed'], ['restored']]);
      expect(intake).toHaveBeenCalledTimes(1);
    } finally {
      stopHome();
      stopIntake();
    }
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

describe('只消费当前可见的操作，每次移出最多一次失败重试', () => {
  it('旧操作失败不重置下一次同题移出的时钟，迟到的别题保留', () => {
    stageIntakeRemoval('a', 0);
    const displayed = intakeRemovalSnapshot(1);
    stageIntakeRemoval('b', 2);
    expect(takeIntakeRemoval(3, displayed)).toEqual(['a']);
    expect(takeIntakeRemoval(4, displayed)).toEqual([]);
    const op = stageIntakeRemoval('a', 5);
    expect(finishIntakeRemoval(displayed, ['a'], 6)).toEqual([]);
    expect(intakeRemovalSnapshot(7).map(e => e.itemId)).toEqual(['b', 'a']);
    expect(intakeRemovalSnapshot(7)[1]).toMatchObject({ op, expiresAt: 6005 });
  });

  it('第二次失败不能续期，清空后迟到的失败也不重播', () => {
    stageIntakeRemoval('a', 0);
    const first = intakeRemovalSnapshot(1);
    takeIntakeRemoval(2, first);
    expect(finishIntakeRemoval(first, ['a'], 3)).toEqual(['a']);
    const second = intakeRemovalSnapshot(4);
    takeIntakeRemoval(5, second);
    expect(finishIntakeRemoval(second, ['a'], 6)).toEqual([]);
    expect(intakeRemovalSnapshot(7)).toEqual([]);
    stageIntakeRemoval('b', 8);
    const beforeClear = intakeRemovalSnapshot(9);
    takeIntakeRemoval(10, beforeClear);
    clearIntakeRemovals();
    expect(finishIntakeRemoval(beforeClear, ['b'], 11)).toEqual([]);
    expect(intakeRemovalSnapshot(12)).toEqual([]);
  });
});

it('可重放的乱序序列：失败、过期、重复点击或切换学生都不能恢复未显示的题', () => {
  // 保留旧的渲染快照和请求。重复派发它们，模拟旧 DOM 的点击和迟到的响应。
  let seed = 304;
  const draw = (n: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  };
  type Batch = ReturnType<typeof intakeRemovalSnapshot>;
  const requests: Batch[] = [];
  const used = new Set<number>();
  const latest = new Map<string, number>();
  let shown: Batch = [];
  let now = 0;
  for (let step = 0; step < 1000; step++) {
    now += draw(400);
    const id = 'q' + draw(5);
    const action = draw(12);
    if (action < 4) {
      latest.set(id, stageIntakeRemoval(id, now));
    } else if (action < 6) {
      shown = intakeRemovalSnapshot(now);
    } else if (action < 9) {
      const expected = shown.filter(e => e.expiresAt > now && latest.get(e.itemId) === e.op && !used.has(e.op));
      expect(takeIntakeRemoval(now, shown), 'claim ' + step).toEqual(expected.map(e => e.itemId));
      expected.forEach(e => used.add(e.op));
      if (expected.length) requests.push(expected);
    } else if (action < 11 && requests.length) {
      const [batch] = requests.splice(draw(requests.length), 1);
      if (!batch) throw new Error('Missing pending request at step ' + step);
      const failed = batch.filter(() => draw(3) > 0);
      const ids = failed.map(e => e.itemId);
      const eligible = failed.filter(e => !e.retry && latest.get(e.itemId) === e.op);
      expect(finishIntakeRemoval(batch, ids, now), 'retry ' + step).toEqual(eligible.map(e => e.itemId));
      for (const entry of intakeRemovalSnapshot(now)) {
        if (eligible.some(e => e.itemId === entry.itemId)) {
          expect(entry).toMatchObject({ retry: true, expiresAt: now + 6000 });
          latest.set(entry.itemId, entry.op);
        }
      }
      expect(finishIntakeRemoval(batch, ids, now)).toEqual([]);
    } else if (action === 11) {
      clearIntakeRemovals();
      latest.clear();
    }
    for (const entry of intakeRemovalSnapshot(now)) {
      expect(entry.op).toBe(latest.get(entry.itemId));
      expect(used.has(entry.op)).toBe(false);
      expect(entry.expiresAt).toBeGreaterThan(now);
    }
  }
});

describe('同一道题的两次移出与撤销', () => {
  it('不等旧回执，旧失败不能报错或解除新操作的防连点保护', async () => {
    const calls: string[] = [];
    const notify = vi.fn();
    const reload = async (): Promise<void> => {};
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const first = new Promise<void>(resolve => { releaseOld = resolve; });
    const second = new Promise<void>(resolve => { releaseNew = resolve; });
    stageIntakeRemoval('again', 0);
    const old = restoreRemoved(takeIntakeRemoval(1), async id => {
      calls.push(id);
      await first;
      throw new Error('旧回执丢失');
    }, notify, reload);
    stageIntakeRemoval('again', 2);
    const current = restoreRemoved(takeIntakeRemoval(3), async id => {
      calls.push(id);
      await second;
    }, notify, reload);
    try {
      expect(calls).toEqual(['again', 'again']);
      releaseOld();
      await old;
      expect(notify).not.toHaveBeenCalled();
      await restoreRemoved(['again'], async id => { calls.push(id); }, notify, reload);
      expect(calls).toEqual(['again', 'again']);
    } finally {
      releaseOld();
      releaseNew();
      await Promise.all([old, current]);
    }
  });

  it('同题有更新的移出时旧批次不再补发，也不把过时的失败变成重试提示', async () => {
    const calls: string[] = [];
    const notify = vi.fn();
    const batch = restoreRemoved(['failed', 'middle', 'stale', 'other'], async id => {
      calls.push(id);
      if (id === 'failed' || id === 'other') throw new Error('network');
      if (id === 'middle') {
        stageIntakeRemoval('failed', 10);
        stageIntakeRemoval('stale', 11);
      }
    }, notify, async () => {});
    await batch;
    expect(calls).toEqual(['failed', 'middle', 'other']);
    expect(notify).toHaveBeenCalledExactlyOnceWith('1 道题没能恢复，可以再试一次。', ['other']);
    expect(takeIntakeRemoval(12)).toEqual(['failed', 'stale']);
  });
});
