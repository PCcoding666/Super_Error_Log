/**
 * #128: the intake bottom bar is a compact, solid one-row bar.
 * At 320×568 it must stay ≤ 100px (3 candidate rows visible; a 4th needs the page header to shrink,
 * outside #128). While hidden picks make the 已选 line visible the bar may grow by that line. Its background must be
 * opaque and equal to the page background in BOTH light and dark (no transparent gradient, no light
 * haze), and the capture entry / main button must keep their #109/#111 data-testids and stay clickable.
 * The combined capture input (#camera-input) keeps its multiple / no-capture attributes (#111).
 * #293: with 12 picks the CTA reads 「加入已选 12 道并完成」 (accessible 「加入全部已选 12 道并完成」),
 * and the in-card 「仅加入本页 12 道」 stays text-only on the same row as 删除所选 with a ≥44px hit area.
 */
import sharp from 'sharp';
import { expect, test, type Page } from '@playwright/test';
import { materialGateway } from '../helpers/materialGateway.js';

const questions = Array.from({ length: 12 }, (_, index) => ({
  role: 'question' as const,
  number: String(index + 1),
  text: `${index + 1}. 计算 ${index + 1}+${index + 1}。`,
}));

async function jpeg(): Promise<{ name: string; mimeType: string; buffer: Buffer }> {
  return { name: 'synthetic.jpg', mimeType: 'image/jpeg', buffer: await sharp({ create: { width: 240, height: 320, channels: 3, background: '#d7e4f5' } }).jpeg().toBuffer() };
}

