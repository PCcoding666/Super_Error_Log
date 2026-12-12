/**
 * Issue #126 round 2: the intake page locks while the main button is submitting (point 1),
 * and the terminal copy is read from the latest photo list through a ref, never a press-time
 * snapshot (point 2). These tests exercise the same pure helpers the page wires its handlers to.
 */
import { describe, expect, it } from 'vitest';
import {
  createSubmitGate, finishIntake, intakeFinishPlan, lockedWhileFinishing, photoIsTerminal, terminalLookup,
  type IntakeSelectResult,
} from '../../client/src/lib/intakeFinish.js';

interface Pending<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function pending<T>(): Pending<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

async function settleMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe('lockedWhileFinishing (point 1)', () => {
  it('wrapped handlers refuse calls while finishing and work again once it ends', () => {
    let finishing = false;
    const calls: string[] = [];
    const guard = <A extends unknown[]>(handler: (...args: A) => void) => lockedWhileFinishing(() => finishing, handler);
    const setPick = guard((id: string, selected: boolean) => { calls.push(`pick:${id}:${selected}`); });
    const include = guard((id: string) => { calls.push(`include:${id}`); });
    const remove = guard((id: string) => { calls.push(`delete:${id}`); });

    setPick('a', true);
    expect(calls).toEqual(['pick:a:true']);

    finishing = true;
    setPick('b', true);   // a pick added mid-run would be lost on navigation
    setPick('a', false);  // a pick removed mid-run would still be submitted
    include('a');         // a parallel select would race the run
    remove('a');          // a parallel delete would race the run
    expect(calls).toEqual(['pick:a:true']);

    finishing = false;    // a failed finish unlocks the page again
    setPick('b', true);
    expect(calls).toEqual(['pick:a:true', 'pick:b:true']);
  });

  it('a pick change during the run cannot drift the plan snapshot that gets submitted', async () => {
    let finishing = false;
    let picks: Record<string, Set<string>> = { p1: new Set(['a']) };
    const events: string[] = [];
    const guard = <A extends unknown[]>(handler: (...args: A) => void) => lockedWhileFinishing(() => finishing, handler);
    const setPick = guard((photoId: string, id: string, selected: boolean) => {
      const set = new Set(picks[photoId] ?? []);
      if (selected) set.add(id); else set.delete(id);
      picks = { ...picks, [photoId]: set };
      events.push(`pick:${photoId}:${id}:${selected}`);
    });
    const include = guard((photoId: string) => { events.push(`include:${photoId}`); });
    const beginDelete = guard((photoId: string, id: string) => { events.push(`delete:${photoId}:${id}`); });

    const plan = intakeFinishPlan(picks, [{ id: 'p1', candidates: [{ id: 'a' }, { id: 'b' }] }]);
    expect(plan).toEqual([{ photoId: 'p1', ids: ['a'] }]);

    finishing = true;
    const gate = pending<IntakeSelectResult>();
    const submitted: { photoId: string; ids: string[] }[] = [];
    const outcome = finishIntake({
      plan,
      selectLimit: 120,
      select: (photoId, ids) => { submitted.push({ photoId, ids: [...ids] }); return gate.promise; },
      clearPicks: (photoId, ids) => {
        const gone = new Set(ids);
        picks = { ...picks, [photoId]: new Set([...(picks[photoId] ?? [])].filter(id => !gone.has(id))) };
      },
      notify: message => { events.push(`notify:${message}`); },
      finishBatch: () => { events.push('finish'); },
      goHome: () => { events.push('home'); },
    });
    await settleMicrotasks();

    // The student keeps tapping while the select is in flight: none of it may change picks or start work.
    setPick('p1', 'b', true);
    setPick('p1', 'a', false);
    include('p1');
    beginDelete('p1', 'a');
    expect(picks).toEqual({ p1: new Set(['a']) });
    expect(events).toEqual([]);

    gate.resolve({ skipped: 0 });
    expect(await outcome).toEqual({ finished: true });
    expect(submitted).toEqual([{ photoId: 'p1', ids: ['a'] }]);
    expect(events).toEqual(['finish', 'home']);

    // The run is over: the page unlocks and a later pick is kept again.
    finishing = false;
    setPick('p1', 'b', true);
    expect(picks.p1?.has('b')).toBe(true);
  });

  it('a failed finish leaves the page unlocked for the next attempt', async () => {
    let finishing = true;
    const calls: string[] = [];
    const setPick = lockedWhileFinishing(() => finishing, (id: string) => { calls.push(id); });
    const outcome = await finishIntake({
      plan: [{ photoId: 'p1', ids: ['a'] }],
      selectLimit: 120,
      select: async () => { throw new Error('这张照片暂时加不进去，请稍后再试。'); },
      clearPicks: () => { calls.push('clear'); },
      notify: () => {},
      finishBatch: () => { calls.push('finish'); },
      goHome: () => { calls.push('home'); },
    });
    expect(outcome).toEqual({ finished: false });
    expect(calls).toEqual([]);
    finishing = false; // what the page's finally block does after a failed run
    setPick('b');
    expect(calls).toEqual(['b']);
  });
});

