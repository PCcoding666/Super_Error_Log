/**
 * #300 · C1：长列表里点搜索，输入框出现在当前视口并获焦；取消 / 系统返回回到进入前的浏览上下文。
 * 全部走自包含的 materialGateway（临时端口）。用路由合成的 30 题响应（尊重 q / chapter / tag、finding=0
 * 不轮询）驱动真实的 Ionic 客户端：列表 / 网格各下滚 930px，验证首次点即获焦、框和取消在可视区、
 * 清空继续编辑、取消与浏览器后退还原原筛选与位置（同批内容误差 ≤ 2px）、重复点不叠历史、旧防抖事件被丢弃、
 * 三档宽度无横溢、中文输入与组合、结果进详情后返回仍留在搜索。另覆盖取消与设置同点连点不误入设置、
 * 直链 ?q 与 #291 托盘互斥。
 */
import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import type { ItemDetailResponse, NotebookResponse } from '../../src/web/apiTypes.js';
import { materialGateway } from '../helpers/materialGateway.js';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });

const SCROLL = 930;
const THUMB = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="%23cccccc"/></svg>';
const excerptOf = (n: number) => `二次函数题 ${String(n).padStart(2, '0')}：求抛物线顶点坐标。`;
const searchInput = (page: Page) => page.locator('ion-searchbar input');
const cancelButton = (page: Page) => page.locator('ion-searchbar').getByRole('button', { name: '取消' });

/** 合成 30 题响应：搜索按子串命中（「函数题 07」恰好 1 道，「二次」30 道），finding=0 不触发轮询。 */
function syntheticNotebook(url: URL): NotebookResponse {
  const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
  const chapter = url.searchParams.get('chapter') ?? '';
  const tag = url.searchParams.get('tag') ?? '';
  const all = Array.from({ length: 30 }, (_, i) => ({
    id: `syn-${i + 1}`, shortId: null, subject: '数学', grade: '初中', chapter: '二次函数', knowledgeTags: ['顶点'],
    excerpt: excerptOf(i + 1), thumb: THUMB, intakeDay: '2026-01-01',
  }));
  const shown = all.filter(item =>
    (!q || item.excerpt.toLowerCase().includes(q)) &&
    (!chapter || item.chapter === chapter) &&
    (!tag || item.knowledgeTags.includes(tag)));
  return {
    subject: '数学', subjects: ['数学'], grade: '初中', stages: ['初中'],
    chapter, chapters: ['二次函数'], tag, tags: ['顶点'], q: url.searchParams.get('q') ?? '',
    total: 30, shown: shown.length,
    groups: shown.length ? [{ key: 'earlier', title: '更早', items: shown }] : [],
    finding: 0, pendingIntake: 0,
  };
}

/** 最小可渲染的详情，供「结果进详情后返回」用例；insight/explainer 走真实 404 并被页面吞掉。 */
function syntheticDetail(id: string): ItemDetailResponse {
  const n = Number(id.replace('syn-', '')) || 1;
  const item = { id, shortId: null, subject: '数学', grade: '初中', chapter: '二次函数', knowledgeTags: ['顶点'], excerpt: excerptOf(n), thumb: THUMB, intakeDay: '2026-01-01' };
  return {
    item, questionText: item.excerpt, badge: 'ok', textOnly: true, revision: null,
    images: [], work: [], marking: [], sourceAnswers: [], answerPhotos: [],
    editable: false, insight: { state: 'none' }, remark: { text: '', updatedAt: null },
    intakeJudgment: null, intakeJudgmentHistory: [], canDiscard: true,
    category: { grade: '初中', subject: '数学', chapter: '二次函数', stages: ['初中'], subjects: ['数学'], chapterOptions: [{ grade: '初中', subject: '数学', chapters: ['二次函数'] }] },
    materialUrl: null, trace: null,
  };
}

/** 真实滚动容器（ion-content shadow 里的 .inner-scroll）的状态。 */
const scrollerState = (page: Page) => page.evaluate(() => {
  const el = document.querySelector('ion-content.home')?.shadowRoot?.querySelector('.inner-scroll') as HTMLElement | null;
  return el ? { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight } : null;
});
const scrollTo = (page: Page, top: number) => page.evaluate(t => {
  const el = document.querySelector('ion-content.home')?.shadowRoot?.querySelector('.inner-scroll') as HTMLElement | null;
  if (el) el.scrollTop = t;
}, top);

