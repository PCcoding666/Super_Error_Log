/** #293: verify actual requests and destinations, independently of the labels. */
import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';
import type { FixturePage } from './materialFixture.js';

test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

async function login(page: Page, g: MaterialGateway) {
  await page.goto(g.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(g.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

async function picture(shade: number) {
  const buffer = await sharp({ create: { width: 240, height: 320, channels: 3, background: { r: shade, g: 210, b: 220 } } }).jpeg().toBuffer();
  return { name: shade + '.jpg', mimeType: 'image/jpeg', buffer };
}

function question(number: string, subpart?: string): FixturePage['parts'] {
  return [
    { role: 'question', number, subpart, text: '计算 ' + number + (subpart ?? '') + ' + 13。' },
    { role: 'teacher_mark', number, subpart, text: '×' },
  ];
}

const selectRoute = /\/intake\/photos\/[^/]+\/select$/;

test('two independent photos: local save locks Finish, stays here and leaves only the other pick to Finish', async ({ page }) => {
  const g = await materialGateway({ pages: [
    { parts: question('1') }, { parts: question('2') },
  ] });
  const calls: string[][] = [];
  let resume!: () => void;
  const paused = new Promise<void>(resolve => { resume = resolve; });
  try {
    await login(page, g);
    await page.route(selectRoute, async route => {
      calls.push(route.request().postDataJSON().ids);
      await paused;
      await route.continue();
    });
    await page.locator('#home-capture-input').setInputFiles([await picture(80), await picture(160)]);
    const rows = page.getByTestId('pick-candidate');
    const done = page.getByTestId('intake-done');
    await expect(rows).toHaveCount(2, { timeout: 30_000 });
    const [first, second] = await rows.evaluateAll(nodes => nodes.map(el => el.getAttribute('data-candidate-id')));
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first).not.toBe(second);
    const local = page.getByTestId('pick-submit').first();
    await expect(local).toHaveText('仅加入本页 1 道');
    await expect(done).toHaveText('加入已选 2 道并完成');
    await expect(done).toHaveAttribute('aria-label', '加入全部已选 2 道并完成');
    expect((await local.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await local.click();
    await expect.poll(() => calls.length).toBe(1);
    await expect(done).toHaveJSProperty('disabled', true);
    await expect(local).toHaveJSProperty('disabled', true);
    // A detail checkbox used to animate a change during this delay, even though setPick ignored it.
    const other = page.locator('[data-candidate-id="' + second + '"]');
    const inspect = other.getByTestId('candidate-detail');
    await expect(inspect).toBeDisabled();
    await expect(page.getByTestId('pick-page').last()).toBeDisabled();
    await inspect.dispatchEvent('click');
    await done.dispatchEvent('click');
    await expect(page.getByTestId('candidate-detail-sheet')).not.toBeVisible();
    resume();
    await expect(page.getByTestId('intake-question')).toHaveCount(1);
    await expect(done).toHaveJSProperty('disabled', false);
    await expect(page).toHaveURL(/\/s\/new/);
    expect(calls).toEqual([[first]]);
    await expect(inspect).toBeEnabled();
    await inspect.click();
    await expect(page.getByTestId('detail-select')).toBeChecked();
    await page.getByTestId('candidate-detail-close').click();
    await expect(page.getByTestId('candidate-detail-sheet')).not.toBeVisible();
    await expect(done).toHaveText('加入已选 1 道并完成');
    await done.click();
    await expect(page).toHaveURL(/\/s\/?$/);
    expect(calls).toEqual([[first], [second]]);
    expect((await g.snapshot()).error_item).toHaveLength(2);
  } finally {
    resume();
    await g.close();
  }
});

test('paired card: a failed second page is retryable without resending the accepted first page', async ({ page }) => {
  const g = await materialGateway({ pages: [
    { parts: question('5', '(1)') }, { parts: question('5', '(2)') },
  ] });
  const calls: { photo: string; ids: string[] }[] = [];
  try {
    await login(page, g);
    await page.route(selectRoute, async route => {
      calls.push({ photo: route.request().url(), ids: route.request().postDataJSON().ids });
      if (calls.length === 2) await route.fulfill({ status: 503, json: { error: '暂时无法加入' } });
      else await route.continue();
    });
    await page.locator('[data-testid="capture-mode-control"]:visible').last().click();
    await page.getByTestId('capture-mode-multi').click();
    await page.locator('#capture-start-input').setInputFiles(await picture(80));
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
    await page.locator('#camera-input').setInputFiles(await picture(160));
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
    await page.getByTestId('capture-page').nth(0).getByRole('button', { name: '试卷', exact: true }).click();
    await page.getByTestId('capture-page').nth(1).getByRole('button', { name: '答题卡', exact: true }).click();
    await page.getByTestId('capture-set-done').click();
    const card = page.getByTestId('intake-question-card');
    const rows = card.getByTestId('pick-candidate');
    const local = card.getByTestId('pick-submit');
    const done = page.getByTestId('intake-done');
    await expect(rows).toHaveCount(2, { timeout: 30_000 });
    const ids = await rows.evaluateAll(nodes => nodes.map(el => el.getAttribute('data-candidate-id')));
    await expect(local).toHaveText('仅加入本组 2 道');
    await local.click();
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[0]!.photo).not.toBe(calls[1]!.photo);
    expect(calls.map(call => call.ids.length)).toEqual([1, 1]);
    expect(calls.flatMap(call => call.ids).sort()).toEqual(ids.sort());
    await expect(done).toHaveJSProperty('disabled', false);
    await expect(done).toHaveText('加入已选 1 道并完成');
    await expect(local).toHaveText('仅加入本组 1 道');
    await local.click();
    await expect(done).toHaveText('完成');
    await expect(done).toHaveJSProperty('disabled', false);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual(calls[1]);
    await expect(page).toHaveURL(/\/s\/new/);
    await done.click();
    await expect(page).toHaveURL(/\/s\/?$/);
    expect(calls).toHaveLength(3);
    expect((await g.snapshot()).error_item).toHaveLength(2);
  } finally { await g.close(); }
});

test('at 320px a two-digit total fits beside a real camera input', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const g = await materialGateway({ pages: [{ parts: Array.from({ length: 12 }, (_, i) => question(String(i + 1))).flat() }] });
  try {
    await login(page, g);
    await page.locator('#home-capture-input').setInputFiles(await picture(130));
    const done = page.getByTestId('intake-done');
    await expect(done).toHaveText('加入已选 12 道并完成', { timeout: 30_000 });
    const input = page.locator('#camera-input');
    const camera = (await input.boundingBox())!;
    const primary = (await done.boundingBox())!;
    expect((await page.locator('.intake-bottom').boundingBox())!.height).toBeLessThanOrEqual(100);
    expect(Math.min(camera.width, camera.height)).toBeGreaterThan(40);
    expect(camera.x + camera.width).toBeLessThanOrEqual(primary.x);
    expect(primary.x + primary.width).toBeLessThanOrEqual(320);
    expect(await done.evaluate(button => {
      const range = document.createRange();
      range.selectNodeContents(button.lastChild!);
      const text = range.getBoundingClientRect();
      const box = button.getBoundingClientRect();
      return text.left >= box.left && text.right <= box.right && text.height <= box.height;
    })).toBe(true);
    expect(Math.abs((camera.y + camera.height / 2) - (primary.y + primary.height / 2))).toBeLessThan(25);
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), input.click()]);
    await chooser.setFiles([]);
    await expect(done).toHaveText('加入已选 12 道并完成');
  } finally { await g.close(); }
});
