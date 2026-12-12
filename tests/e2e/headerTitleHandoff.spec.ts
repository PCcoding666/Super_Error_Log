/**
 * #305 — 大标题滚出后再显示导航标题：详情 / 设置 / 录入共用 useHeaderCollapse，
 * 交接只发生在同坐标系实测的大标题下沿与导航下沿的交点，不叠加内容区偏移、不写死 44/42。
 * 全部走临时端口的合成邀请网关（materialGateway），不依赖固定端口服务器；数据均为合成。
 */
import { expect, test as base, type Page } from '@playwright/test';
import sharp from 'sharp';
import type { ItemDetailResponse } from '../../src/web/apiTypes.js';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';

async function login(page: Page, g: MaterialGateway): Promise<void> {
  await page.goto(g.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(g.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).tap();
  await page.getByRole('button', { name: '初中', exact: true }).tap();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

async function uploadSynthetic(page: Page): Promise<void> {
  await page.locator('#home-capture-input').setInputFiles({
    name: 'synthetic.jpg', mimeType: 'image/jpeg',
    buffer: await sharp({ create: { width: 700, height: 990, channels: 3, background: '#faf7eb' } }).jpeg().toBuffer(),
  });
  await expect(page.getByTestId('pick-candidate')).toHaveCount(1, { timeout: 30_000 });
}

const test = base.extend<{ g: MaterialGateway; entered: Page; uploaded: Page }>({
  g: async ({}, use) => {
    const gateway = await materialGateway({ pages: [{ parts: [
      { role: 'question', number: '1', text: '解方程 3(x − 2) = 12，求 x 的值。' },
    ] }] });
    try { await use(gateway); } finally { await gateway.close(); }
  },
  // 已收录一题：详情 / 设置用。
  entered: async ({ page, g }, use) => {
    await login(page, g);
    await uploadSynthetic(page);
    await page.getByTestId('pick-checkbox').tap();
    await page.getByTestId('pick-submit').tap();
    await expect(page.getByTestId('intake-question')).toHaveCount(1, { timeout: 20_000 });
    await page.getByTestId('intake-done').tap();
    await expect(page.getByTestId('item-card')).toHaveCount(1);
    await use(page);
  },
  // 上传未收录：录入页留着当前批次卡片，内容足够滚动（收录完后录入页几乎无可滚内容）。
  uploaded: async ({ page, g }, use) => {
    await login(page, g);
    await uploadSynthetic(page);
    await use(page);
  },
});

test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
test.setTimeout(120_000);

type NavState = {
  isScrolled: boolean; opacity: string; visibility: string; pointerEvents: string; ariaHidden: string | null;
  navText: string; toolbarBg: string; blur: string; transitionDuration: string;
  titleBottom: number; titleHeight: number; headerBottom: number; scrollTop: number; maxScroll: number;
};

async function readNav(page: Page, contentClass: string, titleSelector: string): Promise<NavState> {
  return page.evaluate(async ({ cls, sel }) => {
    const active = [...document.querySelectorAll('.ion-page:not(.ion-page-hidden)')].pop()!;
    const content = active.querySelector(`ion-content.${cls}`) as HTMLElement & { getScrollElement: () => Promise<HTMLElement> };
    const scroller = await content.getScrollElement();
    const header = active.querySelector('ion-header.ios-nav-header') as HTMLElement;
    const title = active.querySelector(sel) as HTMLElement;
    const navTitle = header.querySelector('ion-title') as HTMLElement;
    const toolbar = header.querySelector('ion-toolbar') as HTMLElement;
    const background = toolbar.shadowRoot?.querySelector('.toolbar-background') as HTMLElement | null;
    const headerStyle = getComputedStyle(header);
    const titleRect = title.getBoundingClientRect();
    return {
      isScrolled: header.classList.contains('is-scrolled'),
      opacity: getComputedStyle(navTitle).opacity,
      visibility: headerStyle.visibility,
      pointerEvents: headerStyle.pointerEvents,
      ariaHidden: header.getAttribute('aria-hidden'),
      navText: navTitle.textContent?.trim() ?? '',
      toolbarBg: background ? getComputedStyle(background).backgroundColor : '',
      blur: getComputedStyle(toolbar).backdropFilter || getComputedStyle(toolbar).getPropertyValue('-webkit-backdrop-filter'),
      transitionDuration: getComputedStyle(navTitle).transitionDuration,
      titleBottom: titleRect.bottom,
      titleHeight: titleRect.height,
      headerBottom: header.getBoundingClientRect().bottom,
      scrollTop: scroller.scrollTop,
      maxScroll: scroller.scrollHeight - scroller.clientHeight,
    };
  }, { cls: contentClass, sel: titleSelector });
}

async function scrollContent(page: Page, contentClass: string, top: number): Promise<void> {
  await page.evaluate(async ({ cls, y }) => {
    const active = [...document.querySelectorAll('.ion-page:not(.ion-page-hidden)')].pop()!;
    const content = active.querySelector(`ion-content.${cls}`) as HTMLElement & { getScrollElement: () => Promise<HTMLElement> };
    (await content.getScrollElement()).scrollTop = y;
  }, { cls: contentClass, y: top });
}

/** 实测交点：回到顶部时大标题下沿到导航下沿的距离，就是要滚过的像素数。 */
async function handoffScroll(page: Page, contentClass: string, titleSelector: string): Promise<number> {
  await scrollContent(page, contentClass, 0);
  const state = await readNav(page, contentClass, titleSelector);
  return state.titleBottom - state.headerBottom;
}

async function expectOnlyLargeTitle(page: Page, contentClass: string, titleSelector: string): Promise<void> {
  await expect.poll(() => readNav(page, contentClass, titleSelector), { timeout: 4000 }).toMatchObject({ isScrolled: false, opacity: '0' });
  const state = await readNav(page, contentClass, titleSelector);
  expect(state.titleBottom).toBeGreaterThan(state.headerBottom);
}

async function expectNavTakenOver(page: Page, contentClass: string, titleSelector: string): Promise<void> {
  await expect.poll(() => readNav(page, contentClass, titleSelector), { timeout: 4000 }).toMatchObject({ isScrolled: true, opacity: '1' });
}

async function openDetail(page: Page): Promise<void> {
  await page.getByTestId('item-card').first().tap();
  await expect(page.getByTestId('question-text')).toBeVisible();
  await page.waitForTimeout(500); // 入场动画结束，避免量到过渡中的几何
}

/** Chromium 实测安全区（env(safe-area-inset-*)），导航与内容偏移都会跟着变。 */
async function setSafeArea(page: Page, top: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top, bottom: 0, left: 0, right: 0 } });
}

