import { api } from './api';
import { getToken, onSessionReset } from './auth';
import { API_ORIGIN } from './config';

export const MAX_SET_PAGES = 15;
export const MAX_UPLOAD_EDGE = 4096;
export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const MODE_KEY = 'sel_mp_capture_mode';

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
  filePath: string;
  kind: PageKind | null;
}

export type UploadState = 'queued' | 'preparing' | 'uploading' | 'backoff' | 'succeeded' | 'failed';

export interface UploadEntry {
  key: string;
  name: string;
  state: UploadState;
  progress: number;
  message: string;
  retryable: boolean;
  previewPath: string;
  photoId: string | null;
  filePath: string;
  preparedPath: string | null;
  hints: CaptureUploadHints;
  setId: string | null;
  sessionToken: string;
}

export type UploadMode = { kind: 'legacy' } | { kind: 'materials'; namespace: string };

function uuid(): string {
  const bytes = new Array<string>(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
  }
  return `${bytes.slice(0, 4).join('')}-${bytes.slice(4, 6).join('')}-4${bytes.slice(6, 8).join('').slice(1)}-${['8', '9', 'a', 'b'][Math.floor(Math.random() * 4)]}${bytes.slice(8, 10).join('').slice(1)}-${bytes.slice(10, 16).join('')}`;
}

export function getSavedCaptureMode(): CaptureMode {
  try {
    return wx.getStorageSync(MODE_KEY) === 'multi' ? 'multi' : 'single';
  } catch {
    return 'single';
  }
}

export function setSavedCaptureMode(mode: CaptureMode): void {
  try {
    wx.setStorageSync(MODE_KEY, mode);
  } catch {
    /* ignore */
  }
}

function getFileSize(filePath: string): Promise<number> {
  return new Promise(resolve => {
    wx.getFileSystemManager().getFileInfo({
      filePath,
      success: res => resolve(res.size),
      fail: () => resolve(0),
    });
  });
}

function getImageDimensions(filePath: string): Promise<{ width: number; height: number } | null> {
  return new Promise(resolve => {
    wx.getImageInfo({
      src: filePath,
      success: res => resolve({ width: res.width, height: res.height }),
      fail: () => resolve(null),
    });
  });
}

function compress(filePath: string, quality: number, compressedWidth?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    wx.compressImage({
      src: filePath,
      quality,
      ...(compressedWidth ? { compressedWidth } : {}),
      success: res => resolve(res.tempFilePath),
      fail: () => reject(new Error('compress_failed')),
    });
  });
}

/**
 * 保证待传图片为可控尺寸的 JPEG（最长边 <= 4096，体积 <= 15 MB）。
 */
export async function prepareUploadImage(filePath: string): Promise<string> {
  let current = filePath;
  const info = await getImageDimensions(filePath);
  const maxEdge = info ? Math.max(info.width, info.height) : 0;
  let size = await getFileSize(filePath);
  if (maxEdge <= MAX_UPLOAD_EDGE && size > 0 && size <= MAX_UPLOAD_BYTES && /\.jpe?g$/i.test(filePath)) {
    return filePath;
  }
  const targetWidth = info && maxEdge > MAX_UPLOAD_EDGE
    ? Math.max(1, Math.round((info.width * MAX_UPLOAD_EDGE) / maxEdge))
    : undefined;
  for (const quality of [90, 82, 72, 60]) {
    try {
      current = await compress(filePath, quality, targetWidth);
      size = await getFileSize(current);
      if (size === 0 || size <= MAX_UPLOAD_BYTES) return current;
    } catch {
      if (size > 0 && size <= MAX_UPLOAD_BYTES) return current;
    }
  }
  if (size > MAX_UPLOAD_BYTES) {
    throw new Error('too_big');
  }
  return current;
}

export function readFileAsArrayBuffer(filePath: string): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().readFile({
      filePath,
      success: res => {
        if (res.data instanceof ArrayBuffer) resolve(res.data);
        else reject(new Error('文件读取格式异常'));
      },
      fail: () => reject(new Error('读取图片失败')),
    });
  });
}

