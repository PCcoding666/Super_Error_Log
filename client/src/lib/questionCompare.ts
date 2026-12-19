import type { ItemImage } from '../../../src/web/apiTypes.js';
import { originalImageUrl, withDisplaySize } from '../../../src/web/materialImageUrls.js';

/**
 * #344 题干编辑里的「对照原卷」来源选择。
 * 题目裁图来自 data.item.thumb 的同源协议（预览 s=big，高清走原图协议）；材料端点有时只给首个题干片段，
 * 甚至没有片段时 404，所以裁图可能截断、可能加载失败，不能把它当成整题。
 * 整页原卷按 data.images 的既有顺序（含共用题干页）；旧题 scope=page 是整张来源页。
 * 材料 scope=full 兜底是「整题照片」（题目框并集），不是整页原卷，单独标注、不排进整页列表。
 */

export interface CompareSources {
  /** 题目裁图；没有 thumb 时为 null。预览 s=big，高清为去掉显示尺寸的原图地址。 */
  crop: ItemImage | null;
  /** 整页原卷（材料整页 / 旧题 scope=page），保持 data.images 顺序。 */
  pages: ItemImage[];
  /** 材料 scope=full 兜底的整题照片；没有时为 null。 */
  wholeQuestion: ItemImage | null;
}

/** scope=full 是整题照片（题目框并集），不是整页原卷。按查询参数精确匹配，scope=fullpage 之类不算。 */
export function isWholeQuestionPhoto(image: ItemImage): boolean {
  try {
    return new URL(image.fullUrl, 'http://local').searchParams.get('scope') === 'full';
  } catch {
    return false;
  }
}

/** 从当前题的 thumb 与 data.images 推导对照来源；不改动既有图片地址与顺序。 */
export function compareSources(thumb: string | null | undefined, images: ItemImage[]): CompareSources {
  const preview = withDisplaySize(thumb ?? null, 'big');
  const full = originalImageUrl(thumb ?? null);
  const crop = preview && full ? { url: preview, fullUrl: full, title: '题目裁图' } : null;
  const pages = images.filter(image => !isWholeQuestionPhoto(image));
  const wholeQuestion = images.find(image => isWholeQuestionPhoto(image)) ?? null;
  return { crop, pages, wholeQuestion };
}

/** 有任一来源（裁图 / 整页 / 整题照片）才显示「对照原卷」入口。 */
export function hasCompareSource(sources: CompareSources): boolean {
  return sources.crop !== null || sources.pages.length > 0 || sources.wholeQuestion !== null;
}
