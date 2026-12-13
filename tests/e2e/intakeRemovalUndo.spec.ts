/** #304 — 录入页移出已入本题后的就地撤销。自包含合成网关（临时端口），不依赖固定端口服务器。
 * 覆盖：点按 / 侧滑移出后撤销、取消与失败不提示、连续移出与跨页撤销、部分失败重试、
 * 与 #290 详情撤销共存、请求晚到、刷新不重播、换账号不保留。 */
import sharp from 'sharp';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';
import type { FixturePage } from './materialFixture.js';

test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

const filed = (marker: string, n: number): FixturePage['parts'] => [
  { role: 'question', number: String(n), text: `${marker} 计算 ${n}${n}+${n}。` },
  { role: 'teacher_mark', number: String(n), text: '×' },
];

async function jpeg(background: string) {
  return { name: 'synthetic.jpg', mimeType: 'image/jpeg', buffer: await sharp({ create: { width: 240, height: 320, channels: 3, background } }).jpeg().toBuffer() };
}

async function login(page: Page, base: string, code: string): Promise<void> {
  await page.goto(base + '/s/');
  await page.getByLabel('12 位邀请码').fill(code);
  await page.getByRole('button', { name: '进入我的错题本' }).tap();
  await page.getByRole('button', { name: '初中', exact: true }).tap();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

async function uploadAndWait(page: Page, g: MaterialGateway, candidateCount: number): Promise<void> {
  await page.locator('#home-capture-input').setInputFiles(await jpeg('#efe9dd'));
  await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');
  await expect(page.getByTestId('pick-candidate')).toHaveCount(candidateCount, { timeout: 30_000 });
  await expect.poll(async () => (await g.snapshot()).material_job!.every(job => !['running', 'queued'].includes(String(job.state))), { timeout: 30_000 }).toBe(true);
}

async function fileChecked(page: Page, count: number): Promise<void> {
  await expect(page.getByTestId('pick-submit')).toHaveText(`仅加入本页 ${count} 道`);
  await page.getByTestId('pick-submit').tap();
  await expect(page.getByTestId('intake-question')).toHaveCount(count, { timeout: 20_000 });
}

const question = (page: Page, marker: string): Locator => page.getByTestId('intake-question').filter({ hasText: marker });
const sliding = (page: Page, marker: string): Locator => page.locator('ion-item-sliding', { hasText: marker });
const banner = (page: Page): Locator => page.getByTestId('intake-removal-undo');
const undoButton = (page: Page): Locator => page.getByTestId('intake-removal-undo-button');
const openSheet = (page: Page): Locator => page.locator('ion-action-sheet:not(.overlay-hidden)').last();
const sheetButton = (page: Page, name: string): Locator => openSheet(page).getByRole('button', { name, exact: true });

async function tapDelete(page: Page, marker: string): Promise<void> {
  await question(page, marker).getByTestId('question-delete').tap();
  await sheetButton(page, '移出错题本').tap();
}

async function swipeDelete(page: Page, marker: string): Promise<void> {
  const row = sliding(page, marker);
  await row.evaluate(async element => {
    await (element as HTMLElement & { open: (side: string) => Promise<void> }).open('end');
  });
  await row.getByTestId('question-swipe-delete').tap();
}

/** 收集移出 / 恢复请求的精确 ID，供逐条断言。 */
function collectors(page: Page) {
  const discards: string[] = [];
  const restores: string[] = [];
  page.on('request', request => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/items/discard')) discards.push(...(request.postDataJSON().ids as string[]));
    const restore = /^\/s\/api\/items\/([^/]+)\/restore$/.exec(path);
    if (restore) restores.push(restore[1]!);
  });
  return { discards, restores };
}