class CaptureTray {
  mode: CaptureMode = getSavedCaptureMode();
  pages: StagedPage[] = [];
  overflow = false;
  private listeners = new Set<() => void>();

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(): void {
    for (const fn of this.listeners) fn();
  }
  setMode(mode: CaptureMode): void {
    setSavedCaptureMode(mode);
    if (this.mode === mode) return;
    this.mode = mode;
    this.emit();
  }
  add(files: Array<{ filePath: string; name?: string }>): number {
    let rejected = 0;
    for (const f of files) {
      if (this.pages.length >= MAX_SET_PAGES) {
        rejected += 1;
        continue;
      }
      this.pages.push({
        id: uuid(),
        name: f.name || `第 ${this.pages.length + 1} 页`,
        filePath: f.filePath,
        kind: null,
      });
    }
    this.pages = [...this.pages];
    this.overflow = rejected > 0;
    this.emit();
    return rejected;
  }
  remove(id: string): void {
    this.pages = this.pages.filter(p => p.id !== id);
    this.overflow = false;
    this.emit();
  }
  setKind(id: string, kind: PageKind | null): void {
    this.pages = this.pages.map(p => (p.id === id ? { ...p, kind } : p));
    this.emit();
  }
  discard(): void {
    this.pages = [];
    this.overflow = false;
    this.emit();
  }
  take(): StagedPage[] {
    const taken = this.pages;
    this.pages = [];
    this.overflow = false;
    this.emit();
    return taken;
  }
}

export const captureSession = new CaptureTray();

class UploadFailure extends Error {
  constructor(
    public readonly retryable: boolean,
    message: string,
    public readonly retryAfterMs = 0,
  ) {
    super(message);
  }
}

class Uploader {
  entries: UploadEntry[] = [];
  batchIds: string[] = [];
  private mode: UploadMode | null = null;
  private captureSlots = new Map<string, { requestId: string; id: string | null }>();
  private singleRequestId = uuid();
  private attempts = new Map<string, number>();
  private active = 0;
  private generation = 0;
  private activeTask: WechatMiniprogram.UploadTask | null = null;
  private backoffTimers = new Set<ReturnType<typeof setTimeout>>();
  private listeners = new Set<() => void>();

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(): void {
    for (const fn of this.listeners) fn();
  }
  private isStale(gen: number, ownerToken: string): boolean {
    return gen !== this.generation || !ownerToken || getToken() !== ownerToken;
  }
  reset(): void {
    this.generation += 1;
    for (const timer of this.backoffTimers) clearTimeout(timer);
    this.backoffTimers.clear();
    if (this.activeTask) {
      try { this.activeTask.abort(); } catch { /* ignore */ }
      this.activeTask = null;
    }
    this.entries = [];
    this.batchIds = [];
    this.mode = null;
    this.captureSlots.clear();
    this.singleRequestId = uuid();
    this.attempts.clear();
    this.emit();
  }
  setMode(mode: UploadMode): void {
    if (this.mode?.kind === 'materials' && mode.kind === 'materials' && this.mode.namespace !== mode.namespace) {
      this.captureSlots.clear();
      this.singleRequestId = uuid();
    }
    this.mode = mode;
  }
  async resolveMode(gen: number, ownerToken: string): Promise<UploadMode> {
    if (this.mode) return this.mode;
    const res = await api.uploadMode();
    const resolved: UploadMode = res.mode === 'materials' && res.draftNamespace
      ? { kind: 'materials', namespace: res.draftNamespace }
      : { kind: 'legacy' };
    if (!this.isStale(gen, ownerToken)) {
      this.mode = resolved;
    }
    return resolved;
  }

  add(filePaths: string[]): void {
    const sessionToken = getToken();
    if (!sessionToken) return;
    for (const filePath of filePaths) {
      this.entries.push({
        key: uuid(),
        name: '照片',
        state: 'queued',
        progress: 0,
        message: '等待上传',
        retryable: true,
        previewPath: filePath,
        photoId: null,
        filePath,
        preparedPath: null,
        hints: { captureMode: 'single' },
        setId: null,
        sessionToken,
      });
    }
    this.entries = [...this.entries];
    this.emit();
    this.pump();
  }

  addSet(pages: StagedPage[]): void {
    if (!pages.length) return;
    const sessionToken = getToken();
    if (!sessionToken) return;
    const setId = uuid();
    const total = pages.length;
    pages.forEach((page, index) => {
      const hints: CaptureUploadHints = {
        captureMode: 'multi',
        pageIndex: index + 1,
        pageCount: total,
        ...(page.kind ? { pageKind: page.kind } : {}),
      };
      this.entries.push({
        key: uuid(),
        name: page.name,
        state: 'queued',
        progress: 0,
        message: '等待上传',
        retryable: true,
        previewPath: page.filePath,
        photoId: null,
        filePath: page.filePath,
        preparedPath: null,
        hints,
        setId,
        sessionToken,
      });
    });
    this.entries = [...this.entries];
    this.emit();
    this.pump();
  }

  retry(key: string): void {
    const entry = this.entries.find(e => e.key === key);
    if (!entry || entry.state !== 'failed' || !entry.retryable) return;
    this.attempts.delete(entry.key);
    entry.state = 'queued';
    entry.progress = 0;
    entry.message = '等待上传';
    this.emit();
    this.pump();
  }

