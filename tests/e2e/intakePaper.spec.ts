import { test, expect } from '@playwright/test';
import sharp from 'sharp';
import type { IntakePaper, IntakeResponse } from '../../src/web/apiTypes.js';
import { materialGateway } from '../helpers/materialGateway.js';

// Four equally high rows align with the synthetic provider's crops.
async function pagePhoto(index: number) {
  const figure = '<rect x="150" y="438" width="240" height="90" fill="#e2eeff" stroke="#125ca4" stroke-width="3"/>' +
    '<text x="259" y="427">8</text><text x="402" y="495">3</text>';
  const rows = [
    ['1. 48 / 6 = ?', '2. Rectangle of sides 8 cm and 3 cm.', figure, '(1) Find its perimeter.'],
    ['(2) Find its area.', '3. Draw the axis of symmetry.'],
    ['Answer sheet', '1. 8', '2. (1) 22 cm'],
  ][index]!;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="760" font-size="26">' +
    '<rect width="600" height="760" fill="#fffdf7"/>' +
    rows.map((label, i) => label === figure ? figure : '<text x="55" y="' + (100 + i * 760 / rows.length) + '">' + label + '</text>').join('') +
    '</svg>';
  return { name: 'synthetic-' + index + '.jpg', mimeType: 'image/jpeg', buffer: await sharp(Buffer.from(svg)).jpeg().toBuffer() };
}

