/**
 * #303 原图加载失败时保留位置并提供重试。
 * 自包含邀请码网关夹具（临时端口），合成数据。覆盖：整页预览失败占位/重试/连点/轮询不重发/恢复网络不主动请求/
 * 阅读位置与未保存笔记保留、全屏失败浅色提示与关闭换图、多图一张失败不遮挡其他、文字题缩略入口、答案照片、404 与无图。
 */
import { expect, test as base, type Locator, type Page } from '@playwright/test';
import sharp from 'sharp';
import { materialGateway } from '../helpers/materialGateway.js';

async function jpeg(background: string) {
  return { name: 'synthetic.jpg', mimeType: 'image/jpeg', buffer: await sharp({ create: { width: 700, height: 990, channels: 3, background } }).jpeg().toBuffer() };
}

async function enter(page: Page, base: string, code: string) {
  await page.goto(base + '/s/');
  await page.getByLabel('12 位邀请码').fill(code);
  await page.getByRole('button', { name: '进入我的错题本' }).tap();
  await page.getByRole('button', { name: '初中', exact: true }).tap();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

const test = base.extend<{ notebook: Locator }>({
  notebook: async ({ page }, use) => {
    const gateway = await materialGateway({ pages: [{ parts: [
      { role: 'question', number: '1', text: '解方程 3(x − 2) = 12，求 x 的值。' },
      { role: 'question', number: '2', text: '如图，△ABC 中 AB = AC，∠A = 40°，求 ∠B。', requiresDiagram: true },
      { role: 'diagram', number: '2', text: '等腰三角形 ABC' },
    ] }] });
    try {
      await enter(page, gateway.base, gateway.codes[0]!);
      await page.locator('#home-capture-input').setInputFiles(await jpeg('#faf7eb'));
      const rows = page.getByTestId('pick-candidate');
      await expect(rows).toHaveCount(2, { timeout: 30_000 });
      for (const row of await rows.all()) await row.getByTestId('pick-checkbox').tap();
      await page.getByTestId('pick-submit').tap();
      await expect(page.getByTestId('intake-question')).toHaveCount(2, { timeout: 20_000 });
      await page.getByTestId('intake-done').tap();
      const cards = page.getByTestId('item-card');
      await expect(cards).toHaveCount(2);
      await use(cards);
    } finally {
      await gateway.close();
    }
  },
});

test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

const ASSET_IMAGE = /\/s\/materials\/assets\/[^/]+\/image/;

/** 记录所有原图请求；按 surface（预览带 s=big，高清不带）与尝试号归类。 */
function trackImages(page: Page) {
  const seen: string[] = [];
  page.on('request', request => { if (ASSET_IMAGE.test(request.url())) seen.push(request.url()); });
  return seen;
}

async function openDiagram(page: Page, notebook: Locator) {
  await notebook.filter({ hasText: '△ABC' }).tap();
  await expect(page.getByTestId('question-text')).toContainText('求 ∠B');
}

test('整页预览失败：保留 4∶3 占位、无破图、并列重试与查看高清图，连点只发一次', async ({ page, notebook }) => {
  const seen = trackImages(page);
  let blockPreview = true;
  await page.route(ASSET_IMAGE, route => {
    const url = route.request().url();
    if (blockPreview && url.includes('s=big')) return route.abort();
    return route.continue();
  });
  await openDiagram(page, notebook);
  const photo = page.getByTestId('item-photo');
  await expect(page.getByTestId('item-photo-error')).toBeVisible();
  // 无破图图标：img 隐藏且未解码；占位预留约 4∶3。
  const img = photo.locator('img');
  await expect(img).toBeHidden();
  const frame = photo.locator('.item-photo-frame');
  const box = await frame.boundingBox();
  expect(box!.width / box!.height).toBeCloseTo(4 / 3, 1);
  // 不嵌套按钮：重试与查看高清图是并列兄弟。
  await expect(page.getByTestId('item-photo-retry')).toBeVisible();
  await expect(page.getByTestId('item-photo-full')).toBeVisible();
  const nested = await photo.evaluate(el => el.querySelectorAll('button button').length);
  expect(nested).toBe(0);
  const before = seen.filter(url => url.includes('s=big')).length;
  // 连点重试：同一 tick 内点两次，加载中守卫只递增一次尝试号，只新增一次请求（仍被阻断）。
  await page.getByTestId('item-photo-retry').evaluate(el => { const node = el as HTMLElement; node.click(); node.click(); });
  await expect.poll(() => seen.filter(url => url.includes('s=big')).length).toBe(before + 1);
  expect(seen.filter(url => url.includes('s=big')).at(-1)).toContain('r=1');
  await expect(page.getByTestId('item-photo-error')).toBeVisible({ timeout: 10_000 });
});

test('恢复网络不主动重发，轮询不清除失败；重试只重发该图并保留未保存笔记与阅读位置', async ({ page, notebook }) => {
  const seen = trackImages(page);
  let blockPreview = true;
  await page.route(ASSET_IMAGE, route => {
    const url = route.request().url();
    if (blockPreview && url.includes('s=big')) return route.abort();
    return route.continue();
  });
  // 让解答一直处于生成中，触发后台 4 秒轮询。
  await page.route(/\/s\/api\/items\/[^/]+\/insight$/, route => route.fulfill({ json: { state: 'generating' } }));
  await openDiagram(page, notebook);
  await expect(page.getByTestId('item-photo-error')).toBeVisible();
  const note = page.getByRole('textbox', { name: '我的笔记', exact: true });
  await note.fill('先把顶点角标出来。'); // 不 blur，保持未保存
  const failedCount = seen.filter(url => url.includes('s=big')).length;
  // 恢复网络：不点重试，等过一个轮询周期，不应主动重发，失败状态保留。
  blockPreview = false;
  await page.waitForTimeout(5_000);
  expect(seen.filter(url => url.includes('s=big')).length).toBe(failedCount);
  await expect(page.getByTestId('item-photo-error')).toBeVisible();
  await expect(note).toHaveValue('先把顶点角标出来。');
  // 滚到底让原图处于视口上方，记录阅读锚点位置，再用 evaluate 点重试（避免自动滚动）。
  await page.locator('ion-content.item').evaluate(el => (el as unknown as { scrollToBottom(duration?: number): Promise<void> }).scrollToBottom(0));
  const anchor = page.getByTestId('item-cause');
  const before = await anchor.evaluate(el => el.getBoundingClientRect().top);
  await page.getByTestId('item-photo-retry').evaluate(el => (el as HTMLElement).click());
  await expect(page.getByTestId('item-photo-error')).toHaveCount(0, { timeout: 10_000 });
  await expect.poll(() => page.getByTestId('item-photo').locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  const after = await anchor.evaluate(el => el.getBoundingClientRect().top);
  expect(Math.abs(after - before)).toBeLessThan(12); // 高度差被补偿，阅读内容位置不变
  expect(seen.filter(url => url.includes('s=big')).length).toBe(failedCount + 1);
  expect(seen.filter(url => url.includes('s=big')).at(-1)).toContain('r=1');
  await expect(note).toHaveValue('先把顶点角标出来。');
});

test('全屏失败：黑底浅色提示、可重试、始终可关闭；恢复后重试成功，关闭回到原题', async ({ page, notebook }) => {
  const seen = trackImages(page);
  let blockFull = true;
  await page.route(ASSET_IMAGE, route => {
    const url = route.request().url();
    if (blockFull && !url.includes('s=big')) return route.abort();
    return route.continue();
  });
  await openDiagram(page, notebook);
  await expect.poll(() => page.getByTestId('item-photo').locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth > 0)).toBe(true);
  await page.getByTestId('item-photo').tap();
  const viewer = page.getByTestId('photo-viewer');
  await expect(page.getByTestId('photo-viewer-error')).toBeVisible();
  await expect(page.getByTestId('photo-viewer-retry')).toBeVisible();
  await expect(page.getByTestId('photo-back')).toBeVisible();
  const color = await page.getByTestId('photo-viewer-error').evaluate(el => getComputedStyle(el).color);
  expect(color).not.toBe('rgb(0, 0, 0)'); // 浅色提示
  const fullBefore = seen.filter(url => !url.includes('s=big')).length;
  await page.getByTestId('photo-viewer-retry').tap();
  await expect.poll(() => seen.filter(url => !url.includes('s=big')).length).toBe(fullBefore + 1);
  expect(seen.filter(url => !url.includes('s=big')).at(-1)).toContain('r=1');
  await expect(page.getByTestId('photo-viewer-error')).toBeVisible({ timeout: 10_000 });
  // 恢复网络后重试成功。
  blockFull = false;
  await page.getByTestId('photo-viewer-retry').tap();
  await expect(page.getByTestId('photo-viewer-error')).toHaveCount(0, { timeout: 10_000 });
  await expect(viewer.locator('img')).toBeVisible();
  // 关闭回到原题，预览仍在。
  await page.getByTestId('photo-back').tap();
  await expect(viewer).toBeHidden();
  await expect(page.getByTestId('item-photo')).toBeVisible();
  await expect(page.getByTestId('question-text')).toContainText('求 ∠B');
});

test('多图：一张失败不遮挡其他，重试只重发失败那张，正常图地址与数量不变', async ({ page, notebook }) => {
  const seen = trackImages(page);
  await page.route(/\/s\/api\/items\/[^/]+$/, async route => {
    const response = await route.fetch();
    const detail = await response.json();
    const first = detail.images[0];
    detail.images.push({ ...first, url: first.url + '&page=2', fullUrl: first.fullUrl + '?page=2' });
    await route.fulfill({ response, json: detail });
  });
  let blockSecond = true;
  await page.route(ASSET_IMAGE, route => {
    const url = route.request().url();
    if (blockSecond && url.includes('page=2') && url.includes('s=big')) return route.abort();
    return route.continue();
  });
  await openDiagram(page, notebook);
  const photos = page.getByTestId('item-photo');
  await expect(photos).toHaveCount(2);
  // 第一张正常加载，第二张失败占位。
  await expect.poll(() => photos.first().locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth > 0)).toBe(true);
  await expect(photos.nth(1).getByTestId('item-photo-error')).toBeVisible();
  const firstSrc = await photos.first().locator('img').getAttribute('src');
  const firstCount = seen.filter(url => url.includes('s=big') && !url.includes('page=2')).length;
  const secondBefore = seen.filter(url => url.includes('page=2') && url.includes('s=big')).length;
  blockSecond = false;
  await photos.nth(1).getByTestId('item-photo-retry').tap();
  await expect(photos.nth(1).getByTestId('item-photo-error')).toHaveCount(0, { timeout: 10_000 });
  await expect.poll(() => photos.nth(1).locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth > 0)).toBe(true);
  // 只重发第二张；第一张请求数与地址不变。
  expect(seen.filter(url => url.includes('page=2') && url.includes('s=big')).length).toBe(secondBefore + 1);
  expect(seen.filter(url => url.includes('s=big') && !url.includes('page=2')).length).toBe(firstCount);
  await expect(photos.first().locator('img')).toHaveAttribute('src', firstSrc!);
  await expect(photos).toHaveCount(2);
});

