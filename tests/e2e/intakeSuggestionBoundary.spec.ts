/** #288. A suggested pick belongs to the active upload, not to every photo the server lists. */
import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';
import type { FixturePage } from './materialFixture.js';

test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

function paper(number: string, label: string, subpart?: string): FixturePage {
  return { parts: [
    { role: 'question', number, subpart, text: label + ' 计算 6+7。' },
    { role: 'teacher_mark', number, subpart, text: '×' },
  ] };
}

async function image(shade: number) {
  const buffer = await sharp({ create: { width: 240, height: 320, channels: 3, background: { r: shade, g: 210, b: 220 } } }).jpeg().toBuffer();
  return { name: 'synthetic.jpg', mimeType: 'image/jpeg', buffer };
}

async function login(page: Page, g: MaterialGateway) {
  await page.goto(g.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(g.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

function trackSubmittedIds(page: Page): string[] {
  const ids: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && /\/intake\/photos\/[^/]+\/select$/.test(new URL(request.url()).pathname)) {
      ids.push(...(request.postDataJSON() as { ids: string[] }).ids);
    }
  });
  return ids;
}

const row = (page: Page, label: string) => page.getByTestId('pick-candidate').filter({ hasText: label });
const checkbox = (page: Page, label: string) => row(page, label).getByTestId('pick-checkbox');

// After zero picks the previous photo is still pending. Wait for the refreshed
// home view and use its single corner add control, not the first-use prompt.
async function pendingHomeInput(page: Page) {
  await expect(page.getByTestId('intake-hint')).toContainText('照片里还有 1 道没收进错题本');
  await expect(page.getByTestId('empty-notebook')).toHaveCount(0);
  const add = page.locator('[data-testid="capture-dock"]:visible').getByTestId('capture-add');
  await expect(add).toBeVisible();
  return add.locator('input.file-hit');
}

for (const recoverHistory of [false, true]) {
  test(recoverHistory ? 'explicit picks survive collapsing history and changing dates' : 'finishing with zero picks never files a rejected question with the next upload', async ({ page }) => {
    const g = await materialGateway({ pages: [paper('1', 'FIRST'), paper('3', 'SECOND')] });
    try {
      const submitted = trackSubmittedIds(page);
      await login(page, g);
      await page.locator('#home-capture-input').setInputFiles(await image(100));
      const old = checkbox(page, 'FIRST');
      const done = page.getByTestId('intake-done');
      await expect(old).toBeChecked({ timeout: 30_000 });
      await old.click();
      await expect(done).toHaveText('完成');
      await done.click();
      await expect(page).toHaveURL(/\/s\/?$/);
      expect(submitted).toEqual([]);
      expect((await g.snapshot()).error_item ?? []).toHaveLength(0);

      await (await pendingHomeInput(page)).setInputFiles(await image(150));
      await expect(checkbox(page, 'SECOND')).toBeChecked({ timeout: 30_000 });
      const history = page.locator('details.intake-earlier');
      await expect(history).toHaveJSProperty('open', false);
      // #252：更早材料折叠行采用 iOS 分组披露卡（≥44px 触控行 + 旋转 chevron）。
      const earlierStyle = await history.locator('summary').evaluate(el => ({
        height: el.getBoundingClientRect().height,
        radius: getComputedStyle(el).borderRadius,
        hasChevron: !!el.querySelector('.intake-earlier-chevron'),
      }));
      expect(earlierStyle.height).toBeGreaterThanOrEqual(44);
      expect(earlierStyle.radius).toBe('16px');
      expect(earlierStyle.hasChevron).toBe(true);
      await expect(history.getByTestId('pick-checkbox')).toHaveCount(1);
      const expected = [await row(page, 'SECOND').getAttribute('data-candidate-id')];
      if (recoverHistory) {
        await history.locator('summary').click();
        await expect(old).not.toBeChecked();
        await old.click();
        expected.push(await row(page, 'FIRST').getAttribute('data-candidate-id'));
        await expect(done).toContainText('加入已选 2 道');
        await expect.soft(page.getByTestId('intake-selected')).not.toContainText('不在当前列表');
        await history.locator('summary').click();
        await expect(history).toHaveJSProperty('open', false);
        await expect(page.getByTestId('intake-selected')).toBeVisible();
        await expect(page.getByTestId('intake-selected')).toContainText(/更早.*1|1.*更早|其中\s*1\s*[题道]不在当前列表/);
        await page.getByTestId('day-filter-toggle').click();
        const dateStyle = await page.getByTestId('day-filter-date').evaluate(el => ({
          height: el.getBoundingClientRect().height,
          radius: getComputedStyle(el).borderRadius,
          bg: getComputedStyle(el).backgroundColor,
        }));
        expect(dateStyle.height).toBeGreaterThanOrEqual(36);
        expect(dateStyle.radius).toBe('10px');
        expect(dateStyle.bg).not.toBe('rgba(0, 0, 0, 0)');
        await page.getByTestId('day-filter-date').fill('2020-01-01');
        await expect(page.getByTestId('day-filter-empty')).toBeVisible();
        await expect(page.getByTestId('intake-selected')).toContainText(/2.*不在当前列表/);
        await page.getByTestId('day-filter-toggle').click();
        await expect(history).toHaveJSProperty('open', false);
        await expect(old).toBeChecked();
      }
      // Keep going on a count mismatch to expose the actual request and database result.
      const count = expected.length;
      expect.soft(await done.innerText()).toContain('加入已选 ' + count + ' 道');
      await done.click();
      await expect(page).toHaveURL(/\/s\/?$/);
      expect.soft(submitted.sort()).toEqual(expected.sort());
      const items = (await g.snapshot()).error_item ?? [];
      expect(items).toHaveLength(count);
      expect(items.some(item => String(item.text_excerpt).includes('SECOND'))).toBe(true);
      expect(items.some(item => String(item.text_excerpt).includes('FIRST'))).toBe(recoverHistory);
    } finally { await g.close(); }
  });
}

