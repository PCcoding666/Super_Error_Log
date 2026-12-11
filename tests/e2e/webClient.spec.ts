/** Legacy SSR capture, accessibility and connectivity regressions. */
import sharp from 'sharp';
import { expect, test, type Browser, type BrowserContextOptions, type Page } from '@playwright/test';

const WEB = 'http://127.0.0.1:3196';
const CONTROL = 'http://127.0.0.1:3197';
const IPHONE_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';

// 整个文件走旧服务端渲染页面；#217 起这些 GET 一律 303 到单页应用，旧页面不再可达。
test.skip(true, 'legacy page unreachable since #217');

test.describe.configure({ mode: 'serial' });
test.use({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: IPHONE_SAFARI,
  locale: 'zh-CN', permissions: ['microphone'],
  launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
});

async function synthetic(color: string, width: number): Promise<Buffer> {
  return sharp({ create: { width, height: Math.round(width * 1.35), channels: 3, background: color } }).jpeg({ quality: 85 }).toBuffer();
}

const primary = (page: Page) => page.getByTestId('next-step-primary');

const DEVICE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: IPHONE_SAFARI, locale: 'zh-CN', permissions: ['microphone'],
};

async function fault(query: string): Promise<void> {
  const response = await fetch(`${CONTROL}/fault?${query}`, { method: 'POST' });
  if (!response.ok) throw new Error(`fault ${query}: ${response.status} ${await response.text()}`);
}

async function allTrail(): Promise<string[]> {
  const rows = await (await fetch(`${CONTROL}/trail`)).json() as Array<{ kind: string; route: string; action: string }>;
  return rows.map(row => `${row.kind} ${row.route}#${row.action}`);
}
const count = (lines: string[], line: string): number => lines.filter(entry => entry === line).length;

/** 新开一台「手机」并连上（点配对链接 → 连接这台手机）。 */
async function pairedPage(browser: Browser, options: BrowserContextOptions = {}): Promise<Page> {
  const context = await browser.newContext({ ...DEVICE, ...options });
  const page = await context.newPage();
  const { link } = await (await fetch(`${CONTROL}/pairing-link`)).json() as { link: string };
  await page.goto(link.replace('https://study.pccoding666.com', WEB));
  await primary(page).click();
  await page.waitForURL(/\/s\/\?paired=1$/);
  return page;
}

/** 拍一张（开着脚本：选好就上传）。返回这一周现在一共几张。 */
async function upload(page: Page, color: string): Promise<number> {
  await page.goto(`${WEB}/s/capture`);
  const before = Number(await page.locator('#upload-form').getAttribute('data-photo-count'));
  await page.locator('#camera-input').setInputFiles({ name: 'page.jpg', mimeType: 'image/jpeg', buffer: await synthetic(color, 900 + before) });
  await expect(page.getByTestId('photo-count')).toHaveText(`已拍 ${before + 1} 张`, { timeout: 20_000 });
  // Wait for the fresh form after upload so the next navigation cannot race
  // with location.replace('/s/capture').
  await expect(page.locator('#upload-form')).not.toHaveAttribute('data-upload-pending', { timeout: 20_000 });
  await page.waitForLoadState('load');
  return before + 1;
}

test('拍照页识别结束后自动移除正在找题提示', async ({ browser }) => {
  const page = await pairedPage(browser);
  await fault('vision=hold');
  try {
    const number = await upload(page, '#f0c1b8');
    const status = page.locator('[data-live="capture-status"]');
    await expect(status).toHaveText('照片已收到，正在找题。');
    await fault('vision=release');
    await expect(status).toBeEmpty({ timeout: 15000 });
    await expect(page.getByTestId('photo-tile')).toHaveCount(0);
    await expect(primary(page)).toHaveText('拍照录入');
    await page.getByRole('link', { name: '已上传记录', exact: true }).click();
    await expect(page.getByTestId(`photo-row-${number}`)).toContainText('已新增');
  } finally {
    await fault('vision=release');
    await page.context().close();
  }
});