test('multi-page paper directory preserves cross-page sources, warns on missing figures and never files an answer', async ({ page }, info) => {
  test.setTimeout(90_000);
  const gateway = await materialGateway({ pages: [
    { printedPage: 1, parts: [
      { number: '1', text: '1. 计算 48 ÷ 6。' },
      { number: '2', text: '2. 如图，长方形的长是 8 厘米，宽是 3 厘米。', requiresDiagram: true },
      { number: '2', text: '长方形', role: 'diagram' },
      { number: '2', text: '（1）求它的周长。', subpart: '(1)' },
    ] },
    { printedPage: 2, parts: [
      { number: '2', text: '（2）求它的面积。', subpart: '(2)' },
      { number: '3', text: '3. 画出图形的对称轴。', requiresDiagram: true, check: 'low', uncertainties: ['missing_diagram'] },
    ] },
    { parts: [
      { number: '1', text: '答题卡题头', role: 'question' },
      { number: '1', text: '答题卡私有笔迹', role: 'student_work' },
      { number: '2', text: '22', role: 'student_work', subpart: '(1)' },
    ] },
  ] });
  try {
    await page.goto(gateway.base + '/s/');
    await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
    await page.getByRole('button', { name: '进入我的错题本' }).click();
    await page.getByRole('button', { name: '初中', exact: true }).click();
    await expect(page.getByTestId('empty-notebook')).toBeVisible();
    await page.locator('[data-testid="capture-mode-control"]:visible').last().click();
    await page.getByTestId('capture-mode-multi').click();
    for (let i = 0; i < 3; i++) {
      await page.locator(i ? '#camera-input' : '#capture-start-input').setInputFiles(await pagePhoto(i));
      await expect(page.getByTestId('capture-count')).toHaveText('已拍 ' + (i + 1) + ' 张');
      await page.getByTestId('capture-page').nth(i).getByRole('button', { name: i < 2 ? '试卷' : '答题卡', exact: true }).click();
    }
    // Leave one photo "in progress" in the list only. The directory still
    // comes from the real endpoint. Release the final list state mid-read.
    let polling = true;
    await page.route(/\/s\/api\/intake(?:\?.*)?$/, async route => {
      if (!polling) return route.continue();
      const response = await route.fetch();
      const result = await response.json() as IntakeResponse;
      if (result.photos.length === 3 && !result.busy) {
        result.busy = true;
        result.photos[0]!.state = 'enriching';
      }
      await route.fulfill({ response, json: result });
    });
    await page.getByTestId('capture-set-done').click();
    await expect(page.getByTestId('intake-question-card')).toHaveCount(3, { timeout: 30_000 });
    const before = await page.getByTestId('intake-selected').textContent();
    const entry = page.getByTestId('paper-directory');
    await expect(entry).toHaveCount(1);
    const path = '**/s/api/intake/photos/*/paper';
    await page.route(path, route => route.fulfill({
      status: 503, json: { error: { code: 'unavailable', message: '暂时无法读取，请重试。' } },
    }), { times: 1 });
    await entry.click();
    const panel = page.getByTestId('paper-contents');
    await expect(panel.getByRole('alert')).toContainText('暂时无法读取');
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/paper') && r.ok()),
      panel.getByRole('button', { name: '重新读取' }).click(),
    ]);
    expect(await response.text()).not.toMatch(/答题卡题头|答题卡私有笔迹|synthetic_acceptance_only/);
    await expect(panel.getByRole('heading', { name: '找到 3 道原题' })).toBeVisible();
    await panel.getByRole('button', { name: /第 2 题.*跨页/ }).click();
    await expect(panel).toContainText('求它的周长');
    await expect(panel).toContainText('求它的面积');
    await expect(panel).toContainText('原卷第 2 页');
    await page.route(path, async route => {
      const res = await route.fetch();
      const paper = await res.json() as IntakePaper;
      paper.pages[0]!.status = 'partial';
      await route.fulfill({ response: res, json: paper });
    }, { times: 1 });
    const settled = page.waitForResponse(r => r.url().endsWith('/paper') && r.ok(), { timeout: 15_000 });
    polling = false;
    await settled;
    await expect(panel.getByRole('status')).toHaveCount(0);
    await expect(panel.getByRole('button', { name: /第 2 题.*跨页/ })).toHaveAttribute('aria-expanded', 'true');
    await page.route(path, route => route.fulfill({
      status: 503, json: { error: { code: 'unavailable', message: '暂时无法刷新，请重试。' } },
    }), { times: 1 });
    await panel.getByRole('button', { name: '刷新目录' }).click();
    await expect(panel.getByRole('alert')).toContainText('暂时无法刷新');
    await panel.getByRole('button', { name: '重新读取' }).click();
    await expect(panel.getByRole('button', { name: /第 2 题.*跨页/ })).toHaveAttribute('aria-expanded', 'true');
    await expect(panel).toContainText('求它的面积');
    await expect.poll(() => panel.getByAltText('配图').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await expect.poll(() => panel.evaluate(e => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath('synthetic-paper.png'), animations: 'disabled' });
    await panel.getByRole('button', { name: /第 3 题.*待核对/ }).click();
    await expect(panel).toContainText('暂未找到对应的配图');
    await page.locator('ion-modal').filter({ has: panel }).getByRole('button', { name: '完成', exact: true }).click();
    await expect(panel).toBeHidden();
    // Hang only the directory read. Its own deadline must release the retry
    // control without a second upload, file operation, or change to the picks.
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    await page.route(path, async route => {
      await stalled;
      await route.abort();
    }, { times: 1 });
    try {
      await entry.click();
      await expect(panel.getByRole('alert')).toContainText('读取原卷目录超时', { timeout: 16_000 });
    } finally { release(); }
    await panel.getByRole('button', { name: '重新读取' }).click();
    await expect(panel.getByRole('heading', { name: '找到 3 道原题' })).toBeVisible();
    await page.locator('ion-modal').filter({ has: panel }).getByRole('button', { name: '完成', exact: true }).click();
    await expect(panel).toBeHidden();
    await expect(page.getByTestId('intake-selected')).toHaveText(before!);
    await expect(page.getByTestId('intake-question-card')).toHaveCount(3);
    expect((await gateway.snapshot()).error_item ?? []).toHaveLength(0);
  } finally { await gateway.close(); }
});
