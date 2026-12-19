/**
 * #358：多页托盘里两张以上照片可以「合为一卷上传」或「分别上传」。
 * 分别上传按单页逐张发出、保持页序、不改记住的多页模式；合为一卷仍共享同一拍摄批次并带页码与类型提示。
 * 单张时只显示「上传」，320px 宽下两个动作都可点。
 */
import sharp from 'sharp';
import { expect, test, type Page } from '@playwright/test';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });

type PhotoFile = { name: string; mimeType: string; buffer: Buffer };
type Upload = { captureId: string; uploadId: string; hints: Record<string, unknown>; width: number; height: number };

const dock = (page: Page) => page.locator('[data-testid="capture-dock"]:visible');
const entryInput = (page: Page) => page.locator('#home-capture-input:visible, #camera-input:visible').last();
const sheetInput = (page: Page) => page.locator('#capture-start-input');

async function photo(width: number, height: number, shade: number, name: string): Promise<PhotoFile> {
  return {
    name,
    mimeType: 'image/jpeg',
    buffer: await sharp({ create: { width, height, channels: 3, background: { r: 40 + shade, g: shade * 2, b: 150 } } }).jpeg().toBuffer(),
  };
}

function part(body: Buffer, name: string, boundary: string): string {
  const marker = body.indexOf(Buffer.from(`name="${name}"`, 'latin1'));
  if (marker < 0) throw new Error(`missing form field ${name}`);
  const start = body.indexOf('\r\n\r\n', marker);
  const end = body.indexOf(Buffer.from(`\r\n--${boundary}`, 'latin1'), start);
  if (start < 0 || end < 0) throw new Error(`malformed form field ${name}`);
  return body.subarray(start + 4, end).toString('utf8');
}

function photoBytes(body: Buffer, boundary: string): Buffer {
  const marker = body.indexOf(Buffer.from('name="photo"', 'latin1'));
  if (marker < 0) throw new Error('missing photo part');
  const start = body.indexOf('\r\n\r\n', marker);
  const end = body.indexOf(Buffer.from(`\r\n--${boundary}`, 'latin1'), start);
  if (start < 0 || end < 0) throw new Error('malformed photo part');
  return body.subarray(start + 4, end);
}

