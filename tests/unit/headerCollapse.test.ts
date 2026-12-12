/** #305 — 大标题与导航标题按实际交点交接：判定只用同坐标系实测下沿，与内容区偏移、固定 44 无关。 */
import { describe, expect, it } from 'vitest';
import { navTitleTakesOver } from '../../client/src/lib/useHeaderCollapse.js';

// 下沿数值来自 Chromium 390×844 合成详情页的实测几何（getBoundingClientRect().bottom，px）：
// 详情大标题初始下沿 85.6、导航下沿 44；安全区 47 时两者各加 47。设置 / 录入按各自字号与偏移推算。
describe('navTitleTakesOver（实际下沿交接）', () => {
  it('默认详情：0/3/21px 只有大标题，实测交点约 41.6px 处才交接，不是固定 42', () => {
    const headerBottom = 44;
    const titleBottom0 = 85.6;
    expect(navTitleTakesOver(titleBottom0 - 0, headerBottom)).toBe(false);
    expect(navTitleTakesOver(titleBottom0 - 3, headerBottom)).toBe(false);
    expect(navTitleTakesOver(titleBottom0 - 21, headerBottom)).toBe(false);
    expect(navTitleTakesOver(titleBottom0 - 41, headerBottom)).toBe(false);
    expect(navTitleTakesOver(titleBottom0 - 42, headerBottom)).toBe(true);
  });

  it('交点含等号边界；反向滚回交点上方立即回到大标题（双向同一阈值，无闪烁区间）', () => {
    expect(navTitleTakesOver(44, 44)).toBe(true);
    expect(navTitleTakesOver(44.5, 44)).toBe(false);
    expect(navTitleTakesOver(43.5, 44)).toBe(true);
  });

  it('详情安全区 47：两个下沿都含安全区，交点不变，3/21px 仍不交接', () => {
    const headerBottom = 91;
    const titleBottom0 = 132.6;
    expect(navTitleTakesOver(titleBottom0 - 0, headerBottom)).toBe(false);
    expect(navTitleTakesOver(titleBottom0 - 3, headerBottom)).toBe(false);
    expect(navTitleTakesOver(titleBottom0 - 21, headerBottom)).toBe(false);
    expect(navTitleTakesOver(titleBottom0 - 42, headerBottom)).toBe(true);
  });

  it('设置：大标题下沿更低（交点约 48.8px），42px 时仍只有大标题', () => {
    const headerBottom = 44;
    const titleBottom0 = 92.8;
    expect(navTitleTakesOver(titleBottom0 - 42, headerBottom)).toBe(false);
    expect(navTitleTakesOver(titleBottom0 - 49, headerBottom)).toBe(true);
  });

  it('录入悬浮导航：交点约 36.8px 早于详情，42px 交接、21px 不交接', () => {
    const headerBottom = 44;
    const titleBottom0 = 80.8;
    expect(navTitleTakesOver(titleBottom0 - 21, headerBottom)).toBe(false);
    expect(navTitleTakesOver(titleBottom0 - 42, headerBottom)).toBe(true);
  });

  it('录入安全区 47：交点提前到约 20.8px，21px 即交接（不套用详情预期）', () => {
    const headerBottom = 91;
    const titleBottom0 = 111.8;
    expect(navTitleTakesOver(titleBottom0 - 3, headerBottom)).toBe(false);
    expect(navTitleTakesOver(titleBottom0 - 21, headerBottom)).toBe(true);
  });

  it('大字长标题换行把交点推后：42px 仍只有大标题，滚过实测交点才交接', () => {
    const headerBottom = 44;
    const titleBottom0 = 208.4; // 40px 字号、三行换行后的大标题
    expect(navTitleTakesOver(titleBottom0 - 42, headerBottom)).toBe(false);
    expect(navTitleTakesOver(titleBottom0 - 164, headerBottom)).toBe(false);
    expect(navTitleTakesOver(titleBottom0 - 165, headerBottom)).toBe(true);
  });
});
