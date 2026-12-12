/**
 * #301 — 详情页补拍答案：真实文件输入覆盖整行（含左右内边距），手指直接命中，
 * 取消零请求、可重选同一文件、上传中连点不新增请求、明确拒绝后重选只新增一张、
 * 已写入但丢响应时提示核对列表且不自动补发。全部走临时端口的自包含合成网关。
 */
import { expect, test as base, type FileChooser, type Page } from '@playwright/test';
import sharp from 'sharp';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';

async function jpeg(background: string) {
  const buffer = await sharp({ create: { width: 700, height: 990, channels: 3, background } }).jpeg().toBuffer();
  return { name: 'synthetic.jpg', mimeType: 'image/jpeg', buffer };
}

interface DetailFixture { gateway: MaterialGateway; itemId: string; posts: string[]; choosers: FileChooser[] }

const test = base.extend<{ detail: DetailFixture }>({
  detail: async ({ page }, use) => {
    const gateway = await materialGateway({ pages: [{ parts: [
      { role: 'question', number: '1', text: '解方程 2x + 6 = 18，求 x 的值。' },
    ] }] });
    const posts: string[] = [];
    const choosers: FileChooser[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && /\/s\/api\/items\/[^/]+\/answer-photos$/.test(request.url())) posts.push(request.url());
    });
    page.on('filechooser', chooser => choosers.push(chooser));
    try {
      await page.goto(gateway.base + '/s/');
      await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
      await page.getByRole('button', { name: '进入我的错题本' }).tap();
      await page.getByRole('button', { name: '初中', exact: true }).tap();
      await expect(page.getByTestId('empty-notebook')).toBeVisible();
      await page.locator('#home-capture-input').setInputFiles(await jpeg('#faf7eb'));
      await expect(page.getByTestId('pick-candidate')).toHaveCount(1, { timeout: 30_000 });
      await page.getByTestId('pick-checkbox').tap();
      await page.getByTestId('pick-submit').tap();
      await expect(page.getByTestId('intake-question')).toHaveCount(1, { timeout: 20_000 });
      await page.getByTestId('intake-done').tap();
      const card = page.getByTestId('item-card');
      await expect(card).toHaveCount(1);
      await card.tap();
      await expect(page.getByTestId('question-text')).toContainText('求 x 的值');
      const itemId = page.url().split('/').at(-1)!;
      await page.getByTestId('answer-photo-add').scrollIntoViewIfNeeded();
      await use({ gateway, itemId, posts, choosers });
    } finally {
      await gateway.close();
    }
  },
});

test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

const answerPhotos = async (page: Page, detail: DetailFixture): Promise<unknown[]> => {
  const response = await page.request.get(`${detail.gateway.base}/s/api/items/${detail.itemId}`);
  expect(response.ok()).toBe(true);
  return (await response.json()).answerPhotos as unknown[];
};

/** 在整行坐标点一次：必须恰好打开一次选择器，且选择器来自真实的答案输入。 */
async function tapOnce(page: Page, detail: DetailFixture, x: number, y: number): Promise<FileChooser> {
  const before = detail.choosers.length;
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 5000 }),
    page.touchscreen.tap(x, y),
  ]);
  expect(await page.getByTestId('answer-photo-input').evaluate((node, picked) => node === picked, chooser.element())).toBe(true);
  expect(detail.choosers.length).toBe(before + 1);
  return chooser;
}

for (const width of [360, 390, 430]) {
  test(`${width}px 真实输入盖住整行：左、右内缩 8px 与中心直接命中，各点一次只开一次选择器，取消零请求后可重选同一文件`, async ({ page, detail }) => {
    await page.setViewportSize({ width, height: 844 });
    const row = page.getByTestId('answer-photo-add');
    const input = page.getByTestId('answer-photo-input');
    await row.scrollIntoViewIfNeeded();
    const box = (await input.boundingBox())!;
    expect(box.width).toBeGreaterThan(40);
    expect(box.height).toBeGreaterThan(40);
    const rowBox = (await row.boundingBox())!;
    expect(box.width).toBeCloseTo(rowBox.width, 0);
    expect(box.height).toBeCloseTo(rowBox.height, 0);
    await expect(input).toHaveAttribute('aria-label', '拍照录入答案');
    expect(await input.evaluate(el => getComputedStyle(el).display)).not.toBe('none');

    // 透明的原生输入获得键盘焦点时，整行应有可见反馈。
    await page.keyboard.press('Tab');
    await input.focus();
    await expect(input).toBeFocused();
    await expect(row).toHaveCSS('outline-style', 'solid');
    await input.blur();
    const y = rowBox.y + rowBox.height / 2;
    const points = [
      { name: '左内缩 8px', x: rowBox.x + 8 },
      { name: '中心', x: rowBox.x + rowBox.width / 2 },
      { name: '右内缩 8px', x: rowBox.x + rowBox.width - 8 },
    ];
    for (const point of points) {
      const topIsInput = await page.evaluate(({ x, y: py }) =>
        document.elementsFromPoint(x, py)[0] === document.querySelector('[data-testid="answer-photo-input"]'), { x: point.x, y });
      expect(topIsInput, `${point.name} 应直接命中真实文件输入`).toBe(true);
      await (await tapOnce(page, detail, point.x, y)).setFiles([]);
    }
    // 取消：零请求、无错误提示；三点各一次，没有多开的选择器。
    await page.waitForTimeout(200);
    expect(detail.choosers).toHaveLength(3);
    expect(detail.posts).toHaveLength(0);
    await expect(page.locator('ion-toast:not(.overlay-hidden)')).toHaveCount(0);
    expect(await answerPhotos(page, detail)).toHaveLength(0);

    // 取消后重选同一文件：值已清空，能再次选中并只传一张。
    await (await tapOnce(page, detail, points[1]!.x, y)).setFiles(await jpeg('#ffffff'));
    await expect(row).toContainText('已录 1 张', { timeout: 20_000 });
    expect(detail.posts).toHaveLength(1);
    expect(await answerPhotos(page, detail)).toHaveLength(1);
  });
}

