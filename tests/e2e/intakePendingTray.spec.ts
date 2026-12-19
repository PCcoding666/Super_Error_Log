/** #357: staged tray pages block intake completion, warn with their count, and stay untouched by forced Finish clicks. */
import { expect, test, type Locator, type Page } from '@playwright/test';
import sharp from 'sharp';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';

test.use({ viewport: { width: 320, height: 568 }, serviceWorkers: 'block' });

const MARKER = '357';

async function login(page: Page, g: MaterialGateway): Promise<void> {
  await page.goto(g.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(g.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

async function picture(shade: number) {
  const buffer = await sharp({ create: { width: 240, height: 320, channels: 3, background: { r: shade, g: 210, b: 220 } } }).jpeg().toBuffer();
  return { name: 'tray-' + shade + '.jpg', mimeType: 'image/jpeg', buffer };
}

function countPattern(count: number): RegExp {
  return new RegExp(`(?:^|\\D)${count}(?:\\D|$)`);
}

async function expectBlocked(table: { done: Locator; page: Page }, count: number): Promise<void> {
  const { done, page } = table;
  await expect(done).toBeVisible();
  const notice = page.getByTestId('intake-staged-notice');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(countPattern(count));
  await expect(done).toHaveAccessibleName(new RegExp(count + ' 张照片未上传'));
  await expect(done).toHaveJSProperty('disabled', true);
  await expect(page).toHaveURL(/\/s\/new/);
}

async function forceClicks(locator: Locator, times: number): Promise<void> {
  for (let index = 0; index < times; index += 1) await locator.dispatchEvent('click');
}

test('pending tray warns, cannot be bypassed, and discard restores completion', async ({ page }) => {
  test.setTimeout(120_000);
  const g = await materialGateway({ pages: [{ parts: [
    { role: 'question', number: '1', text: `计算 ${MARKER} + 19。` },
    { role: 'teacher_mark', number: '1', text: '×' },
  ] }] });
  const selectCalls: { photo: string; ids: string[] }[] = [];
  const posts: string[] = [];
  const selectRoute = /\/intake\/photos\/[^/]+\/select$/;
  try {
    await login(page, g);
    page.on('request', request => {
      if (request.method() === 'POST') posts.push(new URL(request.url()).pathname);
    });
    await page.route(selectRoute, async route => {
      const request = route.request();
      selectCalls.push({ photo: new URL(request.url()).pathname, ids: request.postDataJSON().ids as string[] });
      await route.continue();
    });

    await page.locator('#home-capture-input').setInputFiles(await picture(80));
    const rows = page.getByTestId('pick-candidate');
    const done = page.getByTestId('intake-done');
    const local = page.getByTestId('pick-submit');
    await expect(rows).toHaveCount(1, { timeout: 30_000 });
    const candidateId = await rows.first().getAttribute('data-candidate-id');
    expect(candidateId).toBeTruthy();
    await expect(rows.first()).toContainText(MARKER);
    await expect(local).toHaveJSProperty('disabled', false);
    expect(posts.filter(path => path.endsWith('/materials/uploads'))).toHaveLength(1);
    expect(posts.filter(path => path.endsWith('/materials/captures'))).toHaveLength(1);

    const inline = page.locator('.capture-inline');
    await inline.locator('[data-testid="capture-mode-control"]').click();
    await expect(page.getByTestId('capture-mode-sheet')).toBeVisible();
    await page.getByTestId('capture-mode-multi').click();
    await page.locator('#capture-start-input').setInputFiles(await picture(140));
    await expect(page.getByTestId('capture-page')).toHaveCount(1);
    await inline.locator('#camera-input').setInputFiles(await picture(220));
    await expect(page.getByTestId('capture-page')).toHaveCount(2);
    await expect(page.getByTestId('capture-tray')).toBeVisible();
    expect(posts.filter(path => path.endsWith('/materials/uploads'))).toHaveLength(1);
    expect(posts.filter(path => path.endsWith('/materials/captures'))).toHaveLength(1);
    expect(selectCalls).toEqual([]);

    await expectBlocked({ done, page }, 2);
    await expect(local).toHaveJSProperty('disabled', false);
    await forceClicks(done, 3);
    await expectBlocked({ done, page }, 2);
    await expect(page.getByTestId('capture-page')).toHaveCount(2);
    expect(selectCalls).toEqual([]);
    expect(posts.filter(path => path.endsWith('/materials/uploads'))).toHaveLength(1);
    expect(posts.filter(path => path.endsWith('/materials/captures'))).toHaveLength(1);

    await local.click();
    await expect.poll(() => selectCalls.length).toBe(1);
    expect(selectCalls[0]!.ids).toEqual([candidateId]);
    expect(selectCalls[0]!.photo).toMatch(/^\/s\/api\/intake\/photos\/[^/]+\/select$/);
    await expect(page.getByTestId('intake-question')).toHaveCount(1);
    await expect(page.getByTestId('capture-page')).toHaveCount(2);
    await expectBlocked({ done, page }, 2);
    const afterLocal = await g.snapshot();
    expect(afterLocal.error_item).toHaveLength(1);
    expect(String(afterLocal.error_item![0]!.text_excerpt)).toContain(MARKER);

    await forceClicks(done, 3);
    await expectBlocked({ done, page }, 2);
    await expect(page.getByTestId('capture-page')).toHaveCount(2);
    expect(selectCalls).toHaveLength(1);

    await page.getByTestId('capture-page-delete').first().click();
    await expect(page.getByTestId('capture-page')).toHaveCount(1);
    await expectBlocked({ done, page }, 1);
    await forceClicks(done, 2);
    await expectBlocked({ done, page }, 1);
    expect(selectCalls).toHaveLength(1);

    await page.getByTestId('capture-set-discard').click();
    await expect(page.getByTestId('capture-tray')).toHaveCount(0);
    await expect(done).toHaveJSProperty('disabled', false);
    await done.click();
    await expect(page).toHaveURL(/\/s\/?$/);
    await expect(page.getByTestId('capture-tray')).toHaveCount(0);
    expect(selectCalls).toHaveLength(1);
    expect(posts.filter(path => path.endsWith('/materials/uploads'))).toHaveLength(1);
    expect(posts.filter(path => path.endsWith('/materials/captures'))).toHaveLength(1);
    const final = await g.snapshot();
    expect(final.error_item).toHaveLength(1);
    expect(String(final.error_item![0]!.text_excerpt)).toContain(MARKER);
  } finally { await g.close(); }
});

test('a tray uploaded during a delayed selection keeps the new batch open without repeating the saved pick', async ({ page }) => {
  const g = await materialGateway({ pages: ['12', '38'].map(number => ({ parts: [
    { role: 'question', number, text: '计算 ' + number + ' + 8。' },
    { role: 'teacher_mark', number, text: '×' },
  ] })) });
  const calls: string[][] = [];
  let release!: () => void;
  const saved = new Promise<void>(resolve => { release = resolve; });
  try {
    await login(page, g);
    await page.route(/\/intake\/photos\/[^/]+\/select$/, async route => {
      calls.push(route.request().postDataJSON().ids);
      await saved;
      await route.continue();
    });
    await page.locator('#home-capture-input').setInputFiles(await picture(55));
    const original = page.getByTestId('pick-candidate');
    await expect(original).toHaveCount(1, { timeout: 30_000 });
    const id = await original.getAttribute('data-candidate-id');
    expect(id).toBeTruthy();
    const finish = page.getByTestId('intake-done');
    await finish.click();
    await expect.poll(() => calls).toEqual([[id]]);
    await page.locator('.capture-inline [data-testid="capture-mode-control"]').click();
    await page.getByTestId('capture-mode-multi').click();
    await page.locator('#capture-start-input').setInputFiles(await picture(204));
    await page.getByTestId('capture-set-done').click();
    await expect(page.getByTestId('capture-tray')).toHaveCount(0);
    release();
    await expect(page.getByTestId('intake-question')).toHaveCount(1, { timeout: 20_000 });
    await expect(finish).toHaveJSProperty('disabled', false);
    await expect(page.getByTestId('intake-finish-progress')).toHaveCount(0);
    await expect(page).toHaveURL(/\/s\/new/);
    await expect.poll(async () => (await g.snapshot()).material_asset?.length, { timeout: 20_000 }).toBe(2);
    await expect(page.getByTestId('pick-candidate').filter({ hasText: '38 + 8' })).toHaveCount(1, { timeout: 20_000 });
    expect(calls).toEqual([[id]]);
  } finally {
    release();
    await g.close();
  }
});
