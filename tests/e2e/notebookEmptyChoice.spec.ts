/**
 * #307 — 空错题本告诉学生：拍完由自己挑题收进本子。
 * 只有真正的空本（当前学科/学段 total=0，且没有 finding / pendingIntake / 托盘）才显示拍摄引导和页身新增；
 * 筛选无结果保留自己的文案、胶囊、清除筛选和角落新增；有进度时让位给 intake-hint / 托盘，新增留在角落。
 * 点新增直达系统文件选择器；取消不生成任何记录，也不动托盘、进度和记住的模式。
 * 每个用例自带邀请码网关（临时端口），只用合成照片。
 */
import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { materialGateway } from '../helpers/materialGateway.js';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
test.setTimeout(90_000);

const EMPTY_TITLE = '这里还没有错题';
const EMPTY_COPY = '拍下试卷，选出想收进错题本的题。';

let shade = 0;
async function jpeg(): Promise<{ name: string; mimeType: string; buffer: Buffer }> {
  shade += 1;
  return { name: `choice-${shade}.jpg`, mimeType: 'image/jpeg', buffer: await sharp({ create: { width: 240, height: 320, channels: 3, background: { r: 30 + shade * 25, g: 90, b: 150 } } }).jpeg().toBuffer() };
}

async function enter(page: Page, gateway: { base: string; codes: string[] }): Promise<void> {
  await page.goto(gateway.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

const dock = (page: Page) => page.locator('[data-testid="capture-dock"]:visible');
const visibleAdds = (page: Page) => page.locator('[data-testid="capture-add"]:visible');
const onHome = (page: Page) => expect.poll(() => new URL(page.url()).pathname).toMatch(/^\/s\/?$/);

/** The truly-empty state: new copy, exactly one real body file entry, no progress entries. */
async function expectFreshEmpty(page: Page): Promise<void> {
  const empty = page.getByTestId('empty-notebook');
  await expect(empty).toBeVisible();
  await expect(empty.locator('b')).toHaveText(EMPTY_TITLE);
  await expect(empty.locator('p')).toHaveText(EMPTY_COPY);
  await expect(page.getByText('拍一张你的错题照片')).toHaveCount(0);
  await expect(page.getByText('AI 会找出错题，放进这里。')).toHaveCount(0);
  await expect(page.getByTestId('intake-hint')).toHaveCount(0);
  await expect(page.getByTestId('capture-tray')).toHaveCount(0);
  // 全页只有一个「新增」：页身真实文件框；角落坞让位。
  await expect(visibleAdds(page)).toHaveCount(1);
  const input = page.locator('#home-capture-input');
  await expect(input).toBeVisible();
  await expect(input).toHaveAttribute('type', 'file');
  await expect(input).toHaveAttribute('accept', 'image/*');
  await expect(input).toHaveAttribute('multiple', '');
  await expect(input).not.toHaveAttribute('capture');
  const box = await input.boundingBox();
  expect(box?.width ?? 0).toBeGreaterThan(40);
  expect(box?.height ?? 0).toBeGreaterThan(40);
  await expect(dock(page).getByTestId('capture-add')).toHaveCount(0);
}

test('真正的空本显示新说明和一个真实文件入口；取消选择器不生成任何记录', async ({ page }) => {
  const gateway = await materialGateway();
  try {
    await enter(page, gateway);
    await expectFreshEmpty(page);
    await expect(page.locator('.home-subtitle')).toContainText('0 道错题');
    const before = await gateway.snapshot();
    expect(before.error_item ?? []).toHaveLength(0);
    expect(before.material_capture ?? []).toHaveLength(0);
    expect(before.material_asset ?? []).toHaveLength(0);
    expect((before.material_job ?? []).filter(job => job.kind === 'extract')).toHaveLength(0);

    // 一下点按直达系统选择器（#111），不先弹单页/多页层。
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator('#home-capture-input').click(),
    ]);
    expect(chooser.isMultiple()).toBe(true);
    await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
    await chooser.setFiles([]);

    // 取消：没有空记录、没有托盘、没有写模式，说明原样。
    await page.waitForTimeout(600);
    const after = await gateway.snapshot();
    expect(after.error_item ?? []).toHaveLength(0);
    expect(after.material_capture ?? []).toHaveLength(0);
    expect(after.material_asset ?? []).toHaveLength(0);
    expect((after.material_job ?? []).filter(job => job.kind === 'extract')).toHaveLength(0);
    expect(await page.evaluate(() => localStorage.getItem('sel-capture-mode'))).toBeNull();
    await onHome(page);
    await expectFreshEmpty(page);
  } finally { await gateway.close(); }
});

