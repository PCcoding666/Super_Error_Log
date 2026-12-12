import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import type { NotebookResponse } from '../../src/web/apiTypes.js';
import { materialGateway } from '../helpers/materialGateway.js';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });

test('同章题优先显示可辨认的题干，保留两行截断、原图入口和逐题选择', async ({ page }) => {
  const chapter = '等腰三角形';
  const questions = [
    '顶角为 40°，求底角的大小。',
    '顶角为 80°，求底角的大小。',
    '腰长为 6，底边长为 8，求周长。',
    '若等腰三角形的一个外角等于 100°，且点 D 位于底边 BC 上，请分类讨论该三角形所有内角的可能取值，并写出能支持判断的理由。',
    '只看照片 01', '已知底角为 35°，求顶角。', '底边长 16，高 6，求面积。', '腰长为 10，周长为 32，求底边长。', '只看照片 02',
  ];
  const gateway = await materialGateway({ pages: [{ parts: questions.map((text, i) => ({ role: 'question', number: String(i + 1), text })) }] });
  try {
    await page.goto(gateway.base + '/s/');
    await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
    await page.getByRole('button', { name: '进入我的错题本' }).tap();
    await page.getByRole('button', { name: '初中', exact: true }).tap();
    await expect(page.getByTestId('empty-notebook')).toBeVisible();
    const buffer = await sharp({ create: { width: 540, height: 1080, channels: 3, background: '#f8f8f2' } }).jpeg().toBuffer();
    await page.locator('#home-capture-input').setInputFiles({ name: 'chapter.jpg', mimeType: 'image/jpeg', buffer });
    await expect(page.getByTestId('pick-candidate')).toHaveCount(questions.length, { timeout: 30_000 });
    await page.getByTestId('pick-page').tap();
    await page.getByTestId('pick-submit').tap();
    await expect(page.getByTestId('intake-question')).toHaveCount(questions.length, { timeout: 30_000 });

    // 保留真实的题目 id 和原图。两组各一条缺文字的旧记录，组内位置相同，验证读屏序号不重复。
    await page.route('**/s/api/notebook*', async route => {
      const response = await route.fetch();
      const data: NotebookResponse = await response.json();
      const items = data.groups.flatMap(group => group.items);
      for (const item of items) {
        item.chapter = chapter;
        if (item.excerpt.startsWith('只看照片')) item.excerpt = '';
      }
      const photos = items.filter(item => !item.excerpt);
      const texts = items.filter(item => item.excerpt);
      data.groups = [
        { key: 'today', title: '今天', items: [...photos.slice(0, 1), ...texts.slice(0, 6)] },
        { key: 'earlier', title: '更早', items: [...photos.slice(1), ...texts.slice(6)] },
      ];
      await route.fulfill({ response, json: data });
    });
    await page.getByTestId('intake-done').tap();
    const rows = page.getByTestId('item-card');
    await expect(rows).toHaveCount(questions.length);
    await expect(rows.first()).toContainText(chapter);
    const long = rows.filter({ hasText: '外角' });
    const fallback = rows.filter({ hasText: '查看原图' });
    await expect(fallback).toHaveCount(2);
    const browseOrder = await rows.locator('.row-excerpt').allTextContents();
    const assertHierarchy = async () => {
      const stem = long.locator('.row-excerpt');
      const label = long.getByText(chapter, { exact: true });
      const text = await stem.boundingBox();
      const meta = await label.boundingBox();
      expect(text!.y + text!.height).toBeLessThanOrEqual(meta!.y + 1);
      const font = await stem.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
      expect(font).toBeGreaterThan(await label.evaluate(el => parseFloat(getComputedStyle(el).fontSize)));
      const line = await stem.evaluate(el => parseFloat(getComputedStyle(el).lineHeight));
      expect(Math.abs(text!.height - line * 2)).toBeLessThan(1);
      await expect(stem).toHaveCSS('overflow', 'hidden');
    };
    await assertHierarchy();
    // 390 × 844 改版前可放 7 道完整题，允许至多少 1 道。
    expect(await rows.evaluateAll(cards => cards.filter(card => card.getBoundingClientRect().bottom <= innerHeight).length)).toBeGreaterThanOrEqual(6);

    await page.getByTestId('notebook-filters').tap();
    await page.locator('ion-popover').getByText('选择', { exact: true }).tap();
    await expect(page.locator('ion-popover')).toBeHidden();
    await expect(rows.getByRole('checkbox')).toHaveCount(questions.length);
    expect(await rows.locator('.row-excerpt').allTextContents()).toEqual(browseOrder);
    await assertHierarchy();
    const target = rows.filter({ hasText: '80°' }).getByRole('checkbox');
    await expect(target).toHaveAccessibleName(/80°/);
    await expect(rows.filter({ hasText: '40°' }).getByRole('checkbox')).toHaveAccessibleName(/40°/);
    const emptyNames = await fallback.getByRole('checkbox').evaluateAll(boxes => boxes.map(box => box.getAttribute('aria-label')));
    expect(new Set(emptyNames).size).toBe(2);
    expect(emptyNames.every(name => name?.includes('查看原图'))).toBe(true);
    const regularHeight = (await long.boundingBox())!.height;
    const enlarged = await page.addStyleTag({ content: 'html { font-size: 150% !important }' });
    await assertHierarchy();
    expect((await long.boundingBox())!.height).toBeGreaterThan(regularHeight);
    const checkbox = await long.getByRole('checkbox').boundingBox();
    const excerpt = await long.locator('.row-excerpt').boundingBox();
    expect(checkbox!.x + checkbox!.width).toBeLessThanOrEqual(excerpt!.x);
    await enlarged.evaluate(style => { style.parentNode?.removeChild(style); });
    await target.tap();
    await expect(target).toBeChecked();
    await expect(page.locator('ion-header.select-header ion-title')).toHaveText('已选 1 道');
    await page.locator('ion-header.select-header').getByRole('button', { name: '取消' }).tap();
    await fallback.first().tap();
    await expect(page.getByTestId('question-text')).toContainText('只看照片');
    await page.getByTestId('item-photo').first().tap();
    await expect(page.locator('ion-modal.photo-viewer img').first()).toBeVisible();
  } finally { await gateway.close(); }
});