async function login(page: Page, gateway: Awaited<ReturnType<typeof materialGateway>>): Promise<void> {
  await page.goto(gateway.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).tap();
  await page.getByRole('button', { name: '初中', exact: true }).tap();
}

/** 搜索条与取消按钮都完整落在视口内，且原生输入当前获焦。 */
async function expectSearchInViewport(page: Page): Promise<void> {
  await expect(searchInput(page)).toBeFocused();
  const input = await searchInput(page).boundingBox();
  const cancel = await cancelButton(page).boundingBox();
  expect(input).not.toBeNull();
  expect(cancel).not.toBeNull();
  expect(input!.y).toBeGreaterThanOrEqual(0);
  expect(input!.y + input!.height).toBeLessThanOrEqual(844);
  expect(cancel!.y).toBeGreaterThanOrEqual(0);
  expect(cancel!.y + cancel!.height).toBeLessThanOrEqual(844);
  expect(cancel!.x + cancel!.width).toBeLessThanOrEqual(390);
}

test('长列表 30 题下滚 930px：列表与网格首次点即获焦、取消 / 后退还原位置、清空续编、重复点与旧防抖', async ({ page }) => {
  test.setTimeout(120_000);
  const gateway = await materialGateway();
  try {
    await page.route('**/s/api/notebook*', route => route.fulfill({ json: syntheticNotebook(new URL(route.request().url())) }));
    await page.route('**/s/api/items/syn-*', route => route.fulfill({ json: syntheticDetail(route.request().url().split('/').pop()!) }));
    await login(page, gateway);
    await expect(page.getByTestId('item-card')).toHaveCount(30);

    // ---- 列表：下滚 930px，一次点击即获焦，框和取消在可视区 ----
    await scrollTo(page, SCROLL);
    expect((await scrollerState(page))!.scrollTop).toBe(SCROLL);
    await page.getByTestId('corner-search').tap();
    await expectSearchInViewport(page);
    // 搜索条替换吸顶胶囊：胶囊让位，工具区只有一条搜索条。
    await expect(page.locator('ion-searchbar')).toHaveCount(1);
    await expect(page.locator('.capsule')).toBeHidden();
    // 题目经过吸顶区域时，文字不能透到搜索框、取消按钮或两者的间隙里。
    const bar = page.locator('.home-top');
    await expect(bar).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(bar).toHaveCSS('pointer-events', 'auto');
    const cancelBox = (await cancelButton(page).boundingBox())!;
    expect(cancelBox.width).toBeGreaterThanOrEqual(44);
    expect(cancelBox.height).toBeGreaterThanOrEqual(44);
    const searchBox = (await searchInput(page).boundingBox())!;
    const gapHit = await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.home-top'),
      { x: (searchBox.x + searchBox.width + cancelBox.x) / 2, y: cancelBox.y + cancelBox.height / 2 });
    expect(gapHit).toBe(true);
    expect((await scrollerState(page))!.scrollTop).toBe(SCROLL);

    // ---- 中文输入：命中 1 道，URL 带词 ----
    await searchInput(page).fill('函数题 07');
    await expect(page).toHaveURL(/q=/);
    await expect(page.getByTestId('item-card')).toHaveCount(1);
    await expect(page.getByTestId('item-card').first()).toContainText('函数题 07');

    // ---- 清空文本继续编辑：搜索不关、输入仍获焦、词清掉 ----
    // 清空按钮 onClick 触发 onClearInput；WebKit 下 pointerdown preventDefault 会吞掉合成 tap 的
    // 兼容 click，这里直接派发 click 激活真实处理器，两引擎一致。
    await page.locator('ion-searchbar .searchbar-clear-button')
      .evaluate(el => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    await expect(searchInput(page)).toHaveValue('');
    await expect(searchInput(page)).toBeFocused();
    await expect(page).not.toHaveURL(/q=/);
    await expect(page.getByTestId('item-card')).toHaveCount(30);
    await searchInput(page).fill('函数题 07');
    await expect(page.getByTestId('item-card')).toHaveCount(1);

    // ---- 取消：回到原首页（无 q、30 道），位置还原误差 ≤ 2px ----
    await cancelButton(page).tap();
    await expect(page.getByTestId('item-card')).toHaveCount(30);
    await expect(page).not.toHaveURL(/q=/);
    await expect(page.locator('.capsule')).toBeVisible();
    await expect.poll(async () => (await scrollerState(page))!.scrollTop).toBeGreaterThanOrEqual(SCROLL - 2);
    expect(Math.abs((await scrollerState(page))!.scrollTop - SCROLL)).toBeLessThanOrEqual(2);

    // ---- 组合输入：composition 期间不提前改写，落字后提交（「二次」命中 30 道），取消还原 ----
    await page.getByTestId('corner-search').tap();
    await expectSearchInViewport(page);
    await searchInput(page).evaluate(el => {
      const input = el as HTMLInputElement;
      input.focus();
      input.value = '';
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      input.value = '二次';
      input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '二次' }));
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    await expect(page).toHaveURL(/q=%E4%BA%8C%E6%AC%A1/);
    await expect(page.getByTestId('item-card')).toHaveCount(30);
    await cancelButton(page).tap();
    await expect(page.getByTestId('item-card')).toHaveCount(30);
    await expect(page).not.toHaveURL(/q=/);

    // ---- 取消后立刻重开。上一轮延迟清空和失焦不得干扰下一轮输入。----
    await page.getByTestId('corner-search').tap();
    await expectSearchInViewport(page);
    await searchInput(page).fill('二次');
    await page.waitForTimeout(110); // 跨过 Ionic 取消时的 64 ms 异步回调。
    await expect(searchInput(page)).toBeFocused();
    await expect(searchInput(page)).toHaveValue('二次');
    await expect(page.getByTestId('item-card')).toHaveCount(30);
    await page.getByTestId('corner-search').tap();
    await expect(searchInput(page)).toBeFocused();
    await expect(searchInput(page)).toHaveValue('二次');
    // 仅一条搜索历史：一次后退即回到无 q 首页。
    await page.goBack();
    await expect(page).not.toHaveURL(/q=/);
    await expect(page.getByTestId('item-card')).toHaveCount(30);
    expect(Math.abs((await scrollerState(page))!.scrollTop - SCROLL)).toBeLessThanOrEqual(2);

    // ---- 旧防抖：输入后立刻取消，debounce 窗口过后旧词不回填 ----
    await page.getByTestId('corner-search').tap();
    await searchInput(page).fill('函数题 07');
    await cancelButton(page).tap();
    await page.waitForTimeout(450);
    await expect(page).not.toHaveURL(/q=/);
    await expect(page.getByTestId('item-card')).toHaveCount(30);

    // ---- 浏览器后退（系统返回）：退出搜索仍留在原首页，位置还原 ----
    await scrollTo(page, SCROLL);
    await page.getByTestId('corner-search').tap();
    await searchInput(page).fill('函数题 07');
    await expect(page.getByTestId('item-card')).toHaveCount(1);
    await page.goBack();
    await expect(page).not.toHaveURL(/q=/);
    await expect(page.getByTestId('item-card')).toHaveCount(30);
    await expect.poll(async () => (await scrollerState(page))!.scrollTop).toBeGreaterThanOrEqual(SCROLL - 2);
    expect(Math.abs((await scrollerState(page))!.scrollTop - SCROLL)).toBeLessThanOrEqual(2);

    // ---- 结果进详情后返回：仍留在搜索（词与搜索条都在） ----
    await page.getByTestId('corner-search').tap();
    await searchInput(page).fill('函数题 07');
    await expect(page.getByTestId('item-card')).toHaveCount(1);
    await page.getByTestId('item-card').first().tap();
    await expect(page).toHaveURL(/\/q\/syn-/);
    await expect(page.getByTestId('question-text')).toContainText('函数题 07');
    await page.goBack();
    await expect(page).toHaveURL(/q=/);
    await expect(searchInput(page)).toHaveValue('函数题 07');
    await expect(page.locator('ion-searchbar')).toHaveCount(1);
    await cancelButton(page).tap();
    await expect(page.getByTestId('item-card')).toHaveCount(30);

    // ---- 网格：同样下滚 930px，首次点即获焦，取消还原位置 ----
    await page.getByTestId('notebook-filters').tap();
    await page.locator('ion-popover.filter-popover').getByText('网格', { exact: true }).tap();
    // 等菜单真的收起再点搜索：弹层收起时的焦点管理会盖掉刚落到输入框的焦点。
    await expect(page.locator('ion-popover.filter-popover')).toBeHidden();
    await expect(page.locator('.notebook-grid [data-testid="item-card"]')).toHaveCount(30);
    await scrollTo(page, SCROLL);
    expect((await scrollerState(page))!.scrollTop).toBe(SCROLL);
    await page.getByTestId('corner-search').tap();
    await expectSearchInViewport(page);
    await searchInput(page).fill('函数题 07');
    await expect(page.locator('.notebook-grid [data-testid="item-card"]')).toHaveCount(1);
    await cancelButton(page).tap();
    await expect(page.locator('.notebook-grid [data-testid="item-card"]')).toHaveCount(30);
    await expect.poll(async () => (await scrollerState(page))!.scrollTop).toBeGreaterThanOrEqual(SCROLL - 2);
    expect(Math.abs((await scrollerState(page))!.scrollTop - SCROLL)).toBeLessThanOrEqual(2);
    // 视图偏好保留：取消后仍是网格。
    await expect(page.locator('.notebook-grid')).toHaveCount(1);

    // ---- 三档宽度无横溢，搜索条与取消在可视区 ----
    await page.getByTestId('corner-search').tap();
    await searchInput(page).fill('二次');
    for (const width of [360, 390, 430]) {
      await page.setViewportSize({ width, height: 844 });
      const overflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
      expect(overflow).toBe(0);
      const cancel = await cancelButton(page).boundingBox();
      expect(cancel!.x + cancel!.width).toBeLessThanOrEqual(width);
      const input = await searchInput(page).boundingBox();
      expect(input!.y).toBeGreaterThanOrEqual(0);
      expect(input!.y + input!.height).toBeLessThanOrEqual(844);
    }
    await cancelButton(page).tap();
    await expect(page.getByTestId('item-card')).toHaveCount(30);
  } finally { await gateway.close(); }
});