test('文字题缩略入口：失败沿用原行高、保留占位并可重试，整行仍可点开大图', async ({ page, notebook }) => {
  const seen = trackImages(page);
  let blockPreview = true;
  await page.route(ASSET_IMAGE, route => {
    const url = route.request().url();
    if (blockPreview && url.includes('s=big')) return route.abort();
    return route.continue();
  });
  await notebook.filter({ hasText: '解方程' }).tap();
  await expect(page.getByTestId('question-text')).toContainText('求 x 的值');
  const photo = page.getByTestId('item-photo');
  await expect(photo.getByTestId('item-photo-retry')).toBeVisible();
  await expect(photo.locator('.item-photo-thumb-fallback')).toBeVisible();
  await expect(photo.locator('img')).toHaveCount(0); // 无破图
  const height = await photo.evaluate(el => el.getBoundingClientRect().height);
  expect(height).toBeGreaterThan(60); // 沿用原行高（约 72px）
  expect(height).toBeLessThan(120);
  const before = seen.filter(url => url.includes('s=big')).length;
  blockPreview = false;
  await photo.getByTestId('item-photo-retry').tap();
  await expect(photo.getByTestId('item-photo-retry')).toHaveCount(0, { timeout: 10_000 });
  await expect.poll(() => photo.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth > 0)).toBe(true);
  expect(seen.filter(url => url.includes('s=big')).length).toBe(before + 1);
  // 整行点开大图（高清独立加载）。
  await photo.tap();
  await expect(page.getByTestId('photo-viewer').locator('img')).toBeVisible();
});

