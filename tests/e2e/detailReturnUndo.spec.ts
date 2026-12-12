/** #290 — use the real student gateway and touch controls. Only the two failures are injected. */
import { expect, test as base, type Page } from '@playwright/test';
import sharp from 'sharp';
import { materialGateway } from '../helpers/materialGateway.js';

const test = base.extend<{ detail: string; multi: boolean }>({
  multi: [false, { option: true }],
  detail: async ({ page, multi }, use) => {
    const first = { role: 'question', number: '1', text: '已入本：计算 12 + 5。' } as const;
    const second = { role: 'question', number: '2', text: '待加入：计算 24 + 6。' } as const;
    const gateway = await materialGateway({ pages: multi ? [
      { parts: [{ ...first, subpart: '(1)' }] },
      { parts: [{ ...second, number: '1', subpart: '(2)' }] },
    ] : [{ parts: [first, second] }] });
    try {
      await page.goto(gateway.base + '/s/');
      await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
      await page.getByRole('button', { name: '进入我的错题本' }).tap();
      await page.getByRole('button', { name: '初中', exact: true }).tap();
      await expect(page.getByTestId('empty-notebook')).toBeVisible();
      const jpeg = async (background: string) => ({
        name: 'synthetic.jpg', mimeType: 'image/jpeg',
        buffer: await sharp({ create: { width: 240, height: 320, channels: 3, background } }).jpeg().toBuffer(),
      });
      if (multi) {
        await page.locator('[data-testid="capture-mode-control"]:visible').last().tap();
        await page.getByTestId('capture-mode-multi').tap();
        await page.locator('#capture-start-input').setInputFiles(await jpeg('#efe9dd'));
        await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
        await page.locator('#camera-input').setInputFiles(await jpeg('#cadaef'));
        await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
        await page.getByTestId('capture-page').nth(0).getByRole('button', { name: '试卷', exact: true }).tap();
        await page.getByTestId('capture-page').nth(1).getByRole('button', { name: '答题卡', exact: true }).tap();
        await page.getByTestId('capture-set-done').tap();
        await expect(page.getByTestId('intake-question-card')).toHaveCount(1, { timeout: 30_000 });
      } else {
        await page.locator('#home-capture-input').setInputFiles(await jpeg('#efe9dd'));
      }
      const rows = page.getByTestId('pick-candidate');
      await expect(rows).toHaveCount(2, { timeout: 30_000 });
      await rows.filter({ hasText: '12 + 5' }).getByTestId('pick-checkbox').tap();
      await page.getByTestId('pick-submit').tap();
      const filed = page.getByTestId('intake-question').filter({ hasText: '12 + 5' });
      await expect(filed).toBeVisible({ timeout: 20_000 });
      await pending(page).tap();
      await expect(pending(page)).toBeChecked();
      await filed.getByText(/12 \+ 5/).tap();
      await expect(page.getByTestId('question-text')).toContainText('12 + 5');
      await use(page.url());
    } finally {
      await gateway.close();
    }
  },
});

test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
const pending = (page: Page) => page.getByTestId('pick-candidate').filter({ hasText: '24 + 6' }).getByTestId('pick-checkbox');
const undo = (page: Page) => page.getByRole('button', { name: '撤销', exact: true });

async function remove(page: Page, source: 'bottom' | 'menu'): Promise<void> {
  if (source === 'menu') {
    await page.getByTestId('item-more').tap();
    await page.locator('ion-popover').getByText('不是错题，移除').tap();
  } else {
    await page.getByTestId('discard').tap();
  }
  await page.locator('ion-action-sheet:not(.overlay-hidden)').getByRole('button', { name: '移除', exact: true }).tap();
}

test('录入 → 详情 → 移除后在录入页撤销，保留另一题的勾选和本题的笔记', async ({ page, detail }) => {
  const note = page.getByRole('textbox', { name: '我的笔记', exact: true });
  const text = '先把加数写在同一列。';
  await note.fill(text);
  await expect(page.getByTestId('remark-status')).toHaveText('已保存');
  const photo = page.getByTestId('item-photo').first().locator('img');
  const src = await photo.getAttribute('src');
  expect(src).toBeTruthy();

  await remove(page, 'menu');
  await expect(page).toHaveURL(/\/s\/new$/);
  await expect(undo(page)).toBeVisible();
  await expect(page.getByTestId('intake-question')).toHaveCount(0);
  await expect(pending(page)).toBeChecked();
  await undo(page).tap();
  const restored = page.getByTestId('intake-question').filter({ hasText: '12 + 5' });
  await expect(restored).toBeVisible();
  await expect(pending(page)).toBeChecked();
  await restored.getByText(/12 \+ 5/).tap();
  await expect(page).toHaveURL(detail);
  await page.reload();
  await expect(note).toHaveValue(text);
  await expect(photo).toHaveAttribute('src', src!);
  await expect(undo(page)).toHaveCount(0);
});

