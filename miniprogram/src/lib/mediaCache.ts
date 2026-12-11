import { getToken, onSessionReset } from './auth';
import { API_ORIGIN } from './config';

const cache = new Map<string, string>();
const inFlight = new Map<string, Promise<string>>();
const MAX_CACHE = 120;
let cacheGeneration = 0;

export function toNativeMediaUrl(serverPath: string): string {
  if (!serverPath) return '';
  if (serverPath.startsWith('http://') || serverPath.startsWith('https://') || serverPath.startsWith('wxfile://')) {
    return serverPath;
  }
  if (serverPath.startsWith('/s/native/web/')) return `${API_ORIGIN}${serverPath}`;
  if (serverPath.startsWith('/s/')) return `${API_ORIGIN}/s/native/web${serverPath.slice(2)}`;
  if (serverPath.startsWith('/')) return `${API_ORIGIN}/s/native/web${serverPath}`;
  return `${API_ORIGIN}/s/native/web/${serverPath}`;
}

export function clearMediaCache(): void {
  cacheGeneration += 1;
  cache.clear();
  inFlight.clear();
}

onSessionReset(() => {
  clearMediaCache();
});

function remember(key: string, localPath: string): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, localPath);
  while (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function getCachedMedia(serverPath: string): string | null {
  if (!serverPath) return null;
  if (serverPath.startsWith('wxfile://') || serverPath.startsWith('http://tmp/')) return serverPath;
  return cache.get(serverPath) ?? null;
}

/**
 * 携带 Bearer Token 下载受保护图片或音频，返回微信本地临时路径（支持并发去重与 LRU 缓存）。
 */
export function fetchProtectedMedia(serverPath: string): Promise<string> {
  if (!serverPath) return Promise.reject(new Error('空的媒体地址'));
  const cached = getCachedMedia(serverPath);
  if (cached) return Promise.resolve(cached);
  const existing = inFlight.get(serverPath);
  if (existing) return existing;

  const token = getToken();
  if (!token) return Promise.reject(new Error('未登录'));
  const gen = cacheGeneration;
  const url = toNativeMediaUrl(serverPath);

  const task = new Promise<string>((resolve, reject) => {
    wx.downloadFile({
      url,
      header: { authorization: `Bearer ${token}` },
      timeout: 30_000,
      success: res => {
        if (res.statusCode >= 200 && res.statusCode < 300 && res.tempFilePath) {
          if (gen === cacheGeneration && getToken() === token) {
            remember(serverPath, res.tempFilePath);
          }
          resolve(res.tempFilePath);
          return;
        }
        reject(new Error(`加载失败 (${res.statusCode})`));
      },
      fail: () => reject(new Error('媒体加载失败')),
    });
  }).finally(() => {
    if (inFlight.get(serverPath) === task) {
      inFlight.delete(serverPath);
    }
  });

  inFlight.set(serverPath, task);
  return task;
}

export async function resolveMediaMap(paths: readonly string[]): Promise<Record<string, string>> {
  const unique = [...new Set(paths.filter(Boolean))];
  const out: Record<string, string> = {};
  await Promise.all(unique.map(async p => {
    try {
      out[p] = await fetchProtectedMedia(p);
    } catch {
      /* ignore individual image miss */
    }
  }));
  return out;
}
