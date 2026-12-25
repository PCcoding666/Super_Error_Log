/**
 * #393 — XHR 字节传完（进度 100%）只是「已发送」，服务器回执（ack）才算上传成功。
 * 用可控的合成 xhrUpload 把「进度到 100%」与「回执到达」拆成两个时刻，验证文案与状态不提前报成功。
 * 纯合成数据，无网络、无真实模型。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Uploader } from '../../client/src/lib/uploader.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function harness(mode: 'legacy' | 'materials') {
  let release!: (id: string) => void;
  let progress!: (p: number) => void;
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ id: 'cap-1' }), { status: 200, headers: { 'content-type': 'application/json' } })));
  const uploader = new Uploader({
    prepare: async () => new Blob(['jpeg'], { type: 'image/jpeg' }),
    xhrUpload: (_url, _body, _headers, onProgress) => {
      progress = onProgress;
      return new Promise<string>(resolve => { release = resolve; });
    },
  });
  uploader.setMode(mode === 'materials' ? { kind: 'materials', namespace: 'draft-ns' } : { kind: 'legacy' });
  return {
    uploader,
    progress: (p: number) => progress(p),
    ack: (id: string) => release(id),
  };
}

const photo = () => new File([Uint8Array.from([1, 2, 3])], 'page.jpg', { type: 'image/jpeg' });

describe.each(['materials', 'legacy'] as const)('upload progress ack (%s)', mode => {
  it('says sent-and-waiting at 100%, and only the server ack counts as success', async () => {
    const h = harness(mode);
    h.uploader.add([photo()]);
    await vi.waitFor(() => expect(h.uploader.entries[0]!.state).toBe('uploading'));
    h.progress(42);
    expect(h.uploader.entries[0]).toMatchObject({ state: 'uploading', progress: 42, message: '正在上传 42%' });
    h.progress(100);
    // 字节传完仍是 uploading：文案改为「已发送，等待服务器确认…」，不提前说「上传完成」。
    expect(h.uploader.entries[0]).toMatchObject({ state: 'uploading', progress: 100, message: '已发送，等待服务器确认…' });
    h.ack(mode === 'materials' ? 'asset-1' : 'job-1');
    await vi.waitFor(() => expect(h.uploader.entries[0]!.state).toBe('succeeded'));
    expect(h.uploader.entries[0]).toMatchObject({ photoId: mode === 'materials' ? 'asset-1' : 'job-1', message: '已上传 · AI 正在找题' });
  });
});