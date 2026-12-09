import { getToken } from './auth';
import { API_ORIGIN } from './config';

export interface VoiceRecordingHandle {
  finish(): Promise<string>;
  cancel(): void;
}

const MAX_DURATION_MS = 59_000;

function transcribeAudioFile(tempFilePath: string): Promise<string> {
  const token = getToken();
  if (!token) return Promise.reject(new Error('登录已失效，请重新登录。'));
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().readFile({
      filePath: tempFilePath,
      success: fileRes => {
        if (!(fileRes.data instanceof ArrayBuffer) || fileRes.data.byteLength === 0) {
          reject(new Error('没录到声音，再说一次。'));
          return;
        }
        wx.request({
          url: `${API_ORIGIN}/s/native/web/voice`,
          method: 'POST',
          data: fileRes.data,
          header: {
            authorization: `Bearer ${token}`,
            'content-type': 'audio/aac',
            accept: 'application/json',
          },
          timeout: 65_000,
          success: res => {
            const body = res.data as { text?: unknown; error?: { message?: string } } | undefined;
            if (res.statusCode >= 200 && res.statusCode < 300 && typeof body?.text === 'string') {
              resolve(body.text);
              return;
            }
            reject(new Error(body?.error?.message ?? '这次没转成文字，再说一次，或者直接打字。'));
          },
          fail: () => reject(new Error('暂时连不上，稍后再试，或者直接打字。')),
        });
      },
      fail: () => reject(new Error('没录到声音，再说一次。')),
    });
  });
}

export function startVoiceRecording(onAutoStop: () => void, onError: (msg: string) => void): VoiceRecordingHandle {
  const recorder = wx.getRecorderManager();
  let stopped = false;
  let cancelled = false;
  let resolveStop: ((path: string) => void) | null = null;
  let rejectStop: ((err: Error) => void) | null = null;

  const stoppedPromise = new Promise<string>((resolve, reject) => {
    resolveStop = resolve;
    rejectStop = reject;
  });

  recorder.onStop(res => {
    stopped = true;
    if (cancelled) return;
    if (res.tempFilePath) resolveStop?.(res.tempFilePath);
    else rejectStop?.(new Error('没录到声音，再说一次。'));
  });

  recorder.onError(err => {
    stopped = true;
    if (cancelled) return;
    const msg = err.errMsg?.includes('auth') ? '请先在小程序设置中允许使用麦克风。' : '录音没启动成功，请直接打字或再试一次。';
    rejectStop?.(new Error(msg));
    onError(msg);
  });

  const timer = setTimeout(() => {
    if (!stopped && !cancelled) {
      onAutoStop();
      try { recorder.stop(); } catch { /* ignore */ }
    }
  }, MAX_DURATION_MS);

  recorder.start({
    duration: 60_000,
    sampleRate: 16_000,
    numberOfChannels: 1,
    encodeBitRate: 48_000,
    format: 'aac',
  });

  return {
    async finish(): Promise<string> {
      clearTimeout(timer);
      if (!stopped) {
        try { recorder.stop(); } catch { /* ignore */ }
      }
      const path = await stoppedPromise;
      return transcribeAudioFile(path);
    },
    cancel(): void {
      cancelled = true;
      clearTimeout(timer);
      if (!stopped) {
        try { recorder.stop(); } catch { /* ignore */ }
      }
    },
  };
}