test('点按与侧滑移出后就地撤销：恢复后两页一致，已录题不变成待加入，原图笔记可读', async ({ page }) => {
  test.setTimeout(180_000);
  const g = await materialGateway({ pages: [{ parts: [...filed('UNDO-TAP', 1), ...filed('UNDO-SWIPE', 2), ...filed('UNDO-KEEP', 3)] }] });
  const { discards, restores } = collectors(page);
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadAndWait(page, g, 3);
    await fileChecked(page, 3);

    // 先给 UNDO-TAP 写一条笔记并记下原图，恢复后必须原样可读。
    const noteText = '先把加数写在同一列。';
    await question(page, 'UNDO-TAP').getByText(/UNDO-TAP/).tap();
    const note = page.getByRole('textbox', { name: '我的笔记', exact: true });
    await note.fill(noteText);
    await expect(page.getByTestId('remark-status')).toHaveText('已保存');
    const photo = page.getByTestId('item-photo').first().locator('img');
    const src = await photo.getAttribute('src');
    expect(src).toBeTruthy();
    await page.goBack();
    await expect(page).toHaveURL(/\/s\/new$/);

    // 点按：确认文案明确「移出错题本」，成功后原地出现撤销。
    await question(page, 'UNDO-TAP').getByTestId('question-delete').tap();
    await expect(openSheet(page)).toContainText('把这道题移出错题本？');
    await expect(openSheet(page)).toContainText('原图保留，移出后可立即撤销。');
    await sheetButton(page, '移出错题本').tap();
    await expect(question(page, 'UNDO-TAP')).toHaveCount(0);
    await expect(banner(page)).toContainText('从录入页移出 1 道');

    // 取消不产生撤销。
    await question(page, 'UNDO-SWIPE').getByTestId('question-delete').tap();
    await sheetButton(page, '取消').tap();
    await expect(question(page, 'UNDO-SWIPE')).toBeVisible();
    await expect(banner(page)).toContainText('从录入页移出 1 道');

    // 侧滑直接移出，数量累加。
    await swipeDelete(page, 'UNDO-SWIPE');
    await expect(question(page, 'UNDO-SWIPE')).toHaveCount(0);
    await expect(banner(page)).toContainText('从录入页移出 2 道');

    // 一次撤销恢复两题；无关题 never touched。
    await undoButton(page).tap();
    for (const marker of ['UNDO-TAP', 'UNDO-SWIPE']) {
      const row = question(page, marker);
      await expect(row).toBeVisible();
      await expect(row.getByTestId('intake-filed-tag')).toHaveText('已加入');
    }
    await expect(page.getByTestId('pick-candidate')).toHaveCount(0);
    await expect(banner(page)).toHaveCount(0);
    expect(discards).toHaveLength(2);
    expect(restores).toEqual(discards);

    // 完成回首页：两页一致，撤销入口不再保留。
    await page.getByTestId('intake-done').tap();
    await expect(page).toHaveURL(/\/s\/?$/);
    await expect(page.getByTestId('item-card')).toHaveCount(3);
    for (const marker of ['UNDO-TAP', 'UNDO-SWIPE', 'UNDO-KEEP']) await expect(page.getByTestId('item-card').filter({ hasText: marker })).toHaveCount(1);
    await expect(banner(page)).toHaveCount(0);

    await page.getByTestId('item-card').filter({ hasText: 'UNDO-TAP' }).tap();
    await expect(note).toHaveValue(noteText);
    await expect(photo).toHaveAttribute('src', src!);
  } finally { await g.close(); }
});

test('取消或移出失败不出现撤销；未入本候选的删除确认不受影响', async ({ page }) => {
  test.setTimeout(180_000);
  const g = await materialGateway({ pages: [{ parts: [
    ...filed('STAY-FILED', 1),
    { role: 'question', number: '2', text: 'STAY-CANDIDATE 计算 2+2。' },
  ] }] });
  const { discards } = collectors(page);
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadAndWait(page, g, 2);
    await fileChecked(page, 1);
    const row = question(page, 'STAY-FILED');

    await row.getByTestId('question-delete').tap();
    await sheetButton(page, '取消').tap();
    await expect(row).toBeVisible();
    await expect(banner(page)).toHaveCount(0);

    // HTTP 200 但没移出：显示原因，不提示撤销。
    await page.route('**/s/api/items/discard', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ removed: [], failed: [{ id: route.request().postDataJSON().ids[0], message: '这道题暂时不能移出，请稍后重试。' }] }),
    }), { times: 1 });
    await tapDelete(page, 'STAY-FILED');
    await expect(page.getByText('这道题暂时不能移出，请稍后重试。')).toBeVisible();
    await expect(row).toBeVisible();
    await expect(banner(page)).toHaveCount(0);

    // 请求失败：同样不提示撤销，行恢复可见。
    await page.route('**/s/api/items/discard', route => route.abort(), { times: 1 });
    await tapDelete(page, 'STAY-FILED');
    await expect(row).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
    expect(discards).toHaveLength(2);

    // 未入本候选：仍是原确认文案与「删除」按钮，走 dismiss-candidates，不产生撤销。
    const candidate = page.getByTestId('pick-candidate').filter({ hasText: 'STAY-CANDIDATE' });
    await candidate.getByTestId('candidate-detail').tap();
    await page.getByTestId('candidate-detail-sheet').getByTestId('candidate-delete').tap();
    await expect(openSheet(page)).toContainText('去掉这道还没加入的题？');
    await expect(openSheet(page)).toContainText('不会加入错题本');
    await sheetButton(page, '删除').tap();
    await expect(candidate).toHaveCount(0);
    await expect(row).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
    expect(discards).toHaveLength(2);
  } finally { await g.close(); }
});