test('服务端明确拒绝后重选同一文件只新增一张：失败显示原因，拒绝不留记录', async ({ page, detail }) => {
  const row = page.getByTestId('answer-photo-add');
  const input = page.getByTestId('answer-photo-input');
  const file = await jpeg('#f3ede1');
  await page.route('**/s/api/items/*/answer-photos', route => route.request().method() === 'POST'
    ? route.fulfill({ status: 400, contentType: 'application/json', json: { error: { code: 'invalid_request', message: '这张照片读不出来，换一张试试。', requestId: 'req-issue301-reject' } } })
    : route.fallback());
  await input.tap();
  await expect.poll(() => detail.choosers.length).toBe(1);
  await detail.choosers[0]!.setFiles(file);
  await expect(page.locator('ion-toast:not(.overlay-hidden)')).toContainText('这张照片读不出来，换一张试试。');
  await expect(row).not.toContainText('已录');
  expect(detail.posts).toHaveLength(1);
  expect(await answerPhotos(page, detail)).toHaveLength(0);

  await page.unroute('**/s/api/items/*/answer-photos');
  await input.tap();
  await expect.poll(() => detail.choosers.length).toBe(2);
  await detail.choosers[1]!.setFiles(file);
  await expect(row).toContainText('已录 1 张', { timeout: 20_000 });
  expect(detail.posts).toHaveLength(2);
  expect(await answerPhotos(page, detail)).toHaveLength(1);
});

test('上传中连点不新增请求：输入本身禁用，慢响应期间只有一张 POST', async ({ page, detail }) => {
  const row = page.getByTestId('answer-photo-add');
  const input = page.getByTestId('answer-photo-input');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/s/api/items/*/answer-photos', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  });
  const box = (await input.boundingBox())!;
  await input.tap();
  await expect.poll(() => detail.choosers.length).toBe(1);
  await detail.choosers[0]!.setFiles(await jpeg('#e8f0e4'));
  await expect(row).toContainText('正在上传…');
  await expect(input).toBeDisabled();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  for (let i = 0; i < 3; i += 1) await page.touchscreen.tap(x, y);
  await page.waitForTimeout(250);
  expect(detail.choosers).toHaveLength(1);
  expect(detail.posts).toHaveLength(1);
  release();
  await expect(row).toContainText('已录 1 张', { timeout: 20_000 });
  await expect(input).toBeEnabled();
  expect(detail.posts).toHaveLength(1);
  expect(await answerPhotos(page, detail)).toHaveLength(1);
});

for (const failure of ['断网', '错误页', '网关异常']) {
  test(`提交后遇到${failure}：先核对照片，不自动补发，重读可见`, async ({ page, detail }) => {
    const row = page.getByTestId('answer-photo-add');
    const input = page.getByTestId('answer-photo-input');
    await page.route('**/s/api/items/*/answer-photos', async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      await route.fetch(); // 服务器已经写入
      if (failure === '断网') await route.abort();
      else if (failure === '错误页') await route.fulfill({ status: 502, contentType: 'text/html', body: '<html></html>' });
      else await route.fulfill({ status: 503, json: { error: 'temporary' } });
    });
    await input.tap();
    await expect.poll(() => detail.choosers.length).toBe(1);
    await detail.choosers[0]!.setFiles(await jpeg('#e1e8f3'));
    await expect(page.locator('ion-toast:not(.overlay-hidden)')).toContainText('先核对答案照片列表');
    await expect(input).toBeEnabled();
    expect(detail.posts).toHaveLength(1);
    await page.waitForTimeout(1200);
    expect(detail.posts).toHaveLength(1); // 不自动补发
    await expect(row).not.toContainText('已录');

    await page.unroute('**/s/api/items/*/answer-photos');
    await page.reload(); // 网络恢复后重读这道题
    await expect(row).toContainText('已录 1 张', { timeout: 20_000 });
    expect(detail.posts).toHaveLength(1); // 重读也没有补发 POST
    expect(await answerPhotos(page, detail)).toHaveLength(1);
    await page.getByTestId('item-answer').scrollIntoViewIfNeeded();
    await page.getByTestId('item-answer').tap();
    await expect(page.getByTestId('answer-photo')).toHaveCount(1);
  });
}

test('失效会话收到登录页时，沿用重新登录流程，不重放上传', async ({ page, detail }) => {
  await page.route('**/s/api/items/*/answer-photos', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    await route.fulfill({ status: 200, contentType: 'text/html', body: '<html>重新登录</html>' });
  });
  await page.getByTestId('answer-photo-input').tap();
  await expect.poll(() => detail.choosers.length).toBe(1);
  await detail.choosers[0]!.setFiles(await jpeg('#e1e8f3'));
  await page.waitForURL(detail.gateway.base + '/s/');
  await expect(page.getByTestId('item-card')).toHaveCount(1);
  expect(detail.posts).toHaveLength(1);
  expect(await answerPhotos(page, detail)).toHaveLength(0);
});