async function expectBackHome(page: Page, testId: string): Promise<void> {
  await page.getByTestId(testId).tap();
  await expect.poll(() => new URL(page.url()).pathname).toMatch(/^\/s\/?$/);
}

/** 站内跳转用 origin 拼路径：完成收录后地址是 /s（无尾斜杠），不能靠正则替换。 */
function appUrl(page: Page, path: string): string {
  return new URL(page.url()).origin + path;
}

test('详情：0/3/21px 只有大标题，滚过实测交点小标题接管，反向无闪烁，顶部返回可达', async ({ entered: page }) => {
  await openDetail(page);
  const largeTitle = await page.locator('.item-title').textContent();
  await expectOnlyLargeTitle(page, 'item', '.item-title');
  for (const y of [3, 21]) {
    await scrollContent(page, 'item', y);
    await expectOnlyLargeTitle(page, 'item', '.item-title');
  }
  const handoff = await handoffScroll(page, 'item', '.item-title');
  expect(handoff).toBeGreaterThan(21); // 默认详情的真实交点在 21px 之后，不是滚 3px 就交接
  await scrollContent(page, 'item', Math.ceil(handoff) - 2);
  await expectOnlyLargeTitle(page, 'item', '.item-title');
  await scrollContent(page, 'item', Math.ceil(handoff));
  await expectNavTakenOver(page, 'item', '.item-title');
  expect((await readNav(page, 'item', '.item-title')).navText).toBe(largeTitle?.trim());
  // 反向：逐步滚回顶部，is-scrolled 只允许一次 true→false，不允许来回翻转。
  await scrollContent(page, 'item', Math.ceil(handoff) + 10);
  await expectNavTakenOver(page, 'item', '.item-title');
  const sequence: boolean[] = [];
  for (let step = 8; step >= 0; step -= 1) {
    await scrollContent(page, 'item', Math.round((Math.ceil(handoff) + 10) * step / 8));
    await page.waitForTimeout(60);
    sequence.push((await readNav(page, 'item', '.item-title')).isScrolled);
  }
  expect(sequence.map(Number).join('')).toMatch(/^1*0*$/);
  await expectOnlyLargeTitle(page, 'item', '.item-title');
  for (let sample = 0; sample < 4; sample += 1) {
    await page.waitForTimeout(80);
    expect(await readNav(page, 'item', '.item-title')).toMatchObject({ isScrolled: false, opacity: '0' });
  }
  // 顶部导航透明但返回按钮仍可点；重入详情后仍从「只有大标题」开始。
  await expectBackHome(page, 'back-link');
  await openDetail(page);
  await expectOnlyLargeTitle(page, 'item', '.item-title');
});

