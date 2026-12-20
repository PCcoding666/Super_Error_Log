/**
 * #358: the multi-page tray's upload actions. 合为一卷上传 keeps today's one numbered multi-page
 * set (shared setId, per-page kinds, tray order); 分别上传 files each page independently on the
 * ordinary single channel (no shared set, no multi hints). A one-page tray keeps an explicit 上传
 * with the same multi hints as today. take() is atomic, so a double tap — or one action right after
 * the other — cannot upload the tray twice. Every page carries a distinct file and kind so order,
 * kind and setId mix-ups fail loudly instead of passing on identical values.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CaptureSession, trayDoneLabel, traySeparateShown, trayUploadCalls, type CaptureUploadHints, type StagedPage } from '../../client/src/lib/captureSession.js';
import { assertCaptureSet, holdsExtract, readCaptureSet } from '../../src/materials/captureHints.js';
import { MobileRequestError } from '../../src/mobile/service.js';

const file = (name: string): File => new File([name], name, { type: 'image/jpeg' });
const NAMES = ['TRAY358-A.jpg', 'TRAY358-B.jpg', 'TRAY358-C.jpg'] as const;

/** Three distinct pages with distinct kinds: 试卷, 答题卡, untagged. Hands the tray over once. */
function takenThree(session: CaptureSession): StagedPage[] {
  session.add(NAMES.map(name => file(name)));
  session.setKind(session.pages[0]!.id, 'paper');
  session.setKind(session.pages[1]!.id, 'answer_sheet');
  return session.take();
}

describe('tray action labels (#358)', () => {
  it('one page is an explicit 上传; two or more read 合为一卷上传', () => {
    expect(trayDoneLabel(1)).toBe('上传');
    expect(trayDoneLabel(2)).toBe('合为一卷上传');
    expect(trayDoneLabel(8)).toBe('合为一卷上传');
  });

  it('分别上传 is offered only with two or more staged pages', () => {
    expect(traySeparateShown(0)).toBe(false);
    expect(traySeparateShown(1)).toBe(false);
    expect(traySeparateShown(2)).toBe(true);
    expect(traySeparateShown(8)).toBe(true);
  });
});

describe('combined dispatch (#358): one shared set, tray order, per-page kinds', () => {
  it('plans one upload call whose files, numbered multi hints and kinds follow the tray', () => {
    const pages = takenThree(new CaptureSession());
    const setId = 'set-358-combined';
    const calls = trayUploadCalls(pages, 'combined', setId);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.files.map(item => item.name)).toEqual([...NAMES]);
    // Identity per position: a planner that reuses one file for every page cannot pass.
    expect(call.files[0]).toBe(pages[0]!.file);
    expect(call.files[1]).toBe(pages[1]!.file);
    expect(call.files[2]).toBe(pages[2]!.file);
    expect(call.detail.setId).toBe(setId);
    const hints = call.detail.hints as CaptureUploadHints[];
    expect(Array.isArray(hints)).toBe(true);
    expect(hints).toEqual([
      { captureMode: 'multi', pageIndex: 1, pageCount: 3, pageKind: 'paper' },
      { captureMode: 'multi', pageIndex: 2, pageCount: 3, pageKind: 'answer_sheet' },
      { captureMode: 'multi', pageIndex: 3, pageCount: 3 },
    ]);
    // The server accepts exactly this set, in this order, as one submission.
    const accepted: CaptureUploadHints[] = [];
    for (const hint of hints) { assertCaptureSet(accepted, hint); accepted.push(hint); }
    expect(holdsExtract(hints[0]!)).toBe(true);
  });

  it('deleting the middle page renumbers the remaining set and keeps each page its own kind', () => {
    const session = new CaptureSession();
    session.add(NAMES.map(name => file(name)));
    session.setKind(session.pages[0]!.id, 'paper');
    session.setKind(session.pages[2]!.id, 'answer_sheet');
    session.remove(session.pages[1]!.id);
    const calls = trayUploadCalls(session.take(), 'combined', 'set-358-after-delete');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.files.map(item => item.name)).toEqual([NAMES[0], NAMES[2]]);
    expect(calls[0]!.detail.setId).toBe('set-358-after-delete');
    expect(calls[0]!.detail.hints).toEqual([
      { captureMode: 'multi', pageIndex: 1, pageCount: 2, pageKind: 'paper' },
      { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' },
    ]);
  });

  it('a one-page tray keeps today\'s multi hints behind the explicit 上传 label', () => {
    const session = new CaptureSession();
    session.add([file('TRAY358-ONE.jpg')]);
    session.setKind(session.pages[0]!.id, 'paper');
    const calls = trayUploadCalls(session.take(), 'combined', 'set-358-one');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.files.map(item => item.name)).toEqual(['TRAY358-ONE.jpg']);
    expect(calls[0]!.detail.setId).toBe('set-358-one');
    const hints = calls[0]!.detail.hints as CaptureUploadHints[];
    expect(hints).toEqual([{ captureMode: 'multi', pageIndex: 1, pageCount: 1, pageKind: 'paper' }]);
    expect(readCaptureSet({ ...hints[0]! })).toEqual({ captureMode: 'multi', pageIndex: 1, pageCount: 1, pageKind: 'paper' });
    // A one-page set does not hold the extract: same immediate behaviour as today.
    expect(holdsExtract(hints[0]!)).toBe(false);
  });
});

