/**
 * #111 round 2: behavioural arrival-time tests on the real module-level `captureSession`.
 * Each test resets the module registry and re-imports the client modules against a fresh
 * localStorage, so the singleton itself reads the stored key — no injected session stand-in.
 * The route probe and the uploader are injected seams; everything else is the shipped code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CaptureRouteKind } from '../../client/src/lib/captureEntry.js';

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
  // A fresh module graph per test: the captureSession singleton is constructed against this store.
  vi.resetModules();
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'localStorage');
});

async function freshCapture() {
  const { captureSession } = await import('../../client/src/lib/captureSession.js');
  const { commitPickedFiles } = await import('../../client/src/lib/captureCommit.js');
  return { captureSession, commitPickedFiles };
}

const file = (name: string): File => new File([name], name, { type: 'image/jpeg' });
const names = (batches: File[][]): string[][] => batches.map(batch => batch.map(item => item.name));

describe('remembered capture mode at file arrival (#111, real captureSession)', () => {
  it('(a) no file arrives (a cancelled picker): the stored mode is untouched, nothing uploads or navigates', async () => {
    store.set(MODE_KEY, 'multi');
    const { captureSession, commitPickedFiles } = await freshCapture();
    expect(captureSession.mode).toBe('multi');
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    const deps = { knownRoute: () => 'materials' as const, addUpload: (files: File[]) => uploaded.push(files) };
    // The change event of a cancelled picker carries no file. Even if that empty arrival reaches the
    // commit boundary, it must not write the mode — with an explicit single draft or with none.
    await commitPickedFiles([], 'single', path => navigated.push(path), deps);
    await commitPickedFiles([], undefined, path => navigated.push(path), deps);
    expect(writes).toEqual([]);
    expect(store.get(MODE_KEY)).toBe('multi');
    expect(captureSession.mode).toBe('multi');
    expect(captureSession.pages).toEqual([]);
    expect(uploaded).toEqual([]);
    expect(navigated).toEqual([]);
  });

  it('(b) a legacy arrival with a remembered multi uploads the file and stays multi', async () => {
    store.set(MODE_KEY, 'multi');
    const { captureSession, commitPickedFiles } = await freshCapture();
    expect(captureSession.mode).toBe('multi');
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    await commitPickedFiles([file('ARRIVAL-LEGACY-MULTI.jpg')], undefined, path => navigated.push(path), {
      knownRoute: () => 'legacy',
      addUpload: files => uploaded.push(files),
    });
    expect(names(uploaded)).toEqual([['ARRIVAL-LEGACY-MULTI.jpg']]);
    expect(navigated).toEqual(['/new']);
    expect(captureSession.pages).toEqual([]);
    expect(captureSession.mode).toBe('multi');
    expect(store.get(MODE_KEY)).toBe('multi');
    expect(writes).toEqual([]);
    // An explicit multi draft (the sheet cannot even open on legacy) still must not write the mode.
    await commitPickedFiles([file('ARRIVAL-LEGACY-EXPLICIT.jpg')], 'multi', path => navigated.push(path), {
      knownRoute: () => 'legacy',
      addUpload: files => uploaded.push(files),
    });
    expect(names(uploaded)).toEqual([['ARRIVAL-LEGACY-MULTI.jpg'], ['ARRIVAL-LEGACY-EXPLICIT.jpg']]);
    expect(store.get(MODE_KEY)).toBe('multi');
    expect(writes).toEqual([]);
  });

  it('(c) the mode is written only after the file arrives: nothing is stored while the commit is still resolving', async () => {
    store.set(MODE_KEY, 'single');
    const { captureSession, commitPickedFiles } = await freshCapture();
    expect(captureSession.mode).toBe('single');
    let answer!: (kind: CaptureRouteKind) => void;
    const probe = new Promise<CaptureRouteKind>(resolve => { answer = resolve; });
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    // The file has arrived, but the commit has not resolved its route yet: no write may happen on tap
    // or anywhere before the arrival is actually committed.
    const commit = commitPickedFiles([file('ARRIVAL-PENDING-MULTI.jpg')], 'multi', path => navigated.push(path), {
      knownRoute: () => null,
      fetchRoute: () => probe,
      waitMs: 1000,
      addUpload: files => uploaded.push(files),
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(writes).toEqual([]);
    expect(store.get(MODE_KEY)).toBe('single');
    expect(captureSession.mode).toBe('single');
    expect(captureSession.pages).toEqual([]);
    expect(uploaded).toEqual([]);
    expect(navigated).toEqual([]);
    answer('materials');
    await commit;
    // Only now: one write, the staged tray, and no upload.
    expect(writes).toEqual([{ key: MODE_KEY, value: 'multi' }]);
    expect(store.get(MODE_KEY)).toBe('multi');
    expect(captureSession.mode).toBe('multi');
    expect(captureSession.pages.map(page => page.name)).toEqual(['ARRIVAL-PENDING-MULTI.jpg']);
    expect(uploaded).toEqual([]);
    expect(navigated).toEqual([]);
  });
});