test('两题间隔 2 秒移出：第 3 秒一次撤销各恢复一次；第 7 秒只有第二题可撤销', async ({ page }) => {
  test.setTimeout(240_000);
  const g = await materialGateway({ pages: [{ parts: [...filed('STAGGER-A', 1), ...filed('STAGGER-B', 2)] }] });
  const { discards, restores } = collectors(page);
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadAndWait(page, g, 2);
    await fileChecked(page, 2);

    // 第一轮：t0 移出 A，2 秒后移出 B，约第 3 秒一次撤销 → 两题各恢复一次。
    const first = page.waitForResponse('**/s/api/items/discard');
    await tapDelete(page, 'STAGGER-A');
    await first;
    const t0 = Date.now();
    await page.waitForTimeout(2000);
    await tapDelete(page, 'STAGGER-B');
    await expect(banner(page)).toContainText('从录入页移出 2 道', { timeout: 10_000 });
    await page.waitForTimeout(1000);
    await undoButton(page).tap();
    await expect(question(page, 'STAGGER-A')).toBeVisible();
    await expect(question(page, 'STAGGER-B')).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
    expect(restores).toEqual([discards[0], discards[1]]);

    // 第二轮：同样间隔移出；第 7 秒 A 已过期，提示只剩 1 道，撤销只恢复 B。
    const second = page.waitForResponse('**/s/api/items/discard');
    await tapDelete(page, 'STAGGER-A');
    await second;
    const t1 = Date.now();
    await page.waitForTimeout(2000);
    await tapDelete(page, 'STAGGER-B');
    await page.waitForTimeout(5000);
    await expect(banner(page)).toContainText('从录入页移出 1 道', { timeout: 10_000 });
    await undoButton(page).tap();
    await expect(question(page, 'STAGGER-B')).toBeVisible();
    await expect(question(page, 'STAGGER-A')).toHaveCount(0);
    await expect(banner(page)).toHaveCount(0);
    expect(restores).toEqual([discards[0], discards[1], discards[3]]);
    expect(discards[2]).toBe(discards[0]);
    expect(discards[3]).toBe(discards[1]);

    // 首页一致：过期的 A 不会被悄悄恢复。
    await page.getByTestId('intake-done').tap();
    await expect(page.getByTestId('item-card').filter({ hasText: 'STAGGER-B' })).toHaveCount(1);
    await expect(page.getByTestId('item-card').filter({ hasText: 'STAGGER-A' })).toHaveCount(0);
  } finally { await g.close(); }
});