test('等 AI 时局部轮询：只换状态区域（不整页刷新、标题和页面上的东西都还是原来那个），状态变了只记一次 update', async ({ browser }) => {
  const page = await pairedPage(browser);
  await fault('vision=hold');
  const number = await upload(page, '#f2cfc6');
  const row = page.getByTestId(`photo-row-${number}`);
  const navigations: string[] = [];
  let polls = 0;
  page.on('request', request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations.push(request.url());
    if (request.headers()['x-sel-poll'] === '1') polls += 1;
  });
  await page.goto(`${WEB}/s/photos`);
  await expect(row).toContainText('照片已收到，正在找题。');
  await expect(page.locator('body')).toHaveAttribute('data-poll', '3');
  await expect(page.getByTestId('wait-line')).toContainText(/已经等了 \d+ 秒 · 找好了这一页会自己更新/);
  // Start after navigation has settled. Chromium/SW can issue more than one
  // initial navigation request; the invariant here is no new page-view writes
  // during polling, not how many requests opened the page in the first place.
  const before = await allTrail();
  expect(before).toContain('view /s/photos#open');
  // 打上记号：整页刷新的话，这些记号都会没了。
  await page.evaluate(() => { (window as unknown as { __mark: number }).__mark = 1; (document.querySelector('h1') as unknown as { __mark: number }).__mark = 1; });
  const loadedAt = navigations.length;
  // 等两轮轮询：状态没变，什么都不换。
  await expect.poll(() => polls, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
  const waited = await page.getByTestId('wait-line').innerText();
  await fault('vision=release');
  await expect(row).toContainText('已新增 3 道错题', { timeout: 30_000 });
  await expect(page.locator('body')).not.toHaveAttribute('data-poll', /.*/, { timeout: 15_000 });
  expect(await page.evaluate(() => [(window as unknown as { __mark?: number }).__mark, (document.querySelector('h1') as unknown as { __mark?: number }).__mark])).toEqual([1, 1]);
  expect(navigations.length - loadedAt).toBe(0);
  expect(waited).toMatch(/已经等了 \d+ 秒/);
  await expect(page.getByTestId('wait-line')).toHaveCount(0);
  await expect(page.locator('[data-announcer]')).not.toBeEmpty();
  // 互动记录：加载完成后轮询不再记看页；换了几次就记几条 update，比轮询次数少；没有整页刷新。
  await expect.poll(async () => count(await allTrail(), 'view /s/photos#update') - count(before, 'view /s/photos#update')).toBeGreaterThanOrEqual(1);
  const after = await allTrail();
  const updates = count(after, 'view /s/photos#update') - count(before, 'view /s/photos#update');
  expect(count(after, 'view /s/photos#open')).toBe(count(before, 'view /s/photos#open'));
  expect(updates).toBeLessThan(polls);
  expect(count(after, 'view /s/photos#refresh')).toBe(count(before, 'view /s/photos#refresh'));
  await page.context().close();
});

test('轮询遇到 503 和挂起仍能恢复；待重试的照片和当前页面不丢', async ({ browser }) => {
  test.setTimeout(90_000);
  const page = await pairedPage(browser);
  await fault('vision=hold');
  try {
    await upload(page, '#d8e3c9');
    let failedUpload = false;
    await page.route('**/s/capture', async route => {
      if (route.request().method() === 'POST' && !failedUpload) { failedUpload = true; await route.abort('connectionfailed'); }
      else await route.continue();
    });
    await page.locator('#library-input').setInputFiles({ name: 'retry.jpg', mimeType: 'image/jpeg', buffer: await synthetic('#b0d3e0', 800) });
    await expect(page.locator('[data-upload-retry]')).toBeVisible();
    await page.evaluate(() => { (window as unknown as { marker: string }).marker = 'keep-upload'; });
    let polls = 0;
    await page.route('**/s/capture', async route => {
      if (route.request().headers()['x-sel-poll'] !== '1') { await route.fallback(); return; }
      polls += 1;
      if (polls === 1) await route.fulfill({ status: 503, body: 'temporary' });
      else if (polls === 2) { /* no headers/body: client must time out */ }
      else await route.continue();
    });
    await expect.poll(() => polls, { timeout: 55_000 }).toBeGreaterThanOrEqual(3);
    expect(await page.evaluate(() => (window as unknown as { marker: string }).marker)).toBe('keep-upload');
    await expect(page.locator('[data-upload-retry]')).toBeVisible();
    const before = Number(await page.locator('#upload-form').getAttribute('data-photo-count'));
    await page.locator('[data-upload-retry]').click();
    await expect(page.getByTestId('photo-count')).toHaveText(`已拍 ${before + 1} 张`);
  } finally { await fault('vision=release'); await page.context().close(); }
});

