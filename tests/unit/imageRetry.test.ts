import { describe, expect, it } from 'vitest';
import {
  INITIAL_IMAGE_ENTRY, imageEntry, imageResourceKey, markImageFailed, markImageLoaded, retryImage, withAttempt,
  type ImageLoadMap,
} from '../../client/src/lib/imageRetry.js';

/** #303 原图加载失败保留位置并提供重试：按题目×预览/全屏×原始地址独立管理失败与重试。 */
describe('withAttempt', () => {
  it('尝试号为 0 时用原始地址，不追加任何参数', () => {
    expect(withAttempt('/s/materials/assets/asset-a/image?s=big', 0)).toBe('/s/materials/assets/asset-a/image?s=big');
    expect(withAttempt('/s/img/item/itm_aaaaaaaaaaaaaaaa?scope=page&s=big', 0)).toBe('/s/img/item/itm_aaaaaaaaaaaaaaaa?scope=page&s=big');
  });

  it('仅给重试地址追加尝试参数，保留原有 s、scope、v', () => {
    expect(withAttempt('/s/materials/assets/asset-a/image?s=big', 1)).toBe('/s/materials/assets/asset-a/image?s=big&r=1');
    expect(withAttempt('/s/img/item/itm_bbbbbbbbbbbbbbbb?scope=page&s=big', 2)).toBe('/s/img/item/itm_bbbbbbbbbbbbbbbb?scope=page&s=big&r=2');
    expect(withAttempt('/s/materials/assets/asset-c/image?s=big&v=7', 3)).toBe('/s/materials/assets/asset-c/image?s=big&v=7&r=3');
  });

  it('无查询串时用 ? 起头，并保留 hash', () => {
    expect(withAttempt('/s/materials/assets/asset-d/image', 1)).toBe('/s/materials/assets/asset-d/image?r=1');
    expect(withAttempt('/s/img/item/itm_cccccccccccccccc?scope=full#top', 2)).toBe('/s/img/item/itm_cccccccccccccccc?scope=full&r=2#top');
  });

  it('非正整数尝试号一律按原始地址处理', () => {
    expect(withAttempt('/s/x?s=big', -1)).toBe('/s/x?s=big');
    expect(withAttempt('/s/x?s=big', 1.5)).toBe('/s/x?s=big');
  });
});

describe('imageResourceKey', () => {
  it('按题目、预览/全屏、原始地址区分；同址的预览与高清各自独立', () => {
    const preview = imageResourceKey('itm_aaaaaaaaaaaaaaaa', 'preview', '/s/materials/assets/asset-a/image?s=big');
    const full = imageResourceKey('itm_aaaaaaaaaaaaaaaa', 'full', '/s/materials/assets/asset-a/image?s=big');
    expect(preview).not.toBe(full);
    expect(imageResourceKey('itm_bbbbbbbbbbbbbbbb', 'preview', '/s/materials/assets/asset-a/image?s=big')).not.toBe(preview);
    expect(imageResourceKey('itm_aaaaaaaaaaaaaaaa', 'preview', '/s/materials/assets/asset-b/image?s=big')).not.toBe(preview);
  });

  it('答案照片与整页原图即使地址相同也按题目隔离', () => {
    const url = '/s/api/items/itm_aaaaaaaaaaaaaaaa/answer-photos/photo-1/image';
    expect(imageResourceKey('itm_aaaaaaaaaaaaaaaa', 'preview', url))
      .not.toBe(imageResourceKey('itm_bbbbbbbbbbbbbbbb', 'preview', url));
  });
});

