import { afterEach, describe, expect, it } from 'vitest';
import {
  clearRemoval, restoreRemoved, stageRemoval, takeRemoval,
} from '../../client/src/lib/detailRemoval.js';

afterEach(() => { clearRemoval(); });

describe('detail removal one-shot handoff (#290)', () => {
  it('hands the undo to the return destination once and never replays it', () => {
    const op = stageRemoval('itm_unique_a', '/?subject=数学');
    expect(op).toBeGreaterThan(0);
    expect(takeRemoval('/')).toEqual({ op, itemId: 'itm_unique_a', returnTo: '/?subject=数学' });
    // 取走即清除：再次进入、前进后退、刷新都拿不到，不会重播。
    expect(takeRemoval('/')).toBeNull();
  });

  it('only the destination page may take it; another page leaves it pending', () => {
    stageRemoval('itm_unique_b', '/new');
    // 错题本不能抢走本该给录入页的撤销。
    expect(takeRemoval('/')).toBeNull();
    expect(takeRemoval('/new')?.itemId).toBe('itm_unique_b');
    expect(takeRemoval('/new')).toBeNull();
  });

  it('a newer removal replaces the pending handoff (only one undo at a time)', () => {
    stageRemoval('itm_old', '/');
    const op = stageRemoval('itm_new', '/');
    expect(takeRemoval('/')).toEqual({ op, itemId: 'itm_new', returnTo: '/' });
  });
});

describe('restore with failure retry and synchronous dedup (#290)', () => {
  it('restores every id, then reloads; no retry toast when all succeed', async () => {
    const restored: string[] = [];
    const notices: { message: string; undo?: string[] }[] = [];
    let reloads = 0;
    await restoreRemoved(
      ['itm_1', 'itm_2'],
      async id => { restored.push(id); },
      (message, undo) => notices.push({ message, undo }),
      async () => { reloads += 1; },
    );
    expect(restored).toEqual(['itm_1', 'itm_2']);
    expect(notices).toEqual([]);
    expect(reloads).toBe(1);
  });

  it('offers a retry for exactly the ids that failed to restore', async () => {
    const notices: { message: string; undo?: string[] }[] = [];
    await restoreRemoved(
      ['itm_ok', 'itm_bad'],
      async id => { if (id === 'itm_bad') throw new Error('network'); },
      (message, undo) => notices.push({ message, undo }),
      async () => {},
    );
    expect(notices).toEqual([{ message: '1 道题没能恢复，可以再试一次。', undo: ['itm_bad'] }]);
  });

  it('ignores a second click while a restore is in flight, and allows retry after it settles', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const calls: string[] = [];
    const first = restoreRemoved(['itm_race'], async id => { calls.push(id); await gate; }, () => {}, async () => {});
    // A separate target must stay actionable even while the first call is pending.
    await restoreRemoved(['itm_race', 'itm_other'], async id => { calls.push(id); }, () => {}, async () => {});
    // 恢复还在进行时的重复点击被同步防重直接丢掉。
    await restoreRemoved(['itm_race'], async id => { calls.push(id); await gate; }, () => {}, async () => {});
    expect(calls).toEqual(['itm_race', 'itm_other']);
    release();
    await first;
    // 结束后才允许再次恢复（失败重试）。
    await restoreRemoved(['itm_race'], async id => { calls.push(id); }, () => {}, async () => {});
    expect(calls).toEqual(['itm_race', 'itm_other', 'itm_race']);
  });
});
