import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureModeControlLocked,
  captureSheet,
  pickedFileDestination,
  persistedModeAfterPick,
  showCaptureModeControl,
  type CaptureRouteKind,
} from '../../client/src/lib/captureEntry.js';
import { commitPickedFiles } from '../../client/src/lib/captureCommit.js';
import { CaptureSession } from '../../client/src/lib/captureSession.js';

const MODE_KEY = 'sel-capture-mode';
const noNav = (_path: string): void => {};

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

afterEach(() => {
  captureSheet.hide();
  Reflect.deleteProperty(globalThis, 'localStorage');
});

const file = (name: string): File => new File([name], name, { type: 'image/jpeg' });
const names = (batches: File[][]): string[][] => batches.map(batch => batch.map(item => item.name));

describe('remembered capture mode regression (#111): materials route', () => {
  it('R1: materials with a remembered multi stages the arriving file in the tray and keeps multi', async () => {
    store.set(MODE_KEY, 'multi');
    const session = new CaptureSession();
    expect(session.mode).toBe('multi');
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    await commitPickedFiles([file('REG111-MAT-MULTI-TRAY.jpg')], undefined, path => navigated.push(path), {
      session,
      knownRoute: () => 'materials',
      addUpload: files => uploaded.push(files),
    });
    expect(session.pages.map(page => page.name)).toEqual(['REG111-MAT-MULTI-TRAY.jpg']);
    expect(names(uploaded)).toEqual([]);
    expect(navigated).toEqual([]);
    expect(store.get(MODE_KEY)).toBe('multi');
    expect(session.mode).toBe('multi');
  });

  it('R1: materials with a remembered single uploads the file and navigates to /new', async () => {
    store.set(MODE_KEY, 'single');
    const session = new CaptureSession();
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    await commitPickedFiles([file('REG111-MAT-SINGLE-NAV.jpg')], undefined, path => navigated.push(path), {
      session,
      knownRoute: () => 'materials',
      addUpload: files => uploaded.push(files),
    });
    expect(session.pages).toEqual([]);
    expect(names(uploaded)).toEqual([['REG111-MAT-SINGLE-NAV.jpg']]);
    expect(navigated).toEqual(['/new']);
    expect(store.get(MODE_KEY)).toBe('single');
  });

  it('R1: first use with nothing stored behaves as single', async () => {
    const session = new CaptureSession();
    expect(session.mode).toBe('single');
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    await commitPickedFiles([file('REG111-FIRST-NO-STORE.jpg')], undefined, path => navigated.push(path), {
      session,
      knownRoute: () => 'materials',
      addUpload: files => uploaded.push(files),
    });
    expect(names(uploaded)).toEqual([['REG111-FIRST-NO-STORE.jpg']]);
    expect(navigated).toEqual(['/new']);
    expect(session.pages).toEqual([]);
    expect(session.mode).toBe('single');
  });

  it('R1: first use with an unreadable stored value behaves as single', async () => {
    store.set(MODE_KEY, 'REG111-NOT-A-CAPTURE-MODE');
    const session = new CaptureSession();
    expect(session.mode).toBe('single');
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    await commitPickedFiles([file('REG111-FIRST-GARBAGE.jpg')], undefined, path => navigated.push(path), {
      session,
      knownRoute: () => 'materials',
      addUpload: files => uploaded.push(files),
    });
    expect(names(uploaded)).toEqual([['REG111-FIRST-GARBAGE.jpg']]);
    expect(navigated).toEqual(['/new']);
    expect(session.mode).toBe('single');
    // The unreadable value never turns into multi: a fresh session also lands on single.
    expect(store.get(MODE_KEY)).not.toBe('multi');
    expect(new CaptureSession().mode).toBe('single');
  });
});

