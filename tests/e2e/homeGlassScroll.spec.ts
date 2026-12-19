import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { materialGateway } from '../helpers/materialGateway.js';

test.use({
  viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
});

// launchOptions 是 worker 级配置，两种浏览器启动参数要分开，不能在 describe 内用 test.use 覆盖。
// #350: 首页工具栏与搜索浮钮不再走 WebGL Liquid Glass。GPU 可用（SwiftShader）与禁用 WebGL
// 两种启动参数下都必须是实心 Ionic 控件：无玻璃宿主/画布、无毛玻璃、热区达标。
const gpuTest = test.extend({
  // 无独显的 CI 也提供真实 WebGL2，证明「GPU 可用也不上玻璃」。
  launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] },
});
const fallbackTest = test.extend({ launchOptions: { args: ['--disable-webgl'] } });

/** 读首页工具栏 / 搜索钮的表面与热区。Ionic 的实际点按面是 shadow DOM 里的 .button-native。 */
async function readControls(page: Page) {
  return page.evaluate(() => {
    const surface = (el: Element | null | undefined) => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, blur: cs.backdropFilter || cs.getPropertyValue('-webkit-backdrop-filter') };
    };
    const box = (el: Element | null | undefined) => {
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    };
    const native = (testid: string) => document.querySelector(`[data-testid="${testid}"]`)?.shadowRoot?.querySelector('.button-native') ?? null;
    const search = document.querySelector('ion-fab-button.corner-search');
    const searchNative = search?.shadowRoot?.querySelector('.button-native') ?? null;
    return {
      capsule: surface(document.querySelector('.capsule')),
      search: surface(searchNative),
      filters: box(native('notebook-filters')),
      settings: box(native('settings-link')),
      searchBox: box(searchNative),
      glassHosts: document.querySelectorAll('ion-content.home [data-glass-host]').length,
      glassCanvases: document.querySelectorAll('ion-content.home canvas').length,
      glassClasses: document.querySelectorAll('.home-glass-capsule, .home-glass-search, .capsule.is-glass').length,
    };
  });
}

