/**
 * Issue #357: staged tray pages must never be silently left behind by the bottom 完成. The button is
 * explicitly disabled with copy naming the exact staged count and the two ways out (upload or remove),
 * and the global finish is guarded by the LIVE tray state both before any side effect (even with an
 * empty plan) and again just before the final finish/navigation — so a page staged during a delayed
 * select keeps the student on intake while prior successes and their notices are preserved. A tray
 * handed to the uploader mid-select (take() clears the pages) is caught by the live uploadsAdded
 * guard against the press-time upload keys, even when the new upload already succeeded. Local
 * page/group submits stay enabled. Distinct per-item values throughout so a wrong count or a swallowed
 * guard cannot pass by coincidence.
 */
import { describe, expect, it, vi } from 'vitest';
import { CaptureSession } from '../../client/src/lib/captureSession.js';
import { Uploader } from '../../client/src/lib/uploader.js';
import {
  finishButtonAriaLabel, finishIntake, stagedPagesNotice, uploadsAddedNotice,
  type IntakeFinishBatch, type IntakeSelectResult,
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

function stagedFiles(count: number): File[] {
  return Array.from({ length: count }, (_, index) => new File([`staged-page-${index}`], `staged-page-${index}.jpg`, { type: 'image/jpeg' }));
}

interface FinishLog {
  events: string[];
  selections: { photoId: string; ids: string[] }[];
  cleared: { photoId: string; ids: string[] }[];
  notices: string[];
  home: (string | null)[];
  finishCount: number;
}

function createLog(): FinishLog {
  return { events: [], selections: [], cleared: [], notices: [], home: [], finishCount: 0 };
}

/** The page's wiring: the guard reads the live session, never a press-time snapshot. */
function runWithSession(
  log: FinishLog,
  session: CaptureSession,
  plan: readonly IntakeFinishBatch[],
  select: (photoId: string, ids: string[]) => Promise<IntakeSelectResult>,
  uploadsAdded?: () => boolean,
) {
  return finishIntake({
    plan,
    selectLimit: 120,
    select: async (photoId, ids) => {
      log.selections.push({ photoId, ids: [...ids] });
      log.events.push(`select:${photoId}`);
      return select(photoId, ids);
    },
    clearPicks: (photoId, ids) => {
      log.cleared.push({ photoId, ids: [...ids] });
      log.events.push(`clear:${photoId}:${ids.join('+')}`);
    },
    notify: message => { log.notices.push(message); log.events.push(`notify:${message}`); },
    finishBatch: () => { log.finishCount += 1; log.events.push('finishBatch'); },
    goHome: notice => { log.home.push(notice); log.events.push(`goHome:${notice ?? 'null'}`); },
    stagedPages: () => session.pages.length,
    uploadsAdded,
  });
}

/** A real uploader with a hand-cranked transport: legacy mode needs no fetch, each POST waits for the test. */
function uploadHarness() {
  const flights = new Map<string, (id: string) => void>();
  const uploader = new Uploader({
    prepare: async () => new Blob(['jpeg'], { type: 'image/jpeg' }),
    xhrUpload: (_url, body) => new Promise<string>(resolve => { flights.set(String(body.get('key')), resolve); }),
  });
  uploader.setMode({ kind: 'legacy' });
  return { uploader, flights };
}

async function enqueue(uploader: Uploader, flights: Map<string, (id: string) => void>, files: File[]): Promise<string[]> {
  uploader.add(files);
  const keys = uploader.entries.slice(-files.length).map(entry => entry.key);
  await vi.waitFor(() => expect(keys.every(key => flights.has(key))).toBe(true));
  return keys;
}

async function succeedUpload(uploader: Uploader, flights: Map<string, (id: string) => void>, key: string, id: string): Promise<void> {
  flights.get(key)!(id);
  await vi.waitFor(() => expect(uploader.entries.find(entry => entry.key === key)?.state).toBe('succeeded'));
}

/** The page's baseline: the upload keys that exist when the global finish starts. */
function uploadKeySet(uploader: Uploader): Set<string> {
  return new Set(uploader.entries.map(entry => entry.key));
}

function addedSince(uploader: Uploader, baseline: Set<string>): () => boolean {
  return () => uploader.entries.some(entry => !baseline.has(entry.key));
}

const neverSelect = async (): Promise<IntakeSelectResult> => {
  throw new Error('select must not run while tray pages are staged');
};

describe('staged finish copy (#357)', () => {
  it('notice names the exact staged count and both ways out, and nothing at zero', () => {
    expect(stagedPagesNotice(0)).toBeNull();
    expect(stagedPagesNotice(1)).toBe('还有 1 张照片未上传，请先上传或移除。');
    expect(stagedPagesNotice(3)).toBe('还有 3 张照片未上传，请先上传或移除。');
    expect(stagedPagesNotice(8)).toBe('还有 8 张照片未上传，请先上传或移除。');
    // The tray's own submit action is renamed on another branch: this copy must not name it.
    expect(stagedPagesNotice(3)).not.toContain('完成');
    expect(stagedPagesNotice(3)).not.toContain('放弃这组');
  });

  it('accessible name keeps the pick count and adds the block reason', () => {
    expect(finishButtonAriaLabel(0)).toBe('完成');
    expect(finishButtonAriaLabel(4)).toBe('加入全部已选 4 道并完成');
    expect(finishButtonAriaLabel(6, 0)).toBe('加入全部已选 6 道并完成');
    expect(finishButtonAriaLabel(0, 2)).toBe('完成：还有 2 张照片未上传，请先上传或移除。');
    expect(finishButtonAriaLabel(5, 3)).toBe('加入全部已选 5 道并完成：还有 3 张照片未上传，请先上传或移除。');
  });
});

describe('guard before any side effect (#357)', () => {
  it('empty plan with a staged tray neither finishes nor navigates', async () => {
    const session = new CaptureSession();
    session.add(stagedFiles(2));
    const log = createLog();
    const outcome = await runWithSession(log, session, [], neverSelect);
    expect(outcome).toEqual({ finished: false });
    expect(log.selections).toEqual([]);
    expect(log.cleared).toEqual([]);
    expect(log.finishCount).toBe(0);
    expect(log.home).toEqual([]);
    expect(log.notices).toEqual(['还有 2 张照片未上传，请先上传或移除。']);
    expect(log.events).toEqual(['notify:还有 2 张照片未上传，请先上传或移除。']);
  });

  it('nonempty plan with a staged tray submits nothing and clears nothing', async () => {
    const session = new CaptureSession();
    session.add(stagedFiles(3));
    const log = createLog();
    const plan: IntakeFinishBatch[] = [
      { photoId: 'photo-guard-a', ids: ['q-guard-1', 'q-guard-2'] },
      { photoId: 'photo-guard-b', ids: ['q-guard-3'] },
    ];
    const outcome = await runWithSession(log, session, plan, neverSelect);
    expect(outcome).toEqual({ finished: false });
    expect(log.selections).toEqual([]);
    expect(log.cleared).toEqual([]);
    expect(log.finishCount).toBe(0);
    expect(log.home).toEqual([]);
    expect(log.notices).toEqual(['还有 3 张照片未上传，请先上传或移除。']);
  });

  it('removing or discarding the tray restores the existing finish (live read, not a latch)', async () => {
    const session = new CaptureSession();
    session.add(stagedFiles(1));
    const blockedLog = createLog();
    expect(await runWithSession(blockedLog, session, [], neverSelect)).toEqual({ finished: false });
    expect(blockedLog.notices).toEqual(['还有 1 张照片未上传，请先上传或移除。']);

    session.remove(session.pages[0]!.id);
    const removedLog = createLog();
    expect(await runWithSession(removedLog, session, [], neverSelect)).toEqual({ finished: true });
    expect(removedLog.finishCount).toBe(1);
    expect(removedLog.home).toEqual([null]);

    session.add(stagedFiles(2));
    const againLog = createLog();
    expect(await runWithSession(againLog, session, [], neverSelect)).toEqual({ finished: false });
    expect(againLog.notices).toEqual(['还有 2 张照片未上传，请先上传或移除。']);

    session.discard();
    const discardedLog = createLog();
    expect(await runWithSession(discardedLog, session, [], neverSelect)).toEqual({ finished: true });
    expect(discardedLog.finishCount).toBe(1);
    expect(discardedLog.home).toEqual([null]);
  });

  it('uploading the tray (take) restores the finish with the real selects', async () => {
    const session = new CaptureSession();
    session.add(stagedFiles(3));
    const plan: IntakeFinishBatch[] = [{ photoId: 'photo-upload-x', ids: ['q-upload-9'] }];
    const blockedLog = createLog();
    expect(await runWithSession(blockedLog, session, plan, neverSelect)).toEqual({ finished: false });
    expect(blockedLog.selections).toEqual([]);

    expect(session.take()).toHaveLength(3);
    const log = createLog();
    const outcome = await runWithSession(log, session, plan, async () => ({ skipped: 0 }));
    expect(outcome).toEqual({ finished: true });
    expect(log.selections).toEqual([{ photoId: 'photo-upload-x', ids: ['q-upload-9'] }]);
    expect(log.cleared).toEqual([{ photoId: 'photo-upload-x', ids: ['q-upload-9'] }]);
    expect(log.finishCount).toBe(1);
    expect(log.home).toEqual([null]);
  });
});

describe('mid-request race with a delayed select (#357)', () => {
  it('a page staged while a select is in flight blocks finish but keeps successes and notices', async () => {
    const session = new CaptureSession();
    const log = createLog();
    const gates = new Map<string, Pending<IntakeSelectResult>>();
    const plan: IntakeFinishBatch[] = [
      { photoId: 'photo-race-a', ids: ['q-race-1', 'q-race-2'] },
      { photoId: 'photo-race-b', ids: ['q-race-3'] },
    ];
    const outcome = runWithSession(log, session, plan, photoId => {
      const gate = pending<IntakeSelectResult>();
      gates.set(photoId, gate);
      return gate.promise;
    });
    await settleMicrotasks();
    expect(log.selections.map(call => call.photoId)).toEqual(['photo-race-a']);

    // A new page arrives while the first select is still in flight.
    session.add(stagedFiles(1));
    gates.get('photo-race-a')!.resolve({ pending: 2, skipped: 0 });
    await settleMicrotasks();
    expect(log.selections.map(call => call.photoId)).toEqual(['photo-race-a', 'photo-race-b']);
    gates.get('photo-race-b')!.resolve({ skipped: 0 });

    expect(await outcome).toEqual({ finished: false });
    // Both selects succeeded and their picks were cleared: those successes are preserved, not rolled back.
    expect(log.selections).toEqual(plan.map(batch => ({ photoId: batch.photoId, ids: batch.ids })));
    expect(log.cleared).toEqual(plan.map(batch => ({ photoId: batch.photoId, ids: batch.ids })));
    expect(log.finishCount).toBe(0);
    expect(log.home).toEqual([]);
    // The pending notice survives alongside the block reason instead of being swallowed by navigation.
    expect(log.notices).toEqual(['已保存 2 道选择，校验通过后会加入错题本。 还有 1 张照片未上传，请先上传或移除。']);
  });

  it('a page staged then removed before the run ends finishes with the notice carried home', async () => {
    const session = new CaptureSession();
    const log = createLog();
    const gate = pending<IntakeSelectResult>();
    const plan: IntakeFinishBatch[] = [{ photoId: 'photo-race-c', ids: ['q-race-7'] }];
    const outcome = runWithSession(log, session, plan, () => gate.promise);
    await settleMicrotasks();
    session.add(stagedFiles(2));
    session.discard();
    gate.resolve({ pending: 1, skipped: 0 });
    expect(await outcome).toEqual({ finished: true });
    expect(log.cleared).toEqual([{ photoId: 'photo-race-c', ids: ['q-race-7'] }]);
    expect(log.finishCount).toBe(1);
    expect(log.home).toEqual(['已保存 1 道选择，校验通过后会加入错题本。']);
    expect(log.notices).toEqual([]);
  });

  it('late block without a select notice shows only the block reason', async () => {
    const session = new CaptureSession();
    const log = createLog();
    const gate = pending<IntakeSelectResult>();
    const plan: IntakeFinishBatch[] = [{ photoId: 'photo-race-d', ids: ['q-race-11'] }];
    const outcome = runWithSession(log, session, plan, () => gate.promise);
    await settleMicrotasks();
    session.add(stagedFiles(4));
    gate.resolve({ skipped: 0 });
    expect(await outcome).toEqual({ finished: false });
    expect(log.cleared).toEqual([{ photoId: 'photo-race-d', ids: ['q-race-11'] }]);
    expect(log.finishCount).toBe(0);
    expect(log.home).toEqual([]);
    expect(log.notices).toEqual(['还有 4 张照片未上传，请先上传或移除。']);
  });
});

describe('hand-off to the uploader mid-select (#357)', () => {
  it('a tray taken to the uploader while a select is in flight blocks finish but keeps successes and the pending notice', async () => {
    const session = new CaptureSession();
    const { uploader, flights } = uploadHarness();
    // An upload already in flight before the press is normal and must not block the finish.
    await enqueue(uploader, flights, [new File(['earlier'], 'earlier-upload.jpg', { type: 'image/jpeg' })]);
    const baseline = uploadKeySet(uploader);
    const log = createLog();
    const gates = new Map<string, Pending<IntakeSelectResult>>();
    const plan: IntakeFinishBatch[] = [
      { photoId: 'photo-ho-a', ids: ['q-ho-1', 'q-ho-2', 'q-ho-3'] },
      { photoId: 'photo-ho-b', ids: ['q-ho-4'] },
    ];
    const outcome = runWithSession(log, session, plan, photoId => {
      const gate = pending<IntakeSelectResult>();
      gates.set(photoId, gate);
      return gate.promise;
    }, addedSince(uploader, baseline));
    await settleMicrotasks();
    gates.get('photo-ho-a')!.resolve({ pending: 3, skipped: 0 });
    await settleMicrotasks();
    expect(log.selections.map(call => call.photoId)).toEqual(['photo-ho-a', 'photo-ho-b']);

    // The student fills the tray, then hands it to the uploader: take() clears the pages, so the
    // live staged count reads 0 while the second select is still in flight.
    session.add(stagedFiles(2));
    uploader.add(session.take().map(page => page.file));
    expect(session.pages).toHaveLength(0);
    expect(uploader.entries).toHaveLength(3);
    gates.get('photo-ho-b')!.resolve({ skipped: 0 });

    expect(await outcome).toEqual({ finished: false });
    // Both selects succeeded and their picks were cleared: those successes are preserved, not rolled back.
    expect(log.selections).toEqual(plan.map(batch => ({ photoId: batch.photoId, ids: batch.ids })));
    expect(log.cleared).toEqual(plan.map(batch => ({ photoId: batch.photoId, ids: batch.ids })));
    expect(log.finishCount).toBe(0);
    expect(log.home).toEqual([]);
    // The pending notice survives alongside the hand-off reason; the new photos are not counted as staged.
    expect(log.notices).toEqual([`已保存 3 道选择，校验通过后会加入错题本。 ${uploadsAddedNotice}`]);
    expect(log.notices[0]).not.toContain('未上传');
    // The pre-existing upload is untouched: the guard only flags keys added since the press.
    expect(uploader.entries.filter(entry => baseline.has(entry.key))).toHaveLength(1);
  });

  it('a hand-off whose upload already succeeded before the select resolves still blocks the finish', async () => {
    const session = new CaptureSession();
    const { uploader, flights } = uploadHarness();
    const baseline = uploadKeySet(uploader);
    const log = createLog();
    const gate = pending<IntakeSelectResult>();
    const plan: IntakeFinishBatch[] = [{ photoId: 'photo-ho-c', ids: ['q-ho-7'] }];
    const outcome = runWithSession(log, session, plan, () => gate.promise, addedSince(uploader, baseline));
    await settleMicrotasks();
    session.add(stagedFiles(1));
    const keys = await enqueue(uploader, flights, session.take().map(page => page.file));
    await succeedUpload(uploader, flights, keys[0]!, 'job-ho-77');
    gate.resolve({ skipped: 0 });

    expect(await outcome).toEqual({ finished: false });
    expect(log.cleared).toEqual([{ photoId: 'photo-ho-c', ids: ['q-ho-7'] }]);
    expect(log.finishCount).toBe(0);
    expect(log.home).toEqual([]);
    expect(log.notices).toEqual([uploadsAddedNotice]);
  });

  it('uploads already present when the run starts never block the finish', async () => {
    const session = new CaptureSession();
    const { uploader, flights } = uploadHarness();
    const doneKeys = await enqueue(uploader, flights, [new File(['done'], 'done-before.jpg', { type: 'image/jpeg' })]);
    await succeedUpload(uploader, flights, doneKeys[0]!, 'job-ho-done');
    await enqueue(uploader, flights, [new File(['busy'], 'busy-before.jpg', { type: 'image/jpeg' })]);
    const baseline = uploadKeySet(uploader);
    const log = createLog();
    const gate = pending<IntakeSelectResult>();
    const plan: IntakeFinishBatch[] = [{ photoId: 'photo-ho-d', ids: ['q-ho-9'] }];
    const outcome = runWithSession(log, session, plan, () => gate.promise, addedSince(uploader, baseline));
    await settleMicrotasks();
    gate.resolve({ pending: 1, skipped: 0 });

    expect(await outcome).toEqual({ finished: true });
    expect(log.cleared).toEqual([{ photoId: 'photo-ho-d', ids: ['q-ho-9'] }]);
    expect(log.finishCount).toBe(1);
    expect(log.home).toEqual(['已保存 1 道选择，校验通过后会加入错题本。']);
    expect(log.notices).toEqual([]);
  });

  it('staged pages discarded without a hand-off finish normally with the notice carried home', async () => {
    const session = new CaptureSession();
    const { uploader } = uploadHarness();
    const baseline = uploadKeySet(uploader);
    const log = createLog();
    const gate = pending<IntakeSelectResult>();
    const plan: IntakeFinishBatch[] = [{ photoId: 'photo-ho-e', ids: ['q-ho-12'] }];
    const outcome = runWithSession(log, session, plan, () => gate.promise, addedSince(uploader, baseline));
    await settleMicrotasks();
    session.add(stagedFiles(2));
    session.discard();
    gate.resolve({ pending: 2, skipped: 0 });

    expect(await outcome).toEqual({ finished: true });
    expect(log.finishCount).toBe(1);
    expect(log.home).toEqual(['已保存 2 道选择，校验通过后会加入错题本。']);
    expect(log.notices).toEqual([]);
    expect(uploader.entries).toHaveLength(0);
  });
});