test('详情：安全区 0→47→0 都按含安全区的实际下沿交接，不重复计算导航高度', async ({ entered: page }) => {
  await openDetail(page);
  await setSafeArea(page, 47);
  await expect.poll(async () => (await readNav(page, 'item', '.item-title')).headerBottom, { timeout: 4000 }).toBe(91);
  await expectOnlyLargeTitle(page, 'item', '.item-title');
  for (const y of [3, 21]) {
    await scrollContent(page, 'item', y);
    await expectOnlyLargeTitle(page, 'item', '.item-title');
  }
  const handoff = await handoffScroll(page, 'item', '.item-title');
  expect(handoff).toBeGreaterThan(21);
  await scrollContent(page, 'item', Math.ceil(handoff));
  await expectNavTakenOver(page, 'item', '.item-title');
  await scrollContent(page, 'item', 0);
  await expectOnlyLargeTitle(page, 'item', '.item-title');
  // 安全区收回后重新测量：导航下沿回到 44，交点随实测几何不变。
  await setSafeArea(page, 0);
  await expect.poll(async () => (await readNav(page, 'item', '.item-title')).headerBottom, { timeout: 4000 }).toBe(44);
  await expectOnlyLargeTitle(page, 'item', '.item-title');
  await scrollContent(page, 'item', Math.ceil(handoff));
  await expectNavTakenOver(page, 'item', '.item-title');
});

test('详情：大字长标题换行后交点推后，42px 仍只有大标题，按实测交点交接', async ({ entered: page }) => {
  const longChapter = '含参数的二次函数动轴定区间最值讨论'.repeat(3);
  await page.route('**/s/api/items/*', async route => {
    const response = await route.fetch();
    const detail: ItemDetailResponse = await response.json();
    detail.item.chapter = longChapter;
    detail.category.chapter = longChapter;
    await route.fulfill({ response, json: detail });
  });
  await page.setViewportSize({ width: 390, height: 600 });
  await openDetail(page);
  await page.addStyleTag({ content: '.item-title { font-size: 40px; line-height: 1.2; }' });
  await expect(page.locator('.item-title')).toHaveText(longChapter);
  const state = await readNav(page, 'item', '.item-title');
  expect(state.titleHeight).toBeGreaterThan(100); // 确实换行了
  const handoff = await handoffScroll(page, 'item', '.item-title');
  expect(handoff).toBeGreaterThan(42); // 交点随真实几何推后，42 不再是阈值
  await scrollContent(page, 'item', 42);
  await expectOnlyLargeTitle(page, 'item', '.item-title');
  await scrollContent(page, 'item', Math.ceil(handoff));
  await expectNavTakenOver(page, 'item', '.item-title');
  expect((await readNav(page, 'item', '.item-title')).navText).toBe(longChapter);
  // 视口变窄 → 标题换行更多、交点推后：同一滚动位置要重测回「只有大标题」；恢复宽度再重测回接管。
  await page.setViewportSize({ width: 320, height: 600 });
  expect((await readNav(page, 'item', '.item-title')).titleHeight).toBeGreaterThan(state.titleHeight);
  await expectOnlyLargeTitle(page, 'item', '.item-title');
  await page.setViewportSize({ width: 390, height: 600 });
  await expectNavTakenOver(page, 'item', '.item-title');
  await scrollContent(page, 'item', 0);
  await expectOnlyLargeTitle(page, 'item', '.item-title');
});