test('完成回首页承接同一份剩余时间；切页与数据重载不续时', async ({ page }) => {
  test.setTimeout(180_000);
  const g = await materialGateway({ pages: [{ parts: [
    ...filed('CARRY-HOME', 1),
    { role: 'question', number: '2', text: 'CARRY-PENDING 计算 2+2。' },
  ] }] });
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadAndWait(page, g, 2);
    await fileChecked(page, 1);

    const response = page.waitForResponse('**/s/api/items/discard');
    await tapDelete(page, 'CARRY-HOME');
    await response;
    const t0 = Date.now();
    await page.getByTestId('intake-done').tap();
    await expect(page).toHaveURL(/\/s\/?$/);
    // 首页只保留一个可用入口。
    await expect(banner(page)).toHaveCount(1);
    await expect(banner(page)).toContainText('从录入页移出 1 道');

    // 再进录入页（SPA 导航）：仍显示剩余时间，不重新计时。
    await page.getByTestId('intake-hint').tap();
    await expect(page).toHaveURL(/\/s\/new$/);
    await expect(banner(page)).toContainText('从录入页移出 1 道');
    // 数据重载（日期筛选开关）不续时。等开关状态落定再点第二次，避免连点竞态。
    await page.getByTestId('day-filter-toggle').tap();
    await expect(page.getByTestId('day-filter-date')).toBeVisible();
    await page.getByTestId('day-filter-toggle').tap();
    await expect(page.getByTestId('day-filter-date')).toHaveCount(0);
    await expect(banner(page)).toContainText('从录入页移出 1 道');

    // 从成功时刻起 6 秒到期：切页、重载都没有延长它。
    await page.waitForTimeout(Math.max(0, 7500 - (Date.now() - t0)));
    await expect(banner(page)).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(/\/s\/?$/);
    await expect(banner(page)).toHaveCount(0);
    await expect(page.getByTestId('item-card')).toHaveCount(0);
  } finally { await g.close(); }
});

test('部分恢复失败：只对失败项给一次新的 6 秒重试，请求 ID 与次数精确', async ({ page }) => {
  test.setTimeout(180_000);
  const g = await materialGateway({ pages: [{ parts: [...filed('RETRY-A', 1), ...filed('RETRY-B', 2), ...filed('RETRY-KEEP', 3)] }] });
  const { discards, restores } = collectors(page);
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadAndWait(page, g, 3);
    await fileChecked(page, 3);
    await tapDelete(page, 'RETRY-A');
    await swipeDelete(page, 'RETRY-B');
    await expect(banner(page)).toContainText('从录入页移出 2 道');
    const [idA, idB] = discards;

    let failedOnce = false;
    await page.route('**/s/api/items/*/restore', route => {
      const id = new URL(route.request().url()).pathname.split('/')[4]!;
      if (id === idA && !failedOnce) { failedOnce = true; return route.abort(); }
      return route.continue();
    });
    await undoButton(page).tap();
    await expect(page.getByText('1 道题没能恢复，可以再试一次。')).toBeVisible();
    await expect(question(page, 'RETRY-B')).toBeVisible();
    await expect(question(page, 'RETRY-A')).toHaveCount(0);
    // 重试入口只含失败项，且是新的 6 秒。
    await expect(banner(page)).toContainText('从录入页移出 1 道');
    expect(restores).toEqual([idA, idB]);

    await undoButton(page).tap();
    await expect(question(page, 'RETRY-A')).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
    expect(restores).toEqual([idA, idB, idA]);
    // 无关题始终未被恢复。
    const keepId = String((await g.snapshot()).error_item!.find(item => String(item.text_excerpt).includes('RETRY-KEEP'))!.id);
    expect(restores).not.toContain(keepId);
    await expect(question(page, 'RETRY-KEEP')).toBeVisible();
  } finally { await g.close(); }
});

test('与 #290 详情撤销同时存在：互不替换，各恢复各的', async ({ page }) => {
  test.setTimeout(180_000);
  const g = await materialGateway({ pages: [{ parts: [...filed('COEXIST-A', 1), ...filed('COEXIST-B', 2)] }] });
  const { discards, restores } = collectors(page);
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadAndWait(page, g, 2);
    await fileChecked(page, 2);

    // 详情移出 A：#290 把一次性撤销交回录入页（底部 Toast）。
    await question(page, 'COEXIST-A').getByText(/COEXIST-A/).tap();
    await expect(page).toHaveURL(/\/s\/q\//);
    await page.getByTestId('discard').tap();
    await openSheet(page).getByRole('button', { name: '移除', exact: true }).tap();
    await expect(page).toHaveURL(/\/s\/new$/);
    const detailUndo = page.getByRole('button', { name: '撤销', exact: true });
    await expect(detailUndo).toBeVisible();

    // 录入页再移出 B：页内提示与 #290 底部提示同时可见。
    await tapDelete(page, 'COEXIST-B');
    await expect(banner(page)).toContainText('从录入页移出 1 道');
    await expect(detailUndo).toBeVisible();

    await undoButton(page).tap();
    await expect(question(page, 'COEXIST-B')).toBeVisible();
    await expect(detailUndo).toBeVisible();
    expect(restores).toEqual([discards[1]]);

    await detailUndo.tap();
    await expect(question(page, 'COEXIST-A')).toBeVisible();
    expect(restores).toEqual([discards[1], discards[0]]);
    await expect(banner(page)).toHaveCount(0);
    await expect(detailUndo).toHaveCount(0);
  } finally { await g.close(); }
});