test('列表中部搜索后在同一处快速连点两次取消：不误入设置，错题本与原位置保留，单点设置仍可进入', async ({ page }) => {
  const gateway = await materialGateway();
  try {
    await page.route('**/s/api/notebook*', route => route.fulfill({ json: syntheticNotebook(new URL(route.request().url())) }));
    await login(page, gateway);
    const cards = page.getByTestId('item-card');
    await expect(cards).toHaveCount(30);
    const origin = page.url();
    await scrollTo(page, SCROLL);
    expect((await scrollerState(page))!.scrollTop).toBe(SCROLL);

    await page.getByTestId('corner-search').tap();
    await expectSearchInViewport(page);
    await searchInput(page).fill('函数题');
    await expect(page).toHaveURL(/q=/);
    await expect(cards).toHaveCount(30);

    // 等布局落定再取坐标：取消按钮的中心，正是取消后重新露出的设置按钮所在处。
    let center = { x: 0, y: 0 };
    await expect.poll(async () => {
      const box = await cancelButton(page).boundingBox();
      if (!box) return false;
      center = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
      return page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('ion-searchbar'), center);
    }).toBe(true);

    // 快速连点两次取消：第二次的落点会被刚露出的设置按钮接住。
    await page.touchscreen.tap(center.x, center.y);
    await page.waitForTimeout(90);
    await page.touchscreen.tap(center.x, center.y);
    // iOS 丢掉 click 时，设置按钮在松手 400ms 后仍会兜底导航。
    await page.waitForTimeout(450);

    // 仍回到进入搜索前的同一条记录：不进入设置，也没有被第二次取消再退一层。
    await expect.poll(() => page.url()).toBe(origin);
    await expect(page.locator('ion-searchbar')).toBeHidden();
    await expect(page.locator('.capsule')).toBeVisible();
    await expect(cards).toHaveCount(30);
    await expect(page.locator('ion-popover:visible, ion-action-sheet:visible, ion-modal:visible')).toHaveCount(0);
    await expect(page.getByLabel('12 位邀请码')).toHaveCount(0);
    await expect.poll(async () => Math.abs((await scrollerState(page))!.scrollTop - SCROLL)).toBeLessThanOrEqual(2);

    // 复现前提仍在：取消中心确实落在现在可见的设置按钮上。
    const gear = await page.getByTestId('settings-link').boundingBox();
    expect(gear).not.toBeNull();
    expect(center.x).toBeGreaterThanOrEqual(gear!.x);
    expect(center.x).toBeLessThanOrEqual(gear!.x + gear!.width);
    expect(center.y).toBeGreaterThanOrEqual(gear!.y);
    expect(center.y).toBeLessThanOrEqual(gear!.y + gear!.height);

    // 学生明确点设置时仍然进入设置。
    await page.getByTestId('settings-link').tap();
    await expect(page).toHaveURL(/\/s\/me$/);
    await expect(page.getByTestId('settings-install')).toBeVisible();
  } finally { await gateway.close(); }
});