test.describe('关掉脚本（等 AI 的页面）', () => {
  test('等 AI 的页面退回 <meta refresh>：自己整页刷新，找好了就不再刷新', async ({ browser }) => {
    const page = await pairedPage(browser, { javaScriptEnabled: false });
    await fault('vision=hold');
    await page.goto(`${WEB}/s/capture`);
    const before = Number(await page.locator('#upload-form').getAttribute('data-photo-count'));
    await page.locator('#camera-input').setInputFiles({ name: 'page.jpg', mimeType: 'image/jpeg', buffer: await synthetic('#f0c8c0', 760 + before) });
    await page.getByRole('button', { name: '上传这张' }).click();
    await expect(page.getByTestId('photo-count')).toHaveText(`已拍 ${before + 1} 张`);
    const row = page.getByTestId(`photo-row-${before + 1}`);
    let loads = 0;
    page.on('load', () => { loads += 1; });
    await page.goto(`${WEB}/s/photos`);
    await expect(page.locator('meta[http-equiv=refresh]')).toHaveAttribute('content', '3');
    await expect(row).toContainText('照片已收到，正在找题。');
    await expect.poll(() => loads, { timeout: 12_000 }).toBeGreaterThanOrEqual(2);
    await fault('vision=release');
    await expect(row).toContainText('已新增 3 道错题', { timeout: 30_000 });
    await expect(page.locator('meta[http-equiv=refresh]')).toHaveCount(0);
    await page.context().close();
  });
});

test('减少动态效果：样式里的动效、过渡全关，页间保持原生跳转；不减少时保留状态动效', async ({ browser }) => {
  const probe = async (reducedMotion: 'reduce' | 'no-preference') => {
    const page = await pairedPage(browser, { reducedMotion });
    await page.addInitScript(() => {
      addEventListener('pagereveal', event => { (window as unknown as { __vt: boolean }).__vt = Boolean((event as Event & { viewTransition?: unknown }).viewTransition); });
    });
    // 从保留的服务端拍照页出发：根地址已是单页应用，没有三栏导航。
    await page.goto(`${WEB}/s/capture`);
    const styles = await page.evaluate(() => {
      const main = document.querySelector('main')!;
      const make = (html: string): HTMLElement => { const box = document.createElement('div'); box.innerHTML = html; main.appendChild(box); return box.firstElementChild as HTMLElement; };
      const rise = make('<p class="m-rise">x</p>');
      const pop = make('<span class="m-pop tick">✓</span>');
      const bar = make('<div class="progress"><i></i></div>').querySelector('i')!;
      const meter = make('<span class="meter"><i></i></span>');
      const read = (el: Element) => { const cs = getComputedStyle(el); return { animation: cs.animationName, duration: cs.animationDuration, transition: cs.transitionDuration, display: cs.display }; };
      return { rise: read(rise), pop: read(pop), progress: read(bar), meter: read(meter) };
    });
    // 跨文档过渡：点「这周的错题」跳到下一页，看新的一页是不是带着过渡出来的。
    await Promise.all([page.waitForURL(/\/s\/items$/), page.getByTestId('tab-items').click()]);
    await page.waitForLoadState('load');
    // pagereveal 在新的一页第一次画出来之前发生（有过渡时会晚于 load 一点），等它到。
    await expect.poll(() => page.evaluate(() => (window as unknown as { __vt?: boolean }).__vt ?? null), { timeout: 5_000 }).not.toBeNull();
    const viewTransition = await page.evaluate(() => (window as unknown as { __vt?: boolean }).__vt ?? null);
    await page.context().close();
    return { ...styles, viewTransition };
  };
  const reduced = await probe('reduce');
  expect(reduced.rise.animation).toBe('none');
  expect(reduced.pop.animation).toBe('none');
  expect(reduced.progress.transition).toBe('0s');
  expect(reduced.meter.display).toBe('none');
  expect(reduced.viewTransition).toBe(false);
  const normal = await probe('no-preference');
  expect(normal.rise).toMatchObject({ animation: 'rise', duration: '0.3s' });
  expect(normal.pop).toMatchObject({ animation: 'pop', duration: '0.3s' });
  expect(normal.progress.transition).toBe('0.3s');
  expect(normal.meter.display).not.toBe('none');
  expect(normal.viewTransition).toBe(false);
});

async function lineReport(page: Page): Promise<{ orphans: string[]; punctuation: string[] }> {
  return page.evaluate(() => {
    const orphans: string[] = []; const punctuation: string[] = [];
    const sel = '.btn, .choice > span, h1, h2, legend, .step-title, .step-detail, .caption, .caption-flow, summary, .more, .more-inline, .link-btn, .field-label, .card-title, .rhythm li, .flash, .chip, .tag, .wait-line, .meta-line';
    for (const el of document.querySelectorAll(sel)) {
      const box = el.getBoundingClientRect(); const cs = getComputedStyle(el);
      if (box.width < 2 || cs.display === 'none' || cs.visibility === 'hidden' || el.closest('.hidden') || el.closest('.sheet') || el.closest('.visually-hidden')) continue;
      const lines: Array<{ mid: number; text: string }> = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        for (let i = 0; i < node.data.length; i += 1) {
          if (/\s/.test(node.data[i]!)) continue;
          const range = document.createRange(); range.setStart(node, i); range.setEnd(node, i + 1);
          const rect = range.getClientRects()[0]; if (!rect || rect.width === 0) continue;
          const mid = rect.top + rect.height / 2;
          const line = lines.find(entry => Math.abs(entry.mid - mid) < 6);
          if (line) line.text += node.data[i]; else lines.push({ mid, text: node.data[i]! });
        }
      }
      lines.sort((a, b) => a.mid - b.mid);
      const shown = lines.map(line => line.text).join(' / ');
      if (lines.length > 1 && lines.some(line => [...line.text].length === 1)) orphans.push(shown);
      lines.forEach((line, i) => {
        if (i > 0 && /^[，。、；：！？）」』】]/.test(line.text)) punctuation.push(`行首 ${shown}`);
        if (i < lines.length - 1 && /[（「『【]$/.test(line.text)) punctuation.push(`行尾 ${shown}`);
      });
    }
    return { orphans, punctuation };
  });
}