  retryAll(): void {
    for (const entry of this.entries) {
      if (entry.state === 'failed' && entry.retryable) {
        this.attempts.delete(entry.key);
        entry.state = 'queued';
        entry.progress = 0;
        entry.message = '等待上传';
      }
    }
    this.emit();
    this.pump();
  }

  clearFinishedBatch(): void {
    this.entries = this.entries.filter(e => e.state !== 'succeeded');
    this.batchIds = [];
    this.emit();
  }

  private pump(): void {
    while (this.active < 1) {
      const next = this.entries.find(e => e.state === 'queued');
      if (!next) break;
      this.active += 1;
      void this.process(next).finally(() => {
        this.active -= 1;
        this.pump();
      });
    }
  }

  private async process(entry: UploadEntry): Promise<void> {
    if (entry.state !== 'queued') return;
    const gen = this.generation;
    const ownerToken = entry.sessionToken;
    if (this.isStale(gen, ownerToken)) return;
    try {
      entry.state = 'preparing';
      entry.message = '正在准备照片…';
      this.emit();
      entry.preparedPath = entry.preparedPath ?? await prepareUploadImage(entry.filePath);
      if (this.isStale(gen, ownerToken)) return;

      entry.state = 'uploading';
      entry.progress = 0;
      entry.message = '正在上传…';
      this.emit();
      const photoId = await this.send(entry, gen, ownerToken);
      if (this.isStale(gen, ownerToken)) return;

      entry.photoId = photoId;
      entry.state = 'succeeded';
      entry.progress = 100;
      entry.message = '已上传 · AI 正在找题';
      this.attempts.delete(entry.key);
      if (!this.batchIds.includes(photoId)) this.batchIds = [...this.batchIds, photoId];
      this.emit();
    } catch (error) {
      if (this.isStale(gen, ownerToken)) return;
      if (error instanceof UploadFailure && error.retryAfterMs > 0) {
        const count = (this.attempts.get(entry.key) ?? 0) + 1;
        if (count <= 4) {
          this.attempts.set(entry.key, count);
          entry.state = 'backoff';
          entry.progress = 0;
          entry.retryable = true;
          entry.message = error.message;
          this.emit();
          const timer = setTimeout(() => {
            this.backoffTimers.delete(timer);
            if (this.isStale(gen, ownerToken) || entry.state !== 'backoff') return;
            entry.state = 'queued';
            entry.message = '等待上传';
            this.emit();
            this.pump();
          }, error.retryAfterMs);
          this.backoffTimers.add(timer);
          return;
        }
      }
      entry.state = 'failed';
      entry.retryable = error instanceof UploadFailure ? error.retryable : true;
      entry.message = error instanceof Error && error.message === 'too_big'
        ? '这张照片压缩后仍然超过 15 MB，换一张试试。'
        : error instanceof Error ? error.message : '没传上去，点「重试」。';
      this.emit();
    }
    if (this.isStale(gen, ownerToken)) return;
    if (entry.setId) await this.settleSet(entry.setId, gen, ownerToken);
  }

  private async settleSet(setId: string, gen: number, ownerToken: string): Promise<void> {
    if (this.isStale(gen, ownerToken)) return;
    const mates = this.entries.filter(item => item.setId === setId);
    if (mates.some(item => item.state === 'queued' || item.state === 'preparing' || item.state === 'uploading' || item.state === 'backoff')) return;
    if (mates.some(item => item.state === 'failed' && item.retryable)) return;
    if (mates.every(item => item.state === 'succeeded')) return;
    const slot = this.captureSlots.get(setId);
    const mode = this.mode;
    if (!slot?.id || mode?.kind !== 'materials') return;
    const action = mates.some(item => item.state === 'succeeded') ? 'complete' : 'abandon';
    wx.request({
      url: `${API_ORIGIN}/s/native/web/materials/captures/${encodeURIComponent(slot.id)}/${action}`,
      method: 'POST',
      header: {
        authorization: `Bearer ${ownerToken}`,
        accept: 'application/json',
        'content-type': 'application/json',
        'x-draft-namespace': mode.namespace,
      },
      data: {},
    });
  }