test('请求晚到按当前可见页承接；刷新不重播；换账号不保留', async ({ page }) => {
  test.setTimeout(180_000);
  const g = await materialGateway({ pages: [{ parts: filed('LATE-ONE', 1) }] });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadAndWait(page, g, 1);
    await fileChecked(page, 1);

    await page.route('**/s/api/items/discard', async route => { await gate; await route.continue(); }, { times: 1 });
    const request = page.waitForRequest('**/s/api/items/discard');
    await question(page, 'LATE-ONE').getByTestId('question-delete').tap();
    await sheetButton(page, '移出错题本').tap();
    await request;
    await expect(openSheet(page)).toHaveCount(0);
    // 移出还没返回就点完成：晚到的成功在首页承接。
    await page.getByTestId('intake-done').tap();
    await expect(page).toHaveURL(/\/s\/?$/);
    const late = page.getByTestId('item-card').filter({ hasText: 'LATE-ONE' });
    await expect(late).toBeVisible();
    release();
    await expect(banner(page)).toContainText('从录入页移出 1 道');
    // 到达首页后才收到移出成功。不能等到手工刷新后才移除卡片。
    await expect(late).toHaveCount(0, { timeout: 10_000 });
    await expect(page.getByTestId('empty-notebook')).toBeVisible();

    // 刷新：内存清空，不重播撤销；服务端移出仍然有效。
    await page.reload();
    await expect(banner(page)).toHaveCount(0);
    await expect(page.getByTestId('empty-notebook')).toBeVisible();

    // 换账号（整页登录跳转）：上一位学生的撤销不会带给下一位。
    await page.getByTestId('settings-link').tap();
    await page.getByTestId('logout').tap();
    await expect(page.getByRole('heading', { name: '输入邀请码' })).toBeVisible();
    await page.getByLabel('12 位邀请码').fill(g.codes[1]!);
    await page.getByRole('button', { name: '进入我的错题本' }).tap();
    await page.getByRole('button', { name: '初中', exact: true }).tap();
    await expect(page.getByTestId('empty-notebook')).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
  } finally { release(); await g.close(); }
});

test('恢复连续失败两次后不再给第 3 次入口，无关题没有恢复请求', async ({ page }) => {
  const g = await materialGateway({ pages: [{ parts: [...filed('REPEAT-A', 1), ...filed('REPEAT-KEEP', 2)] }] });
  const { discards, restores } = collectors(page);
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadAndWait(page, g, 2);
    await fileChecked(page, 2);
    await tapDelete(page, 'REPEAT-A');
    await page.route('**/s/api/items/*/restore', route => route.abort());
    await undoButton(page).tap();
    await expect(page.getByText('1 道题没能恢复，可以再试一次。')).toBeVisible();
    await undoButton(page).tap();
    await expect(page.getByText('1 道题仍未恢复，原图仍然保留。')).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
    expect(restores).toEqual([discards[0], discards[0]]);
    await expect(question(page, 'REPEAT-KEEP')).toBeVisible();
  } finally { await g.close(); }
});

