import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { MAX_SET_PAGES as webLimit } from '../../client/src/lib/captureSession.js';
import { MAX_SET_PAGES as serverLimit } from '../../src/materials/captureHints.js';

interface MediaPicker {
  count: number;
  success: (result: { tempFiles: Array<{ tempFilePath: string }> }) => void;
}

interface CaptureDock {
  data: { maxSetPages: number };
  methods: {
    onTapSource(event: { currentTarget: { dataset: { source: string } } }): void;
    onAppendFromAlbum(): void;
    pick(source: 'camera' | 'album', mode: 'single' | 'multi'): Promise<void>;
  };
}

// Keep the mini-program's wx types and standalone rootDir out of the web/server build.
const mp = (path: string) => new URL(`../../miniprogram/src/${path}`, import.meta.url);

it('小程序和 Web、服务端同限 15 页，兼容相册分批 9 + 6，满页可删后补选', async () => {
  const component = vi.fn<(options: CaptureDock) => void>();
  const chooseMedia = vi.fn<(options: MediaPicker) => void>();
  const showActionSheet = vi.fn<(options: { itemList: string[]; success: (r: { tapIndex: number }) => void }) => void>();
  const showToast = vi.fn();
  vi.stubGlobal('Component', component);
  vi.stubGlobal('wx', { chooseMedia, showActionSheet, showToast, getStorageSync: () => '', setStorageSync: vi.fn() });
  try {
    const { MAX_SET_PAGES, captureSession } = await import(/* @vite-ignore */ mp('lib/uploader.ts').href) as {
      MAX_SET_PAGES: number;
      captureSession: { pages: Array<{ id: string; filePath: string }>; remove(id: string): void };
    };
    expect(MAX_SET_PAGES).toBe(15);
    expect(MAX_SET_PAGES).toBe(webLimit);
    expect(MAX_SET_PAGES).toBe(serverLimit);

    const base = 'components/capture-dock/capture-dock';
    await import(/* @vite-ignore */ mp(`${base}.ts`).href);
    const { data, methods } = component.mock.calls[0]![0];
    const dock = { data, ...methods };
    expect(data.maxSetPages).toBe(MAX_SET_PAGES);
    expect(readFileSync(mp(`${base}.wxml`), 'utf8')).toContain('{{pages.length}}/{{maxSetPages}}');
    const photos = Array.from({ length: 16 }, (_, i) => ({ tempFilePath: `wxfile://page-${i + 1}.jpg` }));
    const paths = () => captureSession.pages.map(p => p.filePath);

    await dock.pick('album', 'single');
    await dock.pick('camera', 'multi');
    dock.onTapSource({ currentTarget: { dataset: { source: 'album' } } });
    const sheet = showActionSheet.mock.lastCall![0];
    expect(sheet.itemList[1]).toContain('15 页');
    sheet.success({ tapIndex: 1 });
    expect(chooseMedia.mock.calls.map(([options]) => options.count)).toEqual([9, 1, 9]);
    chooseMedia.mock.lastCall![0].success({ tempFiles: photos.slice(0, 9) });
    dock.onAppendFromAlbum();
    expect(chooseMedia.mock.lastCall![0].count).toBe(6);
    chooseMedia.mock.lastCall![0].success({ tempFiles: photos.slice(9, 15) });
    expect(paths()).toEqual(photos.slice(0, 15).map(p => p.tempFilePath));
    expect(showToast).not.toHaveBeenCalled();
    dock.onAppendFromAlbum();
    expect(chooseMedia).toHaveBeenCalledTimes(4);
    expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: expect.stringContaining('15 页') }));

    captureSession.remove(captureSession.pages[0]!.id);
    dock.onAppendFromAlbum();
    expect(chooseMedia.mock.lastCall![0].count).toBe(1);
    // Defensive overflow if the picker returns one more than requested.
    chooseMedia.mock.lastCall![0].success({ tempFiles: [photos[15]!, photos[0]!] });
    expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: expect.stringContaining('已忽略') }));
    expect(paths()).toEqual(photos.slice(1).map(p => p.tempFilePath));
  } finally {
    vi.unstubAllGlobals();
  }
});
