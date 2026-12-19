import { expect, test } from '@playwright/test';
import { materialGateway } from '../helpers/materialGateway.js';

test.use({
  viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
});

// launchOptions 是 worker 级配置，两种浏览器启动参数要分开，不能在 describe 内用 test.use 覆盖。
const glassTest = test.extend({
  // 无独显的 CI 也走真实 WebGL2 渲染，避免只测到 CSS 降级分支。
  launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] },
});
const fallbackTest = test.extend({ launchOptions: { args: ['--disable-webgl'] } });

type GlassWindow = typeof window & {
  glassProbe: { lastUpload: number; refraction: Set<string>; reflection: Set<string> };
};

glassTest('首页骨架先提供可用控件，数据到达后玻璃折射和反射跟随 Ionic 内滚动', async ({ page }) => {
  const gateway = await materialGateway();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    await page.addInitScript(() => {
      const probe = { lastUpload: 0, refraction: new Set<string>(), reflection: new Set<string>() };
      Object.assign(window, { glassProbe: probe });

      // 观察实际送入 WebGL 的图片。引擎用 0 号纹理折射背景，2 号或淡入中的 5 号纹理反射周围。
      const gl = WebGL2RenderingContext.prototype;
      const upload = gl.texSubImage2D;
      gl.texSubImage2D = function (...args: unknown[]) {
        const source = args.at(-1);
        const unit = this.getParameter(this.ACTIVE_TEXTURE);
        const seen = unit === this.TEXTURE0 ? probe.refraction
          : unit === this.TEXTURE2 || unit === this.TEXTURE5 ? probe.reflection : null;
        if (seen && source instanceof HTMLCanvasElement) {
          probe.lastUpload = performance.now();
          const pixel = source.getContext('2d')!.getImageData(source.width / 2, source.height / 2, 1, 1).data;
          if (pixel[0] === 255 && pixel[2] === 0) seen.add('red');
          if (pixel[2] === 255 && pixel[0] === 0) seen.add('blue');
        }
        return Reflect.apply(upload, this, args);
      };
    });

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
    for (const id of ['notebook-filters', 'settings-link', 'corner-search']) {
      await page.getByTestId(id).tap({ trial: true });
    }
    expect(await page.evaluate(() => (window as GlassWindow).glassProbe.lastUpload)).toBe(0);
    release();
    await expect(page.getByTestId('empty-notebook')).toBeVisible();
    await expect(page.locator('.home-glass-capsule canvas, .home-glass-search canvas')).toHaveCount(2, { timeout: 15_000 });
    await expect(page.locator('.home-glass-capsule[data-glass-ready], .home-glass-search[data-glass-ready]'))
      .toHaveCount(2, { timeout: 15_000 });

    // 先把两块纯色内容放在屏外，等首屏绘制安静下来。之后只动 Ionic 的真实滚动层。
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
    await page.waitForFunction(() => {
      const { lastUpload } = (window as GlassWindow).glassProbe;
      return lastUpload > 0 && performance.now() - lastUpload > 600;
    });

    const top = await home.evaluate(el => {
      const probe = (window as GlassWindow).glassProbe;
      probe.refraction.clear();
      probe.reflection.clear();
      const scroller = el.shadowRoot!.querySelector<HTMLElement>('.inner-scroll')!;
      scroller.scrollTop += el.querySelector('[data-band="red"]')!.getBoundingClientRect().top;
      return scroller.scrollTop;
    });
    expect(top).toBeGreaterThan(844);

    // 工具栏下是红色，搜索按钮下是蓝色。仅重绘旧缓存、只刷新一种纹理或只刷新一个控件都会失败。
    await expect.poll(() => page.evaluate(() => {
      const { refraction, reflection } = (window as GlassWindow).glassProbe;
      return { windowY: scrollY, refraction: [...refraction].sort(), reflection: [...reflection].sort() };
    })).toEqual({ windowY: 0, refraction: ['blue', 'red'], reflection: ['blue', 'red'] });
  } finally {
    release();
    await gateway.close();
  }
});

fallbackTest('禁用 WebGL 后，首页内滚动仍可用 Ionic 工具栏和搜索', async ({ page }) => {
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
    await search.tap();
    await expect(home.locator('ion-searchbar input')).toBeFocused();
    await home.locator('ion-searchbar').getByRole('button', { name: '取消' }).tap();
    await expect(scroller).toHaveJSProperty('scrollTop', 930);
    await home.getByTestId('settings-link').tap({ trial: true });
    await home.getByTestId('notebook-filters').tap();
    await expect(page.locator('ion-popover.filter-popover')).toBeVisible();
  } finally {
    await gateway.close();
  }
});