test('设置：短视口加大字，0/3/21/42px 只有大标题，实测交点（晚于详情）处接管并可返回', async ({ entered: page }) => {
  await page.setViewportSize({ width: 390, height: 420 });
  await page.goto(appUrl(page, '/s/me'));
  await expect(page.getByTestId('student-grade')).toBeVisible();
  await page.addStyleTag({ content: '.page-title { font-size: 44px; }' });
  await page.waitForTimeout(300);
  const handoff = await handoffScroll(page, 'settings', '.page-title');
  expect(handoff).toBeGreaterThan(42); // 设置大标题下沿更低，交点晚于详情
  expect((await readNav(page, 'settings', '.page-title')).maxScroll).toBeGreaterThanOrEqual(Math.ceil(handoff));
  await expectOnlyLargeTitle(page, 'settings', '.page-title');
  for (const y of [3, 21, 42]) {
    await scrollContent(page, 'settings', y);
    await expectOnlyLargeTitle(page, 'settings', '.page-title');
  }
  await scrollContent(page, 'settings', Math.ceil(handoff));
  await expectNavTakenOver(page, 'settings', '.page-title');
  expect((await readNav(page, 'settings', '.page-title')).navText).toBe('设置');
  await scrollContent(page, 'settings', 21);
  await expectOnlyLargeTitle(page, 'settings', '.page-title');
  await scrollContent(page, 'settings', 0);
  await expectOnlyLargeTitle(page, 'settings', '.page-title');
  await expectBackHome(page, 'back-link');
});

test('录入：悬浮栏收起不拦触控，0/3/21px 隐藏、42px 展开可返回，回滚重新隐藏', async ({ uploaded: page }) => {
  // 上传后已在 /s/new，照片在当前批次里（内存批次未丢），内容足够滚动；短视口保证可滚过交点。
  await page.setViewportSize({ width: 390, height: 380 });
  await expect(page.getByTestId('pick-candidate')).toBeVisible();
  await expect(page.locator('.intake-top h1')).toBeVisible();
  await page.waitForTimeout(300);
  const hidden = await readNav(page, 'intake', '.intake-top h1');
  // 初始 aria-hidden 会被 ion-header 收进 shadow（宿主属性被摘掉），收起的可达性由 visibility/pointer-events 保证。
  expect(hidden).toMatchObject({ isScrolled: false, visibility: 'hidden', pointerEvents: 'none' });
  expect(hidden.ariaHidden).not.toBe('false');
  expect(hidden.maxScroll).toBeGreaterThanOrEqual(42);
  expect(await page.evaluate(() => !!document.elementFromPoint(195, 22)?.closest('ion-header.ios-nav-header'))).toBe(false);
  const handoff = await handoffScroll(page, 'intake', '.intake-top h1');
  expect(handoff).toBeGreaterThan(21);
  expect(handoff).toBeLessThan(42); // 录入交点早于详情：42px 时已接管
  for (const y of [3, 21]) {
    await scrollContent(page, 'intake', y);
    await expect.poll(() => readNav(page, 'intake', '.intake-top h1'), { timeout: 4000 }).toMatchObject({ isScrolled: false, visibility: 'hidden', pointerEvents: 'none' });
  }
  await scrollContent(page, 'intake', 42);
  await expect.poll(() => readNav(page, 'intake', '.intake-top h1'), { timeout: 4000 }).toMatchObject({ isScrolled: true, opacity: '1', visibility: 'visible', pointerEvents: 'auto' });
  expect(await page.evaluate(() => !!document.elementFromPoint(195, 22)?.closest('ion-header.ios-nav-header'))).toBe(true);
  await expectBackHome(page, 'intake-back');
  // SPA 历史返回重入（不整页刷新，上传批次仍在）：状态必须与重入后的实际几何一致；回滚到顶部重新隐藏、不拦触控。
  await page.goBack();
  await expect(page.locator('.intake-top h1')).toBeVisible();
  await expect(page.getByTestId('pick-candidate')).toBeVisible();
  await page.waitForTimeout(300);
  const reentered = await readNav(page, 'intake', '.intake-top h1');
  expect(reentered.isScrolled).toBe(reentered.titleBottom <= reentered.headerBottom);
  await scrollContent(page, 'intake', 0);
  await expect.poll(() => readNav(page, 'intake', '.intake-top h1'), { timeout: 4000 }).toMatchObject({ isScrolled: false, visibility: 'hidden', pointerEvents: 'none' });
  expect(await page.evaluate(() => !!document.elementFromPoint(195, 22)?.closest('ion-header.ios-nav-header'))).toBe(false);
});