test('首页撤销后立即再进录入页，晚到的恢复刷新当前列表且不改变未收录题', async ({ page }) => {
  test.setTimeout(120_000);
  const g = await materialGateway({ pages: [{ parts: [
    ...filed('UNDO-RETURN', 1),
    { role: 'question', number: '2', text: 'LEAVE-PENDING 计算 2+2。' },
  ] }] });
  const { restores, discards } = collectors(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadAndWait(page, g, 2);
    await fileChecked(page, 1);
    await tapDelete(page, 'UNDO-RETURN');
    await expect(banner(page)).toBeVisible();
    await page.getByTestId('intake-done').tap();
    await expect(page).toHaveURL(/\/s\/?$/);
    await page.route('**/s/api/items/*/restore', async route => { await gate; await route.continue(); }, { times: 1 });
    const started = page.waitForRequest('**/s/api/items/*/restore');
    await undoButton(page).tap();
    await started;
    await page.getByTestId('intake-hint').tap();
    await expect(page).toHaveURL(/\/s\/new$/);
    await expect(page.getByTestId('pick-candidate').filter({ hasText: 'LEAVE-PENDING' })).toBeVisible();
    await expect(question(page, 'UNDO-RETURN')).toHaveCount(0);
    release();
    await expect(question(page, 'UNDO-RETURN')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('pick-candidate')).toHaveCount(1);
    await expect(banner(page)).toHaveCount(0);
    expect(restores).toEqual(discards);
    expect(restores).toHaveLength(1);
  } finally {
    release();
    await g.close();
  }
});

test('撤销恢复未完成就点完成：首页先按未恢复内容加载，恢复完成后当前可见页无需刷新即补齐', async ({ page }) => {
  test.setTimeout(180_000);
  const g = await materialGateway({ pages: [{ parts: [...filed('RACE-RESTORE', 1), ...filed('RACE-KEEP', 2)] }] });
  const { discards, restores } = collectors(page);
  // 只扣住恢复 POST：请求已从浏览器发出，但服务器还没收到；失败清理也必须能放行。
  let resume!: () => void;
  const barrier = new Promise<void>(resolve => { resume = resolve; });
  let resumed = false;
  const releaseRestore = (): void => { if (!resumed) { resumed = true; resume(); } };
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadAndWait(page, g, 2);
    await fileChecked(page, 2);

    await tapDelete(page, 'RACE-RESTORE');
    await expect(question(page, 'RACE-RESTORE')).toHaveCount(0);
    await expect(banner(page)).toContainText('从录入页移出 1 道');
    await expect.poll(() => discards.length).toBe(1);
    const itemId = discards[0]!;

    await page.route('**/s/api/items/*/restore', async route => { await barrier; await route.continue(); }, { times: 1 });
    const restoreSent = page.waitForRequest('**/s/api/items/*/restore');
    await undoButton(page).tap();
    const restoreRequest = await restoreSent;
    expect(new URL(restoreRequest.url()).pathname).toBe(`/s/api/items/${itemId}/restore`);
    await expect.poll(() => restores).toEqual([itemId]);

    // 恢复仍被扣住时完成：先落地的首页只能看到仍保留的那一道。
    const notebookLoaded = page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === '/s/api/notebook');
    await page.getByTestId('intake-done').tap();
    await expect(page).toHaveURL(/\/s\/?$/);
    const notebookResponse = await notebookLoaded;
    const notebook = await notebookResponse.json() as { finding?: number };
    expect(notebook.finding).toBe(0); // 没有 AI 任务在跑，首页不会自行轮询。
    await expect(page.getByTestId('item-card')).toHaveCount(1);
    await expect(page.getByTestId('item-card').filter({ hasText: 'RACE-KEEP' })).toBeVisible();
    await expect(page.getByTestId('item-card').filter({ hasText: 'RACE-RESTORE' })).toHaveCount(0);

    // 放行恢复：同一份可见列表自己补齐，不刷新、不导航、不轮询；恢复只发一次、不重播。
    releaseRestore();
    await expect(page.getByTestId('item-card').filter({ hasText: 'RACE-RESTORE' })).toHaveCount(1);
    await expect(page.getByTestId('item-card').filter({ hasText: 'RACE-KEEP' })).toHaveCount(1);
    await expect(page.getByTestId('item-card')).toHaveCount(2);
    await expect(page).toHaveURL(/\/s\/?$/);
    expect(restores).toEqual([itemId]);
  } finally {
    releaseRestore();
    await g.close();
  }
});

