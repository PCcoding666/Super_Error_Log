import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CaptureSession, hintsForPages, MAX_SET_PAGES } from '../../client/src/lib/captureSession.js';
import { commitPickedFiles } from '../../client/src/lib/captureCommit.js';
import { persistedModeAfterPick } from '../../client/src/lib/captureEntry.js';
import { assertCaptureSet, holdsExtract, readCaptureSet, MAX_SET_PAGES as serverMaxSetPages } from '../../src/materials/captureHints.js';
import type { CaptureHints } from '../../src/materials/contracts.js';
import { MobileRequestError } from '../../src/mobile/service.js';

describe('capture mode', () => {
  it('keeps a multi-page tray in order, drops the extra page, and tags paper or answer sheet', () => {
    const session = new CaptureSession();
    expect(session.mode).toBe('single');
    session.setMode('multi');
    const files = Array.from({ length: MAX_SET_PAGES + 1 }, (_, index) => new File([`page-${index}`], `page-${index}.jpg`, { type: 'image/jpeg' }));
    expect(session.add(files)).toBe(1);
    expect(session.pages).toHaveLength(MAX_SET_PAGES);
    expect(session.overflow).toBe(true);
    session.setKind(session.pages[0]!.id, 'paper');
    session.setKind(session.pages[1]!.id, 'answer_sheet');
    session.remove(session.pages[2]!.id);
    expect(session.overflow).toBe(false);
    const taken = session.take();
    expect(session.pages).toEqual([]);
    const hints = hintsForPages(taken);
    expect(hints).toHaveLength(MAX_SET_PAGES - 1);
    expect(hints[0]).toEqual({ captureMode: 'multi', pageIndex: 1, pageCount: hints.length, pageKind: 'paper' });
    expect(hints[1]).toMatchObject({ captureMode: 'multi', pageIndex: 2, pageKind: 'answer_sheet' });
    expect(hints[2]).toEqual({ captureMode: 'multi', pageIndex: 3, pageCount: hints.length });
    expect(hints.at(-1)).toMatchObject({ pageIndex: hints.length, pageCount: hints.length });
    session.add([new File(['again'], 'again.jpg', { type: 'image/jpeg' })]);
    session.discard();
    expect(session.pages).toEqual([]);
  });

  it('accepts a single page or a numbered multi-page set and rejects a set that cannot be ordered', () => {
    expect(readCaptureSet({})).toEqual({});
    expect(readCaptureSet({ captureMode: 'single' })).toEqual({ captureMode: 'single' });
    expect(readCaptureSet({ captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' })).toEqual({ captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' });
    expect(holdsExtract({ captureMode: 'multi', pageIndex: 1, pageCount: 2 })).toBe(true);
    expect(holdsExtract({ captureMode: 'single' })).toBe(false);
    expect(holdsExtract({ captureMode: 'multi', pageIndex: 1, pageCount: 1 })).toBe(false);
    expect(() => assertCaptureSet([{ captureMode: 'multi', pageIndex: 1, pageCount: 2 }], { captureMode: 'multi', pageIndex: 1, pageCount: 2 })).toThrow(MobileRequestError);
    expect(() => assertCaptureSet([{ captureMode: 'multi', pageIndex: 1, pageCount: 2 }], { captureMode: 'multi', pageIndex: 2, pageCount: 3 })).toThrow(MobileRequestError);
    expect(() => assertCaptureSet([{ captureMode: 'multi', pageIndex: 1, pageCount: 2 }], { captureMode: 'single' })).toThrow(MobileRequestError);
    expect(() => assertCaptureSet([{ captureMode: 'multi', pageIndex: 1, pageCount: 2 }], {})).toThrow(MobileRequestError);
    assertCaptureSet([{ captureMode: 'multi', pageIndex: 1, pageCount: 2 }], { captureMode: 'multi', pageIndex: 2, pageCount: 2 });
    for (const value of [
      { captureMode: 'multi' },
      { captureMode: 'multi', pageCount: 2 },
      { captureMode: 'multi', pageIndex: 3, pageCount: 2 },
      { captureMode: 'multi', pageIndex: 1, pageCount: 16 },
      { captureMode: 'single', pageKind: 'paper' },
      { captureMode: 'film' },
      { pageKind: 'answer_sheet' },
    ]) expect(() => readCaptureSet(value)).toThrow(MobileRequestError);
  });

  // #372: one shared cap of exactly 15 pages; the old 1–8 behavior stays, 9..15 joins it, 16 is refused.
  it('shares one 15-page cap between the browser tray and the server', () => {
    expect(MAX_SET_PAGES).toBe(15);
    expect(serverMaxSetPages).toBe(MAX_SET_PAGES);
  });

  it('accepts every page position and count from 1 to 15 and rejects 16', () => {
    for (let pageCount = 1; pageCount <= 15; pageCount++) {
      expect(readCaptureSet({ captureMode: 'multi', pageIndex: pageCount, pageCount })).toEqual({ captureMode: 'multi', pageIndex: pageCount, pageCount });
    }
    for (const value of [
      { captureMode: 'multi', pageIndex: 1, pageCount: 16 },
      { captureMode: 'multi', pageIndex: 16, pageCount: 16 },
    ]) expect(() => readCaptureSet(value)).toThrow(MobileRequestError);
  });

  it('stages exactly 15 distinct pages in order, reports the overflow, and numbers every hint', () => {
    const session = new CaptureSession();
    session.setMode('multi');
    const files = Array.from({ length: 16 }, (_, index) => new File([`page-${index}`], `tray-${index}.jpg`, { type: 'image/jpeg' }));
    expect(session.add(files)).toBe(1);
    expect(session.overflow).toBe(true);
    expect(session.pages.map(page => page.name)).toEqual(Array.from({ length: 15 }, (_, index) => `tray-${index}.jpg`));
    session.setKind(session.pages[14]!.id, 'answer_sheet');
    const hints = hintsForPages(session.take());
    expect(hints.map(hint => hint.pageIndex)).toEqual(Array.from({ length: 15 }, (_, index) => index + 1));
    expect(new Set(hints.map(hint => hint.pageIndex)).size).toBe(15);
    expect(hints.every(hint => hint.captureMode === 'multi' && hint.pageCount === 15)).toBe(true);
    expect(hints[14]).toEqual({ captureMode: 'multi', pageIndex: 15, pageCount: 15, pageKind: 'answer_sheet' });
  });

  it('lets one set grow page by page to 15 and refuses the 16th', () => {
    const existing: CaptureHints[] = [];
    for (let pageIndex = 1; pageIndex <= 15; pageIndex++) {
      const next: CaptureHints = { captureMode: 'multi', pageIndex, pageCount: 15 };
      assertCaptureSet(existing, next);
      existing.push(next);
    }
    expect(() => assertCaptureSet(existing, { captureMode: 'multi', pageIndex: 16, pageCount: 15 })).toThrow(MobileRequestError);
  });
});

describe('remembered capture mode (#111)', () => {
  const MODE_KEY = 'sel-capture-mode';
  let store: Map<string, string>;
  beforeEach(() => {
    store = new Map();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, String(value)); },
        removeItem: (key: string) => { store.delete(key); },
        clear: () => store.clear(),
        key: (index: number) => [...store.keys()][index] ?? null,
        get length() { return store.size; },
      },
    });
  });
  afterEach(() => { Reflect.deleteProperty(globalThis, 'localStorage'); });

  const file = (name: string): File => new File([name], name, { type: 'image/jpeg' });
  const noopNav = (): void => {};
  const materials = { knownRoute: () => 'materials' as const };

  it('defaults to single on first use and stores nothing until a file arrives', () => {
    const session = new CaptureSession();
    expect(session.mode).toBe('single');
    expect(store.has(MODE_KEY)).toBe(false);
  });

  it('remembers a multi mode across a reload (a fresh session reads the stored key)', () => {
    store.set(MODE_KEY, 'multi');
    expect(new CaptureSession().mode).toBe('multi');
    // An unreadable value falls back to single rather than throwing.
    store.set(MODE_KEY, 'not-a-mode');
    expect(new CaptureSession().mode).toBe('single');
  });

  it('persists the mode only when a file arrives; a cancelled picker keeps the old mode', async () => {
    store.set(MODE_KEY, 'multi');
    const session = new CaptureSession();
    expect(session.mode).toBe('multi');
    // A cancelled picker delivers no file, so the commit never runs and the stored value is untouched.
    expect(store.get(MODE_KEY)).toBe('multi');
    expect(new CaptureSession().mode).toBe('multi');
    // A single-page file arriving on materials is what switches the remembered mode to single.
    const uploaded: File[][] = [];
    await commitPickedFiles([file('ARRIVAL-SINGLE.jpg')], 'single', noopNav, { ...materials, session, addUpload: files => uploaded.push(files) });
    expect(store.get(MODE_KEY)).toBe('single');
    expect(session.mode).toBe('single');
    expect(uploaded.map(batch => batch.map(f => f.name))).toEqual([['ARRIVAL-SINGLE.jpg']]);
  });

  it('keeps mode persistence out of the dock: only the file-arrival commit writes it', () => {
    const dock = readFileSync(path.resolve('client/src/components/CaptureDock.tsx'), 'utf8');
    // Saving on picker open (sheet onArm) or on a legacy answer would both reintroduce a setMode here.
    expect(dock).not.toMatch(/setMode/);
  });

  it('only a materials commit persists a mode; legacy and unresolved routes keep the stored value', () => {
    expect(persistedModeAfterPick('materials', 'tray')).toBe('multi');
    expect(persistedModeAfterPick('materials', 'upload')).toBe('single');
    expect(persistedModeAfterPick('legacy', 'upload')).toBeNull();
    expect(persistedModeAfterPick(null, 'upload')).toBeNull();
  });

  it('lets a legacy answer upload as single without erasing a remembered multi', async () => {
    store.set(MODE_KEY, 'multi');
    const session = new CaptureSession();
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    await commitPickedFiles([file('LEGACY-KEEP.jpg')], 'multi', p => navigated.push(p), {
      session, knownRoute: () => 'legacy', addUpload: files => uploaded.push(files),
    });
    expect(store.get(MODE_KEY)).toBe('multi');
    expect(session.mode).toBe('multi');
    expect(session.pages).toEqual([]);
    expect(uploaded.map(batch => batch.map(f => f.name))).toEqual([['LEGACY-KEEP.jpg']]);
    expect(navigated).toEqual(['/new']);
  });

  it('resolves a pending route to the remembered mode at file arrival', async () => {
    store.set(MODE_KEY, 'multi');
    const session = new CaptureSession();
    const uploaded: File[][] = [];
    await commitPickedFiles([file('COLD-MULTI.jpg')], undefined, noopNav, {
      session, knownRoute: () => null, fetchRoute: async () => 'materials', addUpload: files => uploaded.push(files),
    });
    expect(session.pages.map(page => page.name)).toEqual(['COLD-MULTI.jpg']);
    expect(store.get(MODE_KEY)).toBe('multi');
    expect(uploaded).toEqual([]);
  });

  it('falls back to a single upload when the route is still pending after the brief wait', async () => {
    store.set(MODE_KEY, 'multi');
    const session = new CaptureSession();
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    await commitPickedFiles([file('COLD-TIMEOUT.jpg')], undefined, p => navigated.push(p), {
      session, knownRoute: () => null, fetchRoute: () => new Promise(() => {}), waitMs: 20, addUpload: files => uploaded.push(files),
    });
    expect(session.pages).toEqual([]);
    expect(store.get(MODE_KEY)).toBe('multi');
    expect(uploaded.map(batch => batch.map(f => f.name))).toEqual([['COLD-TIMEOUT.jpg']]);
    expect(navigated).toEqual(['/new']);
  });

  it('makes the album follow the same remembered mode as the camera', async () => {
    const session = new CaptureSession();
    // Album multi-select stages a tray, exactly like a multi camera shot.
    await commitPickedFiles([file('ALBUM-MULTI-1.jpg'), file('ALBUM-MULTI-2.jpg')], 'multi', noopNav, { ...materials, session, addUpload: () => { throw new Error('album multi must not upload'); } });
    expect(session.pages.map(page => page.name)).toEqual(['ALBUM-MULTI-1.jpg', 'ALBUM-MULTI-2.jpg']);
    expect(store.get(MODE_KEY)).toBe('multi');
    // Album in single mode uploads the selected photos as separate single pages.
    const single = new CaptureSession();
    const uploaded: File[][] = [];
    await commitPickedFiles([file('ALBUM-SINGLE.jpg')], 'single', noopNav, { ...materials, session: single, addUpload: files => uploaded.push(files) });
    expect(single.pages).toEqual([]);
    expect(uploaded.map(batch => batch.map(f => f.name))).toEqual([['ALBUM-SINGLE.jpg']]);
    expect(store.get(MODE_KEY)).toBe('single');
  });

  it('appends to an open tray without discarding or submitting it', async () => {
    const session = new CaptureSession();
    session.setMode('multi');
    session.add([file('SET-PAGE-1.jpg')]);
    const uploaded: File[][] = [];
    const navigated: string[] = [];
    await commitPickedFiles([file('SET-PAGE-2.jpg')], 'single', p => navigated.push(p), {
      ...materials, session, addUpload: files => uploaded.push(files),
    });
    expect(session.pages.map(page => page.name)).toEqual(['SET-PAGE-1.jpg', 'SET-PAGE-2.jpg']);
    expect(uploaded).toEqual([]);
    expect(navigated).toEqual([]);
    expect(store.get(MODE_KEY)).toBe('multi');
  });

  it('still finishes a multi set as one submission and discards it without uploading', async () => {
    const session = new CaptureSession();
    await commitPickedFiles([file('FINISH-1.jpg')], 'multi', noopNav, { ...materials, session, addUpload: () => { throw new Error('staging must not upload'); } });
    await commitPickedFiles([file('FINISH-2.jpg')], 'multi', noopNav, { ...materials, session, addUpload: () => { throw new Error('staging must not upload'); } });
    const taken = session.take();
    expect(taken.map(page => page.name)).toEqual(['FINISH-1.jpg', 'FINISH-2.jpg']);
    expect(session.pages).toEqual([]);
    const hints = hintsForPages(taken);
    expect(hints.map(h => h.pageIndex)).toEqual([1, 2]);
    expect(hints.every(h => h.captureMode === 'multi' && h.pageCount === 2)).toBe(true);
    // Discard drops the tray without producing any upload.
    await commitPickedFiles([file('DISCARD-1.jpg')], 'multi', noopNav, { ...materials, session, addUpload: () => { throw new Error('staging must not upload'); } });
    session.discard();
    expect(session.pages).toEqual([]);
  });
});