describe('separate dispatch (#358): each page filed independently as a single', () => {
  it('plans one upload per page in tray order, with no shared set and no multi hints', () => {
    const pages = takenThree(new CaptureSession());
    const calls = trayUploadCalls(pages, 'separate', 'set-358-must-not-be-shared');
    expect(calls).toHaveLength(3);
    calls.forEach((call, index) => {
      expect(call.files).toHaveLength(1);
      expect(call.files[0]).toBe(pages[index]!.file);
      expect(call.files[0]!.name).toBe(NAMES[index]);
      expect(call.detail.setId).toBeNull();
      expect(call.detail.hints).toEqual({ captureMode: 'single' });
    });
  });

  it('single-channel hints are exactly what the server accepts; kind and numbering are not supported on single', () => {
    const calls = trayUploadCalls(takenThree(new CaptureSession()), 'separate', 'unused');
    const accepted: CaptureUploadHints[] = [];
    for (const call of calls) {
      const hint = call.detail.hints as CaptureUploadHints;
      expect(readCaptureSet({ ...hint })).toEqual({ captureMode: 'single' });
      assertCaptureSet(accepted, hint);
      accepted.push(hint);
    }
    // Why a tagged page still uploads without its kind: readCaptureSet rejects these on single.
    expect(() => readCaptureSet({ captureMode: 'single', pageKind: 'paper' })).toThrow(MobileRequestError);
    expect(() => readCaptureSet({ captureMode: 'single', pageKind: 'answer_sheet' })).toThrow(MobileRequestError);
    expect(() => readCaptureSet({ captureMode: 'single', pageIndex: 1, pageCount: 3 })).toThrow(MobileRequestError);
  });

  it('keeps tray order after a deletion and never leaks a page kind into a single hint', () => {
    const session = new CaptureSession();
    session.add(NAMES.map(name => file(name)));
    session.setKind(session.pages[0]!.id, 'paper');
    session.setKind(session.pages[1]!.id, 'answer_sheet');
    session.remove(session.pages[0]!.id);
    const calls = trayUploadCalls(session.take(), 'separate', 'unused');
    expect(calls.map(call => call.files[0]!.name)).toEqual([NAMES[1], NAMES[2]]);
    for (const call of calls) {
      expect(call.detail.hints).toEqual({ captureMode: 'single' });
      expect(call.detail.setId).toBeNull();
    }
  });
});

describe('atomic take and double tap (#358)', () => {
  it('take() hands the tray over once; a second take plans nothing for either action', () => {
    const session = new CaptureSession();
    session.add([file('TRAY358-TAP-1.jpg'), file('TRAY358-TAP-2.jpg')]);
    const first = session.take();
    expect(first.map(page => page.name)).toEqual(['TRAY358-TAP-1.jpg', 'TRAY358-TAP-2.jpg']);
    const second = session.take();
    expect(second).toEqual([]);
    expect(trayUploadCalls(second, 'combined', 'set-358-double')).toEqual([]);
    expect(trayUploadCalls(second, 'separate', 'set-358-double')).toEqual([]);
    expect(session.pages).toEqual([]);
  });

  it('an empty tray plans no call at all, so a phantom set can never reach the uploader', () => {
    expect(trayUploadCalls([], 'combined', 'set-358-empty')).toEqual([]);
    expect(trayUploadCalls([], 'separate', 'set-358-empty')).toEqual([]);
  });
});

describe('remembered mode and dock wiring (#358)', () => {
  const MODE_KEY = 'sel-capture-mode';
  let store: Map<string, string>;
  let writes: { key: string; value: string }[];
  beforeEach(() => {
    store = new Map();
    writes = [];
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string): string | null => store.get(key) ?? null,
        setItem: (key: string, value: string): void => { writes.push({ key, value: String(value) }); store.set(key, String(value)); },
        removeItem: (key: string): void => { store.delete(key); },
        clear: (): void => { store.clear(); },
        key: (index: number): string | null => [...store.keys()][index] ?? null,
        get length(): number { return store.size; },
      },
    });
  });
  afterEach(() => { Reflect.deleteProperty(globalThis, 'localStorage'); });

  it('neither action writes the remembered mode: a multi tray stays multi after dispatch', () => {
    store.set(MODE_KEY, 'multi');
    const session = new CaptureSession();
    expect(session.mode).toBe('multi');
    const pages = takenThree(session);
    trayUploadCalls(pages, 'combined', 'set-358-mode');
    trayUploadCalls(pages, 'separate', 'set-358-mode');
    expect(writes).toEqual([]);
    expect(store.get(MODE_KEY)).toBe('multi');
    expect(session.mode).toBe('multi');
    expect(new CaptureSession().mode).toBe('multi');
  });
});