describe('remembered capture mode regression (#111): explicit sheet choice', () => {
  it('R2: an explicit single choice overrides a remembered multi for that file and is persisted on arrival', async () => {
    store.set(MODE_KEY, 'multi');
    const session = new CaptureSession();
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    await commitPickedFiles([file('REG111-EXPLICIT-SINGLE-WINS.jpg')], 'single', path => navigated.push(path), {
      session,
      knownRoute: () => 'materials',
      addUpload: files => uploaded.push(files),
    });
    expect(names(uploaded)).toEqual([['REG111-EXPLICIT-SINGLE-WINS.jpg']]);
    expect(navigated).toEqual(['/new']);
    expect(session.pages).toEqual([]);
    expect(session.mode).toBe('single');
    expect(store.get(MODE_KEY)).toBe('single');
  });

  it('R2: an explicit multi choice overrides a remembered single for that file and is persisted on arrival', async () => {
    store.set(MODE_KEY, 'single');
    const session = new CaptureSession();
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    await commitPickedFiles([file('REG111-EXPLICIT-MULTI-WINS.jpg')], 'multi', path => navigated.push(path), {
      session,
      knownRoute: () => 'materials',
      addUpload: files => uploaded.push(files),
    });
    expect(session.pages.map(page => page.name)).toEqual(['REG111-EXPLICIT-MULTI-WINS.jpg']);
    expect(names(uploaded)).toEqual([]);
    expect(navigated).toEqual([]);
    expect(session.mode).toBe('multi');
    expect(store.get(MODE_KEY)).toBe('multi');
  });

  it('R2: opening and closing the mode sheet without a file leaves the stored mode untouched', () => {
    store.set(MODE_KEY, 'multi');
    const session = new CaptureSession();
    const writesBefore = writes.length;
    captureSheet.show();
    expect(captureSheet.open).toBe(true);
    captureSheet.hide();
    expect(captureSheet.open).toBe(false);
    expect(writes.length).toBe(writesBefore);
    expect(store.get(MODE_KEY)).toBe('multi');
    expect(session.mode).toBe('multi');
    expect(new CaptureSession().mode).toBe('multi');
  });
});

describe('remembered capture mode regression (#111): legacy route', () => {
  it('R3: a legacy arrival uploads as single and a remembered multi survives', async () => {
    store.set(MODE_KEY, 'multi');
    const session = new CaptureSession();
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    await commitPickedFiles([file('REG111-LEGACY-REMEMBERED-MULTI.jpg')], undefined, path => navigated.push(path), {
      session,
      knownRoute: () => 'legacy',
      addUpload: files => uploaded.push(files),
    });
    expect(session.pages).toEqual([]);
    expect(names(uploaded)).toEqual([['REG111-LEGACY-REMEMBERED-MULTI.jpg']]);
    expect(navigated).toEqual(['/new']);
    expect(session.mode).toBe('multi');
    expect(store.get(MODE_KEY)).toBe('multi');
  });

  it('R3: legacy ignores an explicit multi and never overwrites the stored mode', async () => {
    store.set(MODE_KEY, 'multi');
    const session = new CaptureSession();
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    await commitPickedFiles([file('REG111-LEGACY-EXPLICIT-MULTI.jpg')], 'multi', path => navigated.push(path), {
      session,
      knownRoute: () => 'legacy',
      addUpload: files => uploaded.push(files),
    });
    expect(session.pages).toEqual([]);
    expect(names(uploaded)).toEqual([['REG111-LEGACY-EXPLICIT-MULTI.jpg']]);
    expect(navigated).toEqual(['/new']);
    expect(store.get(MODE_KEY)).toBe('multi');
  });
});

