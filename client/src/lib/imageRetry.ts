import { useCallback, useState } from 'react';

/**
 * #303 原图加载失败时保留位置并提供重试。
 * 详情页里每一张图（整页预览、文字题缩略入口、共用全屏查看器，含答案照片）按
 * 「题目 × 预览/全屏 × 原始地址」独立记录加载状态：失败只影响这一张，重试也只重发这一张。
 * 状态与详情数据分开存放，后台轮询整页刷新不会清掉失败状态，也不会主动重发请求；
 * 只有学生点「重试」才递增该图尝试号、更换图片 key，并仅给重试地址追加尝试参数（保留 s、scope 等）。
 */

export type ImageSurface = 'preview' | 'full';
export type ImageStatus = 'loading' | 'ready' | 'failed';

export interface ImageEntry {
  /** 手动重试次数；0 表示用原始地址，>0 时给地址追加 r=尝试号。 */
  attempt: number;
  status: ImageStatus;
  /** 成功加载过的宽高比（宽/高）；失败重试时沿用已知高度，未加载过则预留 4∶3。 */
  ratio: number | null;
}

export type ImageLoadMap = Record<string, ImageEntry>;

export const INITIAL_IMAGE_ENTRY: ImageEntry = { attempt: 0, status: 'loading', ratio: null };

/** 资源键：题目 + 预览/全屏 + 原始地址。预览与高清即使地址相同也各自独立。 */
export function imageResourceKey(itemId: string, surface: ImageSurface, url: string): string {
  return `${itemId}|${surface}|${url}`;
}

export function imageEntry(map: ImageLoadMap, key: string): ImageEntry {
  return map[key] ?? INITIAL_IMAGE_ENTRY;
}

/** 仅给重试地址追加尝试参数，保留原有查询（s、scope、v…）与 hash；attempt<=0 时原样返回。 */
export function withAttempt(url: string, attempt: number): string {
  if (!Number.isInteger(attempt) || attempt <= 0) return url;
  const hashAt = url.indexOf('#');
  const hash = hashAt >= 0 ? url.slice(hashAt) : '';
  const base = hashAt >= 0 ? url.slice(0, hashAt) : url;
  return `${base}${base.includes('?') ? '&' : '?'}r=${attempt}${hash}`;
}

/** 加载成功：记下宽高比。旧尝试号的响应一律忽略（重试已更换 key，这里再兜底一次）。 */
export function markImageLoaded(map: ImageLoadMap, key: string, ratio: number | null, attempt: number): ImageLoadMap {
  const entry = imageEntry(map, key);
  if (entry.attempt !== attempt) return map;
  return { ...map, [key]: { ...entry, status: 'ready', ratio: ratio ?? entry.ratio } };
}

/** 加载失败：保留占位与已知高度，等待手动重试。同样忽略旧尝试号。 */
export function markImageFailed(map: ImageLoadMap, key: string, attempt: number): ImageLoadMap {
  const entry = imageEntry(map, key);
  if (entry.attempt !== attempt) return map;
  return { ...map, [key]: { ...entry, status: 'failed' } };
}

/** 只有处于失败态才递增尝试号并回到加载中；连点（已在加载中）不重复发请求。 */
export function retryImage(map: ImageLoadMap, key: string): ImageLoadMap {
  const entry = imageEntry(map, key);
  if (entry.status !== 'failed') return map;
  return { ...map, [key]: { ...entry, attempt: entry.attempt + 1, status: 'loading' } };
}

export interface ImageResource {
  attempt: number;
  status: ImageStatus;
  ratio: number | null;
  /** 实际下发地址：原始地址或带尝试参数的重试地址。 */
  src: string;
  /** 图片 key：重试递增尝试号时更换，触发重新挂载、只发一次新请求。 */
  key: string;
  onLoad: (ratio: number | null) => void;
  onError: () => void;
  retry: () => void;
}

export interface ImageLoadsApi {
  resource: (surface: ImageSurface, url: string) => ImageResource;
}

/** 详情页共用一份加载状态；按题目隔离，切题互不影响。 */
export function useImageLoads(itemId: string): ImageLoadsApi {
  const [map, setMap] = useState<ImageLoadMap>({});
  const resource = useCallback((surface: ImageSurface, url: string): ImageResource => {
    const key = imageResourceKey(itemId, surface, url);
    const entry = imageEntry(map, key);
    const attempt = entry.attempt;
    return {
      attempt,
      status: entry.status,
      ratio: entry.ratio,
      src: withAttempt(url, attempt),
      key: `${key}#${attempt}`,
      onLoad: ratio => setMap(prev => markImageLoaded(prev, key, ratio, attempt)),
      onError: () => setMap(prev => markImageFailed(prev, key, attempt)),
      retry: () => setMap(prev => retryImage(prev, key)),
    };
  }, [itemId, map]);
  return { resource };
}

/** 从 img 元素读出宽高比；未解码（naturalWidth 为 0）时返回 null。 */
export function naturalRatio(img: HTMLImageElement): number | null {
  return img.naturalWidth > 0 && img.naturalHeight > 0 ? img.naturalWidth / img.naturalHeight : null;
}