test('旧恢复响应未返回时同题再次移出并撤销：新操作必须真正提交并恢复，不吞掉学生内容', async ({ page }) => {
  test.setTimeout(240_000);
  const marker = 'BLOCKED-UNDO';
  const g = await materialGateway({ pages: [{ parts: [
    ...filed(marker, 1),
    { role: 'question', number: '2', text: 'BLOCKED-PENDING 计算 2+2。' },
  ] }] });
  const { discards, restores } = collectors(page);
  let releaseGate!: () => void;
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  let gateReleased = false;
  const release = (): void => { if (!gateReleased) { gateReleased = true; releaseGate(); } };
  let serverApplied!: () => void;
  const applied = new Promise<void>(resolve => { serverApplied = resolve; });
  let routed = false;
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadAndWait(page, g, 2);
    await fileChecked(page, 1);

    // 学生自己的笔记：跨过两次移出 / 恢复后必须原样可读。
    const noteText = '第二次撤销也要保住这条笔记。';
    await question(page, marker).getByText(new RegExp(marker)).tap();
    const note = page.getByRole('textbox', { name: '我的笔记', exact: true });
    await note.fill(noteText);
    await expect(page.getByTestId('remark-status')).toHaveText('已保存');
    await page.goBack();
    await expect(page).toHaveURL(/\/s\/new$/);

    // 第一次移出并从录入页撤销。
    await tapDelete(page, marker);
    await expect(question(page, marker)).toHaveCount(0);
    await expect(banner(page)).toContainText('从录入页移出 1 道');
    await expect.poll(() => discards.length).toBe(1);
    const itemId = discards[0]!;

    // 第一次恢复真实转发到网关（服务端已生效），但把响应扣在 gate 后面。
    await page.route('**/s/api/items/*/restore', async route => {
      if (routed) return route.continue();
      routed = true;
      const response = await route.fetch();
      serverApplied();
      await gate;
      await route.fulfill({ response });
    });
    const sent = page.waitForRequest('**/s/api/items/*/restore');
    await undoButton(page).tap();
    await sent;
    await applied;
    await expect.poll(() => restores).toEqual([itemId]);

    // 恢复已生效但响应仍在途中：经首页（待加入候选提示）再回录入页，列表先显示恢复后的题目。
    await page.getByTestId('intake-done').tap();
    await expect(page).toHaveURL(/\/s\/?$/);
    await expect(page.getByTestId('item-card').filter({ hasText: marker })).toBeVisible();
    await expect(page.getByTestId('intake-hint')).toBeVisible();
    await page.getByTestId('intake-hint').tap();
    await expect(page).toHaveURL(/\/s\/new$/);
    const restoredFirst = question(page, marker);
    await expect(restoredFirst).toBeVisible();
    await expect(restoredFirst.getByTestId('intake-filed-tag')).toHaveText('已加入');
    await expect(page.getByTestId('pick-candidate').filter({ hasText: 'BLOCKED-PENDING' })).toBeVisible();

    // 从录入页再次移出同一题，再点新的撤销：旧请求仍占用同题。
    await tapDelete(page, marker);
    await expect(question(page, marker)).toHaveCount(0);
    await expect(banner(page)).toContainText('从录入页移出 1 道');
    await expect.poll(() => discards).toEqual([itemId, itemId]);
    await undoButton(page).tap();

    // 旧回执仍未到达时，新撤销必须独立提交。连点防重只属于同一次移出。
    await expect.poll(() => restores, { timeout: 15_000 }).toEqual([itemId, itemId]);
    release();

    const restored = question(page, marker);
    await expect(restored).toBeVisible();
    await expect(restored.getByTestId('intake-filed-tag')).toHaveText('已加入');
    await expect(banner(page)).toHaveCount(0);
    await expect(page.getByTestId('pick-candidate').filter({ hasText: 'BLOCKED-PENDING' })).toHaveCount(1);
    expect(discards).toEqual([itemId, itemId]);
    expect(restores).toEqual([itemId, itemId]);

    // 恢复的是学生原来那道题，笔记仍在。
    await restored.getByText(new RegExp(marker)).tap();
    await expect(note).toHaveValue(noteText);
    await page.goBack();
    await expect(page).toHaveURL(/\/s\/new$/);
    await expect(question(page, marker)).toBeVisible();
  } finally {
    release();
    await g.close();
  }
});