test('直链带 q 打开：先补无 q 首页再压搜索页，取消与系统返回都留在错题本', async ({ page }) => {
  const gateway = await materialGateway();
  try {
    await page.route('**/s/api/notebook*', route => route.fulfill({ json: syntheticNotebook(new URL(route.request().url())) }));
    await login(page, gateway);
    await expect(page.getByTestId('item-card')).toHaveCount(30);
    // 直链带词（无搜索标记）。
    await page.goto(gateway.base + '/s/?q=%E4%BA%8C%E6%AC%A1');
    await expect(page.locator('ion-searchbar')).toHaveCount(1);
    await expect(searchInput(page)).toHaveValue('二次');
    await expect(page.getByTestId('item-card')).toHaveCount(30);
    // 系统返回：退掉本次搜索，留在无 q 首页（同筛选），不离开错题本。
    await page.goBack();
    await expect(page).not.toHaveURL(/q=/);
    await expect(page.getByTestId('item-card')).toHaveCount(30);
    await expect(page.locator('ion-searchbar')).toBeHidden();
    // 再直链带一个命中 1 道的词，取消同样留在首页。
    await page.goto(gateway.base + '/s/?q=%E5%87%BD%E6%95%B0%E9%A2%98%2007');
    await expect(page.getByTestId('item-card')).toHaveCount(1);
    await cancelButton(page).tap();
    await expect(page).not.toHaveURL(/q=/);
    await expect(page.getByTestId('item-card')).toHaveCount(30);
  } finally { await gateway.close(); }
});