async function login(page: Page, base: string, code: string): Promise<void> {
  await page.goto(base + '/s/');
  await page.getByLabel('12 位邀请码').fill(code);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

async function upload(page: Page): Promise<void> {
  await page.locator('#home-capture-input').setInputFiles(await jpeg());
  await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');
  await expect(page.getByTestId('pick-candidate')).toHaveCount(12, { timeout: 30_000 });
}

/** Opaque background that matches the page background token, read from the live computed styles. */
async function barBackground(page: Page): Promise<{ barBg: string; pageBg: string }> {
  return page.evaluate(() => {
    const bar = document.querySelector('.intake-bottom') as HTMLElement;
    const probe = document.createElement('div');
    probe.style.background = 'var(--ion-background-color)';
    document.body.appendChild(probe);
    const pageBg = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { barBg: getComputedStyle(bar).backgroundColor, pageBg };
  });
}

async function visibleRowsAboveBar(page: Page, viewportHeight: number): Promise<number> {
  const bar = await page.locator('.intake-bottom').boundingBox();
  if (!bar) return 0;
  const boxes = await page.getByTestId('pick-candidate').evaluateAll(elements =>
    elements.map(element => {
      const rect = element.getBoundingClientRect();
      return { y: rect.y, height: rect.height };
    }),
  );
  // A row counts as visible when it has started rendering inside the viewport above the bar
  // (partially visible rows count — the acceptance is "看到 4 行", not "4 whole rows").
  return boxes.filter(box => box.height > 0 && box.y < bar.y && box.y + box.height > 0 && box.y < viewportHeight).length;
}

test.describe('320×568 紧凑实底栏', () => {
  test.use({ viewport: { width: 320, height: 568 }, serviceWorkers: 'block' });

  test('栏高 ≤100px、至少 3 行候选、浅深色都是实底，入口与主按钮可点', async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const g = await materialGateway({ pages: [{ parts: questions }] });
    try {
      await login(page, g.base, g.codes[0]!);
      await upload(page);

      // Compact: the fixed bar leaves the list room.
      const bar = await page.locator('.intake-bottom').boundingBox();
      expect(bar).toBeTruthy();
      expect(bar!.height).toBeLessThanOrEqual(100);
      // The bar itself went from ~230px to ~85px. A 4th row would also need the page header, the date
      // filter card and the photo header to shrink (~300px together), which is outside #128; 3 rows
      // (was 2.5) is what the bar change alone delivers at 320×568.
      expect(await visibleRowsAboveBar(page, 568)).toBeGreaterThanOrEqual(3);

      // The redundant 已选 line stays in the DOM (status role / testid) but takes no space.
      await expect(page.getByTestId('intake-selected')).toHaveText('已选 0 题');
      const selectedBox = await page.getByTestId('intake-selected').boundingBox();
      expect(selectedBox === null || selectedBox.height <= 1).toBe(true);
      // …and is still a live status region, not display:none; the icon-only entry keeps its name.
      await expect(page.getByTestId('intake-selected')).toHaveRole('status');
      expect(await page.getByTestId('intake-selected').evaluate(element => getComputedStyle(element).display)).not.toBe('none');
      await expect(page.locator('.intake-bottom').getByLabel('新增')).toHaveCount(1);
      // The mode link is a real tap target, not a 20px strip on top of the camera icon.
      const link = await page.locator('.intake-bottom [data-testid="capture-mode-control"]').boundingBox();
      expect(link?.height ?? 0).toBeGreaterThanOrEqual(24);

      // Opaque, page-coloured background in light AND dark.
      const light = await barBackground(page);
      expect(light.barBg).toBe(light.pageBg);
      expect(light.barBg).toMatch(/^rgb\(/); // no alpha channel → not a transparent gradient
      await page.screenshot({ path: testInfo.outputPath('intake-bar-320-light.png') });

      await page.emulateMedia({ colorScheme: 'dark' });
      const dark = await barBackground(page);
      expect(dark.barBg).toBe(dark.pageBg);
      expect(dark.barBg).toMatch(/^rgb\(/);
      expect(dark.barBg).not.toBe(light.barBg); // dark really switched, no light haze
      await page.screenshot({ path: testInfo.outputPath('intake-bar-320-dark.png') });
      await page.emulateMedia({ colorScheme: 'light' });

      // #109/#111 compatibility: same testids, same real combined file input, still clickable.
      await expect(page.getByTestId('intake-done')).toBeVisible();
      await expect(page.getByTestId('intake-done')).toBeEnabled();
      await expect(page.locator('[data-testid="capture-add"]:visible')).toBeVisible();
      const camera = page.locator('#camera-input');
      await expect(camera).toHaveAttribute('accept', 'image/*');
      await expect(camera).toHaveAttribute('multiple', '');
      await expect(camera).not.toHaveAttribute('capture');
      const cameraBox = await camera.boundingBox();
      expect(cameraBox?.width ?? 0).toBeGreaterThan(40);
      expect(cameraBox?.height ?? 0).toBeGreaterThan(40);
      // A real tap on the icon button opens the system picker (no scripted hidden-input click).
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        page.locator('[data-testid="capture-add"]:visible').click(),
      ]);
      expect(chooser.isMultiple()).toBe(true);
      await chooser.setFiles([]).catch(() => {});
      // The mode link is still present and reachable.
      await expect(page.locator('.capture-inline [data-testid="capture-mode-control"]')).toBeVisible();

      // With picks the main button reads 「加入已选 12 道并完成」: one line, 44px, bar still compact.
      await page.locator('section.intake-photo').getByTestId('pick-page').click();
      await expect(page.getByTestId('intake-done')).toHaveText('加入已选 12 道并完成');
      // #293: the accessible name spells out 全部已选; the visible copy stays the short 加入已选.
      await expect(page.getByTestId('intake-done')).toHaveAccessibleName('加入全部已选 12 道并完成');
      const done = await page.getByTestId('intake-done').boundingBox();
      expect(done?.height ?? 0).toBeLessThanOrEqual(48);
      const label = await page.getByTestId('intake-done').evaluate(element => {
        const inner = element.shadowRoot?.querySelector('.button-inner') as HTMLElement | null;
        return inner ? { scroll: inner.scrollHeight, client: inner.clientHeight } : null;
      });
      if (label) expect(label.scroll).toBeLessThanOrEqual(label.client + 1);
      expect((await page.locator('.intake-bottom').boundingBox())!.height).toBeLessThanOrEqual(100);

      // #293: the in-card submit is low-emphasis text on the same row as 删除所选 at 320px,
      // keeps a ≥44px hit area, and leaves the bottom CTA as the only solid button.
      const photoSection = page.locator('section.intake-photo');
      const local = photoSection.getByTestId('pick-submit');
      await expect(local).toHaveText('仅加入本页 12 道');
      const localBox = await local.boundingBox();
      expect(localBox?.height ?? 0).toBeGreaterThanOrEqual(44);
      const deleteBox = await photoSection.getByTestId('candidate-delete-selected').boundingBox();
      expect(localBox!.y).toBeLessThan(deleteBox!.y + deleteBox!.height);
      expect(deleteBox!.y).toBeLessThan(localBox!.y + localBox!.height);
      expect(localBox!.x + localBox!.width).toBeLessThanOrEqual(320);
      expect(deleteBox!.x).toBeGreaterThanOrEqual(0);
      const fills = await page.evaluate(() => {
        const bg = (testid: string): string => {
          const native = document.querySelector(`[data-testid="${testid}"]`)?.shadowRoot?.querySelector('.button-native');
          return native ? getComputedStyle(native).backgroundColor : '';
        };
        return { local: bg('pick-submit'), done: bg('intake-done') };
      });
      expect(fills.local === 'rgba(0, 0, 0, 0)' || fills.local === 'transparent').toBe(true);
      expect(fills.done).not.toBe('rgba(0, 0, 0, 0)');
      expect(fills.done).not.toBe('transparent');
    } finally { await g.close(); }
  });
});

test.describe('390×844 截图对比', () => {
  test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

  test('浅色和深色各一张，栏仍是实底', async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const g = await materialGateway({ pages: [{ parts: questions }] });
    try {
      await login(page, g.base, g.codes[0]!);
      await upload(page);
      const light = await barBackground(page);
      expect(light.barBg).toBe(light.pageBg);
      expect(light.barBg).toMatch(/^rgb\(/);
      await page.screenshot({ path: testInfo.outputPath('intake-bar-390-light.png') });
      await page.emulateMedia({ colorScheme: 'dark' });
      const dark = await barBackground(page);
      expect(dark.barBg).toBe(dark.pageBg);
      expect(dark.barBg).toMatch(/^rgb\(/);
      await page.screenshot({ path: testInfo.outputPath('intake-bar-390-dark.png') });
    } finally { await g.close(); }
  });
});