test('an expanded paired set cannot revive suggestions after finish, reload or opening a second tab', async ({ page, context }) => {
  const g = await materialGateway({ pages: [paper('5', 'PAIR-A', '(1)'), paper('5', 'PAIR-B', '(2)')] });
  try {
    await login(page, g);
    await page.locator('[data-testid="capture-mode-control"]:visible').last().click();
    await page.getByTestId('capture-mode-multi').click();
    await page.locator('#capture-start-input').setInputFiles(await image(120));
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
    await page.locator('#camera-input').setInputFiles(await image(170));
    await page.getByTestId('capture-page').nth(0).getByRole('button', { name: '试卷', exact: true }).click();
    await page.getByTestId('capture-page').nth(1).getByRole('button', { name: '答题卡', exact: true }).click();
    await page.getByTestId('capture-set-done').click();
    const card = page.getByTestId('intake-question-card');
    await expect(card.getByTestId('pick-candidate')).toHaveCount(2, { timeout: 30_000 });
    await expect(checkbox(page, 'PAIR-A')).toBeChecked();
    await expect(checkbox(page, 'PAIR-B')).toBeChecked();
    await card.getByTestId('pick-page').click();
    const done = page.getByTestId('intake-done');
    await expect(done).toHaveText('完成');
    await done.click();
    await expect(page).toHaveURL(/\/s\/?$/);
    const other = await context.newPage();
    for (const tab of [page, other]) {
      await tab.goto(g.base + '/s/new');
      await tab.reload();
      await expect(tab.getByTestId('intake-question-card').getByTestId('pick-candidate')).toHaveCount(2);
      await expect.soft(tab.getByTestId('intake-done')).toHaveText('完成');
      for (const label of ['PAIR-A', 'PAIR-B']) expect.soft(await checkbox(tab, label).isChecked()).toBe(false);
    }
    expect((await g.snapshot()).error_item ?? []).toHaveLength(0);
  } finally { await g.close(); }
});

test('an upload acknowledged after its batch ended is ineligible for suggestions in the next batch', async ({ page }) => {
  const g = await materialGateway({ pages: [paper('1', 'LATE'), paper('2', 'ACTIVE')] });
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  try {
    await login(page, g);
    const endpoint = '**/s/materials/uploads';
    await page.route(endpoint, async route => {
      await delayed;
      await route.continue();
    }, { times: 1 });
    const started = page.waitForRequest(endpoint);
    await page.locator('#home-capture-input').setInputFiles(await image(133));
    await started;
    const done = page.getByTestId('intake-done');
    await done.click();
    await expect(page).toHaveURL(/\/s\/?$/);
    await page.locator('#home-capture-input').setInputFiles(await image(173));
    await expect(page).toHaveURL(/\/s\/new$/);
    release();
    await expect(checkbox(page, 'ACTIVE')).toBeChecked({ timeout: 30_000 });
    await expect(checkbox(page, 'LATE')).not.toBeChecked();
    await expect(done).toContainText('加入已选 1 道');
  } finally {
    release();
    await g.close();
  }
});

test('first upload stays eligible when the route probe resolves after picking a file', async ({ page }) => {
  const g = await materialGateway({ pages: [paper('1', 'COLD')] });
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  try {
    await page.route('**/s/api/upload', async route => {
      await delayed;
      await route.continue();
    });
    await login(page, g);
    await page.locator('#home-capture-input').setInputFiles(await image(80));
    await expect(page).toHaveURL(/\/s\/new$/);
    release();
    await expect(row(page, 'COLD')).toHaveAttribute('data-verdict', 'wrong', { timeout: 30_000 });
    await expect(checkbox(page, 'COLD')).toBeChecked();
  } finally {
    release();
    await g.close();
  }
});