/** 实心表面 + 无玻璃 + 热区：筛选/设置 ≥44×44，搜索保持 52×52。 */
async function expectSolid(page: Page, scheme: 'light' | 'dark'): Promise<void> {
  const bg = scheme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(44, 44, 46)';
  await expect.poll(() => readControls(page)).toMatchObject({
    capsule: { bg, blur: 'none' },
    search: { bg, blur: 'none' },
    glassHosts: 0,
    glassCanvases: 0,
    glassClasses: 0,
  });
  const controls = await readControls(page);
  for (const control of [controls.filters, controls.settings]) {
    expect(control?.width ?? 0).toBeGreaterThanOrEqual(44);
    expect(control?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
  expect(Math.round(controls.searchBox?.width ?? 0)).toBe(52);
  expect(Math.round(controls.searchBox?.height ?? 0)).toBe(52);
}

gpuTest('首页工具栏与搜索钮始终实心：骨架、加载后、强色带上滚动、明暗与高对比', async ({ page }) => {
  const gateway = await materialGateway();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    // 扣住首屏所有并发取数，避免其中一个响应先结束骨架状态。
    const notebook = (url: URL) => url.pathname === '/s/api/notebook';
    await page.route(notebook, async route => { await held; await route.continue(); });
    await page.goto(gateway.base + '/s/');
    await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
    await page.getByRole('button', { name: '进入我的错题本' }).tap();
    const requested = page.waitForRequest(request => notebook(new URL(request.url())));
    await page.getByRole('button', { name: '初中', exact: true }).tap();
    await requested;
    await expect(page.getByTestId('home-skeleton')).toBeVisible({ timeout: 15_000 });
    // 骨架阶段控件已可用：实心、无玻璃画布；trial 点按只验证可点，不触发导航。
    await expectSolid(page, 'light');
    for (const id of ['notebook-filters', 'settings-link', 'corner-search']) {
      await page.getByTestId(id).tap({ trial: true });
    }
    release();
    await expect(page.getByTestId('empty-notebook')).toBeVisible();
    // GPU 确实可用，但首页不再创建任何 WebGL 表面。
    expect(await page.evaluate(() => document.createElement('canvas').getContext('webgl2') !== null)).toBe(true);
    await expectSolid(page, 'light');

    // 先把两块纯色内容放在屏外，之后只动 Ionic 的真实滚动层：工具栏压红带、搜索钮压蓝带。
    const home = page.locator('ion-content.home');
    await home.evaluate(el => {
      const spacer = document.createElement('div');
      spacer.style.height = '100vh';
      el.append(spacer);
      for (const color of ['red', 'blue']) {
        const band = document.createElement('div');
        band.style.cssText = `height: 50vh; background: ${color}`;
        band.dataset.band = color;
        el.append(band);
      }
    });
    const top = await home.evaluate(el => {
      const scroller = el.shadowRoot!.querySelector<HTMLElement>('.inner-scroll')!;
      scroller.scrollTop += el.querySelector('[data-band="red"]')!.getBoundingClientRect().top;
      return scroller.scrollTop;
    });
    expect(top).toBeGreaterThan(844);
    // 滚动发生在 Ionic 内层而不是窗口；强色带确实垫在两个控件下面。
    expect(await page.evaluate(() => scrollY)).toBe(0);
    const bandsUnder = await page.evaluate(() => {
      const red = document.querySelector('[data-band="red"]')!.getBoundingClientRect();
      const blue = document.querySelector('[data-band="blue"]')!.getBoundingClientRect();
      const cap = document.querySelector('.capsule')!.getBoundingClientRect();
      const fab = document.querySelector('ion-fab-button.corner-search')!.getBoundingClientRect();
      return {
        redUnderCapsule: red.top <= cap.top && red.bottom >= cap.bottom,
        blueUnderSearch: blue.top <= fab.top && blue.bottom >= fab.bottom,
      };
    });
    expect(bandsUnder).toEqual({ redUnderCapsule: true, blueUnderSearch: true });
    await expectSolid(page, 'light');

    // 行为证明：直接取样渲染像素。半透明或毛玻璃会让红/蓝带透进控件；实心白保持白。
    // 胶囊中心落在两枚透明按钮之间；搜索钮取圆内、图标上方的一点。
    const capsuleBox = (await page.locator('.capsule').boundingBox())!;
    const searchBox = (await page.getByTestId('corner-search').boundingBox())!;
    const samplePixel = async (x: number, y: number) => {
      const shot = await page.screenshot({ clip: { x, y, width: 1, height: 1 } });
      const data = await sharp(shot).raw().toBuffer();
      return { r: data[0] ?? 0, g: data[1] ?? 0, b: data[2] ?? 0 };
    };
    const overRed = await samplePixel(capsuleBox.x + capsuleBox.width / 2, capsuleBox.y + capsuleBox.height / 2);
    const overBlue = await samplePixel(searchBox.x + searchBox.width / 2, searchBox.y + 7);
    expect(overRed.g).toBeGreaterThan(240);
    expect(overRed.b).toBeGreaterThan(240);
    expect(overBlue.r).toBeGreaterThan(240);
    expect(overBlue.g).toBeGreaterThan(240);

    // 深色、高对比（与减弱透明度共用同一回退块）下仍是实心，无毛玻璃。
    await page.emulateMedia({ colorScheme: 'dark' });
    await expectSolid(page, 'dark');
    await page.emulateMedia({ contrast: 'more' });
    await expectSolid(page, 'dark');
    await page.emulateMedia({ colorScheme: 'light', contrast: 'no-preference' });
    await expectSolid(page, 'light');

    // 搜索仍由直接手势打开：一次点按同步聚焦原生输入；取消后回到原滚动位置。
    await page.getByTestId('corner-search').tap();
    await expect(page.locator('ion-searchbar input')).toBeFocused();
    await expect(page.locator('.capsule')).toBeHidden();
    await page.locator('ion-searchbar').getByRole('button', { name: '取消' }).tap();
    await expect(home.locator('.inner-scroll')).toHaveJSProperty('scrollTop', top);
    await expect(page.locator('.capsule')).toBeVisible();
    // 滚动之后设置与筛选入口照常可用。
    await page.getByTestId('settings-link').tap({ trial: true });
    await page.getByTestId('notebook-filters').tap();
    await expect(page.locator('ion-popover.filter-popover')).toBeVisible();
  } finally {
    release();
    await gateway.close();
  }
});

fallbackTest('禁用 WebGL 后，首页内滚动仍可用实心的 Ionic 工具栏和搜索', async ({ page }) => {
  const gateway = await materialGateway();
  try {
    await page.goto(gateway.base + '/s/');
    await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
    await page.getByRole('button', { name: '进入我的错题本' }).tap();
    await page.getByRole('button', { name: '初中', exact: true }).tap();
    await expect(page.getByTestId('empty-notebook')).toBeVisible();
    expect(await page.evaluate(() => document.createElement('canvas').getContext('webgl2') === null)).toBe(true);
    const home = page.locator('ion-content.home');
    await expect(home.locator('[data-glass-host]')).toHaveCount(0);
    await expect(home.locator('.capsule ion-button')).toHaveCount(2);
    await expectSolid(page, 'light');
    const search = home.locator('ion-fab-button[data-testid="corner-search"]');
    const scroller = home.locator('.inner-scroll');
    await home.evaluate(el => {
      const spacer = document.createElement('div');
      spacer.style.height = '200vh';
      el.append(spacer);
    });
    await scroller.evaluate(el => { el.scrollTop = 930; });
    await expect(scroller).toHaveJSProperty('scrollTop', 930);
    await expect(search).toBeInViewport();
    await expectSolid(page, 'light');
    await search.tap();
    await expect(home.locator('ion-searchbar input')).toBeFocused();
    await home.locator('ion-searchbar').getByRole('button', { name: '取消' }).tap();
    await expect(scroller).toHaveJSProperty('scrollTop', 930);
    await home.getByTestId('settings-link').tap({ trial: true });
    await home.getByTestId('notebook-filters').tap();
    await expect(page.locator('ion-popover.filter-popover')).toBeVisible();
    // 收起菜单后切深色：同样实心、无毛玻璃。
    await page.locator('ion-popover.filter-popover ion-backdrop').click();
    await expect(page.locator('ion-popover.filter-popover')).toBeHidden();
    await page.emulateMedia({ colorScheme: 'dark' });
    await expectSolid(page, 'dark');
  } finally {
    await gateway.close();
  }
});
