/**
 * #372: one multi-page capture keeps 15 ordered pages (16 picked at once overflow by one),
 * replacing a deleted page and marking a single answer-card page before one combined upload.
 */
import sharp from 'sharp';
import { expect, test, type Page } from '@playwright/test';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });

type PhotoFile = { name: string; mimeType: string; buffer: Buffer };
type Upload = { captureId: string; uploadId: string; hints: Record<string, unknown> };

const LIMIT = 15;
const PICKED = 16;
const DELETED_INDEX = LIMIT - 1;
const REPLACEMENT_PAGE = 17;
const EXPECTED_PAGES = [...Array.from({ length: LIMIT - 1 }, (_, i) => i + 1), REPLACEMENT_PAGE];

const dock = (page: Page) => page.locator('[data-testid="capture-mode-control"]:visible').last();
const entryInput = (page: Page) => page.locator('#home-capture-input:visible, #camera-input:visible').last();
const sheetInput = (page: Page) => page.locator('#capture-start-input');

// Width identifies the source photo even after the browser and server re-encode the JPEG.
async function pageJpeg(id: number): Promise<PhotoFile> {
  const label = id === REPLACEMENT_PAGE ? '15B' : String(id);
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${180 + id}" height="240">
    <rect width="100%" height="100%" fill="rgb(${25 + id * 8},72,125)"/>
    <text x="50%" y="61%" fill="white" text-anchor="middle" font-family="sans-serif" font-size="76">${label}</text>
  </svg>`);
  return { name: `synthetic-${label}.jpg`, mimeType: 'image/jpeg', buffer: await sharp(svg).jpeg().toBuffer() };
}

async function trackUploads(page: Page): Promise<{ uploads: Upload[]; legacy: string[] }> {
  const uploads: Upload[] = [];
  const legacy: string[] = [];
  await page.route('**/s/materials/uploads', async route => {
    const request = route.request();
    const form = await new Response(new Uint8Array(request.postDataBuffer()!), {
      headers: { 'content-type': request.headers()['content-type']! },
    }).formData();
    uploads.push({
      captureId: String(form.get('captureId')),
      uploadId: request.headers()['x-upload-id']!,
      hints: JSON.parse(String(form.get('hints'))) as Record<string, unknown>,
    });
    await route.continue();
  });
  page.on('request', request => {
    if (request.method() === 'POST' && /\/s\/capture$/.test(request.url())) legacy.push(request.url());
  });
  return { uploads, legacy };
}

async function enterMaterials(page: Page, gateway: MaterialGateway): Promise<void> {
  await page.goto(gateway.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
  await expect(page.locator('[data-testid="capture-dock"]:visible')).toHaveAttribute('data-capture-route', 'materials');
}

async function chooseMultiSheet(page: Page): Promise<void> {
  await dock(page).click();
  await expect(page.getByTestId('capture-mode-sheet')).toBeVisible();
  await page.getByTestId('capture-mode-multi').click();
}

async function proof(page: Page, name: string): Promise<void> {
  if (process.env.SEL_CAPTURE_372_PROOF) {
    await page.screenshot({ path: test.info().outputPath(`capture-372-${name}.png`) });
  }
}

async function checkGroup(page: Page, assetIds: string[]): Promise<void> {
  // Reload from storage. The fixture uses the same question number and printed page on all 15 photos.
  await page.reload();
  if (process.env.SEL_CAPTURE_372_PROOF) {
    await page.getByTestId('day-filter-toggle').click();
    await expect(page.locator('.intake-top p')).toContainText(`这一天上传了 ${LIMIT} 张`, { timeout: 20_000 });
  }
  const card = page.getByTestId('intake-question-card');
  const title = card.locator('.intake-head h2');
  const status = card.getByTestId('intake-group-status');
  const select = card.getByTestId('pick-page');
  const strip = card.locator('.intake-thumbs');
  const images = strip.locator('img');
  await expect(images).toHaveCount(LIMIT, { timeout: 30_000 });
  await expect.poll(() => images.evaluateAll(items => items.every(item => (item as HTMLImageElement).naturalWidth > 0))).toBe(true);
  // Answer sheet first. Tied printed page numbers should then respect capture order.
  const orderedIds = await images.evaluateAll(items => items.map(item => new URL((item as HTMLImageElement).src).pathname.split('/').at(-2)));
  expect(orderedIds).toEqual([assetIds.at(-1), ...assetIds.slice(0, -1)]);
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(title).toBeVisible();
    await expect(title).toHaveText('第 1 题');
    await expect(status).toBeVisible();
    await expect(select).toBeInViewport({ ratio: 0.99 });
    await expect(select).toHaveAttribute('aria-pressed', 'false');
    await select.tap();
    await expect(select).toHaveAttribute('aria-pressed', 'true');
    await select.tap();
    await expect(select).toHaveAttribute('aria-pressed', 'false');

    await expect(strip).toHaveCSS('overflow-x', 'auto');
    expect(await strip.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    await strip.evaluate(el => { el.scrollLeft = 0; });
    await expect(images.first()).toBeInViewport({ ratio: 0.99 });
    await proof(page, width === 390 ? 'collected' : 'collected-320');
    await strip.evaluate(el => { el.scrollLeft = el.scrollWidth; });
    await expect(images.last()).toBeInViewport({ ratio: 0.99 });
    await proof(page, `collected-end-${width}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
}