test('直链详情移除后回错题本，恢复失败仍能重试，刷新后不重播撤销', async ({ context, detail }) => {
  const tab = await context.newPage();
  // Previous browser history exists, but it does not belong to this app.
  await tab.goto('data:text/html,<p>synthetic</p>');
  await tab.goto(detail);
  await expect(tab.getByTestId('question-text')).toContainText('12 + 5');
  await remove(tab, 'bottom');
  await expect(tab).toHaveURL(url => url.origin === new URL(detail).origin && /^\/s\/?$/.test(url.pathname));
  // #307: 移出的题已不在，但同卷另一题仍待收录——空本让位给 intake-hint，不再显示拍摄引导。
  await expect(tab.getByTestId('item-card')).toHaveCount(0);
  await expect(tab.getByTestId('intake-hint')).toContainText('照片里还有 1 道没收进错题本');
  await expect(tab.getByTestId('empty-notebook')).toHaveCount(0);
  const restores: string[] = [];
  await tab.route('**/s/api/items/*/restore', route => {
    restores.push(new URL(route.request().url()).pathname);
    return restores.length === 1 ? route.abort() : route.continue();
  });
  // The retry must work even if the notebook refresh from the failed attempt is still pending.
  let release!: () => void;
  const slowRefresh = new Promise<void>(resolve => { release = resolve; });
  await tab.route('**/s/api/notebook*', async route => {
    await slowRefresh;
    await route.continue();
  }, { times: 1 });
  try {
    await undo(tab).tap();
    await expect(tab.getByText(/没能恢复|恢复失败/)).toBeVisible();
    await undo(tab).tap();
  } finally { release(); }
  await expect.poll(() => restores.length).toBe(2);
  await expect(tab.getByTestId('item-card')).toContainText('12 + 5');
  await tab.reload();
  await expect(tab.getByTestId('item-card')).toContainText('12 + 5');
  await expect(undo(tab)).toHaveCount(0);
  const path = '/s/api/items/' + new URL(detail).pathname.split('/').pop() + '/restore';
  expect(restores).toEqual([path, path]);
});

test('详情移除返回 HTTP 200 但未移出该题时，显示原因并留在详情', async ({ page, detail }) => {
  const message = '该题暂时不能移除，请稍后重试。';
  await page.route('**/s/api/items/discard', route => {
    const [id] = route.request().postDataJSON().ids;
    return route.fulfill({ status: 200, json: { removed: [], failed: [{ id, message }] } });
  }, { times: 1 });
  await remove(page, 'bottom');
  await expect(page.getByText(message)).toBeVisible();
  await expect(page).toHaveURL(detail);
  await expect(undo(page)).toHaveCount(0);
  await expect(page.getByTestId('discard')).toBeEnabled();
});

test.describe('同卷多页', () => {
  test.use({ multi: true });

  test('移除尚未返回就手动后退，成功后留在录入页并能撤销一次', async ({ page, detail }) => {
    let release!: () => void;
    const pendingDiscard = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/s/api/items/discard', async route => {
      await pendingDiscard;
      await route.continue();
    }, { times: 1 });
    const filed = page.getByTestId('intake-question').filter({ hasText: '12 + 5' });
    const response = page.waitForResponse('**/s/api/items/discard');
    try {
      await Promise.all([page.waitForRequest('**/s/api/items/discard'), remove(page, 'bottom')]);
      await expect(page.locator('ion-action-sheet:not(.overlay-hidden)')).toHaveCount(0);
      await page.goBack();
      await expect(page).toHaveURL(/\/s\/new$/);
      await expect(page.getByTestId('question-text')).toBeHidden();
      await expect(filed).toBeVisible();
      await expect(pending(page)).toBeChecked();
    } finally { release(); }
    expect((await (await response).json()).removed).toEqual([new URL(detail).pathname.split('/').pop()]);
    await expect(undo(page)).toBeVisible();
    await expect(page).toHaveURL(/\/s\/new$/);
    await expect(filed).toHaveCount(0);
    await expect(pending(page)).toBeChecked();
    await undo(page).tap();
    await expect(filed).toBeVisible();
    await expect(pending(page)).toBeChecked();
    await expect(undo(page)).toHaveCount(0);
  });
});