test('录入：安全区 47 时交点提前到约 21px，21px 接管而 3px 不接管', async ({ uploaded: page }) => {
  await page.setViewportSize({ width: 390, height: 380 });
  await expect(page.getByTestId('pick-candidate')).toBeVisible();
  await expect(page.locator('.intake-top h1')).toBeVisible();
  await setSafeArea(page, 47);
  await expect.poll(async () => (await readNav(page, 'intake', '.intake-top h1')).headerBottom, { timeout: 4000 }).toBe(91);
  const handoff = await handoffScroll(page, 'intake', '.intake-top h1');
  expect(handoff).toBeGreaterThan(3);
  expect(handoff).toBeLessThan(21); // 含安全区的实际交点早于详情，不套用「21px 只有大标题」
  expect((await readNav(page, 'intake', '.intake-top h1')).maxScroll).toBeGreaterThanOrEqual(21);
  await scrollContent(page, 'intake', 3);
  await expect.poll(() => readNav(page, 'intake', '.intake-top h1'), { timeout: 4000 }).toMatchObject({ isScrolled: false, visibility: 'hidden' });
  await scrollContent(page, 'intake', 21);
  await expect.poll(() => readNav(page, 'intake', '.intake-top h1'), { timeout: 4000 }).toMatchObject({ isScrolled: true, visibility: 'visible', opacity: '1' });
  await scrollContent(page, 'intake', 0);
  await expect.poll(() => readNav(page, 'intake', '.intake-top h1'), { timeout: 4000 }).toMatchObject({ isScrolled: false, visibility: 'hidden' });
});

test('保留既有 260px 断言：滚过交点后毛玻璃紧凑标题，深色与增强对比回退不变', async ({ entered: page }) => {
  await openDetail(page);
  const chapter = (await page.locator('.item-title').textContent())?.trim() ?? '';
  await expect.poll(() => readNav(page, 'item', '.item-title')).toMatchObject({ isScrolled: false, opacity: '0', toolbarBg: 'rgba(0, 0, 0, 0)' });
  await scrollContent(page, 'item', 260);
  await expect.poll(() => readNav(page, 'item', '.item-title')).toMatchObject({
    isScrolled: true, opacity: '1', navText: chapter, toolbarBg: 'rgba(242, 242, 247, 0.78)',
  });
  expect((await readNav(page, 'item', '.item-title')).blur).toContain('blur(20px)');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(() => readNav(page, 'item', '.item-title')).toMatchObject({ toolbarBg: 'rgba(28, 28, 30, 0.78)' });
  await page.emulateMedia({ contrast: 'more' });
  await expect.poll(() => readNav(page, 'item', '.item-title')).toMatchObject({ toolbarBg: 'rgb(0, 0, 0)', blur: 'none' });
  await page.emulateMedia({ colorScheme: 'light', contrast: 'no-preference' });
  // 滚动接管状态下返回按钮依旧可达。
  await expectBackHome(page, 'back-link');
});

test('减少动态效果：交点处无过渡直接切换，详情与录入一致', async ({ entered: page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openDetail(page);
  expect((await readNav(page, 'item', '.item-title')).transitionDuration).toBe('0s');
  const handoff = await handoffScroll(page, 'item', '.item-title');
  await scrollContent(page, 'item', Math.ceil(handoff));
  await page.waitForTimeout(80);
  expect(await readNav(page, 'item', '.item-title')).toMatchObject({ isScrolled: true, opacity: '1' });
  await scrollContent(page, 'item', 0);
  await page.waitForTimeout(80);
  expect(await readNav(page, 'item', '.item-title')).toMatchObject({ isScrolled: false, opacity: '0' });
  await page.goto(appUrl(page, '/s/new'));
  await expect(page.locator('.intake-top h1')).toBeVisible();
  expect((await readNav(page, 'intake', '.intake-top h1')).transitionDuration).toBe('0s');
});