  private async ensureCapture(namespace: string, key: string, requestId: string, gen: number, ownerToken: string): Promise<string> {
    if (this.isStale(gen, ownerToken)) throw new UploadFailure(false, '登录已失效，请重新登录。');
    let slot = this.captureSlots.get(key);
    if (!slot) {
      slot = { requestId, id: null };
      this.captureSlots.set(key, slot);
    }
    if (slot.id) return slot.id;
    return new Promise<string>((resolve, reject) => {
      wx.request({
        url: `${API_ORIGIN}/s/native/web/materials/captures`,
        method: 'POST',
        header: {
          authorization: `Bearer ${ownerToken}`,
          accept: 'application/json',
          'content-type': 'application/json',
          'x-draft-namespace': namespace,
        },
        data: { requestId: slot!.requestId },
        success: res => {
          if (this.isStale(gen, ownerToken)) {
            reject(new UploadFailure(false, '登录状态已变更'));
            return;
          }
          const body = res.data as { id?: string; error?: { message?: string; code?: string } } | undefined;
          if (res.statusCode >= 200 && res.statusCode < 300 && body?.id) {
            slot!.id = body.id;
            resolve(body.id);
            return;
          }
          const retrySec = Number(res.header?.['Retry-After'] ?? res.header?.['retry-after'] ?? 0) || 0;
          const waitMs = (res.statusCode === 429 || res.statusCode >= 500) ? Math.max(2000, retrySec * 1000 || 3000) : 0;
          reject(new UploadFailure(
            res.statusCode >= 500 || res.statusCode === 429,
            body?.error?.message ?? '暂时无法上传，稍后再试。',
            waitMs,
          ));
        },
        fail: () => reject(new UploadFailure(true, '网络没连上，没传上去。', 3000)),
      });
    });
  }

  private async send(entry: UploadEntry, gen: number, ownerToken: string): Promise<string> {
    if (this.isStale(gen, ownerToken)) throw new UploadFailure(false, '登录已失效，请重新登录。');
    const mode = await this.resolveMode(gen, ownerToken);
    if (this.isStale(gen, ownerToken)) throw new UploadFailure(false, '登录已失效，请重新登录。');
    const hintsJson = JSON.stringify(entry.hints);
    const filePath = entry.preparedPath ?? entry.filePath;

    if (mode.kind === 'legacy') {
      return this.uploadFile(
        `${API_ORIGIN}/s/native/web/capture`,
        filePath,
        { key: entry.key, hints: hintsJson },
        { authorization: `Bearer ${ownerToken}`, accept: 'application/json' },
        entry,
        gen,
        ownerToken,
        body => (body?.ok === true && typeof body.jobId === 'string' ? body.jobId : null),
      );
    }

    const namespace = mode.namespace;
    const captureId = await this.ensureCapture(namespace, entry.setId ?? 'ambient', entry.setId ?? this.singleRequestId, gen, ownerToken);
    if (this.isStale(gen, ownerToken)) throw new UploadFailure(false, '登录已失效，请重新登录。');
    return this.uploadFile(
      `${API_ORIGIN}/s/native/web/materials/uploads`,
      filePath,
      { captureId, hints: hintsJson },
      {
        authorization: `Bearer ${ownerToken}`,
        accept: 'application/json',
        'x-draft-namespace': namespace,
        'x-upload-id': entry.key,
      },
      entry,
      gen,
      ownerToken,
      body => (body?.ok === true && typeof body.assetId === 'string' ? body.assetId : null),
    );
  }

  private uploadFile(
    url: string,
    filePath: string,
    formData: Record<string, string>,
    header: Record<string, string>,
    entry: UploadEntry,
    gen: number,
    ownerToken: string,
    extractId: (body: Record<string, unknown> | null) => string | null,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const task = wx.uploadFile({
        url,
        filePath,
        name: 'photo',
        formData,
        header,
        timeout: 120_000,
        success: res => {
          if (this.activeTask === task) this.activeTask = null;
          if (this.isStale(gen, ownerToken)) {
            reject(new UploadFailure(false, '登录状态已变更'));
            return;
          }
          let parsed: Record<string, unknown> | null = null;
          try { parsed = JSON.parse(res.data) as Record<string, unknown>; } catch { parsed = null; }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            const id = extractId(parsed);
            if (id) {
              resolve(id);
              return;
            }
            reject(new UploadFailure(false, '服务器返回格式不对，请稍后再试。'));
            return;
          }
          const errObj = (parsed as { error?: { message?: string } } | null)?.error;
          const retryable = res.statusCode === 429 || res.statusCode >= 500;
          const retryAfterMs = retryable ? 4000 : 0;
          reject(new UploadFailure(retryable, errObj?.message ?? `上传失败 (${res.statusCode})`, retryAfterMs));
        },
        fail: () => {
          if (this.activeTask === task) this.activeTask = null;
          reject(new UploadFailure(true, '网络没连上，点「重试」。', 3000));
        },
      });
      this.activeTask = task;
      task.onProgressUpdate(p => {
        if (this.isStale(gen, ownerToken)) return;
        entry.progress = p.progress;
        entry.message = p.progress >= 100 ? '上传完成，正在处理照片…' : `正在上传 ${p.progress}%`;
        this.emit();
      });
    });
  }
}

export const uploader = new Uploader();

export function resetUploadState(): void {
  captureSession.discard();
  uploader.reset();
}

onSessionReset(() => {
  resetUploadState();
});