async function trackUploads(page: Page): Promise<{ uploads: Upload[]; legacy: string[] }> {
  const uploads: Upload[] = [];
  const legacy: string[] = [];
  await page.route('**/s/materials/uploads', async route => {
    const request = route.request();
    const body = request.postDataBuffer() ?? Buffer.alloc(0);
    const contentType = String(request.headers()['content-type'] ?? '');
    const boundary = /boundary=([^;]+)/.exec(contentType)?.[1]?.replace(/^"|"$/g, '') ?? '';
    const meta = await sharp(photoBytes(body, boundary)).metadata();
    uploads.push({
      captureId: part(body, 'captureId', boundary),
      uploadId: String(request.headers()['x-upload-id'] ?? ''),
      hints: JSON.parse(part(body, 'hints', boundary)) as Record<string, unknown>,
      width: meta.width ?? 0,
      height: meta.height ?? 0,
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
  await expect(dock(page)).toHaveAttribute('data-capture-route', 'materials');
}

async function chooseMultiSheet(page: Page): Promise<void> {
  await page.locator('[data-testid="capture-mode-control"]:visible').last().click();
  await expect(page.getByTestId('capture-mode-sheet')).toBeVisible();
  await page.getByTestId('capture-mode-multi').click();
}

async function waitAssets(gateway: MaterialGateway, count: number): Promise<Record<string, unknown>[]> {
  await expect.poll(async () => ((await gateway.snapshot()).material_asset ?? []).length, { timeout: 20_000 }).toBe(count);
  return ((await gateway.snapshot()).material_asset ?? []).map(row => JSON.parse(String(row.hints_json)) as Record<string, unknown>);
}

async function checkNarrowTray(page: Page): Promise<void> {
  const boxes = await page.evaluate(() => ['capture-set-discard', 'capture-set-done', 'capture-set-separate'].map(id => {
    const node = document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
    if (!node) return { id, missing: true, left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
    const rect = node.getBoundingClientRect();
    return { id, missing: false, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height };
  }));
  const overlaps = (a: typeof boxes[number], b: typeof boxes[number]) =>
    Math.min(a.right, b.right) > Math.max(a.left, b.left) + 0.5 && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) + 0.5;
  for (const box of boxes) {
    expect(box.missing).toBe(false);
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(320.5);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(page.viewportSize()!.height + 0.5);
  }
  expect(overlaps(boxes[1]!, boxes[2]!)).toBe(false);
  expect(overlaps(boxes[0]!, boxes[1]!)).toBe(false);
  expect(overlaps(boxes[0]!, boxes[2]!)).toBe(false);
}

async function checkShortInlineDock(page: Page): Promise<void> {
  const dock = page.locator('.intake-bottom');
  const camera = page.locator('.capture-inline #camera-input');
  await page.setViewportSize({ width: 320, height: 568 });
  await expect(page.getByTestId('capture-mode-hold')).toBeVisible();
  const cameraBox = await camera.boundingBox();
  expect(cameraBox?.width).toBeGreaterThan(40);
  expect(cameraBox?.height).toBeGreaterThan(40);
  // Reserve a visible header and enough room to use the page's own save action.
  expect((await dock.boundingBox())!.y).toBeGreaterThanOrEqual(44 + 140);
  await checkNarrowTray(page);
  await page.setViewportSize({ width: 568, height: 320 });
  expect((await dock.boundingBox())!.y).toBeGreaterThanOrEqual(44 + 96);
  expect(await dock.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  await dock.evaluate(el => el.scrollTo(0, el.scrollHeight));
  await expect(camera).toBeInViewport({ ratio: 0.95 });
  await camera.tap({ trial: true });
  await dock.evaluate(el => el.scrollTo(0, 0));
  await expect(page.getByTestId('capture-set-discard')).toBeInViewport({ ratio: 0.95 });
  await page.getByTestId('capture-set-discard').tap({ trial: true });
  await page.setViewportSize({ width: 320, height: 640 });
}

test('合为一卷上传：共享批次、页码与类型提示，照片顺序不变', async ({ page }) => {
  test.setTimeout(120_000);
  const gateway = await materialGateway();
  try {
    const { uploads, legacy } = await trackUploads(page);
    await enterMaterials(page, gateway);
    const first = await photo(180, 240, 20, 'page-a.jpg');
    const second = await photo(260, 200, 70, 'page-b.jpg');
    await chooseMultiSheet(page);
    await sheetInput(page).setInputFiles(first);
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
    await entryInput(page).setInputFiles(second);
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
    await page.getByTestId('capture-page').nth(1).getByRole('button', { name: '答题卡', exact: true }).click();

    const combine = page.getByRole('button', { name: '合为一卷上传', exact: true });
    await expect(combine).toBeVisible();
    await expect(combine).toHaveAttribute('data-testid', 'capture-set-done');
    await expect(page.getByRole('button', { name: '分别上传', exact: true })).toHaveAttribute('data-testid', 'capture-set-separate');
    await combine.click();

    await expect.poll(() => uploads.length, { timeout: 20_000 }).toBe(2);
    const stored = await waitAssets(gateway, 2);
    expect(legacy).toEqual([]);
    expect(uploads.map(item => item.hints)).toEqual([
      { captureMode: 'multi', pageIndex: 1, pageCount: 2 },
      { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' },
    ]);
    expect(uploads.map(item => [item.width, item.height])).toEqual([[180, 240], [260, 200]]);
    expect(uploads[0]!.captureId).toMatch(/^cap_[0-9a-f]{16}$/);
    expect(uploads[1]!.captureId).toBe(uploads[0]!.captureId);
    expect(stored).toEqual(uploads.map(item => item.hints));
    await expect(page.getByTestId('capture-tray')).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');
  } finally {
    await gateway.close();
  }
});

test('分别上传：逐张按单页发出一次，顺序不变，多页模式保留且托盘清空', async ({ page }) => {
  test.setTimeout(120_000);
  const gateway = await materialGateway();
  try {
    const { uploads, legacy } = await trackUploads(page);
    await enterMaterials(page, gateway);
    const first = await photo(180, 240, 30, 'page-a.jpg');
    const second = await photo(260, 200, 80, 'page-b.jpg');
    await chooseMultiSheet(page);
    await sheetInput(page).setInputFiles([first, second]);
    await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');

    const separate = page.getByRole('button', { name: '分别上传', exact: true });
    await expect(separate).toBeVisible();
    await expect(separate).toHaveAttribute('data-testid', 'capture-set-separate');
    await expect(page.getByRole('button', { name: '合为一卷上传', exact: true })).toHaveAttribute('data-testid', 'capture-set-done');
    // Send both clicks in one task, even if the DOM is being torn down.
    await separate.evaluate(button => {
      const combined = document.querySelector<HTMLButtonElement>('[data-testid="capture-set-done"]')!;
      (button as HTMLButtonElement).click();
      combined.click();
    });

    await expect.poll(() => uploads.length, { timeout: 20_000 }).toBe(2);
    const stored = await waitAssets(gateway, 2);
    expect(legacy).toEqual([]);
    for (const upload of uploads) {
      expect(upload.hints).toEqual({ captureMode: 'single' });
      expect(upload.hints).not.toHaveProperty('pageIndex');
      expect(upload.hints).not.toHaveProperty('pageCount');
      expect(upload.hints).not.toHaveProperty('pageKind');
    }
    expect(uploads.map(item => [item.width, item.height])).toEqual([[180, 240], [260, 200]]);
    expect(new Set(uploads.map(item => item.uploadId)).size).toBe(2);
    expect(stored).toEqual([{ captureMode: 'single' }, { captureMode: 'single' }]);
    await expect(page.getByTestId('capture-tray')).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');
    expect(await page.evaluate(() => localStorage.getItem('sel-capture-mode'))).toBe('multi');
    await expect(page.locator('.capture-inline [data-testid="capture-mode-control"]')).toContainText('多页');
    await page.locator('.capture-inline #camera-input').setInputFiles([first, second]);
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
    await page.getByTestId('capture-page-delete').last().click();
    await expect(page.getByTestId('capture-set-separate')).toHaveCount(0);
    await expect(page.getByTestId('capture-set-done')).toHaveAccessibleName('上传');
    await page.getByTestId('capture-set-discard').click();
    expect(uploads).toHaveLength(2);
  } finally {
    await gateway.close();
  }
});

test('320px 宽下两个动作可见可点；单张只显示上传', async ({ page }) => {
  test.setTimeout(120_000);
  const gateway = await materialGateway();
  try {
    const { uploads } = await trackUploads(page);
    await page.setViewportSize({ width: 320, height: 640 });
    await enterMaterials(page, gateway);
    const first = await photo(180, 240, 40, 'page-a.jpg');
    const second = await photo(260, 200, 90, 'page-b.jpg');
    await chooseMultiSheet(page);
    await sheetInput(page).setInputFiles(first);
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');

    const uploadOnly = page.getByRole('button', { name: '上传', exact: true });
    await expect(uploadOnly).toBeVisible();
    await expect(uploadOnly).toHaveAttribute('data-testid', 'capture-set-done');
    await expect(page.getByTestId('capture-set-separate')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '分别上传', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '合为一卷上传', exact: true })).toHaveCount(0);

    await entryInput(page).setInputFiles(second);
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
    const combine = page.getByRole('button', { name: '合为一卷上传', exact: true });
    const separate = page.getByRole('button', { name: '分别上传', exact: true });
    await expect(combine).toBeVisible();
    await expect(combine).toHaveAttribute('data-testid', 'capture-set-done');
    await expect(separate).toBeVisible();
    await expect(separate).toHaveAttribute('data-testid', 'capture-set-separate');

    await checkNarrowTray(page);
    await separate.tap();
    await expect.poll(() => uploads.length, { timeout: 20_000 }).toBe(2);
    await waitAssets(gateway, 2);
    expect(uploads.every(item => item.hints.captureMode === 'single')).toBe(true);
    await expect(page.getByTestId('capture-tray')).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');
    await expect(page.locator('div.ion-page:has(> ion-content.home)')).toHaveClass(/ion-page-hidden/);
    await page.locator('.capture-inline #camera-input').setInputFiles([first, second]);
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
    await checkNarrowTray(page);
    await checkShortInlineDock(page);
    await combine.tap({ trial: true });
    await separate.tap({ trial: true });
    await page.getByTestId('capture-set-discard').tap();
    await expect(page.getByTestId('capture-tray')).toHaveCount(0);
    expect(uploads).toHaveLength(2);
  } finally {
    await gateway.close();
  }
});