test('#291 托盘互斥：托盘开着隐藏搜索浮钮，未搜索不挂载搜索条，已搜索保留词和筛选', async ({ page }) => {
  const gateway = await materialGateway();
  try {
    await page.route('**/s/api/notebook*', route => route.fulfill({ json: syntheticNotebook(new URL(route.request().url())) }));
    await login(page, gateway);
    await expect(page.getByTestId('item-card')).toHaveCount(30);
    const search = page.getByTestId('corner-search');
    await expect(search).toBeVisible();
    // 无托盘时预挂载隐藏且不可聚焦的搜索条：DOM 里有一条，但不可见、输入不获焦。
    await expect(page.locator('ion-searchbar')).toHaveCount(1);
    await expect(page.locator('ion-searchbar')).toBeHidden();
    await expect(searchInput(page)).not.toBeFocused();
    // 打开搜索并输入词。
    await search.tap();
    await expectSearchInViewport(page);
    await searchInput(page).fill('二次');
    await expect(page).toHaveURL(/q=/);
    // staging 多页托盘：浮钮隐藏，搜索条仍在且保留词。
    const files = await Promise.all(['#234567', '#abcdef'].map(async (background, i) => ({
      name: `page-${i + 1}.jpg`, mimeType: 'image/jpeg',
      buffer: await sharp({ create: { width: 240, height: 320, channels: 3, background } }).jpeg().toBuffer(),
    })));
    await page.getByTestId('capture-mode-control').tap();
    await page.getByTestId('capture-mode-multi').tap();
    await page.locator('#capture-start-input').setInputFiles(files);
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
    await expect(search).toBeHidden();
    await expect(page.locator('ion-searchbar')).toHaveCount(1);
    await expect(searchInput(page)).toHaveValue('二次');
    await expect(page).toHaveURL(/q=/);
    // 放弃托盘：浮钮恢复，搜索词仍在。
    await page.getByTestId('capture-set-discard').tap();
    await expect(page.getByTestId('capture-tray')).toHaveCount(0);
    await expect(search).toBeVisible();
    await expect(searchInput(page)).toHaveValue('二次');
    await cancelButton(page).tap();
    await expect(page).not.toHaveURL(/q=/);
    // 托盘开着且未搜索：不挂载搜索条。remembered 多页模式经角标坞新增入口直接 staging。
    await page.locator('#camera-input').setInputFiles(files);
    await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
    await expect(search).toBeHidden();
    await expect(page.locator('ion-searchbar')).toHaveCount(0);
  } finally { await gateway.close(); }
});

