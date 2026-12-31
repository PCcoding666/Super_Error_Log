import { test, expect, type Page } from '@playwright/test';
import sharp from 'sharp';
import type { IntakePaper, IntakeResponse, IntakeResponses } from '../../src/web/apiTypes.js';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';
import type { FixturePage } from './materialFixture.js';

test.use({ serviceWorkers: 'block' });

// The real intake gateway processes three synthetic JPEGs. Only the model's
// extraction is a fixture. Each image row occupies its actual crop rectangle.
const pages: FixturePage[] = [
  { printedPage: 1, parts: [
    { number: '1', text: '1. 长方形的长是 8 厘米，宽是 3 厘米。\n（1）求周长。\n（2）画出长方形。\n（3）求面积。' },
    { number: '1', role: 'student_work', subpart: '(1)', text: '8 − 3 = 5' },
    { number: '2', text: '2. 计算 40 ÷ 5。' },
  ] },
  { printedPage: 1, parts: [
    { number: '9', role: 'student_work', text: '9. 7 + 4 = 11' },
    { number: '2', role: 'student_work', text: '3. 99 ÷ 3 = 33' },
    { number: '1', role: 'student_work', subpart: '(1)', text: '（1）8 + 3 = 11' },
  ] },
  { printedPage: 2, parts: [
    { number: '1', role: 'student_work', subpart: '(1)', text: '续上页，11 × 2 = 22' },
    { number: '1', role: 'teacher_mark', subpart: '(1)', text: '注意单位' },
    { number: '1', role: 'correction', subpart: '(1)', text: '订正为 22 厘米' },
    { number: '1', role: 'diagram', subpart: '(2)', text: '学生手绘长方形' },
  ] },
];

async function photo(index: number) {
  const rows = [
    ['1. Rectangle 8 x 3 cm', '(1) Draft: 8 - 3 = 5', '2. 40 / 5 = ?'],
    ['9. 7 + 4 = 11', '3. 99 / 3 = 33', '1. (1) 8 + 3 = 11'],
    ['1. (1) ... 11 x 2 = 22', 'Check units', '22 cm', 'drawing'],
  ][index]!;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="' + rows.length * 142 + '">' +
    '<rect width="100%" height="100%" fill="#fffcf1"/>' +
    rows.map((text, i) => '<g transform="translate(44,' + (142 * i) + ')">' +
      (text === 'drawing' ? '<path d="M38 24 L282 26 L280 116 L36 114 Z" fill="none" stroke="#183b70" stroke-width="4"/>' :
        '<text y="82" font-size="36" fill="' + (text === 'Check units' ? '#bf2329' : '#183b70') + '">' + text + '</text>') +
      '</g>').join('') + '</svg>';
  return { name: 'set-' + index + '.jpg', mimeType: 'image/jpeg', buffer: await sharp(Buffer.from(svg)).jpeg().toBuffer() };
}

