/**
 * Issue #217：旧服务端页面不再出现。真实邀请码网关 + 材料夹具（合成照片、mock 模型）：
 * - /s/me → 我的邀请码（/s/account，服务端渲染）→ 返回 → 回到单页应用 /s/me；
 * - 题目详情 → 查看材料与批改来源（/s/materials/questions/:id）→ 返回 → 回到 /s/q/<id>；
 * - 直接访问旧错题本 /s/items → 落在单页应用错题本（SPA 独有的 test id）。
 */
import crypto from 'node:crypto';
import sharp from 'sharp';
import { expect, test, type Page } from '@playwright/test';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';

test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
test.setTimeout(120000);

/** Log in, pick a stage, upload a synthetic photo with a teacher cross, then file the crossed question
 *  with one explicit pick through the SPA intake API (since #222 nothing files itself). */
async function enterWithFiledItem(page: Page, g: MaterialGateway): Promise<void> {
  await page.goto(g.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(g.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await expect(page.getByRole('heading', { name: '你现在读初中还是高中？' })).toBeVisible();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
  const session = await (await page.request.get(g.base + '/s/materials/session')).json();
  const capture = await (await page.request.post(g.base + '/s/materials/captures', {
    headers: { accept: 'application/json', 'x-draft-namespace': session.draftNamespace },
    data: { requestId: crypto.randomUUID() },
  })).json();
  const photo = await sharp({ create: { width: 240, height: 320, channels: 3, background: '#fff' } }).jpeg().toBuffer();
  const uploaded = await page.request.post(g.base + '/s/materials/uploads', {
    headers: { accept: 'application/json', 'x-draft-namespace': session.draftNamespace, 'x-upload-id': crypto.randomUUID() },
    multipart: { captureId: capture.id, hints: '{}', photo: { name: 'synthetic.jpg', mimeType: 'image/jpeg', buffer: photo } },
  });
  expect(uploaded.status()).toBe(200);
  await expect.poll(async () => (await g.snapshot()).material_job!.every(j => j.state === 'succeeded'), { timeout: 30000 }).toBe(true);
  // Since #222 even the crossed question waits for an explicit pick: file it through the SPA intake API.
  const assetId = (await g.snapshot()).material_asset![0]!.id;
  const intake = await (await page.request.get(g.base + '/s/api/intake', { headers: { accept: 'application/json' } })).json() as { photos: Array<{ id: string; candidates: Array<{ id: string; verdict: string }> }> };
  const wrong = intake.photos.find(photo => photo.id === assetId)?.candidates.find(candidate => candidate.verdict === 'wrong');
  if (wrong) {
    const selected = await page.request.post(g.base + `/s/api/intake/photos/${assetId}/select`, {
      headers: { accept: 'application/json', 'content-type': 'application/json', 'x-draft-namespace': session.draftNamespace },
      data: { ids: [wrong.id] },
    });
    expect(selected.status()).toBe(200);
    expect(await selected.json()).toMatchObject({ included: 1 });
  }
}

test('我的邀请码页的返回回到单页应用设置页', async ({ page }) => {
  const g = await materialGateway();
  try {
    await enterWithFiledItem(page, g);
    await page.goto(g.base + '/s/me');
    await expect(page.getByTestId('settings-my-invite')).toBeVisible();
    await page.getByTestId('settings-my-invite').click();
    await page.waitForURL(/\/s\/account$/);
    // 服务端渲染的邀请码页：没有旧标签栏，返回指向单页应用。
    await expect(page.getByTestId('root-tabs')).toHaveCount(0);
    await expect(page.getByTestId('back-link')).toHaveAttribute('href', '/s/me');
    await page.getByTestId('back-link').click();
    await page.waitForURL(/\/s\/me$/);
    await expect(page.getByTestId('settings-my-invite')).toBeVisible();
  } finally { await g.close(); }
});

test('查看材料与批改来源的返回回到单页应用题目详情', async ({ page }) => {
  const g = await materialGateway({ pages: [{ parts: [
    { role: 'question', number: '1', text: '1. Solve x + 1 = 3' },
    { role: 'student_work', number: '1', text: 'x = 3' },
    { role: 'teacher_mark', number: '1', text: '×' },
  ] }] });
  try {
    await enterWithFiledItem(page, g);
    await page.goto(g.base + '/s/');
    await expect(page.getByTestId('item-card')).toHaveCount(1);
    await page.getByTestId('item-card').first().click();
    await page.waitForURL(/\/s\/q\/itm_/);
    const itemUrl = new URL(page.url()).pathname;
    await expect(page.getByTestId('question-text')).toContainText('Solve x + 1');
    await page.getByTestId('item-more').click();
    await page.getByRole('link', { name: '查看材料与批改来源' }).click();
    await page.waitForURL(/\/s\/materials\/questions\//);
    // 服务端渲染的材料页：返回指向这道错题的单页应用详情页。
    await expect(page.getByTestId('root-tabs')).toHaveCount(0);
    await expect(page.getByTestId('back-link')).toHaveAttribute('href', itemUrl);
    await page.getByTestId('back-link').click();
    await page.waitForURL(new RegExp(itemUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'));
    await expect(page.getByTestId('question-text')).toContainText('Solve x + 1');
  } finally { await g.close(); }
});

test('直接访问旧错题本 /s/items 落在单页应用错题本', async ({ page }) => {
  const g = await materialGateway({ pages: [{ parts: [
    { role: 'question', number: '1', text: '1. Solve x + 1 = 3' },
    { role: 'student_work', number: '1', text: 'x = 3' },
    { role: 'teacher_mark', number: '1', text: '×' },
  ] }] });
  try {
    await enterWithFiledItem(page, g);
    await page.goto(g.base + '/s/items');
    await page.waitForURL(/\/s\/$/);
    // SPA 独有的卡片（旧服务端错题本没有这个 test id）。
    await expect(page.getByTestId('item-card')).toHaveCount(1);
    await expect(page.getByTestId('root-tabs')).toHaveCount(0);
    // 旧设置页同样落到单页应用设置页。
    await page.goto(g.base + '/s/settings');
    await page.waitForURL(/\/s\/me$/);
    await expect(page.getByTestId('settings-my-invite')).toBeVisible();
  } finally { await g.close(); }
});

test('旧练习书签回到错题本，仍能打开以前收录的题和 AI 解答', async ({ page }) => {
  const g = await materialGateway({ pages: [{ parts: [
    { role: 'question', number: '1', text: '1. Solve x + 1 = 3' },
    { role: 'student_work', number: '1', text: 'x = 3' },
    { role: 'teacher_mark', number: '1', text: '×' },
  ] }] });
  try {
    await enterWithFiledItem(page, g);
    await g.age();
    const stored = (await g.snapshot()).error_item!;
    expect(stored).toHaveLength(1);
    const itemId = stored[0]!.id as string;
    const { draftNamespace } = await (await page.request.get(g.base + '/s/materials/session')).json();
    for (const path of ['/s/choose', '/s/items/' + itemId + '/practice', '/s/practices/start']) {
      const response = await page.request.post(g.base + path, {
        headers: { origin: g.base },
        form: { namespace: draftNamespace, itemIds: itemId, key: crypto.randomUUID() },
        maxRedirects: 0,
      });
      expect(response.status(), path).toBe(404);
    }
    for (const path of [
      '/s/practices', '/s/choose', '/s/practice/pkt_old', '/s/practice/pkt_old/submit',
      '/s/practice/pkt_old/feedback', '/s/why/pkt_old', '/s/print/pkt_old',
      '/s/print/pkt_old/sheet', '/s/record/pkt_old', '/s/results/pkt_old',
    ]) {
      const response = await page.request.get(g.base + path, { maxRedirects: 0 });
      expect(response.status(), path).toBe(303);
      expect(response.headers().location, path).toBe('/s/');
    }

    await page.goto(g.base + '/s/print/pkt_old/sheet');
    await expect(page).toHaveURL(g.base + '/s/');
    await expect(page.getByTestId('item-card')).toHaveCount(1);
    await expect(page.getByRole('link', { name: /选题练习|打印练习|继续练习/ })).toHaveCount(0);
    await page.getByTestId('item-card').click();
    await expect(page.getByTestId('question-text')).toContainText('Solve x + 1 = 3');
    await expect(page.getByTestId('item-answer')).toContainText('AI 解答，仅供参考', { timeout: 20000 });
    await page.getByTestId('item-answer').click();
    await expect(page.getByTestId('solution-answer')).toContainText('【mock】');
    const after = await g.snapshot();
    expect(after.review_packet).toHaveLength(0);
    expect(after.review_attempt).toHaveLength(0);
  } finally { await g.close(); }
});

test('未选学段的新账号访问旧入口 /s/capture 与 /s/items/:id 时先选学段，不卡在错误页', async ({ page }) => {
  const g = await materialGateway();
  try {
    await page.goto(g.base + '/s/');
    await page.getByLabel('12 位邀请码').fill(g.codes[0]!);
    await page.getByRole('button', { name: '进入我的错题本' }).click();
    await expect(page.getByRole('heading', { name: '你现在读初中还是高中？' })).toBeVisible();

    // 不选学段直接进旧题目详情书签 → 303 /s/q/...，应进入学段选择页而非死胡同错误页。
    await page.goto(g.base + '/s/items/itm_missing');
    await page.waitForURL(/\/s\/q\/itm_missing$/);
    await expect(page.getByRole('button', { name: '初中', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '重试' })).toHaveCount(0);

    // 不选学段直接进旧拍照书签 → 303 /s/new，同样应进入学段选择页，选完即可进入应用。
    await page.goto(g.base + '/s/capture');
    await page.waitForURL(/\/s\/new$/);
    await expect(page.getByRole('button', { name: '初中', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '初中', exact: true }).click();
    await expect(page.getByTestId('empty-notebook')).toBeVisible();

    // SPA 内部遇到 409 stage_required（例如直接渲染 /s/new 或 /s/q/:id）时，也必须展示 StageGate 而不是死胡同错误页。
    const stage409 = { status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'stage_required', message: '请先选择初中或高中。' } }) };
    await page.route('**/s/api/intake*', route => route.fulfill(stage409));
    await page.goto(g.base + '/s/new');
    await expect(page.getByTestId('stage-gate')).toBeVisible();
    await page.unroute('**/s/api/intake*');

    await page.route('**/s/api/items/itm_missing', route => route.fulfill(stage409));
    await page.goto(g.base + '/s/q/itm_missing');
    await expect(page.getByTestId('stage-gate')).toBeVisible();
    await page.unroute('**/s/api/items/itm_missing');
  } finally { await g.close(); }
});
