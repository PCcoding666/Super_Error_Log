/** #295 — 同一张试卷里有文字题和几何题，按每道题的证据决定原图的呈现方式。 */
import { expect, test as base, type Locator, type Page } from '@playwright/test';
import sharp from 'sharp';
import type { ItemDetailResponse } from '../../src/web/apiTypes.js';
import { materialGateway } from '../helpers/materialGateway.js';

async function enter(page: Page, base: string, code: string) {
  await page.goto(base + '/s/');
  await page.getByLabel('12 位邀请码').fill(code);
  await page.getByRole('button', { name: '进入我的错题本' }).tap();
  await page.getByRole('button', { name: '初中', exact: true }).tap();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

async function jpeg(background: string) {
  const buffer = await sharp({ create: { width: 700, height: 990, channels: 3, background } }).jpeg().toBuffer();
  return { name: 'synthetic.jpg', mimeType: 'image/jpeg', buffer };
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

async function loadedPhoto(photo: Locator) {
  const image = photo.locator('img');
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  return image.evaluate(img => {
    const { top, bottom, width, height } = img.getBoundingClientRect();
    return { top, bottom, width, height };
  });
}

test('可靠文字题先读题干，首屏能核对原卷和按需打开答案，笔记在第二屏内', async ({ page, notebook }) => {
  await notebook.filter({ hasText: '解方程' }).tap();
  const stem = page.getByTestId('question-text');
  await expect(stem).toContainText('求 x 的值');
  const photo = page.getByTestId('item-photo');
  // 等入场动画结束，避免 Playwright 为点击移动中的目标而自动滚动。
  await expect(notebook.first()).toBeHidden();
  await expect(photo).toBeInViewport({ ratio: 1 });
  const position = await loadedPhoto(photo);
  const bounds = await stem.evaluate(el => {
    const { top, bottom } = el.getBoundingClientRect();
    return { top, bottom };
  });
  expect(bounds.top).toBeLessThan(300);
  expect(bounds.bottom).toBeLessThanOrEqual(position.top);
  expect(position.bottom).toBeLessThan(844);
  await expect(page.getByTestId('item-answer')).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId('stem-edit')).toBeInViewport();
  await expect(page.getByTestId('solution-sheet')).toHaveClass(/overlay-hidden/);
  expect(await page.getByTestId('item-remark').evaluate(el => el.getBoundingClientRect().top)).toBeLessThan(2 * 844);
  await photo.tap();
  const viewer = page.locator('ion-modal.photo-viewer img');
  await expect(viewer).toBeVisible();
  await expect(viewer).toHaveAttribute('src', /\/s\/materials\/assets\/[^/]+\/image$/);
  await page.getByTestId('photo-back').tap();
  await expect(viewer).toBeHidden();
  await expect.poll(() => stem.evaluate(el => el.getBoundingClientRect().top)).toBeCloseTo(bounds.top, 0);
});

test('同页几何题即使已有题干仍能直接看整图', async ({ page, notebook }) => {
  await notebook.filter({ hasText: '△ABC' }).tap();
  await expect(page.getByTestId('question-text')).toContainText('求 ∠B');
  const image = await loadedPhoto(page.getByTestId('item-photo'));
  expect(image.width).toBeGreaterThan(300);
  expect(image.height).toBeGreaterThan(400);
  expect(image.bottom).toBeLessThan(844);
});

test('兼容无展示提示的旧响应，低置信或缺文字优先留原图，缺图时不提示点击', async ({ page, notebook }) => {
  let variant: 'old' | 'low' | 'blank' | 'none' = 'old';
  await page.route('**/s/api/items/*', async route => {
    const response = await route.fetch();
    const detail: ItemDetailResponse = await response.json();
    if (variant === 'old') delete detail.textOnly;
    if (variant === 'low') detail.badge = 'low';
    if (variant === 'blank' || variant === 'none') detail.questionText = '  ';
    if (variant === 'none') detail.images = [];
    await route.fulfill({ response, json: detail });
  });
  await notebook.filter({ hasText: '解方程' }).tap();
  const photo = page.getByTestId('item-photo');
  const stem = page.getByTestId('question-text');
  expect((await loadedPhoto(photo)).width).toBeGreaterThan(300);
  variant = 'low';
  await page.reload();
  expect((await loadedPhoto(photo)).width).toBeGreaterThan(300);
  await expect(page.getByText(/字可能认错/)).toBeInViewport();
  variant = 'blank';
  await page.reload();
  expect((await loadedPhoto(photo)).width).toBeGreaterThan(300);
  await expect(stem).toContainText(/原图|照片/);
  await expect(stem).not.toContainText('上方');
  variant = 'none';
  await page.reload();
  await expect(stem).toContainText(/暂无|没有|缺少/);
  await expect(stem).not.toContainText(/打开|点击|点开/);
  await expect(photo).toHaveCount(0);
  await expect(page.getByTestId('stem-edit')).toBeVisible();
});

test('多张原卷顺序不变，轻点第二张直接打开对应大图', async ({ page, notebook }) => {
  await page.route('**/s/api/items/*', async route => {
    const response = await route.fetch();
    const detail: ItemDetailResponse = await response.json();
    const first = detail.images[0]!;
    detail.images.push({ ...first, url: first.url + '&page=2', fullUrl: first.fullUrl + '?page=2' });
    await route.fulfill({ response, json: detail });
  });
  await notebook.filter({ hasText: '解方程' }).tap();
  const photos = page.getByTestId('item-photo');
  await expect(photos).toHaveCount(2);
  await expect(photos.first().locator('img')).toHaveAttribute('src', /image\?s=big$/);
  await expect(photos.last().locator('img')).toHaveAttribute('src', /image\?s=big&page=2$/);
  expect((await loadedPhoto(photos.last())).bottom).toBeLessThan(844);
  await photos.last().tap();
  await expect(page.getByTestId('photo-viewer').locator('img')).toHaveAttribute('src', /image\?page=2$/);
  await page.getByTestId('photo-back').tap();
  await expect(photos.last()).toBeInViewport();
});

test('配套试卷的共用配图在另一页，保留两张可读原图并能打开对应页', async ({ page }) => {
  const gateway = await materialGateway({ pages: [
    { parts: [
      { role: 'question', number: '3', text: '如图，点 D 在 BC 上。', requiresDiagram: true },
      { role: 'diagram', number: '3', text: '共用图' },
    ] },
    { parts: [{ role: 'question', number: '3', subpart: '(1)', text: '求 AD 的长度。', page: 2 }] },
  ] });
  try {
    await enter(page, gateway.base, gateway.codes[0]!);
    await page.locator('[data-testid="capture-mode-control"]:visible').last().tap();
    await page.getByTestId('capture-mode-multi').tap();
    await page.locator('#capture-start-input').setInputFiles(await jpeg('#efe9dd'));
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
    await page.locator('#camera-input').setInputFiles(await jpeg('#cadaef'));
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
    await page.getByTestId('capture-page').nth(0).getByRole('button', { name: '试卷', exact: true }).tap();
    await page.getByTestId('capture-page').nth(1).getByRole('button', { name: '答题卡', exact: true }).tap();
    await page.getByTestId('capture-set-done').tap();
    await expect(page.getByTestId('pick-candidate')).toHaveCount(1, { timeout: 30_000 });
    await page.getByTestId('pick-checkbox').tap();
    await page.getByTestId('pick-submit').tap();
    await page.getByTestId('intake-question').getByText(/求 AD/).tap();
    await expect(page.getByTestId('question-text')).toContainText('点 D 在 BC 上');
    const photos = page.getByTestId('item-photo');
    await expect(photos).toHaveCount(2);
    const sources = (await gateway.snapshot()).material_asset!.map(row => `/s/materials/assets/${row.id}/image`);
    for (const [i, src] of sources.entries()) {
      const photo = photos.nth(i);
      expect((await loadedPhoto(photo)).width).toBeGreaterThan(300);
      await expect(photo.locator('img')).toHaveAttribute('src', src + '?s=big');
      await photo.tap();
      await expect(page.getByTestId('photo-viewer').locator('img')).toHaveAttribute('src', src);
      await page.getByTestId('photo-back').tap();
      await expect(page.getByTestId('photo-viewer').locator('img')).toBeHidden();
    }
  } finally {
    await gateway.close();
  }
});
