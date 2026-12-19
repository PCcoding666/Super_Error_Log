/** #292: synthetic lookalikes exercise visible text and touch targets, not just DOM strings. */
import sharp from 'sharp';
import { expect, test, type Page } from '@playwright/test';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });

const parts = [
  { role: 'question', number: '1', text: '已知等腰三角形的顶角为 60°，求它的底角。' },
  { role: 'teacher_mark', number: '1', text: '×' },
  { role: 'question', number: '2', text: '已知等腰三角形的顶角为 50°，求它的底角。' },
  { role: 'teacher_mark', number: '2', text: '√' },
  { role: 'question', number: '3', text: '已知等腰三角形的顶角为 40°，求它的底角。' },
  { role: 'teacher_mark', number: '3', text: '×' },
  { role: 'question', number: '4', text: '已知等腰三角形的顶角为 70°，求它的底角。' },
  { role: 'question', number: '5', requiresDiagram: true, text: '已知等腰三角形的顶角为 80°，求它的底角。' },
  { role: 'teacher_mark', number: '5', text: '√' },
  { role: 'diagram', number: '5', text: '等腰三角形示意图' },
  { role: 'question', number: '6', text: '如图，已知等腰三角形的顶角为 100°，求它的底角。' },
] as const;

async function upload(page: Page, g: MaterialGateway) {
  await page.goto(g.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(g.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).tap();
  await page.getByRole('button', { name: '初中', exact: true }).tap();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
  const buffer = await sharp({ create: { width: 480, height: 640, channels: 3, background: '#eff1f5' } }).jpeg().toBuffer();
  await page.locator('#home-capture-input').setInputFiles({ name: 'synthetic.jpg', mimeType: 'image/jpeg', buffer });
  const rows = page.getByTestId('pick-candidate');
  await expect(rows).toHaveCount(6, { timeout: 30_000 });
  await expect(page.getByTestId('intake-group-wrong')).toBeVisible();
  return rows;
}

test('two-line preview distinguishes similar problems at mobile widths and keeps separate 44px targets', async ({ page }) => {
  const g = await materialGateway({ pages: [{ parts: [...parts] }] });
  try {
    const rows = await upload(page, g);
    const row = rows.filter({ hasText: '40°' });
    for (const width of [360, 390, 430]) {
      await page.setViewportSize({ width, height: 844 });
      const stem = await row.getByText(/等腰三角形.*40°/).evaluate(element => {
        const box = element.getBoundingClientRect();
        // A truncated heading still contains the full text. Check the actual glyph bounds.
        const range = document.createRange();
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let text = walker.nextNode();
        while (text && !text.textContent?.includes('40°')) text = walker.nextNode();
        if (!text) throw new Error('Expected the 40° stem text');
        const start = text.textContent!.indexOf('等腰三角形');
        range.setStart(text, start);
        range.setEnd(text, text.textContent!.indexOf('40°') + 3);
        const glyphs = range.getBoundingClientRect();
        return { width: box.width, readable: glyphs.left >= box.left - 1 && glyphs.right <= box.right + 1 && glyphs.bottom <= box.bottom + 1 };
      });
      expect(stem.width).toBeGreaterThanOrEqual(250);
      expect(stem.readable).toBe(true);
      const checkbox = await row.getByTestId('pick-checkbox').boundingBox();
      const detail = await row.getByTestId('candidate-detail').boundingBox();
      for (const target of [checkbox, detail]) {
        expect(target!.width).toBeGreaterThanOrEqual(44);
        expect(target!.height).toBeGreaterThanOrEqual(44);
      }
      expect(checkbox!.x + checkbox!.width).toBeLessThanOrEqual(detail!.x);
      expect(detail!.x + detail!.width).toBeLessThanOrEqual(width);
    }
    await expect(row.locator('img')).toHaveCount(0);
    const crop = rows.filter({ hasText: '如图' }).locator('img').first();
    await crop.scrollIntoViewIfNeeded();
    await expect.poll(() => crop.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    expect((await crop.boundingBox())!.width).toBeGreaterThan(100);

    // The source has a separate figure for #5, without a textual “如图” hint.
    const illustrated = rows.filter({ hasText: '80°' });
    const listFigure = illustrated.locator('img').first();
    await expect(listFigure).toBeVisible();
    const listPath = await listFigure.evaluate((img: HTMLImageElement) => new URL(img.src).pathname);
    await illustrated.getByTestId('candidate-detail').tap();
    const detailFigure = page.getByTestId('candidate-detail-sheet').getByTestId('candidate-figure');
    await expect(detailFigure).toBeVisible();
    expect(await detailFigure.evaluate((img: HTMLImageElement) => new URL(img.src).pathname)).toBe(listPath);
  } finally { await g.close(); }
});

test('inspect, return, change a pick and cancel deleting a preselected question independently', async ({ page }) => {
  const g = await materialGateway({ pages: [{ parts: [...parts] }] });
  try {
    const rows = await upload(page, g);
    const row = rows.filter({ hasText: '40°' });
    const checkbox = row.getByTestId('pick-checkbox');
    const detail = row.getByTestId('candidate-detail');
    const modal = page.getByTestId('candidate-detail-sheet');
    const close = modal.getByTestId('candidate-detail-close');
    await expect(checkbox).toBeChecked();
    await detail.tap();
    await expect(modal.getByTestId('candidate-stem')).toContainText('40°');
    await expect(modal.getByTestId('detail-select')).toBeChecked();
    await close.tap();
    await expect(modal).toBeHidden();
    await expect(checkbox).toBeChecked();

    await checkbox.tap();
    await expect(checkbox).not.toBeChecked();
    await expect(modal).toBeHidden();
    await expect(page.getByTestId('intake-group-wrong')).toHaveText('识别为错题');
    await expect(row.getByTestId('intake-tag-wrong')).toHaveText('错题');
    await expect(row.getByTestId('candidate-delete')).toHaveCount(0);
    await detail.tap();
    await expect(modal.getByTestId('detail-select')).not.toBeChecked();
    await modal.getByTestId('detail-select').tap();
    await expect(modal.getByTestId('detail-select')).toBeChecked();
    await modal.getByTestId('candidate-delete').tap();
    const confirm = page.locator('ion-action-sheet:not(.overlay-hidden)').last();
    await expect(confirm).toContainText('不会加入错题本');
    await confirm.getByRole('button', { name: '取消' }).tap();
    await expect(confirm).toBeHidden();
    await expect(modal.getByTestId('detail-select')).toBeChecked();
    await close.tap();
    await expect(modal).toBeHidden();
    await expect(checkbox).toBeChecked();
    await expect(rows).toHaveCount(6);
    expect((await g.snapshot()).error_item ?? []).toHaveLength(0);
  } finally { await g.close(); }
});

test('an unavailable or stale detail cannot delete and still lets the student return', async ({ page }) => {
  const g = await materialGateway({ pages: [{ parts: [...parts] }] });
  try {
    const rows = await upload(page, g);
    const row = rows.filter({ hasText: '80°' });
    const modal = page.getByTestId('candidate-detail-sheet');
    for (const failure of ['unavailable', 'stale']) {
      await page.route(/\/intake\/candidates\/[^/]+\?revision=/, async route => {
        if (failure === 'unavailable') {
          await route.fulfill({ status: 503, json: { error: { code: 'busy', message: '暂时无法读取' } } });
        } else {
          const response = await route.fetch();
          const body = await response.json();
          await route.fulfill({ response, json: { ...body, revision: body.revision + 1 } });
        }
      }, { times: 1 });
      await row.getByTestId('candidate-detail').tap();
      await expect(modal.getByTestId('candidate-detail-error')).toBeVisible();
      await expect(modal).not.toContainText('讲解视频');
      await expect(modal.getByTestId('candidate-delete')).toHaveAttribute('aria-disabled', 'true');
      await expect(modal.getByRole('button', { name: '删除此题' })).toBeDisabled();
      await modal.getByTestId('candidate-detail-close').tap();
      await expect(modal).toBeHidden();
      await expect(row.getByTestId('pick-checkbox')).not.toBeChecked();
      await expect(rows).toHaveCount(6);
    }
  } finally { await g.close(); }
});

test('a failed list crop still offers the full image in details without changing the pick', async ({ page }) => {
  const g = await materialGateway({ pages: [{ parts: [...parts] }] });
  try {
    await page.route(/\/crop\?.*\bs=list\b/, route => route.abort());
    const rows = await upload(page, g);
    const row = rows.filter({ hasText: '100°' });
    await row.scrollIntoViewIfNeeded();
    await expect(row.getByTestId('intake-crop-missing')).toContainText('查看详情');
    await expect(row.locator('img')).toHaveCount(0);
    await row.getByTestId('candidate-detail').tap();
    const modal = page.getByTestId('candidate-detail-sheet');
    const crop = modal.locator('img[alt="题目裁图"]');
    await expect.poll(() => crop.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await modal.getByTestId('candidate-detail-close').tap();
    await expect(modal).toBeHidden();
    await expect(row.getByTestId('pick-checkbox')).not.toBeChecked();
  } finally { await g.close(); }
});

const RECORD_HINT = '收录后，在错题本打开这道题，到「讲解视频」查看状态。';

test('candidate video guidance is passive, fits at 320px and only appears after loading', async ({ page }) => {
  const g = await materialGateway({ pages: [{ parts: [...parts] }] });
  try {
    const rows = await upload(page, g);
    const row = rows.filter({ hasText: '80°' });
    const sheet = page.getByTestId('candidate-detail-sheet');
    const card = sheet.locator('.candidate-select-card');
    const hint = card.getByText(RECORD_HINT, { exact: true });
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(row.getByTestId('pick-checkbox')).not.toBeChecked();
    const jobsBefore = (await g.snapshot()).material_job!.length;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route(/\/intake\/candidates\/[^/]+\?revision=/, async route => {
      await gate;
      await route.continue();
    }, { times: 1 });
    try {
      await row.getByTestId('candidate-detail').tap();
      await expect(sheet.getByRole('status')).toContainText('正在读取这道题');
      await expect(sheet).not.toContainText('讲解视频');
    } finally { release(); }

    await expect(sheet.getByTestId('candidate-stem')).toContainText('80°');
    await expect(card.getByText('只是勾选，还不会加入错题本。', { exact: true })).toBeVisible();
    await expect(hint).toBeVisible();
    await hint.tap();
    expect(await hint.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return window.innerWidth === 320 && rect.left >= -1 && rect.right <= 321
        && element.scrollWidth <= element.clientWidth + 1
        && document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1;
    })).toBe(true);
    await expect(sheet.getByRole('button', { name: /生成|问 AI|讲解视频/ })).toHaveCount(0);
    await expect(sheet.getByRole('link', { name: /讲解视频/ })).toHaveCount(0);
    await expect(sheet.getByTestId('detail-select')).not.toBeChecked();
    await expect(row.getByTestId('pick-checkbox')).not.toBeChecked();
    const after = await g.snapshot();
    expect(after.material_job).toHaveLength(jobsBefore);
    expect(after.error_item).toHaveLength(0);
  } finally { await g.close(); }
});