test('16 picked pages keep 15, delete + replace, one answer card, one ordered capture', async ({ page }) => {
  test.setTimeout(180_000);
  const gateway = await materialGateway();
  try {
    const { uploads, legacy } = await trackUploads(page);
    await enterMaterials(page, gateway);
    const picked = await Promise.all(Array.from({ length: PICKED }, (_, i) => pageJpeg(i + 1)));
    await chooseMultiSheet(page);
    await sheetInput(page).setInputFiles(picked);

    await expect(page.getByTestId('capture-count')).toHaveText(`已拍 ${LIMIT} 张`);
    await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
    const overflow = page.getByTestId('capture-overflow');
    await expect(overflow).toBeVisible();
    await expect(overflow).toContainText(String(LIMIT));
    const pages = page.getByTestId('capture-page');
    await expect(pages).toHaveCount(LIMIT);
    await expect.poll(() => pages.locator('img').evaluateAll(images => images.map(img => (img as HTMLImageElement).naturalWidth)))
      .toEqual(Array.from({ length: LIMIT }, (_, i) => 181 + i));
    const paper = pages.first().getByRole('button', { name: '试卷', exact: true });
    await paper.click();
    await expect(paper).toHaveAttribute('aria-pressed', 'true');
    await proof(page, 'limit');

    await page.getByTestId('capture-page-delete').nth(DELETED_INDEX).click();
    await expect(pages).toHaveCount(LIMIT - 1);
    await expect(overflow).toHaveCount(0);
    await entryInput(page).setInputFiles(await pageJpeg(REPLACEMENT_PAGE));
    await expect(pages).toHaveCount(LIMIT);
    await expect(overflow).toHaveCount(0);

    const answer = pages.last().getByRole('button', { name: '答题卡', exact: true });
    await answer.click();
    await expect(answer).toHaveAttribute('aria-pressed', 'true');
    await expect(paper).toHaveAttribute('aria-pressed', 'true');
    await expect(pages.last().locator('img')).toHaveJSProperty('naturalWidth', 180 + REPLACEMENT_PAGE);
    await pages.last().scrollIntoViewIfNeeded();
    expect(uploads).toHaveLength(0);
    await proof(page, 'last-page');

    await page.getByTestId('capture-set-done').click();
    await expect.poll(() => uploads.length, { timeout: 45_000 }).toBe(LIMIT);
    await expect.poll(async () => ((await gateway.snapshot()).material_asset ?? []).length, { timeout: 45_000 }).toBe(LIMIT);
    const snapshot = await gateway.snapshot();
    await expect(page.getByTestId('capture-tray')).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');
    await expect(page.locator('[data-upload-state]')).toHaveCount(0, { timeout: 20_000 });
    await checkGroup(page, snapshot.material_asset!.map(row => String(row.id)));

    const expectedHints = EXPECTED_PAGES.map((_, index) => ({
      captureMode: 'multi',
      pageIndex: index + 1,
      pageCount: LIMIT,
      ...(index === 0 ? { pageKind: 'paper' } : index === LIMIT - 1 ? { pageKind: 'answer_sheet' } : {}),
    }));
    expect(uploads.map(item => item.hints)).toEqual(expectedHints);
    const captureId = uploads[0]!.captureId;
    expect(captureId).toMatch(/^cap_[0-9a-f]{16}$/);
    expect(new Set(uploads.map(item => item.captureId))).toEqual(new Set([captureId]));
    expect(new Set(uploads.map(item => item.uploadId)).size).toBe(LIMIT);
    expect(legacy).toEqual([]);

    const assets = snapshot.material_asset!;
    expect(snapshot.material_capture!.map(row => row.id)).toEqual([captureId]);
    expect(new Set(assets.map(row => row.capture_id))).toEqual(new Set([captureId]));
    expect(new Set(assets.map(row => row.source_asset_id)).size).toBe(LIMIT);
    expect(assets.map(row => row.upload_request_id)).toEqual(uploads.map(item => item.uploadId));
    expect(assets.map(row => JSON.parse(String(row.hints_json)))).toEqual(expectedHints);
    const storedPages: number[] = [];
    for (const asset of assets) {
      const response = await page.request.get(`${gateway.base}/s/materials/assets/${asset.id}/image`);
      expect(response.ok()).toBe(true);
      const meta = await sharp(await response.body()).metadata();
      storedPages.push(meta.width! - 180);
    }
    expect(storedPages).toEqual(EXPECTED_PAGES);
  } finally {
    await gateway.close();
  }
});