test('a changed namespace invalidates hidden picks before finishing a filtered day', async ({ page }) => {
  const g = await materialGateway({ pages: [paper('1', 'OLD-NAMESPACE')] });
  try {
    await login(page, g);
    await page.locator('#home-capture-input').setInputFiles(await image(90));
    const old = checkbox(page, 'OLD-NAMESPACE');
    await expect(old).toBeChecked({ timeout: 30_000 });
    await old.click();
    await old.click();
    await page.getByTestId('day-filter-toggle').click();
    await expect(page.getByTestId('day-filter-date')).toBeVisible();
    await page.route(/\/s\/api\/intake\?/, async route => {
      const response = await route.fetch();
      const json = await response.json();
      await route.fulfill({ response, json: { ...json, draftNamespace: 'synthetic-different-namespace' } });
    });
    await page.getByTestId('day-filter-date').fill('2020-01-01');
    await expect(page.getByTestId('day-filter-empty')).toBeVisible();
    await expect(page.getByTestId('intake-done')).toHaveText('完成');
    const submitted = trackSubmittedIds(page);
    await page.getByTestId('intake-done').click();
    await expect(page).toHaveURL(/\/s\/?$/);
    expect(submitted).toEqual([]);
  } finally { await g.close(); }
});

// Simulate a worker updating the visible row on the next poll, without changing the real submission API.
for (const split of [false, true]) {
  test(split ? 'a split with one retained question ID requires a new choice' : 'an open detail and the list agree after a revision change', async ({ page }) => {
    const g = await materialGateway({ pages: [paper('1', 'REVISION')] });
    let refresh = false;
    try {
      await login(page, g);
      await page.route(/\/s\/api\/intake$/, async route => {
        const response = await route.fetch();
        const data = await response.json();
        const candidates = data.photos[0]?.candidates;
        const item = candidates?.[0];
        if (item && refresh) {
          item.id = item.id.replace(/:\d+$/, ':999');
          if (split) candidates.push({ ...item, id: 'other:1', label: '第 2 题' });
        }
        await route.fulfill({ response, json: { ...data, busy: !refresh } });
      });
      await page.locator('#home-capture-input').setInputFiles(await image(50));
      const current = row(page, 'REVISION');
      const checked = current.getByTestId('pick-checkbox');
      await expect(checked).toBeChecked({ timeout: 30_000 });
      await checked.click();
      await checked.click();
      if (split) {
        refresh = true;
        await expect(current).toHaveCount(2, { timeout: 15_000 });
        await expect(page.getByTestId('intake-done')).toHaveText('完成');
      } else {
        await current.getByTestId('candidate-detail').click();
        const sheet = page.getByTestId('candidate-detail-sheet');
        await expect(sheet.getByTestId('detail-select')).toBeChecked();
        refresh = true;
        await expect(current).toHaveAttribute('data-candidate-id', /:999$/, { timeout: 15_000 });
        await expect(checked).toBeChecked();
        // Dismissing the stale detail is also safe. An open checkbox must reflect the live pick.
        await expect.poll(async () => !await sheet.isVisible() || await sheet.getByTestId('detail-select').isChecked()).toBe(true);
      }
    } finally { await g.close(); }
  });
}

test('duplicate bytes in the next batch do not revive a rejected question', async ({ page }) => {
  const g = await materialGateway({ pages: [paper('1', 'DUPLICATE')] });
  try {
    await login(page, g);
    const file = await image(100);
    await page.locator('#home-capture-input').setInputFiles(file);
    const old = checkbox(page, 'DUPLICATE');
    const done = page.getByTestId('intake-done');
    await expect(old).toBeChecked({ timeout: 30_000 });
    await old.click();
    await expect(done).toHaveText('完成');
    await done.click();
    await expect(page).toHaveURL(/\/s\/?$/);
    const submitted = trackSubmittedIds(page);
    const add = await pendingHomeInput(page);
    const second = page.waitForResponse(r => r.url().endsWith('/s/materials/uploads'));
    await add.setInputFiles(file);
    expect(await (await second).json()).toMatchObject({ duplicate: true, created: false });
    await expect(old).toBeVisible();
    await expect(page.locator('[data-upload-state]')).toHaveCount(0);
    await expect.soft(old).not.toBeChecked();
    expect.soft(await done.innerText()).toBe('完成');
    await done.click();
    await expect(page).toHaveURL(/\/s\/?$/);
    expect.soft(submitted).toEqual([]);
    const saved = await g.snapshot();
    expect(saved.material_asset).toHaveLength(1);
    expect(saved.error_item ?? []).toHaveLength(0);
  } finally { await g.close(); }
});