test('已有章节和知识点筛选：列表与网格都等慢响应后恢复，取消与系统后退不丢条件', async ({ page }) => {
  const gateway = await materialGateway();
  let release = (): void => {};
  try {
    let delayed = false;
    let waiting = false;
    await page.route('**/s/api/notebook*', async route => {
      const url = new URL(route.request().url());
      if (delayed && !url.searchParams.get('q')) {
        waiting = true;
        await new Promise<void>(resolve => { release = resolve; });
      }
      await route.fulfill({ json: syntheticNotebook(url) });
    });
    await login(page, gateway);
    const cards = page.getByTestId('item-card');
    await expect(cards).toHaveCount(30);
    const filters = new URLSearchParams({ chapter: '二次函数', tag: '顶点' });
    await page.goto(gateway.base + '/s/?' + filters.toString());
    await expect(cards).toHaveCount(30);
    for (const view of ['list', 'grid']) {
      if (view === 'grid') {
        await page.getByTestId('notebook-filters').tap();
        await page.locator('ion-popover.filter-popover').getByText('网格', { exact: true }).tap();
        await expect(page.locator('ion-popover.filter-popover')).toBeHidden();
        await expect(page.locator('.notebook-grid [data-testid="item-card"]')).toHaveCount(30);
      }
      for (const exit of ['cancel', 'back']) {
        await scrollTo(page, SCROLL);
        expect((await scrollerState(page))!.scrollTop).toBe(SCROLL);
        await page.getByTestId('corner-search').tap();
        await expectSearchInViewport(page);
        await searchInput(page).fill('函数题 07');
        await expect(cards).toHaveCount(1);
        waiting = false;
        delayed = true;
        if (exit === 'cancel') await cancelButton(page).tap();
        else await page.goBack();
        await expect.poll(() => waiting).toBe(true);
        await expect(page.locator('.capsule')).toBeVisible();
        await expect(cards).toHaveCount(1);
        expect(new URL(page.url()).searchParams.toString()).toBe(filters.toString());
        delayed = false;
        release();
        await expect(cards).toHaveCount(30);
        await expect(page.getByTestId('clear-chapter-filter')).toContainText('二次函数');
        await expect(page.getByTestId('clear-tag-filter')).toContainText('顶点');
        await expect.poll(async () => Math.abs((await scrollerState(page))!.scrollTop - SCROLL)).toBeLessThanOrEqual(2);
      }
    }
  } finally { release(); await gateway.close(); }
});