test('答案照片：缩略失败可单独重试，共用查看器独立加载', async ({ page, notebook }) => {
  await openDiagram(page, notebook);
  await page.getByTestId('answer-photo-input').setInputFiles(await jpeg('#ffffff'));
  await expect(page.getByTestId('answer-photo-add')).toContainText('已录 1 张', { timeout: 20_000 });
  const answerImage = /\/s\/api\/items\/[^/]+\/answer-photos\/[^/]+\/image/;
  const seen: string[] = [];
  page.on('request', request => { if (answerImage.test(request.url())) seen.push(request.url()); });
  let block = true;
  await page.route(answerImage, route => (block ? route.abort() : route.continue()));
  await page.getByTestId('item-answer').tap();
  const thumb = page.getByTestId('answer-photo');
  await expect(thumb.getByTestId('answer-photo-retry')).toBeVisible();
  await expect(thumb.locator('.answer-photo-fallback')).toBeVisible();
  const before = seen.length;
  block = false;
  await thumb.getByTestId('answer-photo-retry').tap();
  await expect(thumb.getByTestId('answer-photo-retry')).toHaveCount(0, { timeout: 10_000 });
  expect(seen.length).toBe(before + 1);
  expect(seen.at(-1)).toContain('r=1');
  // 点开进共用查看器（高清地址同一张，独立 surface）。
  await thumb.locator('.answer-photo-thumb').tap();
  await expect(page.getByTestId('photo-viewer')).toBeVisible();
});

test('404 仍保留占位并可手动重试', async ({ page, notebook }) => {
  await page.route(ASSET_IMAGE, route => (route.request().url().includes('s=big') ? route.fulfill({ status: 404, body: 'gone' }) : route.continue()));
  await openDiagram(page, notebook);
  await expect(page.getByTestId('item-photo-error')).toBeVisible();
  await expect(page.getByTestId('item-photo-retry')).toBeVisible();
  await expect(page.getByTestId('item-photo-full')).toBeVisible();
});

test('没有原图记录时不提供重试', async ({ page, notebook }) => {
  await page.route(/\/s\/api\/items\/[^/]+$/, async route => {
    const response = await route.fetch();
    const detail = await response.json();
    detail.images = [];
    await route.fulfill({ response, json: detail });
  });
  await notebook.filter({ hasText: '△ABC' }).tap();
  await expect(page.getByTestId('question-text')).toContainText('求 ∠B');
  await expect(page.getByTestId('item-photo')).toHaveCount(0);
  await expect(page.getByTestId('item-photo-retry')).toHaveCount(0);
  await expect(page.getByTestId('item-photo-full')).toHaveCount(0);
});
