import { describe, expect, it } from 'vitest';
import type { ItemImage } from '../../src/web/apiTypes.js';
import { compareSources, hasCompareSource, isWholeQuestionPhoto } from '../../client/src/lib/questionCompare.js';

/**
 * #344 题干编辑「对照原卷」的来源选择。用互不相同的合成地址区分顺序与种类：
 * 裁图（thumb 协议）、整页原卷（材料整页 / 旧题 scope=page）、整题照片（材料 scope=full 兜底）。
 * 这些断言能抓住的错误实现：把 scope=full 当整页、按地址排序打乱共用题干顺序、
 * 裁图预览用错尺寸（非 s=big）或高清仍带 s、重建地址丢掉查询参数、无来源仍显示入口、把裁图标成整题。
 */

const THUMB = '/s/img/item/itm_compare0000001?s=thumb';
const page = (assetId: string): ItemImage => ({
  url: `/s/materials/assets/${assetId}/image?s=big`,
  fullUrl: `/s/materials/assets/${assetId}/image`,
  title: '原图',
});
// 故意用反字母序的两页：若实现按地址/assetId 排序就会暴露。
const pageZeta = page('page-zeta');
const pageAlpha = page('page-alpha');
const legacyPage: ItemImage = {
  url: '/s/img/item/itm_compare0000001?scope=page&s=big',
  fullUrl: '/s/img/item/itm_compare0000001?scope=page',
  title: '原图',
};
const whole: ItemImage = {
  url: '/s/img/item/itm_compare0000001?scope=full&s=big',
  fullUrl: '/s/img/item/itm_compare0000001?scope=full',
  title: '整题照片',
};

describe('compareSources：题目裁图', () => {
  it('预览按现有协议用 s=big，高清走去掉显示尺寸的原图地址，标注为裁图而非整题', () => {
    const { crop } = compareSources(THUMB, []);
    expect(crop).toEqual({
      url: '/s/img/item/itm_compare0000001?s=big',
      fullUrl: '/s/img/item/itm_compare0000001',
      title: '题目裁图',
    });
  });

  it('切换尺寸时保留其余查询参数，不从零重建地址', () => {
    const { crop } = compareSources('/s/img/item/itm_compare0000002?s=thumb&v=abc', []);
    expect(crop?.url).toBe('/s/img/item/itm_compare0000002?s=big&v=abc');
  });

  it('没有 thumb 时裁图为 null', () => {
    expect(compareSources(null, []).crop).toBeNull();
    expect(compareSources('', []).crop).toBeNull();
  });
});

describe('compareSources：整页原卷与整题照片分列', () => {
  it('整页保持 data.images 既有顺序（含共用题干页），不按地址重排', () => {
    const { pages } = compareSources(THUMB, [pageZeta, pageAlpha]);
    expect(pages).toEqual([pageZeta, pageAlpha]);
  });

  it('旧题 scope=page 是整页原卷；scope=full 是整题照片，不算整页', () => {
    const { pages, wholeQuestion } = compareSources(THUMB, [legacyPage, whole]);
    expect(pages).toEqual([legacyPage]);
    expect(wholeQuestion).toEqual(whole);
    expect(isWholeQuestionPhoto(legacyPage)).toBe(false);
    expect(isWholeQuestionPhoto(whole)).toBe(true);
  });

  it('scope 按查询参数精确匹配：scope=fullpage、xscope=full、路径里的 scope=full 都不算整题照片', () => {
    const notWhole: ItemImage[] = [
      { url: '/s/img/item/itm_compare0000001?scope=fullpage&s=big', fullUrl: '/s/img/item/itm_compare0000001?scope=fullpage', title: '原图' },
      { url: '/s/img/item/itm_compare0000001?xscope=full&s=big', fullUrl: '/s/img/item/itm_compare0000001?xscope=full', title: '原图' },
      { url: '/s/materials/assets/scope=full/image?s=big', fullUrl: '/s/materials/assets/scope=full/image', title: '原图' },
    ];
    for (const image of notWhole) expect(isWholeQuestionPhoto(image)).toBe(false);
    expect(compareSources(THUMB, notWhole).pages).toEqual(notWhole);
    expect(isWholeQuestionPhoto({ url: '/s/img/item/itm_compare0000001?v=abc&scope=full&s=big', fullUrl: '/s/img/item/itm_compare0000001?v=abc&scope=full', title: '整题照片' })).toBe(true);
  });

  it('scope=full 即使混在整页中间也被剔出整页列表，单独作为整题照片', () => {
    const { pages, wholeQuestion } = compareSources(THUMB, [pageZeta, whole, pageAlpha]);
    expect(pages).toEqual([pageZeta, pageAlpha]);
    expect(wholeQuestion).toEqual(whole);
  });

  it('只有整题照片（材料无片段兜底）时整页为空，但仍有可对照来源', () => {
    const sources = compareSources(THUMB, [whole]);
    expect(sources.pages).toEqual([]);
    expect(sources.wholeQuestion).toEqual(whole);
    expect(sources.crop).not.toBeNull();
    expect(hasCompareSource(sources)).toBe(true);
  });
});

describe('hasCompareSource：入口显隐', () => {
  it('裁图、整页、整题照片任一存在即显示入口', () => {
    expect(hasCompareSource(compareSources(THUMB, []))).toBe(true);
    expect(hasCompareSource(compareSources(null, [pageZeta]))).toBe(true);
    expect(hasCompareSource(compareSources(null, [whole]))).toBe(true);
  });

  it('三者皆无（无图题）时隐藏入口', () => {
    const sources = compareSources(null, []);
    expect(sources).toEqual({ crop: null, pages: [], wholeQuestion: null });
    expect(hasCompareSource(sources)).toBe(false);
  });
});