test('中文候选停留超过防抖时长也不提交拼音，选词后才检索', async ({ page }) => {
  const gateway = await materialGateway();
  try {
    const submitted: string[] = [];
    await page.route('**/s/api/notebook*', route => {
      const url = new URL(route.request().url());
      const q = url.searchParams.get('q');
      if (q) submitted.push(q);
      return route.fulfill({ json: syntheticNotebook(url) });
    });
    await login(page, gateway);
    await expect(page.getByTestId('item-card')).toHaveCount(30);
    await page.getByTestId('corner-search').tap();
    await expectSearchInViewport(page);
    await searchInput(page).evaluate(el => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      (el as HTMLInputElement).value = 'hanshu';
      el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    });
    await page.waitForTimeout(520);
    expect(submitted).toEqual([]);
    await expect(page).not.toHaveURL(/q=/);
    await searchInput(page).evaluate(el => {
      (el as HTMLInputElement).value = '函数';
      el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '函数' }));
    });
    await expect.poll(() => submitted).toEqual(['函数']);
    await expect(searchInput(page)).toBeFocused();
  } finally { await gateway.close(); }
});

test('取消搜索后原列表加载失败，隐藏过期结果，重试成功再还原位置', async ({ page }) => {
  const gateway = await materialGateway();
  try {
    let offline = false;
    await page.route('**/s/api/notebook*', route => offline
      ? route.abort('failed')
      : route.fulfill({ json: syntheticNotebook(new URL(route.request().url())) }));
    await login(page, gateway);
    const cards = page.getByTestId('item-card');
    await expect(cards).toHaveCount(30);
    await scrollTo(page, SCROLL);
    await page.getByTestId('corner-search').tap();
    await searchInput(page).fill('函数题 07');
    await expect(cards).toHaveCount(1);
    offline = true;
    await cancelButton(page).tap();
    const retry = page.getByRole('button', { name: '再试一次' });
    await expect(retry).toBeVisible();
    await expect(cards).toHaveCount(0);
    offline = false;
    await retry.tap();
    await expect(cards).toHaveCount(30);
    await expect.poll(async () => Math.abs((await scrollerState(page))!.scrollTop - SCROLL)).toBeLessThanOrEqual(2);
  } finally { await gateway.close(); }
});

test('新词命中多题时从第一道读起，新结果未到时不抢位置，退出回到原处', async ({ page }) => {
  const gateway = await materialGateway();
  let release = (): void => {};
  try {
    let waiting = false;
    await page.route('**/s/api/notebook*', async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('q') === '二次') {
        waiting = true;
        await new Promise<void>(resolve => { release = resolve; });
      }
      await route.fulfill({ json: syntheticNotebook(url) });
    });
    await login(page, gateway);
    const cards = page.getByTestId('item-card');
    await expect(cards).toHaveCount(30);
    for (const view of ['list', 'grid']) {
      if (view === 'grid') {
        await page.getByTestId('notebook-filters').tap();
        await page.locator('ion-popover.filter-popover').getByText('网格', { exact: true }).tap();
        await expect(page.locator('ion-popover.filter-popover')).toBeHidden();
        await expect(page.locator('.notebook-grid [data-testid="item-card"]')).toHaveCount(30);
      }
      await scrollTo(page, SCROLL);
      await page.getByTestId('corner-search').tap();
      await expectSearchInViewport(page);
      waiting = false;
      await searchInput(page).fill('二次');
      await expect.poll(() => waiting).toBe(true);
      // Chromium 插入筛选标签时会调整滚动锚点；等待期间旧列表不应先跳到第一题。
      await expect(cards.first()).not.toBeInViewport();
      release();
      // 命中全部 30 道，页面高度没变，不能指望浏览器自动把第一题送回视口。
      await expect.poll(async () => (await scrollerState(page))!.scrollTop).toBe(0);
      await expect(cards.first()).toBeInViewport({ ratio: 0.9 });
      await expect(searchInput(page)).toBeFocused();
      await scrollTo(page, SCROLL);
      await searchInput(page).fill('函数题 1');
      await expect(cards).toHaveCount(10);
      await expect(cards.first()).toContainText('函数题 10');
      await expect(cards.first()).toBeInViewport({ ratio: 0.9 });
      await expect(searchInput(page)).toBeFocused();
      await cancelButton(page).tap();
      await expect(cards).toHaveCount(30);
      await expect.poll(async () => Math.abs((await scrollerState(page))!.scrollTop - SCROLL)).toBeLessThanOrEqual(2);
    }
  } finally {
    release();
    await gateway.close();
  }
});