describe('remembered capture mode regression (#111): pending route at arrival', () => {
  it('R4: a pending route that resolves to materials within the wait applies the remembered multi', async () => {
    store.set(MODE_KEY, 'multi');
    const session = new CaptureSession();
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    await commitPickedFiles([file('REG111-PENDING-WITHIN-WAIT.jpg')], undefined, path => navigated.push(path), {
      session,
      knownRoute: () => null,
      fetchRoute: async () => 'materials',
      addUpload: files => uploaded.push(files),
    });
    expect(session.pages.map(page => page.name)).toEqual(['REG111-PENDING-WITHIN-WAIT.jpg']);
    expect(names(uploaded)).toEqual([]);
    expect(navigated).toEqual([]);
    expect(store.get(MODE_KEY)).toBe('multi');
  });

  it('R4: a route that answers materials after the wait is ignored: upload single and keep the stored mode', async () => {
    store.set(MODE_KEY, 'multi');
    const session = new CaptureSession();
    let answerLate!: (kind: CaptureRouteKind) => void;
    const lateRoute = new Promise<CaptureRouteKind>(resolve => { answerLate = resolve; });
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    vi.useFakeTimers();
    try {
      const commit = commitPickedFiles([file('REG111-PENDING-LATE-ROUTE.jpg')], undefined, path => navigated.push(path), {
        session,
        knownRoute: () => null,
        fetchRoute: () => lateRoute,
        waitMs: 100,
        addUpload: files => uploaded.push(files),
      });
      await vi.advanceTimersByTimeAsync(100);
      answerLate('materials');
      await vi.advanceTimersByTimeAsync(0);
      await commit;
      expect(names(uploaded)).toEqual([['REG111-PENDING-LATE-ROUTE.jpg']]);
      expect(navigated).toEqual(['/new']);
      expect(session.pages).toEqual([]);
      expect(session.mode).toBe('multi');
      expect(store.get(MODE_KEY)).toBe('multi');
    } finally {
      vi.useRealTimers();
    }
  });

  it('R4: a rejected route probe uploads as single and keeps the stored mode', async () => {
    store.set(MODE_KEY, 'multi');
    const session = new CaptureSession();
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    await commitPickedFiles([file('REG111-PENDING-REJECTED.jpg')], undefined, path => navigated.push(path), {
      session,
      knownRoute: () => null,
      fetchRoute: () => Promise.reject(new Error('offline')),
      addUpload: files => uploaded.push(files),
    });
    expect(names(uploaded)).toEqual([['REG111-PENDING-REJECTED.jpg']]);
    expect(navigated).toEqual(['/new']);
    expect(session.pages).toEqual([]);
    expect(session.mode).toBe('multi');
    expect(store.get(MODE_KEY)).toBe('multi');
  });

  it('R4: a route that never resolves uploads as single after the wait and keeps the stored mode', async () => {
    store.set(MODE_KEY, 'multi');
    const session = new CaptureSession();
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    vi.useFakeTimers();
    try {
      const commit = commitPickedFiles([file('REG111-PENDING-NEVER.jpg')], undefined, path => navigated.push(path), {
        session,
        knownRoute: () => null,
        fetchRoute: () => new Promise<CaptureRouteKind>(() => {}),
        waitMs: 50,
        addUpload: files => uploaded.push(files),
      });
      await vi.advanceTimersByTimeAsync(50);
      await commit;
      expect(names(uploaded)).toEqual([['REG111-PENDING-NEVER.jpg']]);
      expect(navigated).toEqual(['/new']);
      expect(session.pages).toEqual([]);
      expect(store.get(MODE_KEY)).toBe('multi');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('remembered capture mode regression (#111): open tray', () => {
  it('R5: an open tray appends every new file to the same set regardless of mode, without upload or submit', async () => {
    store.set(MODE_KEY, 'multi');
    const session = new CaptureSession();
    session.add([file('REG111-TRAY-OPEN-FIRST.jpg')]);
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    // An explicit single choice still lands in the already-open set.
    await commitPickedFiles([file('REG111-TRAY-OPEN-NEW-1.jpg')], 'single', path => navigated.push(path), {
      session,
      knownRoute: () => 'materials',
      addUpload: files => uploaded.push(files),
    });
    // The remembered multi also appends to the same set.
    await commitPickedFiles([file('REG111-TRAY-OPEN-NEW-2.jpg')], undefined, path => navigated.push(path), {
      session,
      knownRoute: () => 'materials',
      addUpload: files => uploaded.push(files),
    });
    expect(session.pages.map(page => page.name)).toEqual([
      'REG111-TRAY-OPEN-FIRST.jpg',
      'REG111-TRAY-OPEN-NEW-1.jpg',
      'REG111-TRAY-OPEN-NEW-2.jpg',
    ]);
    expect(names(uploaded)).toEqual([]);
    expect(navigated).toEqual([]);
    expect(captureModeControlLocked(session.pages.length)).toBe(true);
    expect(captureModeControlLocked(0)).toBe(false);
  });
});

describe('remembered capture mode regression (#111): mode control', () => {
  it('R6: the mode control is offered only on the materials route', () => {
    expect(showCaptureModeControl('materials')).toBe(true);
    expect(showCaptureModeControl('legacy')).toBe(false);
    expect(showCaptureModeControl(null)).toBe(false);
  });

  it('R6: destination and persistence helpers keep legacy and pending routes out of the mode', () => {
    expect(pickedFileDestination('legacy', 'multi', 0)).toBe('upload');
    expect(pickedFileDestination(null, 'multi', 0)).toBe('upload');
    expect(persistedModeAfterPick('legacy', 'upload')).toBeNull();
    expect(persistedModeAfterPick(null, 'upload')).toBeNull();
  });
});

describe('remembered capture mode regression (#111): camera and album parity', () => {
  it('R7: camera and album entries follow the same destination policy', async () => {
    store.set(MODE_KEY, 'multi');
    const cameraMulti = new CaptureSession();
    const albumMulti = new CaptureSession();
    const cameraMultiUpload: File[][] = [];
    const albumMultiUpload: File[][] = [];
    await commitPickedFiles([file('REG111-CAMERA-MULTI.jpg')], undefined, noNav, {
      session: cameraMulti,
      knownRoute: () => 'materials',
      addUpload: files => cameraMultiUpload.push(files),
    });
    await commitPickedFiles([file('REG111-ALBUM-MULTI-1.jpg'), file('REG111-ALBUM-MULTI-2.jpg')], undefined, noNav, {
      session: albumMulti,
      knownRoute: () => 'materials',
      addUpload: files => albumMultiUpload.push(files),
    });
    expect(cameraMulti.pages.map(page => page.name)).toEqual(['REG111-CAMERA-MULTI.jpg']);
    expect(albumMulti.pages.map(page => page.name)).toEqual(['REG111-ALBUM-MULTI-1.jpg', 'REG111-ALBUM-MULTI-2.jpg']);
    expect(names(cameraMultiUpload)).toEqual([]);
    expect(names(albumMultiUpload)).toEqual([]);

    store.set(MODE_KEY, 'single');
    const cameraSingle = new CaptureSession();
    const albumSingle = new CaptureSession();
    const cameraSingleUpload: File[][] = [];
    const albumSingleUpload: File[][] = [];
    const cameraNav: string[] = [];
    const albumNav: string[] = [];
    await commitPickedFiles([file('REG111-CAMERA-SINGLE.jpg')], undefined, path => cameraNav.push(path), {
      session: cameraSingle,
      knownRoute: () => 'materials',
      addUpload: files => cameraSingleUpload.push(files),
    });
    await commitPickedFiles([file('REG111-ALBUM-SINGLE-1.jpg'), file('REG111-ALBUM-SINGLE-2.jpg')], undefined, path => albumNav.push(path), {
      session: albumSingle,
      knownRoute: () => 'materials',
      addUpload: files => albumSingleUpload.push(files),
    });
    expect(cameraSingle.pages).toEqual([]);
    expect(albumSingle.pages).toEqual([]);
    expect(names(cameraSingleUpload)).toEqual([['REG111-CAMERA-SINGLE.jpg']]);
    expect(names(albumSingleUpload)).toEqual([['REG111-ALBUM-SINGLE-1.jpg', 'REG111-ALBUM-SINGLE-2.jpg']]);
    expect(cameraNav).toEqual(['/new']);
    expect(albumNav).toEqual(['/new']);
  });
});