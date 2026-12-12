import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { materialGateway } from '../helpers/materialGateway.js';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });

test('多页新增左中右均打开同一文件控件，取消保留页序，托盘退出后恢复搜索', async ({ page }) => {
  const gateway = await materialGateway();
  try {
    await page.goto(gateway.base + '/s/');
    await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
    await page.getByRole('button', { name: '进入我的错题本' }).tap();
    await page.getByRole('button', { name: '初中', exact: true }).tap();
    const search = page.getByTestId('corner-search');
    const dock = page.getByTestId('capture-dock');
    await expect(search).toBeVisible();
    await expect(dock).toHaveAttribute('data-capture-route', 'materials');
    const files = await Promise.all(['#234567', '#abcdef', '#ff7700'].map(async (background, i) => ({
      name: `page-${i + 1}.jpg`, mimeType: 'image/jpeg',
      buffer: await sharp({ create: { width: 240, height: 320, channels: 3, background } }).jpeg().toBuffer(),
    })));
    await page.getByTestId('capture-mode-control').tap();
    await page.getByTestId('capture-mode-multi').tap();
    await page.locator('#capture-start-input').setInputFiles(files.slice(0, 2));
    const count = page.getByTestId('capture-count');
    await expect(count).toHaveText('已拍 2 张');
    const thumbnails = page.getByTestId('capture-page').locator('img');
    const order = () => thumbnails.evaluateAll(nodes => nodes.map(node => node.getAttribute('src')));
    await expect(thumbnails).toHaveCount(2);
    const original = await order();
    expect(original[0]).not.toEqual(original[1]);

    // Measure the visible label, not the input. A shrunk or offset input must not make this pass.
    const add = dock.getByTestId('capture-add');
    const input = add.locator('input.file-hit[type=file]');
    const pickAt = async (fraction: number) => {
      const rect = await add.boundingBox();
      if (!rect) throw new Error('未找到多页新增按钮');
      const x = rect.x + rect.width * fraction;
      const y = rect.y + rect.height / 2;
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 5000 }),
        page.touchscreen.tap(x, y),
      ]);
      expect(await input.evaluate((node, picked) => node === picked, chooser.element())).toBe(true);
      expect(chooser.isMultiple()).toBe(true);
      return chooser;
    };
    for (const width of [390, 360, 430]) {
      await page.setViewportSize({ width, height: 844 });
      const box = await input.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThan(40);
      expect(box?.width ?? 0).toBeGreaterThan(40);
      for (const fraction of [0.09, 0.5, 0.91]) {
        await (await pickAt(fraction)).setFiles([]);
        await expect(count).toHaveText('已拍 2 张');
        expect(await order()).toEqual(original);
        await expect(page.locator('ion-searchbar')).toHaveCount(0);
      }
      await expect(search).toBeHidden();
    }
    await (await pickAt(0.09)).setFiles(files[2]!);
    await expect(count).toHaveText('已拍 3 张');
    expect((await order()).slice(0, 2)).toEqual(original);
    await page.getByTestId('capture-set-discard').tap();
    await expect(page.getByTestId('capture-tray')).toHaveCount(0);
    await search.tap();
    const query = page.locator('ion-searchbar input');
    await query.fill('triangle');
    await expect(page).toHaveURL(/q=triangle/);

    // The remembered multi-page mode opens the tray again without resetting search.
    const homeInput = page.locator('#home-capture-input');
    await homeInput.setInputFiles(files.slice(0, 2));
    await expect(count).toHaveText('已拍 2 张');
    await expect(query).toHaveValue('triangle');
    const remove = page.getByTestId('capture-page-delete');
    await remove.first().tap();
    await expect(count).toHaveText('已拍 1 张');
    await expect(search).toBeHidden();
    await remove.first().tap();
    await expect(search).toBeVisible();
    await expect(query).toHaveValue('triangle');
    await expect(page).toHaveURL(/q=triangle/);
    await page.locator('ion-searchbar').getByRole('button', { name: '取消' }).tap();
    await expect(query).toBeHidden();

    // Finish via intake and return within the app so a reload cannot mask a stale dock.
    await homeInput.setInputFiles(files.slice(0, 2));
    await page.getByTestId('capture-set-done').tap();
    await expect(page.getByTestId('pick-candidate').first()).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('intake-done').tap();
    await expect(page).toHaveURL(/\/s\/?$/);
    await search.tap();
    await expect(query).toBeVisible();
  } finally { await gateway.close(); }
});
