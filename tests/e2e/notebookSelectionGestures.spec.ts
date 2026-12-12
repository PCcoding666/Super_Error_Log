import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import type { NotebookResponse } from '../../src/web/apiTypes.js';
import { materialGateway } from '../helpers/materialGateway.js';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });

test('列表勾选、按空格与点正文各切换一次，只移除最后仍选中的题目', async ({ page }) => {
  const gateway = await materialGateway({ pages: [{ parts: [
    { role: 'question', number: '1', text: '计算圆的面积。' },
    { role: 'question', number: '2', text: '求三角形的周长。' },
  ] }] });
  try {
    await page.goto(gateway.base + '/s/');
    await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
    await page.getByRole('button', { name: '进入我的错题本' }).tap();
    await page.getByRole('button', { name: '初中', exact: true }).tap();
    const buffer = await sharp({ create: { width: 240, height: 320, channels: 3, background: '#ebebeb' } }).jpeg().toBuffer();
    await page.locator('#home-capture-input').setInputFiles({ name: 'geometry.jpg', mimeType: 'image/jpeg', buffer });
    await expect(page.getByTestId('pick-candidate')).toHaveCount(2, { timeout: 30_000 });
    await page.getByTestId('pick-page').tap();
    await page.getByTestId('pick-submit').tap();
    await expect(page.getByTestId('intake-question')).toHaveCount(2, { timeout: 30_000 });
    await page.getByTestId('intake-done').tap();

    const rows = page.getByTestId('item-card');
    await expect(rows).toHaveCount(2);
    const notebook: NotebookResponse = await (await page.request.get(gateway.base + '/s/api/notebook')).json();
    const target = notebook.groups.flatMap(group => group.items).find(item => item.excerpt.includes('周长'));
    expect(target).toBeDefined();
    const menu = async (name: string) => {
      await page.getByTestId('notebook-filters').tap();
      await page.locator('ion-popover').getByText(name, { exact: true }).tap();
      await expect(page.locator('ion-popover')).toBeHidden();
    };
    await menu('选择');
    const title = page.locator('ion-header.select-header ion-title');
    const area = rows.filter({ hasText: '面积' });
    const circle = area.getByRole('checkbox');
    const perimeter = rows.filter({ hasText: '周长' }).getByRole('checkbox');
    const check = async (first: boolean, second: boolean) => {
      await expect(title).toHaveText(`已选 ${Number(first) + Number(second)} 道`);
      await expect(circle).toBeChecked({ checked: first });
      await expect(perimeter).toBeChecked({ checked: second });
    };
    await check(false, false);
    await circle.tap();
    await check(true, false);
    await circle.tap();
    await check(false, false);
    await circle.tap();
    await check(true, false);
    await area.getByText(/面积/).tap();
    await check(false, false);
    await circle.press('Space');
    await check(true, false);
    await circle.press('Space');
    await check(false, false);
    await circle.tap();
    await check(true, false);
    await perimeter.press('Space');
    await check(true, true);
    await circle.tap();
    await check(false, true);

    const discards: string[][] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/s/api/items/discard')) {
        discards.push(request.postDataJSON().ids);
      }
    });
    const discard = page.getByTestId('discard-selected');
    const sheet = page.locator('ion-action-sheet');
    await discard.tap();
    await expect(sheet.getByText('把这 1 道移出错题本？')).toBeVisible();
    await sheet.getByRole('button', { name: '取消', exact: true }).tap();
    await expect(sheet).toBeHidden();
    expect(discards).toEqual([]);
    await check(false, true);
    await discard.tap();
    await sheet.getByRole('button', { name: '移除', exact: true }).tap();
    await expect(rows).toHaveCount(1);
    await expect(area).toBeVisible();
    expect(discards).toEqual([[target!.id]]);

    // The remaining card can still be selected in grid mode and opened after leaving it.
    await menu('网格');
    await menu('选择');
    await area.tap();
    await expect(title).toHaveText('已选 1 道');
    await area.tap();
    await expect(title).toHaveText('已选 0 道');
    await page.locator('ion-header.select-header').getByRole('button', { name: '取消' }).tap();
    await area.tap();
    await expect(page.getByTestId('question-text')).toContainText('面积');
  } finally { await gateway.close(); }
});