test('筛选无结果保留无匹配文案、胶囊、清除筛选和角落新增；空学科显示新说明', async ({ page }) => {
  const gateway = await materialGateway({ pages: [{ parts: [{ role: 'question', number: '1', text: '计算 17 + 25。' }] }] });
  try {
    await enter(page, gateway);
    await page.locator('#home-capture-input').setInputFiles(await jpeg());
    const candidate = page.getByTestId('pick-candidate');
    await expect(candidate).toHaveCount(1, { timeout: 30_000 });
    await expect(candidate).toContainText('17 + 25');
    await page.getByTestId('pick-page').click();
    await page.getByTestId('pick-submit').click();
    await expect(page.getByTestId('intake-question')).toHaveCount(1, { timeout: 30_000 });
    await page.getByTestId('intake-done').click();
    await expect(page.getByTestId('item-card')).toHaveCount(1, { timeout: 20_000 });
    await expect(page.getByTestId('item-card')).toContainText('17 + 25');

    // 搜索无匹配：total 仍是 1，这不是真正的空本。
    await page.getByTestId('corner-search').click();
    await page.locator('ion-searchbar input').fill('zzz-没有这个词');
    const empty = page.getByTestId('empty-notebook');
    await expect(empty).toBeVisible({ timeout: 10_000 });
    await expect(empty.locator('b')).toHaveText('没有符合筛选的题');
    await expect(empty.locator('p')).toHaveText('换个筛选条件或搜索词试试。');
    await expect(empty).not.toContainText(EMPTY_TITLE);
    await expect(empty).not.toContainText(EMPTY_COPY);
    await expect(page.getByTestId('clear-search-filter')).toBeVisible();
    await expect(page.getByTestId('clear-search-filter')).toContainText('搜索：zzz-没有这个词');
    await expect(page.locator('#home-capture-input')).toHaveCount(0);
    await expect(dock(page).getByTestId('capture-add')).toBeVisible();
    await empty.getByRole('button', { name: '清除筛选' }).click();
    await expect(page.getByTestId('item-card')).toHaveCount(1, { timeout: 10_000 });
    await expect(page.getByTestId('item-card')).toContainText('17 + 25');
    await expect(page.locator('.active-filter-chip')).toHaveCount(0);

    // 切到空学科：那边 total=0，新说明出现；切回来列表仍在。
    await page.getByTestId('subject-switch').click();
    await page.getByRole('button', { name: '物理', exact: true }).click();
    await expect(page.locator('.home-subtitle')).toContainText('0 道错题', { timeout: 10_000 });
    await expectFreshEmpty(page);
    // 上一张学科 sheet 完全收起再开下一张，避免两张 overlay 短暂并存（Ionic 收起动画）。
    await expect(page.getByRole('button', { name: '物理', exact: true })).toBeHidden();
    await page.getByTestId('subject-switch').click();
    await page.getByRole('button', { name: '数学', exact: true }).click();
    await expect(page.getByTestId('item-card')).toHaveCount(1, { timeout: 10_000 });
    await expect(page.getByTestId('item-card')).toContainText('17 + 25');
  } finally { await gateway.close(); }
});