async function upload(page: Page, gateway: MaterialGateway): Promise<void> {
  await page.goto(gateway.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
  await page.locator('[data-testid="capture-mode-control"]:visible').last().click();
  await page.getByTestId('capture-mode-multi').click();
  for (let i = 0; i < pages.length; i++) {
    await page.locator(i ? '#camera-input' : '#capture-start-input').setInputFiles(await photo(i));
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 ' + (i + 1) + ' 张');
    await page.getByTestId('capture-page').nth(i).getByRole('button', { name: i ? '答题卡' : '试卷', exact: true }).click();
  }
  const settled = page.waitForResponse(async r => {
    if (!/\/s\/api\/intake(?:\?.*)?$/.test(r.url()) || !r.ok()) return false;
    const list = await r.json() as IntakeResponse;
    return list.photos.length === pages.length && !list.busy;
  }, { timeout: 30_000 });
  await page.getByTestId('capture-set-done').click();
  await settled;
  await expect(page.getByTestId('paper-directory')).toHaveCount(1);
}

test('paper pairs cross-page steps, drawing, marks and drafts with their original photos without changing picks', async ({ page }, info) => {
  const gateway = await materialGateway({ pages });
  try {
    await upload(page, gateway);
    const before = await gateway.snapshot();
    const picks = await page.getByTestId('intake-selected').textContent();
    const [paperRead, responseRead] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/paper') && r.ok()),
      page.waitForResponse(r => r.url().endsWith('/responses') && r.ok()),
      page.getByTestId('paper-directory').click(),
    ]);
    const paper = await paperRead.json() as IntakePaper;
    const data = await responseRead.json() as IntakeResponses;
    expect(data.snapshot).toBeTruthy();
    expect(data.snapshot).toBe(paper.snapshot);
    expect(await paperRead.text()).not.toMatch(/注意单位|订正为|手绘|11 × 2/);
    const drawing = data.questions.find(q => q.number === '1')!.regions.find(r => r.kind === 'drawing')!;
    await page.route(url => url.pathname + url.search === drawing.crop, route => route.fulfill({ status: 503 }), { times: 1 });
    const panel = page.getByTestId('paper-contents');
    await expect(panel.getByRole('heading', { name: '找到 2 道原题' })).toBeVisible();
    await panel.getByRole('button', { name: /第 1 题/ }).click();
    await panel.getByRole('button', { name: /查看作答与批改/ }).click();
    const work = panel.getByRole('region', { name: '作答与批改' });
    const parts = work.locator('.paper-response-part');
    await expect(parts).toHaveCount(3);
    await expect(work).toContainText('第 3 小问暂未找到对应的正式作答');
    await expect(parts.nth(0)).toContainText(/正式作答 · 答题卡第 1 页.*8 \+ 3 = 11.*正式作答 · 答题卡第 2 页.*11 × 2 = 22/s);
    await expect(parts.nth(0)).toContainText(/批改痕迹.*注意单位/s);
    await expect(parts.nth(0)).toContainText(/订正.*22 厘米/s);
    await expect(parts.nth(1)).toContainText(/第 2 小问.*作图.*学生手绘/s);
    await expect(parts.nth(2)).toContainText('暂未找到这一问的正式作答');
    await expect(work).not.toContainText(/未作答|7 \+ 4|99 ÷ 3/);
    await expect(work.getByText('8 − 3 = 5')).toBeHidden();
    for (const image of await work.getByAltText('正式作答照片').all()) {
      await expect.poll(() => image.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    }
    const source = work.getByRole('link', { name: '查看原图 · 答题卡第 1 页' });
    const href = await source.getAttribute('href');
    expect(href).toBe('/s/materials/assets/' + paper.pages[1]!.assetId + '/image');
    expect((await page.request.get(gateway.base + href)).headers()['content-type']).toContain('image/jpeg');
    await page.screenshot({ path: info.outputPath('synthetic-responses.png'), animations: 'disabled' });
    await work.getByText('草稿 · 1 段').click();
    await expect(work.getByText('8 − 3 = 5')).toBeVisible();
    await expect(work.locator('details')).toContainText('原卷第 1 页');
    await parts.nth(1).scrollIntoViewIfNeeded();
    await work.getByRole('button', { name: '作图照片未加载，点此重试' }).click();
    await expect.poll(() => work.getByAltText('作图照片').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await page.setViewportSize({ width: 320, height: 700 });
    await parts.nth(1).scrollIntoViewIfNeeded();
    await expect.poll(() => panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath('synthetic-drawing.png'), animations: 'disabled' });
    const pending = panel.locator('details').filter({ hasText: '暂未归题的作答与批改' });
    await pending.locator('summary').click();
    await pending.evaluate(el => el.scrollIntoView({ block: 'start' }));
    await expect(panel.getByText('9. 7 + 4 = 11')).toBeVisible();
    await expect(pending).toContainText('原卷中没找到这个题号');
    await expect(pending).toContainText(/作答的题号有冲突.*99 ÷ 3/s);
    await expect(pending.getByRole('link', { name: '查看原图 · 答题卡第 1 页' })).toHaveCount(2);
    await expect.poll(() => pending.locator('img').evaluateAll(images =>
      images.filter(img => (img as HTMLImageElement).naturalWidth > 0).length)).toBe(2);
    await page.screenshot({ path: info.outputPath('synthetic-pending.png'), animations: 'disabled' });
    await expect(panel.getByRole('button', { name: /第 9 题/ })).toHaveCount(0);
    await panel.getByText(/照片 3 · 答题卡第 2 页/).click();
    await expect(panel.getByAltText('答题卡第 2 页', { exact: true })).toBeVisible();
    await panel.getByRole('button', { name: /第 2 题/ }).click();
    await expect(work).toContainText('暂未找到这道题的正式作答');
    await expect(work).not.toContainText('99 ÷ 3');
    await pending.locator('summary').click();
    await panel.getByRole('button', { name: '查看同号待核片段 · 1 段' }).click();
    await expect(pending).toContainText('归属尚未确认');
    await expect(pending).toContainText('99 ÷ 3');
    await expect(pending).not.toContainText('7 + 4 = 11');
    await pending.getByRole('button', { name: '查看全部待核片段' }).click();
    await expect(pending).toContainText('7 + 4 = 11');
    await page.locator('ion-modal').filter({ has: panel }).getByRole('button', { name: '完成', exact: true }).click();
    await expect(panel).toBeHidden();
    await expect(page.getByTestId('intake-selected')).toHaveText(picks!);
    // The normal candidate view must use the same verified evidence, not
    // just the fragments attached to a single provisional database row.
    await page.getByRole('button', { name: '查看(1)的详情', exact: true }).first().click();
    const detail = page.getByTestId('candidate-detail-sheet');
    const answer = detail.getByTestId('candidate-work');
    await expect(answer).toContainText('正式作答');
    await expect(answer).toContainText('原卷草稿');
    await expect(answer).toContainText('11 × 2 = 22');
    await expect(answer).not.toContainText('学生手绘长方形');
    await expect(detail.getByTestId('candidate-mark')).toContainText('注意单位');
    const second = answer.locator('details').filter({ hasText: '对照答题卡第 2 页照片' }).first();
    await second.locator('summary').click();
    await expect.poll(() => second.locator('img').evaluate(e => (e as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await second.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await page.screenshot({ path: info.outputPath('synthetic-candidate.png'), animations: 'disabled' });
    await detail.getByTestId('candidate-detail-close').click();
    await expect(detail).toBeHidden();
    await expect(page.getByTestId('intake-selected')).toHaveText(picks!);
    const after = await gateway.snapshot();
    for (const table of ['error_item', 'material_grade', 'material_inclusion', 'material_job']) {
      expect(after[table]).toEqual(before[table]);
    }
  } finally { await gateway.close(); }
});

test('a timeout, error or mismatched snapshot hides stale work while keeping the printed paper open', async ({ page }, info) => {
  test.setTimeout(90_000);
  const gateway = await materialGateway({ pages });
  try {
    await upload(page, gateway);
    // Expose the existing refresh action, leaving both real snapshots intact.
    await page.route('**/s/api/intake/photos/*/paper', async route => {
      const response = await route.fetch();
      const paper = await response.json() as IntakePaper;
      paper.pages[0]!.status = 'partial';
      await route.fulfill({ response, json: paper });
    }, { times: 1 });
    await page.getByTestId('paper-directory').click();
    const panel = page.getByTestId('paper-contents');
    const topic = panel.getByRole('button', { name: /第 1 题/ });
    await topic.click();
    await expect(panel).toContainText('11 × 2 = 22');
    const path = '**/s/api/intake/photos/*/responses';
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    await page.route(path, async route => { await stalled; await route.abort(); }, { times: 1 });
    try {
      await panel.getByRole('button', { name: '刷新目录' }).click();
      await expect(panel.getByRole('status')).toHaveText('正在读取作答…');
      await expect(panel).not.toContainText('11 × 2 = 22');
      await expect(panel).toContainText('画出长方形');
      await expect(panel.getByRole('alert')).toContainText('读取作答超时', { timeout: 16_000 });
    } finally { release(); }
    const retry = panel.getByRole('button', { name: '重新读取作答' });
    await page.route(path, route => route.fulfill({
      status: 503, json: { error: { code: 'unavailable', message: '作答服务暂时不可用。' } },
    }), { times: 1 });
    await retry.click();
    await expect(panel.getByRole('alert')).toContainText('作答服务暂时不可用');
    await expect(panel).toContainText('画出长方形');
    await page.route(path, async route => {
      const response = await route.fetch();
      const body = await response.json() as IntakeResponses;
      await route.fulfill({ response, json: { ...body, snapshot: 'older' } });
    }, { times: 1 });
    await retry.click();
    await expect(panel.getByRole('alert')).toContainText('版本不一致');
    await page.screenshot({ path: info.outputPath('synthetic-out-of-sync.png'), animations: 'disabled' });
    await expect(panel).not.toContainText(/11 × 2 = 22|7 \+ 4/);
    await expect(panel).toContainText('画出长方形');
    await retry.click();
    await expect(panel).toContainText('11 × 2 = 22');
    await expect(topic).toHaveAttribute('aria-expanded', 'true');
    expect((await gateway.snapshot()).error_item ?? []).toHaveLength(0);
  } finally { await gateway.close(); }
});
