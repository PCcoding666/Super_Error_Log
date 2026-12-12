/** #303 — 全屏原卷加载失败不能只剩黑屏：给可操作的提示，网络恢复后手动重试并回到原题。 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import sharp from 'sharp';
import { materialGateway } from '../helpers/materialGateway.js';

test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

/** 只拦全屏图（无查询串）；详情里的预览会带 ?s=big，应继续正常显示。 */
const FULL_IMAGE = /\/s\/materials\/assets\/[^/]+\/image$/;

async function enter(page: Page, base: string, code: string) {
  await page.goto(base + '/s/');
  await page.getByLabel('12 位邀请码').fill(code);
  await page.getByRole('button', { name: '进入我的错题本' }).tap();
  await page.getByRole('button', { name: '初中', exact: true }).tap();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

async function brokenImages(scope: Locator) {
  return scope.locator('img').evaluateAll(images => images.filter(node => {
    const image = node as HTMLImageElement;
    const style = getComputedStyle(image);
    const rect = image.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'
      && rect.width > 0 && rect.height > 0 && image.complete && image.naturalWidth === 0;
  }).length);
}

test('全屏原卷加载失败时显示可重试的提示，恢复网络后只重载这张图并回到原题', async ({ page }) => {
  const gateway = await materialGateway({ pages: [{ parts: [
    { role: 'question', number: '1', text: '如图，△ABC 中 AB = AC，∠A = 40°，求 ∠B。', requiresDiagram: true },
    { role: 'diagram', number: '1', text: '等腰三角形 ABC' },
  ] }] });
  try {
    await enter(page, gateway.base, gateway.codes[0]!);
    await page.locator('#home-capture-input').setInputFiles({
      name: 'synthetic-303.jpg',
      mimeType: 'image/jpeg',
      buffer: await sharp({ create: { width: 700, height: 990, channels: 3, background: '#faf7eb' } }).jpeg().toBuffer(),
    });
    const candidates = page.getByTestId('pick-candidate');
    await expect(candidates).toHaveCount(1, { timeout: 30_000 });
    await candidates.getByTestId('pick-checkbox').tap();
    await page.getByTestId('pick-submit').tap();
    await expect(page.getByTestId('intake-question')).toHaveCount(1, { timeout: 20_000 });
    await page.getByTestId('intake-done').tap();

    const stem = page.getByTestId('question-text');
    const note = page.getByRole('textbox', { name: '我的笔记', exact: true });
    const imageRequests: string[] = [];
    page.on('request', request => {
      if (request.resourceType() === 'image' && /^\/s\/materials\/assets\/[^/]+\/image$/.test(new URL(request.url()).pathname)) imageRequests.push(request.url());
    });
    await page.route(FULL_IMAGE, route => route.abort());

    await page.getByTestId('item-card').first().tap();
    await expect(stem).toContainText('求 ∠B');
    const preview = page.getByTestId('item-photo').first();
    await expect.poll(() => preview.locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
    await note.fill('等网好了再核对这张原卷。');
    await expect(page.getByTestId('remark-status')).toHaveText('已保存');

    await preview.scrollIntoViewIfNeeded();
    const readingTop = await stem.evaluate(el => el.getBoundingClientRect().top);
    await preview.tap();

    const viewer = page.getByTestId('photo-viewer');
    const retry = viewer.getByRole('button', { name: '重试', exact: true });
    await expect(retry).toBeVisible();
    await expect(retry).toBeEnabled();
    await expect(viewer.getByRole('button', { name: '返回' })).toBeVisible();
    await expect.poll(() => brokenImages(viewer)).toBe(0);
    const requestsBeforeRetry = imageRequests.length;

    await page.unroute(FULL_IMAGE);
    await retry.tap();

    const full = viewer.locator('img').first();
    await expect.poll(() => full.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
    await expect(viewer).toBeVisible();
    expect(imageRequests.length).toBe(requestsBeforeRetry + 1);

    await page.getByTestId('photo-back').tap();
    await expect(viewer.locator('img')).toBeHidden();
    await expect(stem).toContainText('求 ∠B');
    await expect(note).toHaveValue('等网好了再核对这张原卷。');
    expect(Math.abs(await stem.evaluate(el => el.getBoundingClientRect().top) - readingTop)).toBeLessThanOrEqual(8);
  } finally {
    await gateway.close();
  }
});