test('待收录保留提示和角落新增；全部收录再全部移出后回到新说明', async ({ page }) => {
  const gateway = await materialGateway({ pages: [{ parts: [
    { role: 'question', number: '1', text: '求 31 + 42 的和。' },
    { role: 'question', number: '2', text: '求 53 - 18 的差。' },
  ] }] });
  try {
    await enter(page, gateway);
    await page.locator('#home-capture-input').setInputFiles(await jpeg());
    await expect(page.getByTestId('pick-candidate')).toHaveCount(2, { timeout: 30_000 });
    // 两道都不收录就回家：total=0 但 pendingIntake=2。
    await page.getByTestId('intake-done').click();
    await onHome(page);
    await expect(page.getByTestId('intake-hint')).toContainText('照片里还有 2 道没收进错题本', { timeout: 20_000 });
    await expect(page.getByTestId('empty-notebook')).toHaveCount(0);
    await expect(page.locator('#home-capture-input')).toHaveCount(0);
    await expect(page.getByText(EMPTY_COPY)).toHaveCount(0);
    await expect(dock(page).getByTestId('capture-add')).toBeVisible();
    await expect(visibleAdds(page)).toHaveCount(1);
    await expect(page.locator('.home-subtitle')).toContainText('0 道错题');

    // 从提示进去把两道都收进本子。
    await page.getByTestId('intake-hint').click();
    await expect(page.getByTestId('pick-candidate')).toHaveCount(2, { timeout: 20_000 });
    await page.getByTestId('pick-page').click();
    await page.getByTestId('pick-submit').click();
    await expect(page.getByTestId('intake-question')).toHaveCount(2, { timeout: 30_000 });
    await page.getByTestId('intake-done').click();
    await expect(page.getByTestId('item-card')).toHaveCount(2, { timeout: 20_000 });

    // 全部移出：total 回 0 且无剩余进度，新说明和页身新增回来。
    await page.getByTestId('notebook-filters').click();
    await page.locator('ion-popover').getByText('选择', { exact: true }).click();
    await page.getByTestId('item-card').nth(0).click();
    await page.getByTestId('item-card').nth(1).click();
    await page.getByTestId('discard-selected').click();
    await page.locator('ion-action-sheet:not(.overlay-hidden)').getByRole('button', { name: '移除', exact: true }).click();
    await expect(page.getByText('已移除 2 道')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('item-card')).toHaveCount(0);
    await expectFreshEmpty(page);
  } finally { await gateway.close(); }
});

test('空本开着多页托盘时隐藏引导；取消选择器托盘不变；放弃后回到新说明', async ({ page }) => {
  const gateway = await materialGateway();
  try {
    await enter(page, gateway);
    await expect(dock(page)).toHaveAttribute('data-capture-route', 'materials');
    await dock(page).getByTestId('capture-mode-control').click();
    await expect(page.getByTestId('capture-mode-sheet')).toBeVisible();
    await page.getByTestId('capture-mode-multi').click();
    await page.locator('#capture-start-input').setInputFiles([await jpeg(), await jpeg()]);
    await expect(page.getByTestId('capture-tray')).toBeVisible();
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
    // 引导和页身新增让位给托盘；续拍 / 完成 / 放弃这组都在，模式入口锁定。
    await expect(page.getByTestId('empty-notebook')).toHaveCount(0);
    await expect(page.locator('#home-capture-input')).toHaveCount(0);
    await expect(page.getByText(EMPTY_COPY)).toHaveCount(0);
    await expect(dock(page).getByTestId('capture-add')).toBeVisible();
    await expect(page.getByTestId('capture-set-done')).toBeVisible();
    await expect(page.getByTestId('capture-set-discard')).toBeVisible();
    await expect(dock(page).getByTestId('capture-mode-control')).toBeDisabled();

    // 续拍打开选择器后取消：还是这 2 张，没有上传，没有录入记录。
    const before = await gateway.snapshot();
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator('#camera-input').click(),
    ]);
    await chooser.setFiles([]);
    await page.waitForTimeout(600);
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
    await expect(page.getByTestId('capture-page')).toHaveCount(2);
    const after = await gateway.snapshot();
    expect(after.material_capture ?? []).toHaveLength(before.material_capture?.length ?? 0);
    expect(after.material_asset ?? []).toHaveLength(before.material_asset?.length ?? 0);
    expect(after.error_item ?? []).toHaveLength(0);
    expect(await page.evaluate(() => localStorage.getItem('sel-capture-mode'))).toBe('multi');
    await onHome(page);

    // 放弃这组：没有剩余进度，新说明和页身新增回来。
    await page.getByTestId('capture-set-discard').click();
    await expect(page.getByTestId('capture-tray')).toHaveCount(0);
    await expectFreshEmpty(page);
  } finally { await gateway.close(); }
});
