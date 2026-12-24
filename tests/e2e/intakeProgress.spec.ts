import { expect, test, type Page, type Route } from '@playwright/test';
import sharp from 'sharp';
import { materialGateway } from '../helpers/materialGateway.js';

test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
test('first crops are selectable while enrichment runs; picks and pending filing survive polling and reload', async ({ page }, testInfo) => {
  const pages = [{ parts: [{ role: 'question' as const, text: '求 1 + 1 的结果。', number: '1' }] }];
  const g = await materialGateway({ pages, progressStage: 'located' });
  try {
    await page.goto(g.base + '/s/');
    await page.getByLabel('12 位邀请码').fill(g.codes[0]!);
    await page.getByRole('button', { name: '进入我的错题本' }).click();
    await page.getByRole('button', { name: '初中', exact: true }).click();
    await expect(page.getByTestId('empty-notebook')).toBeVisible();
    const start = Date.now();
    await page.locator('#home-capture-input').setInputFiles({ name: 'synthetic.jpg', mimeType: 'image/jpeg', buffer: await sharp({ create: { width: 240, height: 320, channels: 3, background: '#fff' } }).jpeg().toBuffer() });
    const candidate = page.getByTestId('pick-candidate');
    await expect(candidate).toHaveCount(1);
    await expect(candidate).toContainText('可以先看图勾选');
    await expect(candidate).not.toContainText('不确定');
    await expect(page.getByText('这页没有批改痕迹，勾出做错的题', { exact: true })).toHaveCount(0);
    await expect.poll(() => candidate.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    await expect(candidate.getByTestId('pick-checkbox')).toBeEnabled();
    const firstSelectableMs = Date.now() - start;
    expect(firstSelectableMs).toBeLessThan(30_000); // Synthetic, not a real-model P50.
    await testInfo.attach('first-selectable-timing', { body: JSON.stringify({ firstSelectableMs, firstBatchCount: 1, synthetic: true }), contentType: 'application/json' });
    await candidate.getByTestId('pick-checkbox').click();
    await g.configure({ pages, progressStage: 'read' });
    await expect(candidate).toContainText('求 1 + 1 的结果。', { timeout: 10000 });
    await expect(candidate).toContainText('还在整理，可以先勾选');
    await expect(candidate).not.toContainText('不确定');
    await expect(candidate.getByTestId('pick-checkbox')).toBeChecked();
    expect((await g.snapshot()).error_item).toHaveLength(0);
    await page.getByTestId('pick-submit').click();
    await expect(candidate).toContainText('已选，校验通过后加入');
    await page.reload();
    await expect(candidate).toContainText('已选，校验通过后加入');
    await expect(candidate.getByTestId('pick-checkbox')).toBeChecked();
    expect((await g.snapshot()).error_item).toHaveLength(0);
    await g.configure({ pages, progressStage: 'done' });
    await expect(page.getByTestId('intake-question')).toHaveCount(1, { timeout: 15000 });
    await expect(candidate).toHaveCount(0);
    expect((await g.snapshot()).error_item).toHaveLength(1);
  } finally { await g.close(); }
});

test('terminal uncertain selection explains why it was not filed and how to recover', async ({ page }) => {
  const pages = [{ parts: [{ role: 'question' as const, text: '看不清的条件', number: '1', check: 'low' as const, uncertainties: ['blurry'] }] }];
  const g = await materialGateway({ pages, progressStage: 'located' });
  try {
    await page.goto(g.base + '/s/');
    await page.getByLabel('12 位邀请码').fill(g.codes[0]!);
    await page.getByRole('button', { name: '进入我的错题本' }).click();
    await page.getByRole('button', { name: '初中', exact: true }).click();
    await expect(page.getByTestId('empty-notebook')).toBeVisible();
    await page.locator('#home-capture-input').setInputFiles({name:'synthetic.jpg',mimeType:'image/jpeg',buffer:await sharp({create:{width:240,height:320,channels:3,background:'#fff'}}).jpeg().toBuffer()});
    const candidate = page.getByTestId('pick-candidate');
    await candidate.getByTestId('pick-checkbox').click();
    await page.getByTestId('pick-submit').click();
    await g.configure({pages,progressStage:'done'});
    await expect(candidate).toContainText('暂未收录');
    await expect(candidate).toContainText('补拍');
    await expect(candidate).not.toContainText('校验通过后加入');
    await candidate.getByTestId('candidate-detail').click();
    const sheet = page.getByTestId('candidate-detail-sheet');
    await expect(sheet).toContainText('暂未收录');
    await expect(sheet).toContainText('补拍');
    await expect(sheet).not.toContainText('校验通过后会加入');
    await expect(sheet.getByTestId('candidate-stem')).toContainText('看不清的条件');
    await expect(sheet).not.toContainText('讲解视频');
    expect((await g.snapshot()).error_item).toHaveLength(0);
  } finally { await g.close(); }
});

// #382: /s/new 在初次加载、加载失败、筛选切换未完成时不再误报「还没有录入」。
// 用 page.route 精确控制 GET /s/api/intake 的时机：挂起、放行空列表或回 500。
const EMPTY_INTAKE = { mode: 'materials', draftNamespace: 'e2e-382', photos: [], busy: false };
const LOAD_FAILURE = { error: { code: 'synthetic_load_failure', message: '合成加载失败，请稍后再试。', requestId: 'e2e-382' } };
const emptyFulfill = { status: 200, contentType: 'application/json', body: JSON.stringify(EMPTY_INTAKE) };
const failureFulfill = { status: 500, contentType: 'application/json', body: JSON.stringify(LOAD_FAILURE) };

async function loginToNotebook(page: Page, base: string, code: string): Promise<void> {
  await page.goto(base + '/s/');
  await page.getByLabel('12 位邀请码').fill(code);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

/** 只拦列表请求本身；intake 的子路径（select / retry / candidates…）照常放行。 */
function isIntakeList(route: Route): boolean {
  return route.request().method() === 'GET' && new URL(route.request().url()).pathname === '/s/api/intake';
}

test('#382 initial load pending shows 正在查找… with spinner, never 还没有录入; empty 200 then shows 还没有录入', async ({ page }) => {
  const g = await materialGateway({});
  const held: Route[] = [];
  let releaseAsEmpty = false;
  try {
    await loginToNotebook(page, g.base, g.codes[0]!);
    await page.route('**/s/api/intake*', async route => {
      if (!isIntakeList(route)) return route.continue();
      if (releaseAsEmpty) return route.fulfill(emptyFulfill);
      held.push(route);
    });
    await page.goto(g.base + '/s/new');
    await expect.poll(() => held.length).toBeGreaterThan(0);
    await expect(page.locator('.intake-status span')).toHaveText('正在查找…');
    await expect(page.getByTestId('intake-loading-spinner')).toBeVisible();
    await expect(page.locator('.intake-status')).not.toContainText('还没有录入');
    releaseAsEmpty = true;
    for (const route of held.splice(0)) await route.fulfill(emptyFulfill);
    await expect(page.locator('.intake-status span')).toHaveText('还没有录入');
    await expect(page.getByTestId('intake-loading-spinner')).toHaveCount(0);
  } finally { await g.close(); }
});

test('#382 initial load failure shows 暂时没读到录入记录 with retry; retry pending shows 正在查找…; empty release shows 还没有录入', async ({ page }) => {
  const g = await materialGateway({});
  const held: Route[] = [];
  let phase: 'fail' | 'hold' | 'empty' = 'fail';
  try {
    await loginToNotebook(page, g.base, g.codes[0]!);
    await page.route('**/s/api/intake*', async route => {
      if (!isIntakeList(route)) return route.continue();
      if (phase === 'fail') {
        phase = 'hold';
        return route.fulfill(failureFulfill);
      }
      if (phase === 'hold') { held.push(route); return; }
      return route.fulfill(emptyFulfill);
    });
    await page.goto(g.base + '/s/new');
    await expect(page.locator('.intake-status span')).toHaveText('暂时没读到录入记录');
    await expect(page.locator('.intake-status')).not.toContainText('还没有录入');
    const problem = page.locator('.problem');
    await expect(problem).toBeVisible();
    await expect(problem).toContainText('合成加载失败，请稍后再试。');
    const retry = problem.getByRole('button', { name: '再试一次' });
    await expect(retry).toBeVisible();
    await retry.click();
    await expect.poll(() => held.length).toBeGreaterThan(0);
    await expect(page.locator('.intake-status span')).toHaveText('正在查找…');
    await expect(page.getByTestId('intake-loading-spinner')).toBeVisible();
    await expect(page.locator('.intake-status')).not.toContainText('暂时没读到录入记录');
    phase = 'empty';
    for (const route of held.splice(0)) await route.fulfill(emptyFulfill);
    await expect(page.locator('.intake-status span')).toHaveText('还没有录入');
    await expect(page.getByTestId('intake-loading-spinner')).toHaveCount(0);
    await expect(page.locator('.problem')).toHaveCount(0);
  } finally { await g.close(); }
});

test('#382 day-filter switch pending shows 正在查找… without day-filter-empty; filtered failure shows 暂时没读到录入记录 without day-filter-empty', async ({ page }) => {
  const g = await materialGateway({});
  const held: Route[] = [];
  let failFiltered = false;
  try {
    await loginToNotebook(page, g.base, g.codes[0]!);
    await page.route('**/s/api/intake*', async route => {
      if (!isIntakeList(route)) return route.continue();
      if (!new URL(route.request().url()).searchParams.has('date')) return route.fulfill(emptyFulfill);
      if (failFiltered) return route.fulfill(failureFulfill);
      held.push(route);
    });
    await page.goto(g.base + '/s/new');
    await expect(page.locator('.intake-status span')).toHaveText('还没有录入');
    await page.getByTestId('day-filter-toggle').click();
    await expect.poll(() => held.length).toBeGreaterThan(0);
    await expect(page.locator('.intake-status span')).toHaveText('正在查找…');
    await expect(page.getByTestId('intake-loading-spinner')).toBeVisible();
    await expect(page.getByTestId('day-filter-empty')).toHaveCount(0);
    await expect(page.locator('.intake-status')).not.toContainText('还没有录入');
    failFiltered = true;
    for (const route of held.splice(0)) await route.fulfill(failureFulfill);
    await expect(page.locator('.intake-status span')).toHaveText('暂时没读到录入记录');
    await expect(page.getByTestId('day-filter-empty')).toHaveCount(0);
    await expect(page.locator('.problem')).toBeVisible();
    await expect(page.locator('.intake-status')).not.toContainText('还没有录入');
  } finally { await g.close(); }
});

test('#382 switching filter after prior failure clears stale failure while new query is pending; overlapping retries keep loading', async ({ page }) => {
  const g = await materialGateway({});
  const held: Route[] = [];
  let mode: 'fail' | 'hold' | 'empty' = 'fail';
  try {
    await loginToNotebook(page, g.base, g.codes[0]!);
    await page.route('**/s/api/intake*', async route => {
      if (!isIntakeList(route)) return route.continue();
      if (mode === 'fail') return route.fulfill(failureFulfill);
      if (mode === 'hold') { held.push(route); return; }
      return route.fulfill(emptyFulfill);
    });
    await page.goto(g.base + '/s/new');
    await expect(page.locator('.intake-status span')).toHaveText('暂时没读到录入记录');
    // Double-tap retry while both requests are held: finishing the first must not drop retrying before the second finishes.
    mode = 'hold';
    const retry = page.locator('.problem').getByRole('button', { name: '再试一次' });
    await retry.click();
    await expect.poll(() => held.length).toBe(1);
    await retry.click();
    await expect.poll(() => held.length).toBe(2);
    await expect(page.locator('.intake-status span')).toHaveText('正在查找…');
    await held.shift()!.fulfill(failureFulfill);
    await expect(page.locator('.intake-status span')).toHaveText('正在查找…');
    await expect(page.getByTestId('intake-loading-spinner')).toBeVisible();
    await held.shift()!.fulfill(failureFulfill);
    await expect(page.locator('.intake-status span')).toHaveText('暂时没读到录入记录');
    // Out-of-order overlapping retries: if the newer retry fails before the older retry succeeds,
    // the superseded older 200 must not clear errorKey and leave the page stuck on 正在查找….
    await retry.click();
    await expect.poll(() => held.length).toBe(1);
    await retry.click();
    await expect.poll(() => held.length).toBe(2);
    const [olderRetry, newerRetry] = held.splice(0, 2);
    await newerRetry!.fulfill(failureFulfill);
    await expect(page.locator('.intake-status span')).toHaveText('暂时没读到录入记录');
    await olderRetry!.fulfill(emptyFulfill);
    await expect(page.locator('.intake-status span')).toHaveText('暂时没读到录入记录');
    await expect(page.locator('.problem')).toBeVisible();
    // Switching day filter after a failed unfiltered load must show loading, not stale failure.
    await page.getByTestId('day-filter-toggle').click();
    await expect.poll(() => held.length).toBe(1);
    await expect(page.locator('.intake-status span')).toHaveText('正在查找…');
    await expect(page.getByTestId('intake-loading-spinner')).toBeVisible();
    await expect(page.locator('.problem')).toHaveCount(0);
    await expect(page.getByTestId('day-filter-empty')).toHaveCount(0);
    mode = 'empty';
    for (const route of held.splice(0)) await route.fulfill(emptyFulfill);
  } finally { await g.close(); }
});