describe('加载状态迁移', () => {
  const keyA = imageResourceKey('itm_aaaaaaaaaaaaaaaa', 'preview', '/s/materials/assets/asset-a/image?s=big');
  const keyB = imageResourceKey('itm_aaaaaaaaaaaaaaaa', 'preview', '/s/materials/assets/asset-b/image?s=big');

  it('未加载过时默认加载中、尝试号 0、无已知宽高比', () => {
    expect(imageEntry({}, keyA)).toEqual(INITIAL_IMAGE_ENTRY);
  });

  it('加载成功记下宽高比；另一张图不受影响', () => {
    let map: ImageLoadMap = {};
    map = markImageLoaded(map, keyA, 700 / 990, 0);
    expect(imageEntry(map, keyA)).toEqual({ attempt: 0, status: 'ready', ratio: 700 / 990 });
    expect(imageEntry(map, keyB)).toEqual(INITIAL_IMAGE_ENTRY);
  });

  it('加载失败保留占位与已知高度，等待手动重试', () => {
    let map: ImageLoadMap = markImageLoaded({}, keyA, 4 / 3, 0);
    map = markImageFailed(map, keyA, 0);
    expect(imageEntry(map, keyA)).toEqual({ attempt: 0, status: 'failed', ratio: 4 / 3 });
  });

  it('只有失败态点重试才递增尝试号并回到加载中，沿用已知高度', () => {
    let map: ImageLoadMap = markImageFailed({}, keyA, 0);
    map = retryImage(map, keyA);
    expect(imageEntry(map, keyA)).toEqual({ attempt: 1, status: 'loading', ratio: null });
    map = markImageLoaded(map, keyA, 0.7, 1);
    map = markImageFailed(map, keyA, 1);
    map = retryImage(map, keyA);
    expect(imageEntry(map, keyA)).toEqual({ attempt: 2, status: 'loading', ratio: 0.7 });
  });

  it('连点：加载中或已成功时再点重试不递增、不重发', () => {
    const loading = retryImage({}, keyA); // 初始加载中
    expect(loading).toEqual({});
    const ready = markImageLoaded({}, keyA, 1, 0);
    expect(retryImage(ready, keyA)).toBe(ready);
    const failed = markImageFailed({}, keyA, 0);
    const once = retryImage(failed, keyA);
    expect(retryImage(once, keyA)).toBe(once); // 第二次点已在加载中，原样返回
    expect(imageEntry(once, keyA).attempt).toBe(1);
  });

  it('忽略旧尝试号的响应：重试后旧图的成功/失败都不覆盖新状态', () => {
    let map: ImageLoadMap = retryImage(markImageFailed({}, keyA, 0), keyA); // attempt 1 loading
    map = markImageLoaded(map, keyA, 9, 0); // 旧尝试号 0 的成功
    expect(imageEntry(map, keyA)).toEqual({ attempt: 1, status: 'loading', ratio: null });
    map = markImageFailed(map, keyA, 0); // 旧尝试号 0 的失败
    expect(imageEntry(map, keyA).status).toBe('loading');
    map = markImageLoaded(map, keyA, 0.8, 1); // 当前尝试号的成功才生效
    expect(imageEntry(map, keyA)).toEqual({ attempt: 1, status: 'ready', ratio: 0.8 });
  });

  it('后台轮询整页刷新不清除失败状态：重读同一键仍是失败', () => {
    const failed = markImageFailed(markImageLoaded({}, keyA, 0.7, 0), keyA, 0);
    // 轮询只更新详情数据，不触碰加载状态 map；重读保持不变。
    expect(imageEntry(failed, keyA)).toEqual({ attempt: 0, status: 'failed', ratio: 0.7 });
    expect(imageEntry({ ...failed }, keyA).status).toBe('failed');
  });

  it('多图场景一张失败不遮挡其他图：各自独立迁移', () => {
    let map: ImageLoadMap = {};
    map = markImageFailed(map, keyA, 0);
    map = markImageLoaded(map, keyB, 1, 0);
    expect(imageEntry(map, keyA).status).toBe('failed');
    expect(imageEntry(map, keyB).status).toBe('ready');
    map = retryImage(map, keyA);
    expect(imageEntry(map, keyA).attempt).toBe(1);
    expect(imageEntry(map, keyB)).toEqual({ attempt: 0, status: 'ready', ratio: 1 });
  });
});