describe('terminal lookup from the latest data (point 2)', () => {
  it('done or failed photos are terminal; verifying photos and missing photos are not', () => {
    expect(photoIsTerminal([{ id: 'p1', progress: { stage: 'done' } }], 'p1')).toBe(true);
    expect(photoIsTerminal([{ id: 'p1', state: 'failed' }], 'p1')).toBe(true);
    expect(photoIsTerminal([{ id: 'p1', state: 'finding', progress: { stage: 'enriching' } }], 'p1')).toBe(false);
    expect(photoIsTerminal([{ id: 'p1', state: 'located', progress: { stage: 'located' } }], 'p1')).toBe(false);
    // Unknown state: a photo the latest list no longer shows must keep the non-terminal copy, not claim failure.
    expect(photoIsTerminal([{ id: 'other' }], 'p1')).toBe(false);
    expect(photoIsTerminal([], 'p1')).toBe(false);
    expect(photoIsTerminal(undefined, 'p1')).toBe(false);
  });

  it('terminalLookup resolves the getter on every call, not once at press time', () => {
    let photos: { id: string; progress?: { stage?: string } }[] = [{ id: 'p1' }];
    const isTerminal = terminalLookup(() => photos);
    expect(isTerminal('p1')).toBe(false);
    photos = [{ id: 'p1', progress: { stage: 'done' } }];
    expect(isTerminal('p1')).toBe(true);
  });

  it('a photo that finishes verifying during the run gets the recovery copy', async () => {
    const dataRef: { current: { photos: { id: string; state?: string; progress?: { stage?: string } }[] } | null } = {
      current: { photos: [{ id: 'p1', state: 'finding', progress: { stage: 'enriching' } }] },
    };
    const gate = pending<IntakeSelectResult>();
    const home: (string | null)[] = [];
    const outcome = finishIntake({
      plan: [{ photoId: 'p1', ids: ['a'] }],
      selectLimit: 120,
      select: () => gate.promise,
      isTerminal: terminalLookup(() => dataRef.current?.photos),
      clearPicks: () => {},
      notify: () => {},
      finishBatch: () => {},
      goHome: notice => { home.push(notice); },
    });
    await settleMicrotasks();
    // A reload lands while the select is in flight: verification just ended.
    dataRef.current = { photos: [{ id: 'p1', state: 'done', progress: { stage: 'done' } }] };
    gate.resolve({ pending: 1, skipped: 0 });
    expect(await outcome).toEqual({ finished: true });
    expect(home).toEqual(['已保存选择；未通过校验的题暂未收录，请重试或补拍清楚的照片。']);
  });

  it('a photo that left the latest list during the run keeps the non-terminal copy', async () => {
    const dataRef: { current: { photos: { id: string; state?: string; progress?: { stage?: string } }[] } | null } = {
      current: { photos: [{ id: 'p1', state: 'finding', progress: { stage: 'enriching' } }] },
    };
    const gate = pending<IntakeSelectResult>();
    const home: (string | null)[] = [];
    const outcome = finishIntake({
      plan: [{ photoId: 'p1', ids: ['a'] }],
      selectLimit: 120,
      select: () => gate.promise,
      isTerminal: terminalLookup(() => dataRef.current?.photos),
      clearPicks: () => {},
      notify: () => {},
      finishBatch: () => {},
      goHome: notice => { home.push(notice); },
    });
    await settleMicrotasks();
    // The day filter (or a server change) dropped the photo from the latest list: unknown, not failed.
    dataRef.current = { photos: [] };
    gate.resolve({ pending: 1, skipped: 0 });
    expect(await outcome).toEqual({ finished: true });
    expect(home).toEqual(['已保存 1 道选择，校验通过后会加入错题本。']);
  });
});

/**
 * Issue #293: the in-card 加入 and the bottom 完成 share one synchronous gate, so a second press
 * while either is in flight cannot fire a duplicate request. The gate must release on failure too.
 */
describe('shared submit gate (#293)', () => {
  it('a second press in the same tick is a no-op, not a duplicate request', async () => {
    const gate = createSubmitGate();
    const started: string[] = [];
    const hold = pending<string>();
    const first = gate.run(async () => { started.push('local:photo-a'); return hold.promise; });
    const second = gate.run(async () => { started.push('finish:all'); return 'finished'; });
    await settleMicrotasks();
    expect(started).toEqual(['local:photo-a']);
    expect(await second).toBeUndefined();
    hold.resolve('saved-a');
    expect(await first).toBe('saved-a');
  });

  it('the bottom finish cannot start while a local submit is in flight, and runs once it ends', async () => {
    const gate = createSubmitGate();
    const started: string[] = [];
    const hold = pending<string>();
    const local = gate.run(async () => { started.push('local:photo-b'); return hold.promise; });
    await settleMicrotasks();
    expect(await gate.run(async () => { started.push('finish:all'); return 'finished'; })).toBeUndefined();
    expect(started).toEqual(['local:photo-b']);
    hold.resolve('saved-b');
    expect(await local).toBe('saved-b');
    expect(await gate.run(async () => { started.push('finish:all'); return 'finished'; })).toBe('finished');
    expect(started).toEqual(['local:photo-b', 'finish:all']);
  });

  it('a local submit cannot start while the bottom finish is in flight', async () => {
    const gate = createSubmitGate();
    const started: string[] = [];
    const hold = pending<string>();
    const finish = gate.run(async () => { started.push('finish:all'); return hold.promise; });
    await settleMicrotasks();
    expect(await gate.run(async () => { started.push('local:photo-c'); return 'saved-c'; })).toBeUndefined();
    expect(started).toEqual(['finish:all']);
    hold.resolve('home');
    expect(await finish).toBe('home');
    expect(await gate.run(async () => { started.push('local:photo-c'); return 'saved-c'; })).toBe('saved-c');
  });

  it('a failed submit releases the gate for the next attempt', async () => {
    const gate = createSubmitGate();
    const started: string[] = [];
    await expect(gate.run(async () => { started.push('local:photo-d'); throw new Error('这张照片暂时加不进去，请稍后再试。'); })).rejects.toThrow('这张照片暂时加不进去，请稍后再试。');
    expect(await gate.run(async () => { started.push('finish:all'); return 'finished'; })).toBe('finished');
    expect(started).toEqual(['local:photo-d', 'finish:all']);
  });
});
