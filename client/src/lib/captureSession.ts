import { useEffect, useState } from 'react';
import { MAX_SET_PAGES } from '../../../src/materials/setLimits.js';

/** Re-exported for compatibility: the tray and the server share one cap (setLimits.ts, #372). */
export { MAX_SET_PAGES };
const MODE_KEY = 'sel-capture-mode';

export type CaptureMode = 'single' | 'multi';
export type PageKind = 'paper' | 'answer_sheet';
export interface CaptureUploadHints {
  captureMode: CaptureMode;
  pageIndex?: number;
  pageCount?: number;
  pageKind?: PageKind;
}
export interface StagedPage {
  id: string;
  name: string;
  file: File;
  previewUrl: string;
  kind: PageKind | null;
}

export function hintsForPages(pages: { kind: PageKind | null }[]): CaptureUploadHints[] {
  const pageCount = pages.length;
  return pages.map((page, index) => {
    const hints: CaptureUploadHints = { captureMode: 'multi', pageIndex: index + 1, pageCount };
    if (page.kind) hints.pageKind = page.kind;
    return hints;
  });
}

/** #358: the tray's primary action. One page is an explicit 上传 (dispatch unchanged: the same
 * numbered multi hints as today); two or more pages read 合为一卷上传 beside 分别上传. */
export function trayDoneLabel(pageCount: number): string {
  return pageCount >= 2 ? '合为一卷上传' : '上传';
}

/** 分别上传 only makes sense with two or more staged pages. */
export function traySeparateShown(pageCount: number): boolean {
  return pageCount >= 2;
}

/** One uploader.add call planned from a tray that was just taken. */
export interface TrayUploadCall {
  files: File[];
  detail: { hints: CaptureUploadHints | CaptureUploadHints[]; setId: string | null };
}

/**
 * #358: how a taken tray reaches the uploader, in tray order.
 * combined: one call — per-page kinds, numbered multi hints, one shared setId (as today).
 * separate: one call per page on the ordinary single channel (setId null, no set hints), so each
 * page is filed independently. The single channel carries no pageIndex/pageCount/pageKind —
 * readCaptureSet rejects them on single — so a page's kind only rides along on the combined set.
 * An empty tray plans nothing: a second tap after take() cannot upload a phantom set.
 */
export function trayUploadCalls(pages: StagedPage[], action: 'combined' | 'separate', setId: string): TrayUploadCall[] {
  if (!pages.length) return [];
  if (action === 'combined') return [{ files: pages.map(page => page.file), detail: { hints: hintsForPages(pages), setId } }];
  return pages.map(page => ({ files: [page.file], detail: { hints: { captureMode: 'single' }, setId: null } }));
}

function storedMode(): CaptureMode {
  try {
    const value = globalThis.localStorage?.getItem(MODE_KEY);
    return value === 'multi' ? 'multi' : 'single';
  } catch { return 'single'; }
}

/** Pages the student has shot in multi mode and not yet submitted. */
export class CaptureSession {
  mode: CaptureMode = storedMode();
  pages: StagedPage[] = [];
  /** True after an add that did not fit. Cleared by the next add that fits. */
  overflow = false;
  private listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private emit(): void { for (const listener of this.listeners) listener(); }
  setMode(mode: CaptureMode): void {
    // Always write: a first single upload must store 'single' even though the in-memory default already is (#111).
    try { globalThis.localStorage?.setItem(MODE_KEY, mode); } catch { /* private mode */ }
    if (this.mode === mode) return;
    this.mode = mode;
    this.emit();
  }
  /** Returns how many files did not fit. */
  add(files: File[]): number {
    let rejected = 0;
    for (const file of files) {
      if (this.pages.length >= MAX_SET_PAGES) { rejected += 1; continue; }
      let previewUrl = '';
      try { previewUrl = URL.createObjectURL(file); } catch { previewUrl = ''; }
      this.pages.push({ id: crypto.randomUUID(), name: file.name || '照片', file, previewUrl, kind: null });
    }
    this.pages = [...this.pages];
    this.overflow = rejected > 0;
    this.emit();
    return rejected;
  }
  remove(id: string): void {
    const page = this.pages.find(item => item.id === id);
    if (page?.previewUrl) URL.revokeObjectURL(page.previewUrl);
    this.pages = this.pages.filter(item => item.id !== id);
    this.overflow = false;
    this.emit();
  }
  setKind(id: string, kind: PageKind | null): void {
    this.pages = this.pages.map(page => page.id === id ? { ...page, kind } : page);
    this.emit();
  }
  /** Drop the tray without uploading. */
  discard(): void {
    for (const page of this.pages) if (page.previewUrl) URL.revokeObjectURL(page.previewUrl);
    this.pages = [];
    this.overflow = false;
    this.emit();
  }
  /** Hand the staged pages to the uploader and clear the tray. */
  take(): StagedPage[] {
    const pages = this.pages;
    this.pages = [];
    this.overflow = false;
    this.emit();
    for (const page of pages) if (page.previewUrl) URL.revokeObjectURL(page.previewUrl);
    return pages;
  }
}

export const captureSession = new CaptureSession();

export function useCaptureSession(): { mode: CaptureMode; pages: StagedPage[]; overflow: boolean } {
  const [snap, setSnap] = useState({ mode: captureSession.mode, pages: captureSession.pages, overflow: captureSession.overflow });
  useEffect(() => captureSession.subscribe(() => setSnap({ mode: captureSession.mode, pages: captureSession.pages, overflow: captureSession.overflow })), []);
  return snap;
}