test('页面缩放 200%（195×422 CSS px）：没有单字孤行或标点落行首，固定导航不超过半屏，当前操作完整可见', async ({ browser }) => {
  const page = await pairedPage(browser, { viewport: { width: 195, height: 422 }, deviceScaleFactor: 6 });
  for (const path of ['/s/items', '/s/settings']) {
    await page.goto(`${WEB}${path}`);
    const inlinePrimary = page.locator('.next-bar-inline [data-testid=next-step-primary]');
    if (await inlinePrimary.count()) await inlinePrimary.scrollIntoViewIfNeeded();
    const report = await lineReport(page);
    expect(report.orphans, `${path} 单字孤行`).toEqual([]);
    expect(report.punctuation, `${path} 标点落在行首 / 行尾`).toEqual([]);
    const layout = await page.evaluate(() => {
      const bar = document.querySelector('.tab-bar, .next-bar:not(.next-bar-inline)')?.getBoundingClientRect();
      const primary = document.querySelector('[data-testid=next-step-primary]');
      const p = primary ? primary.getBoundingClientRect() : null;
      return { barShare: bar ? bar.height / innerHeight : null, overflow: document.documentElement.scrollWidth - innerWidth, primaryVisible: p ? p.top >= 0 && p.bottom <= innerHeight + 1 : null };
    });
    if (path === '/s/settings') {
      expect(layout.barShare, '设置页不再有固定操作栏').toBeNull();
    } else {
      expect(layout.barShare, `${path} 保留导航`).not.toBeNull();
      expect(layout.barShare, `${path} 底栏占视口`).toBeLessThanOrEqual(0.5);
    }
    expect(layout.overflow, `${path} 横向溢出`).toBeLessThanOrEqual(0);
    expect(layout.primaryVisible, `${path} 主按钮`).not.toBe(false);
  }
  await page.context().close();
});

test('服务器忙：还没连上的人看到「等一会儿再试；还是不行，请大人给一个新的二维码或链接」，连接过期的人不被说成「还没连上」', async ({ browser }) => {
  // 还没连上：连接失败太多次（每个 IP 每分钟 10 次）。
  const stranger = await browser.newContext(DEVICE);
  const page = await stranger.newPage();
  let busy = false;
  for (let attempt = 0; attempt < 14 && !busy; attempt += 1) {
    await page.goto(`${WEB}/s/`);
    await page.locator('#connect-link').fill('https://example.invalid/s/pair?code=nope');
    await Promise.all([page.waitForLoadState('load'), primary(page).click()]);
    busy = (await page.locator('h1').innerText()) === '服务器有点忙';
  }
  expect(busy).toBe(true);
  await expect(page.getByTestId('busy-note')).toHaveText('还没连上服务器。等一会儿再试；还是不行，请大人给一个新的二维码或链接。');
  await expect(primary(page)).toHaveText('过一会儿再试');
  await stranger.close();

  // 连接过期：cookie 还在但已经无效（鉴权失败太多次，每个 IP 每分钟 30 次）。
  const expired = await browser.newContext(DEVICE);
  const expiredPage = await expired.newPage();
  let status = 0;
  for (let attempt = 0; attempt < 40 && status !== 429; attempt += 1) {
    await expired.addCookies([{ name: 'sel_device', value: 'expired-or-revoked-token', url: `${WEB}/s/` }]);
    status = (await expiredPage.goto(`${WEB}/s/`))!.status();
  }
  expect(status).toBe(429);
  await expect(expiredPage.getByTestId('busy-note')).toHaveText('连接过期了，要请大人给一个新的二维码或链接。照片和错题都还在服务器上。');
  await expect(expiredPage.locator('main')).not.toContainText('还没连上');
  await expired.close();
});
