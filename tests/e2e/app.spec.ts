/**
 * 学生端单页应用（client/，Ionic React）在旧流程合成服务器（webClientServer，3196）上的主流程：
 * 配对 → 拍照 → 录入态（自动收录、勾选候选）→ 错题本（列表 / 网格 / 选择移除 / 撤销 / 搜索）→ 详情（改分类）→ 设置。
 */
import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { MOCK_TRANSCRIPT } from '../../src/ai/asr.js';

const WEB = 'http://127.0.0.1:3196';
const CONTROL = 'http://127.0.0.1:3197';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: IPHONE, locale: 'zh-CN', serviceWorkers: 'block', permissions: ['microphone'],
  launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] } });
test.describe.configure({ mode: 'serial' });

let shade = 0;
async function synthetic(color: string): Promise<{ name: string; mimeType: string; buffer: Buffer }> {
  shade += 1;
  const width = 860 + shade * 7;
  return { name: `page-${shade}.jpg`, mimeType: 'image/jpeg', buffer: await sharp({ create: { width, height: Math.round(width * 1.35), channels: 3, background: color } }).jpeg({ quality: 85 }).toBuffer() };
}

async function pair(page: Page): Promise<void> {
  const { link } = await (await fetch(`${CONTROL}/pairing-link`)).json() as { link: string };
  await page.goto(link.replace('https://study.pccoding666.com', WEB));
  await page.getByTestId('next-step-primary').click();
  await page.waitForURL(/\/s\/\?paired=1$/);
}

const url = (page: Page): string => new URL(page.url()).pathname;
/** 在最上面那张 action sheet 里点一项：上一张可能还在收起动画里，不能让两张同时匹配。 */
const pickFromSheet = (page: Page, name: string) => page.locator('ion-action-sheet:not(.overlay-hidden)').last().getByRole('button', { name, exact: true }).click();
/** 打开右上角的视图 / 筛选菜单：等上一次的菜单真的收起，再点。 */
async function openMenu(page: Page): Promise<void> {
  await expect(page.locator('ion-popover.filter-popover')).toBeHidden();
  await page.getByTestId('notebook-filters').click();
  await expect(page.locator('ion-popover.filter-popover')).toBeVisible();
}

test('配对后看到错题本，拍照进入录入态，自动收录的题左滑可删，没批改的页勾选加入', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await pair(page);
  await expect(page.getByTestId('subject-switch')).toContainText('数学');
  await expect(page.getByTestId('corner-search')).toBeVisible();
  await expect(page.locator('[data-testid="capture-add"]:visible')).toContainText('新增');
  await expect(page.getByTestId('capture-album')).toHaveCount(0);
  await expect(page.getByTestId('next-step-primary')).toHaveCount(0);
  // 空错题本时入口在页身（#home-capture-input），有题后在角标坞（#camera-input）；共享学生两种都可能。
  const camera = page.locator('#home-capture-input:visible, #camera-input:visible').last();
  await expect(camera).toHaveAttribute('accept', 'image/*');
  await expect(camera).toHaveAttribute('multiple', '');
  await expect(camera).not.toHaveAttribute('capture');
  await expect(page.locator('#library-input')).toHaveCount(0);
  // 入口铺满按钮。裁成 1px 再脚本 click()，小米 WebView 不会弹出相册。
  const box = await camera.boundingBox();
  expect(box?.width ?? 0).toBeGreaterThan(40);
  expect(box?.height ?? 0).toBeGreaterThan(40);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    camera.click(),
  ]);
  expect(chooser.isMultiple()).toBe(true);
  // 一张有批改痕迹（偏红）、一张没有（偏蓝）。
  await chooser.setFiles([await synthetic('#efb7b2'), await synthetic('#b0d3e0')]);
  await expect.poll(() => url(page)).toBe('/s/new');
  await expect(page.getByTestId('intake-album')).toHaveCount(0);
  const intakeCamera = page.locator('[data-testid="capture-add"]:visible input').last();
  await expect(intakeCamera).not.toHaveAttribute('capture');
  await expect(intakeCamera).toHaveAttribute('multiple', '');
  const intakeBox = await intakeCamera.boundingBox();
  expect(intakeBox?.width ?? 0).toBeGreaterThan(40);
  const marked = page.locator('section.intake-photo[data-state="done"]');
  await expect(marked).toHaveCount(1, { timeout: 40_000 });
  await expect(marked.getByTestId('intake-question')).toHaveCount(3);
  await expect(page.locator('.intake-top p')).toContainText('找到 3 道');
  const unmarked = page.locator('section.intake-photo[data-state="needsPick"]');
  await expect(unmarked).toHaveCount(1);
  await expect(unmarked.getByTestId('pick-candidate')).toHaveCount(3);
  await expect(unmarked.getByTestId('pick-submit')).toHaveAttribute('aria-disabled', 'true');
  await unmarked.getByTestId('pick-checkbox').first().click();
  await expect(unmarked.getByTestId('pick-submit')).toHaveText('仅加入本页 1 道');
  await unmarked.getByTestId('pick-submit').click();
  await expect(page.locator('section.intake-photo[data-state="done"]')).toHaveCount(2, { timeout: 40_000 });
  await expect(page.locator('.intake-top p')).toContainText('找到 4 道');
  await page.getByTestId('intake-done').click();
  await expect.poll(() => url(page)).toMatch(/^\/s\/?$/);
  await expect(page.getByTestId('item-card')).toHaveCount(4);
  await expect(page.locator('.home-subtitle')).toContainText('4 道错题');
  expect(errors).toEqual([]);
});

test('网格与列表切换、选择移除并撤销、搜索与章节筛选', async ({ page }) => {
  await pair(page);
  await expect(page.getByTestId('item-card')).toHaveCount(4);
  await openMenu(page);
  await page.locator('ion-popover.filter-popover').getByText('网格', { exact: true }).click();
  await expect(page.locator('.notebook-grid [data-testid="item-card"]')).toHaveCount(4);
  await openMenu(page);
  await page.locator('ion-popover.filter-popover').getByText('列表', { exact: true }).click();
  await expect(page.locator('.notebook-list [data-testid="item-card"]')).toHaveCount(4);
  // 选择模式：移除一道，撤销后回来。
  await openMenu(page);
  await page.locator('ion-popover.filter-popover').getByText('选择', { exact: true }).click();
  await expect(page.getByTestId('discard-selected')).toHaveAttribute('aria-disabled', 'true');
  await page.getByTestId('item-card').first().click();
  await expect(page.locator('ion-header')).toContainText('已选 1 道');
  await page.getByTestId('discard-selected').click();
  await page.locator('ion-action-sheet').getByRole('button', { name: '移除', exact: true }).click();
  await expect(page.getByTestId('item-card')).toHaveCount(3);
  // A failed restore opens a new undo prompt while the first toast is closing.
  await page.route('**/s/api/items/*/restore', route => route.abort(), { times: 1 });
  await page.getByRole('button', { name: '撤销' }).click();
  await expect(page.getByText('1 道题没能恢复，可以再试一次。')).toBeVisible();
  await page.getByRole('button', { name: '撤销' }).click();
  await expect(page.getByTestId('item-card')).toHaveCount(4);
  // 搜索只留二次函数。
  await page.getByTestId('corner-search').click();
  await page.locator('ion-searchbar input').fill('二次');
  await expect(page.getByTestId('item-card')).toHaveCount(1);
  await expect(page).toHaveURL(/q=%E4%BA%8C%E6%AC%A1/);
  await page.locator('ion-searchbar').getByRole('button', { name: '取消' }).click();
  await expect(page.getByTestId('item-card')).toHaveCount(4);
  // 章节筛选走菜单；菜单里只有一级标题（章节）和二级标题（知识点），没有练习状态。
  await openMenu(page);
  await expect(page.locator('ion-popover.filter-popover')).not.toContainText('状态');
  await expect(page.getByTestId('tag-filter')).toBeVisible();
  await page.locator('ion-popover.filter-popover').getByText('章节', { exact: true }).click();
  await pickFromSheet(page, '相似三角形');
  await expect(page.getByTestId('item-card')).toHaveCount(1);
  await expect(page.locator('.home-subtitle')).toContainText('显示 1 道');
  // 回到全部章节，再按知识点（二级标题）筛选。
  await openMenu(page);
  await page.locator('ion-popover.filter-popover').getByText('章节', { exact: true }).click();
  await pickFromSheet(page, '全部章节');
  await expect(page.getByTestId('item-card')).toHaveCount(4);
  await openMenu(page);
  await page.getByTestId('tag-filter').click();
  await pickFromSheet(page, '二次函数');
  await expect(page.getByTestId('item-card')).toHaveCount(1);
  await expect(page).toHaveURL(/tag=/);
  await openMenu(page);
  await page.getByTestId('tag-filter').click();
  await pickFromSheet(page, '全部知识点');
  await expect(page.getByTestId('item-card')).toHaveCount(4);
});

test('错题本首页：Inset 分组列表对齐、激活筛选胶囊清除与 320px 窄屏无溢出', async ({ page }) => {
  await pair(page);
  await expect(page.getByTestId('item-card')).toHaveCount(4);
  // Inset Grouped 列表圆角 16px、左右留白与卡片正文对齐，深浅色底色完整。
  const listMetrics = await page.evaluate(() => {
    const list = document.querySelector('.notebook-list') as HTMLElement | null;
    const label = document.querySelector('.group-label') as HTMLElement | null;
    const title = document.querySelector('.notebook-row .row-excerpt') as HTMLElement | null;
    const row = document.querySelector('.notebook-row') as HTMLElement | null;
    if (!list || !label || !title || !row) return null;
    const lr = list.getBoundingClientRect();
    const gr = label.getBoundingClientRect();
    const tr = title.getBoundingClientRect();
    const cs = getComputedStyle(list);
    return {
      left: Math.round(lr.left),
      rightMargin: Math.round(window.innerWidth - lr.right),
      borderRadius: cs.borderRadius,
      overflow: cs.overflow,
      labelDeltaPx: Math.abs(Math.round(gr.left - tr.left)),
      rowBg: row.shadowRoot?.querySelector('.item-native') ? getComputedStyle(row.shadowRoot.querySelector('.item-native')!).backgroundColor : 'missing',
    };
  });
  expect(listMetrics).toEqual({
    left: 16,
    rightMargin: 16,
    borderRadius: '24px',
    overflow: 'hidden',
    labelDeltaPx: 0,
    rowBg: 'rgb(255, 255, 255)',
  });
  // 选择章节后出现激活筛选胶囊，并在 320px 窄屏下保持 >= 44px 点击热区且无横向溢出。
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto(`${WEB}/s/?grade=%E9%AB%98%E4%B8%80&chapter=%E7%9B%B8%E4%BC%BC%E4%B8%89%E8%A7%92%E5%BD%A2&tag=%E4%BA%8C%E6%AC%A1%E5%87%BD%E6%95%B0&q=%E6%B5%8B%E8%AF%95`);
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
  for (const id of ['clear-grade-filter', 'clear-chapter-filter', 'clear-tag-filter', 'clear-search-filter']) {
    const chip = page.getByTestId(id);
    await expect(chip).toBeVisible();
    const box = await chip.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(320);
  }
  const overflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
  expect(overflow).toBe(0);
  // 点击「清除筛选」一次清空全部 4 个筛选条件，回到 4 道错题。
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(page.getByTestId('item-card')).toHaveCount(4);
  await expect(page.locator('.active-filter-chip')).toHaveCount(0);
  // 通过菜单筛选后点单个胶囊也能单独清除；进入多选态时隐藏筛选胶囊。
  await openMenu(page);
  await page.locator('ion-popover.filter-popover').getByText('章节', { exact: true }).click();
  await pickFromSheet(page, '相似三角形');
  await expect(page.getByTestId('clear-chapter-filter')).toContainText('章节：相似三角形');
  await expect(page.getByTestId('item-card')).toHaveCount(1);
  await openMenu(page);
  await page.locator('ion-popover.filter-popover').getByText('选择', { exact: true }).click();
  await expect(page.getByTestId('clear-chapter-filter')).toHaveCount(0);
  await page.locator('ion-header.select-header ion-button', { hasText: '取消' }).click();
  await page.getByTestId('clear-chapter-filter').click();
  await expect(page.getByTestId('item-card')).toHaveCount(4);
});

test('详情页：照片、题干、你写的、批改痕迹、章节与知识点、正确答案、我的笔记；章节可改；移除后回到错题本', async ({ page }) => {
  await pair(page);
  await page.getByTestId('item-card').first().click();
  await expect.poll(() => url(page)).toMatch(/^\/s\/q\/itm_/);
  await expect(page.getByTestId('question-text')).toContainText('解方程');
  await expect(page.locator('.item-photo img')).toHaveCount(1);
  // 详情显示整张上传页，不是题目框裁出来的横条。合成页是竖图，题目框是横条。
  const photo = page.locator('.item-photo img');
  await expect(photo).toHaveAttribute('src', /\/s\/img\/item\/itm_[0-9a-f]+?\?scope=page&s=big$/);
  await expect(page.getByTestId('item-photo-note')).toContainText('整张照片');
  await expect.poll(() => photo.evaluate((img: HTMLImageElement) => img.complete && img.naturalHeight > img.naturalWidth && img.naturalWidth > 0)).toBe(true);
  // 大图在应用内打开，左上角有返回；返回后仍在详情页。
  await page.getByTestId('item-photo').click();
  const viewer = page.locator('ion-modal.photo-viewer img');
  await expect(viewer).toBeVisible();
  await expect(viewer).toHaveAttribute('src', /\/s\/img\/item\/itm_[0-9a-f]+?\?scope=page$/);
  await expect.poll(() => viewer.evaluate((img: HTMLImageElement) => img.complete && img.naturalHeight > img.naturalWidth && img.naturalWidth > 0)).toBe(true);
  await page.getByTestId('photo-back').click();
  await expect(page.locator('ion-modal.photo-viewer')).toBeHidden();
  expect(url(page)).toMatch(/^\/s\/q\/itm_/);
  // 你写的只有一行（几段原作合在一起）；没有老师批改就写「没识别到」。
  await expect(page.getByTestId('item-work')).toHaveCount(1);
  await expect(page.getByTestId('item-marking')).toContainText('没识别到');
  await page.getByTestId('item-work').click();
  await expect(page.getByTestId('trace-sheet')).toContainText('x = ');
  // 点上方空白处收起（ion-modal 宿主元素一直「可见」，以 overlay-hidden 为准）。
  await page.locator('ion-modal[data-testid="trace-sheet"] ion-backdrop').click({ position: { x: 20, y: 20 } });
  await expect(page.getByTestId('trace-sheet')).toHaveClass(/overlay-hidden/);
  // AI 解答在后台排队生成（mock 模式很快），正确答案点开是 Markdown 渲染的解题过程和交互图。
  // 我的笔记只展示学生记录的内容（#213）。
  await expect(page.getByTestId('item-answer')).toContainText('AI 解答，仅供参考');
  await expect(page.getByRole('heading', { name: '我的笔记', exact: true })).toBeVisible();
  await expect(page.getByTestId('item-mistake')).toHaveCount(0);
  await expect(page.getByText('AI 推测')).toHaveCount(0);
  await expect(page.getByText('【mock】你写的')).toHaveCount(0);
  await page.getByTestId('item-answer').click();
  const steps = page.getByTestId('solution-steps');
  await expect(page.getByTestId('solution-answer')).toContainText('【mock】');
  await expect(page.getByTestId('solution-sheet')).toContainText('AI 解答，仅供参考');
  // 交互图在沙箱页里，脚本真的跑起来了（自带 CSP 放行内联脚本，登录 cookie 也带上了）。
  // #331 「看图理解」卡片按小问出，标题带小问标识（mock 整题一张图）。
  await expect(page.getByTestId('solution-sheet')).toContainText('看图理解 · 整题');
  await expect(page.frameLocator('[data-testid="solution-figure"]').locator('#t')).toContainText('mock 交互图已运行');
  await expect(steps.locator('strong')).toHaveText('思路');
  await expect(steps.locator('ol > li')).toHaveCount(3);
  await expect(steps.locator('math')).toHaveCount(2);
  await expect(steps.locator('table')).toContainText('等式的性质');
  await expect(steps).not.toContainText('$');
  await page.getByTestId('solution-close').click();
  await expect(page.getByTestId('solution-sheet')).toHaveClass(/overlay-hidden/);
  const note = page.getByRole('textbox', { name: '我的笔记', exact: true });
  await expect(note).toHaveValue('');
  // 停笔自动保存，刷新后还在。
  await note.fill('两轮是平方，不是乘 2');
  await expect(page.getByTestId('remark-status')).toHaveText('已保存');
  await page.reload();
  await expect(note).toHaveValue('两轮是平方，不是乘 2');
  await expect(page.getByTestId('item-chapter')).toContainText('一元一次方程');
  await expect(page.getByTestId('item-tags')).toContainText('一元一次方程');
  await page.getByTestId('item-chapter').click();
  // 修改分类：先从现有章节里选，再手填覆盖。
  await expect(page.locator('ion-modal.show-modal')).not.toContainText('练习状态');
  await page.getByTestId('chapter-picker').click();
  await page.getByRole('radio', { name: '相似三角形' }).click();
  await expect(page.locator('ion-modal.show-modal ion-input input').last()).toHaveValue('相似三角形');
  // 换成物理：章节候选跟着换，原来填的数学章节清掉，不会被当成物理章节存下来。（ion-select 的 action sheet 把选项渲染成 radio）
  await page.locator('ion-modal.show-modal ion-select').filter({ hasText: '学科' }).click();
  await page.locator('ion-action-sheet.select-action-sheet').getByRole('radio', { name: '物理' }).click();
  await expect(page.locator('ion-modal.show-modal ion-input input').last()).toHaveValue('');
  await page.getByTestId('chapter-picker').click();
  await expect(page.getByRole('radio', { name: '相似三角形' })).toHaveCount(0);
  await page.getByRole('radio', { name: '声现象' }).click();
  await expect(page.locator('ion-modal.show-modal ion-input input').last()).toHaveValue('声现象');
  await page.locator('ion-modal.show-modal ion-select').filter({ hasText: '学科' }).click();
  await page.locator('ion-action-sheet.select-action-sheet').getByRole('radio', { name: '数学' }).click();
  await page.getByTestId('chapter-picker').click();
  await page.getByRole('radio', { name: '相似三角形' }).click();
  await page.locator('ion-modal.show-modal ion-input input').last().fill('方程与不等式');
  await page.getByRole('button', { name: '保存' }).click();
  await expect(page.getByTestId('item-chapter')).toContainText('方程与不等式');
  await expect(page.locator('.item-title')).toHaveText('方程与不等式');
  await page.getByTestId('item-more').click();
  await page.locator('ion-popover').getByText('不是错题，移除').click();
  await page.locator('ion-action-sheet').getByRole('button', { name: '移除', exact: true }).click();
  await expect.poll(() => url(page)).toMatch(/^\/s\/?$/);
  await expect(page.getByTestId('item-card')).toHaveCount(3);
});

test('详情页：识别错了能改、拍照录入答案、旧备注可继续打字和语音记笔记', async ({ page }) => {
  await pair(page);
  await page.getByTestId('item-card').first().click();
  await expect.poll(() => url(page)).toMatch(/^\/s\/q\/itm_/);
  // 改题干：改完页面上换成新文字，解答按新内容重新排队、很快又好了。
  // #251：详情页 stem-edit 为圆角 Tinted 胶囊且触控高度 >= 44px。
  const stemEditBox = await page.getByTestId('stem-edit').boundingBox();
  expect(stemEditBox?.height ?? 0).toBeGreaterThanOrEqual(44);
  await page.getByTestId('stem-edit').click();
  const input = page.locator('ion-modal[data-testid="text-edit"] textarea');
  await expect(input).not.toHaveValue('');
  const stem = await input.inputValue();
  await input.fill(`${stem}（改过）`);
  await page.getByTestId('text-edit-save').click();
  await expect(page.getByTestId('text-edit')).toHaveClass(/overlay-hidden/);
  await expect(page.getByTestId('question-text')).toContainText('（改过）');
  await expect(page.getByTestId('item-answer')).toContainText('AI 解答，仅供参考', { timeout: 20_000 });
  // 改你写的：只能把认错的字改回来；改成另一个答案会被拒绝，提示留在弹层里。
  await page.getByTestId('item-work').click();
  await page.getByTestId('trace-edit').first().click();
  await input.fill('完全换成另一个正确答案 x = 100');
  await page.getByTestId('text-edit-save').click();
  await expect(page.getByTestId('text-edit-error')).toContainText('超过允许幅度');
  // 审查 #333：排版后原文只在「查看原文」disclosure 的 pre 里；纯文本则没有 pre。
  // 读原文优先 disclosure，回退到排版内容；断言 likewise，不再依赖隐藏节点或列表顺序。
  const traceSheet = page.locator('ion-modal[data-testid="trace-sheet"]');
  const rawPre = traceSheet.locator('.answer-original pre');
  const work = (await rawPre.count()) > 0
    ? await rawPre.first().textContent()
    : await traceSheet.locator('.answer-content').first().textContent();
  await input.fill(`${work!.slice(0, -1)}9`);
  await page.getByTestId('text-edit-save').click();
  if ((await rawPre.count()) > 0) await expect(rawPre.first()).toHaveText(`${work!.slice(0, -1)}9`);
  else await expect(traceSheet.locator('.answer-content').first()).toHaveText(`${work!.slice(0, -1)}9`);
  await page.locator('ion-modal[data-testid="trace-sheet"] ion-backdrop').click({ position: { x: 20, y: 20 } });
  await expect(page.getByTestId('trace-sheet')).toHaveClass(/overlay-hidden/);
  // 拍照录入答案：后台转写这道题的答案，放进「正确答案」里。
  await page.getByTestId('answer-photo-input').setInputFiles([await synthetic('#ffffff')]);
  await expect(page.getByTestId('answer-photo-add')).toContainText('已录 1 张', { timeout: 20_000 });
  await page.getByTestId('item-answer').click();
  await expect(page.getByTestId('answer-photo')).toContainText('【mock】', { timeout: 20_000 });
  await expect(page.getByTestId('solution-steps')).toContainText('对照你拍的答案', { timeout: 20_000 });
  await page.getByTestId('solution-close').click();
  await expect(page.getByTestId('solution-sheet')).toHaveClass(/overlay-hidden/);
  // 用既有的备注接口预存旧内容，打开同一道题继续补写。
  const existingNote = 'AI 判断：做错\n上周我写下的问题：画张草图会不会更直观？';
  const itemId = url(page).split('/').at(-1);
  const seeded = await page.request.post(`${WEB}/s/api/items/${itemId}/remark`, { data: { text: existingNote } });
  expect(seeded.ok()).toBe(true);
  await page.reload();
  const note = page.getByRole('textbox', { name: '我的笔记', exact: true });
  await expect(note).toHaveValue(existingNote);
  await expect(page.getByRole('heading', { name: 'AI 判断', exact: true })).toHaveCount(0);
  const typed = `${existingNote}\n明天试另一种解法。`;
  await note.fill(typed);
  await expect(page.getByTestId('remark-status')).toHaveText('已保存');
  // 模拟麦克风录音经合成服务转写，追加到已有文字末尾。#251：Tinted Pill 胶囊 + 录音态变红 + >= 44px 热区。
  const voiceBtn = page.getByTestId('voice-button');
  const voiceBox = await voiceBtn.boundingBox();
  expect(voiceBox?.height ?? 0).toBeGreaterThanOrEqual(44);
  await expect.poll(() => voiceBtn.evaluate(el => getComputedStyle(el.shadowRoot!.querySelector('.button-native')!).borderRadius)).toBe('999px');
  await voiceBtn.click();
  await expect(voiceBtn).toContainText('说完了');
  await expect(voiceBtn).toHaveClass(/is-recording/);
  await expect.poll(() => voiceBtn.evaluate(el => getComputedStyle(el.shadowRoot!.querySelector('.button-native')!).backgroundColor)).toBe('rgb(255, 59, 48)');
  await page.waitForTimeout(1200);
  await voiceBtn.click();
  const combined = `${typed}\n${MOCK_TRANSCRIPT}`;
  await expect(note).toHaveValue(combined, { timeout: 20_000 });
  await expect(page.getByTestId('remark-status')).toHaveText('已保存');
  await page.reload();
  await expect(note).toHaveValue(combined);
});

test('详情页：立体图由程序画，能拖动旋转', async ({ page }) => {
  await pair(page);
  await page.getByTestId('item-card').filter({ hasText: '△' }).first().click();
  await expect.poll(() => url(page)).toMatch(/^\/s\/q\/itm_/);
  await expect(page.getByTestId('item-answer')).toContainText('AI 解答，仅供参考', { timeout: 20_000 });
  await page.getByTestId('item-answer').click();
  const sheet = page.getByTestId('solution-sheet').filter({ visible: true });
  await expect(sheet).toHaveClass(/show-modal/);
  await expect(sheet).toContainText('看图理解 · 整题'); // #331 卡片标题带小问标识
  const figure = sheet.frameLocator('[data-testid="solution-figure"]');
  await expect(figure.locator('#s line')).not.toHaveCount(0);
  await expect(figure.locator('#cap')).toHaveText('【mock】红线是 BD');
  const before = await figure.locator('#s circle').first().getAttribute('cx');
  // svg 默认只在画出来的面上接指针。外接矩形中心是空白，按在那里不会开始拖动。
  // 按下落在面上，松手落在图下方的说明上：这段位移不在图上，要靠 setPointerCapture 送回 svg。
  const solid = figure.locator('#s');
  const face = figure.locator('#s polygon').first();
  const hint = figure.locator('.hint').first();
  const viewport = page.viewportSize()!;
  // Ionic 弹层滑入动画在 shadow DOM 内运行：等 #s 真正落进首屏后再读坐标。
  await expect.poll(async () => {
    const box = await solid.boundingBox();
    return box ? box.y + box.height : 9999;
  }).toBeLessThanOrEqual(viewport.height);
  await solid.hover();
  const svgBox = await solid.boundingBox();
  const faceBox = await face.boundingBox();
  const hintBox = await hint.boundingBox();
  expect(svgBox).toBeTruthy();
  expect(faceBox).toBeTruthy();
  expect(hintBox).toBeTruthy();
  expect(svgBox!.y).toBeGreaterThanOrEqual(0);
  expect(svgBox!.y + svgBox!.height).toBeLessThanOrEqual(viewport.height);
  // #250：校验 SolutionModal 分组表面层级（浅色 #f2f2f7/#ffffff、深色 #1c1c1e/#2c2c2e）及 19px 答案卡片。
  const readSheet = () => sheet.evaluate(modal => {
    const content = modal.querySelector('ion-content');
    const bgEl = content?.shadowRoot?.querySelector('#background-content');
    const card = modal.querySelector('.sheet-card');
    const ans = modal.querySelector('[data-testid="solution-answer"] .md');
    return {
      contentBg: bgEl ? getComputedStyle(bgEl).backgroundColor : '',
      cardBg: card ? getComputedStyle(card).backgroundColor : '',
      cardRadius: card ? getComputedStyle(card).borderRadius : '',
      answerSize: ans ? getComputedStyle(ans).fontSize : '',
    };
  });
  expect(await readSheet()).toEqual({ contentBg: 'rgb(242, 242, 247)', cardBg: 'rgb(255, 255, 255)', cardRadius: '24px', answerSize: '19px' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(() => readSheet()).toMatchObject({ contentBg: 'rgb(28, 28, 30)', cardBg: 'rgb(44, 44, 46)' });
  await page.emulateMedia({ colorScheme: 'light' });
  const source = { x: faceBox!.x + faceBox!.width / 2 - svgBox!.x, y: faceBox!.y + faceBox!.height / 2 - svgBox!.y };
  const faceCenterX = svgBox!.x + source.x;
  const releaseX = Math.min(hintBox!.x + hintBox!.width - 4, Math.max(hintBox!.x + 4, faceCenterX + 64));
  expect(Math.abs(releaseX - faceCenterX)).toBeGreaterThan(24);
  await solid.dragTo(hint, {
    sourcePosition: source,
    targetPosition: { x: releaseX - hintBox!.x, y: hintBox!.height / 2 },
  });
  await expect.poll(() => figure.locator('#s circle').first().getAttribute('cx')).not.toBe(before);
});

test('设置齿轮：点图标本身、筛选菜单还开着、以及菜单收起之后，都会进入设置', async ({ page }) => {
  await pair(page);
  const gear = page.getByTestId('settings-link');
  // routerLink 会渲染成 <a>。iOS 上点按可以只剩按下态、click 不到这个锚点。必须是 button（Liquid Glass 为原生 <button>，降级时为 Ionic .button-native）。
  await expect.poll(() => gear.evaluate(element => (element.tagName === 'BUTTON' ? 'BUTTON' : element.shadowRoot?.querySelector('.button-native')?.tagName))).toBe('BUTTON');
  const icon = gear.locator('ion-icon');
  const box = await icon.boundingBox();
  expect(box).toBeTruthy();
  // 菜单盖住齿轮（全屏遮罩在深色底上几乎看不见）。点图标中心仍应进入设置。
  await openMenu(page);
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await expect.poll(() => url(page)).toBe('/s/me');
  await page.goBack();
  await expect(gear).toBeVisible();
  await openMenu(page);
  // 点遮罩本身收起菜单。点页面坐标在 Chromium 上会打到 popover 宿主而不是 backdrop，菜单不收。
  await page.locator('ion-popover.filter-popover ion-backdrop').click();
  await expect(page.locator('ion-popover.filter-popover')).toBeHidden();
  // click 被丢掉时（只剩 pointerdown/pointerup）也要能打开。
  const again = await gear.locator('ion-icon').boundingBox();
  expect(again).toBeTruthy();
  await page.evaluate(({ x, y }) => {
    const target = document.elementFromPoint(x, y);
    if (!target) throw new Error('齿轮上没有元素');
    const event = (type: string) => new PointerEvent(type, { bubbles: true, composed: true, cancelable: true, pointerId: 1, pointerType: 'touch', button: 0, clientX: x, clientY: y });
    target.dispatchEvent(event('pointerdown'));
    target.dispatchEvent(event('pointerup'));
  }, { x: again!.x + again!.width / 2, y: again!.y + again!.height / 2 });
  await expect.poll(() => url(page)).toBe('/s/me');
});

test('设置页显示学段和添加到主屏幕，刷新后仍是单页应用', async ({ page }) => {
  await pair(page);
  await page.getByTestId('settings-link').click();
  await expect.poll(() => url(page)).toBe('/s/me');
  await expect(page.getByTestId('student-grade')).toBeVisible();
  await expect(page.getByText('练习', { exact: true })).toHaveCount(0);
  await expect(page.getByTestId('settings-install')).toHaveAttribute('href', '/s/install');
  // #251：设置页分组标题与下方 Inset 卡片内部文字严格左对齐（<= 2px）。
  const settingsAlignDelta = await page.evaluate(() => {
    const active = [...document.querySelectorAll('.ion-page:not(.ion-page-hidden)')].pop()!;
    const headers = [...active.querySelectorAll('ion-list-header.group-label')] as HTMLElement[];
    const appHeader = headers.find(h => h.textContent?.trim() === '应用') ?? headers[0];
    const installLabel = active.querySelector('[data-testid="settings-install"] ion-label') as HTMLElement | null;
    if (!appHeader || !installLabel) return -1;
    return Math.abs(Math.round(appHeader.getBoundingClientRect().left - installLabel.getBoundingClientRect().left));
  });
  expect(settingsAlignDelta).toBeGreaterThanOrEqual(0);
  expect(settingsAlignDelta).toBeLessThanOrEqual(2);
  await page.reload();
  await expect(page.getByTestId('student-grade')).toBeVisible();
  await page.goto(`${WEB}/s/new`);
  await expect(page.getByTestId('intake-done')).toBeVisible();
});

test('导航栏：未滚动时与底色融为一体，滚过大标题后显示毛玻璃紧凑标题', async ({ page }) => {
  await pair(page);
  await page.getByTestId('item-card').first().click();
  await expect(page.getByTestId('question-text')).toBeVisible();
  await expect(page.locator('.item-title')).toHaveCount(1);
  const chapter = (await page.locator('.item-title').textContent())?.trim() ?? '';
  const readNav = () => page.evaluate(() => {
    const activePage = [...document.querySelectorAll('.ion-page:not(.ion-page-hidden)')].pop()!;
    const header = activePage.querySelector('ion-header.ios-nav-header') as HTMLElement;
    const toolbar = header.querySelector('ion-toolbar') as HTMLElement;
    const toolbarBg = toolbar.shadowRoot?.querySelector('.toolbar-background') as HTMLElement | null;
    const title = header.querySelector('ion-title') as HTMLElement;
    return {
      isScrolled: header.classList.contains('is-scrolled'),
      titleOpacity: getComputedStyle(title).opacity,
      titleText: title.textContent?.trim() ?? '',
      toolbarBg: toolbarBg ? getComputedStyle(toolbarBg).backgroundColor : '',
      blur: getComputedStyle(toolbar).backdropFilter || getComputedStyle(toolbar).getPropertyValue('-webkit-backdrop-filter'),
    };
  });
  await expect.poll(() => readNav()).toMatchObject({ isScrolled: false, titleOpacity: '0', toolbarBg: 'rgba(0, 0, 0, 0)' });
  await page.evaluate(async () => {
    const content = document.querySelector('ion-content.item') as (HTMLElement & { getScrollElement: () => Promise<HTMLElement> });
    const scroller = await content.getScrollElement();
    scroller.scrollTop = 260;
  });
  await expect.poll(() => readNav()).toMatchObject({
    isScrolled: true,
    titleOpacity: '1',
    titleText: chapter,
    toolbarBg: 'rgba(242, 242, 247, 0.78)',
  });
  expect((await readNav()).blur).toContain('blur(20px)');
  // 深色与增强对比度回退验证。
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(() => readNav()).toMatchObject({ toolbarBg: 'rgba(28, 28, 30, 0.78)' });
  await page.emulateMedia({ contrast: 'more' });
  await expect.poll(() => readNav()).toMatchObject({ toolbarBg: 'rgb(0, 0, 0)', blur: 'none' });
  await page.emulateMedia({ colorScheme: 'light', contrast: 'no-preference' });
});

test('深色模式：卡片、分组列表、菜单和弹层里的列表都比底色亮一档，不是黑底黑卡', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await pair(page);
  // Ionic 的 item / content / popover 底色画在 shadow DOM 里。
  const colors = (selectors: Record<string, string>) => page.evaluate(entries => Object.fromEntries(Object.entries(entries).map(([key, selector]) => {
    const [host, part] = selector.split(' >> ');
    const element = [...document.querySelectorAll(host!)].pop();
    const target = part ? element?.shadowRoot?.querySelector(part) : element;
    return [key, target ? getComputedStyle(target).backgroundColor : 'missing'];
  })), selectors);
  const current = 'ion-router-outlet .ion-page:not(.ion-page-hidden)';
  await openMenu(page);
  expect(await colors({ menu: 'ion-popover.filter-popover ion-item >> .item-native', content: `${current} ion-content >> #background-content` })).toEqual({ menu: 'rgb(44, 44, 46)', content: 'rgb(0, 0, 0)' });
  await page.locator('ion-popover.filter-popover').getByText('网格', { exact: true }).click();
  await expect(page.locator('.notebook-grid [data-testid="item-card"]').first()).toBeVisible();
  expect(await colors({ card: '.notebook-card' })).toEqual({ card: 'rgb(28, 28, 30)' });
  const cardRadius = await page.locator('.notebook-card').first().evaluate(el => getComputedStyle(el).borderRadius);
  expect(cardRadius).toBe('24px');
  const glassActive = await page.evaluate(() => Boolean(document.querySelector('.capsule.is-glass [data-glass-host]')));
  if (glassActive) {
    const hostCheck = await page.evaluate(() => ({
      capsuleHost: Boolean(document.querySelector('.capsule.is-glass [data-glass-host]')),
      searchHost: Boolean(document.querySelector('[data-testid="corner-search"][data-glass-host]')),
      canvasCount: document.querySelectorAll('[data-glass-host] canvas').length,
      addShadow: getComputedStyle(document.querySelector('.capture-add-fab')!).boxShadow,
    }));
    expect(hostCheck.capsuleHost).toBe(true);
    expect(hostCheck.searchHost).toBe(true);
    expect(hostCheck.addShadow).not.toBe('none');
  } else {
    expect(await colors({ capsule: '.capsule', search: 'ion-fab-button.corner-search >> .button-native' })).toEqual({
      capsule: 'rgba(44, 44, 46, 0.78)',
      search: 'rgba(44, 44, 46, 0.78)',
    });
    const glassCheck = await page.evaluate(() => {
      const cap = document.querySelector('.capsule');
      const search = document.querySelector('ion-fab-button.corner-search')?.shadowRoot?.querySelector('.button-native');
      const add = document.querySelector('.capture-add-fab');
      return {
        capBlur: cap ? (getComputedStyle(cap).backdropFilter || getComputedStyle(cap).getPropertyValue('-webkit-backdrop-filter')) : '',
        searchBlur: search ? (getComputedStyle(search).backdropFilter || getComputedStyle(search).getPropertyValue('-webkit-backdrop-filter')) : '',
        addShadow: add ? getComputedStyle(add).boxShadow : 'none',
      };
    });
    expect(glassCheck.capBlur).toContain('blur(20px)');
    expect(glassCheck.searchBlur).toContain('blur(20px)');
    expect(glassCheck.addShadow).not.toBe('none');
  }
  // 增强对比度时回退为实心表面、关闭 Liquid Glass/毛玻璃，同时保持卡片与菜单层级不退化。
  await page.emulateMedia({ contrast: 'more' });
  await expect.poll(() => colors({ card: '.notebook-card', capsule: '.capsule', search: 'ion-fab-button.corner-search >> .button-native' })).toEqual({
    card: 'rgb(28, 28, 30)',
    capsule: 'rgb(44, 44, 46)',
    search: 'rgb(44, 44, 46)',
  });
  await page.emulateMedia({ contrast: 'no-preference' });
  await page.getByTestId('item-card').first().click();
  await expect(page.getByTestId('question-text')).toBeVisible();
  expect(await colors({ stem: '.item-stem', row: `${current} ion-list.item-rows ion-item >> .item-native` })).toEqual({ stem: 'rgb(28, 28, 30)', row: 'rgb(28, 28, 30)' });
  await page.getByTestId('item-chapter').click();
  await expect(page.getByTestId('chapter-picker')).toBeVisible();
  expect(await colors({ modal: 'ion-modal.show-modal ion-content >> #background-content', row: 'ion-modal.show-modal ion-item >> .item-native' })).toEqual({ modal: 'rgb(28, 28, 30)', row: 'rgb(44, 44, 46)' });
  // #246：深色模式下采用 Apple Dark 动态系统色（#0a84ff / #ff453a / #ff9f0a），并尊重 prefers-reduced-motion。
  const darkTokens = await page.evaluate(() => {
    const probe = (prop?: string, cls?: string) => {
      const el = document.createElement('span');
      if (cls) el.className = cls;
      if (prop) el.style.color = `var(${prop})`;
      document.body.appendChild(el);
      const color = getComputedStyle(el).color;
      el.remove();
      return color;
    };
    return {
      primary: probe('--ion-color-primary'),
      danger: probe('--ion-color-danger'),
      toneRed: probe(undefined, 'tone-red'),
      toneOrange: probe(undefined, 'tone-orange'),
      overflowOrange: probe(undefined, 'capture-overflow'),
      line: probe('--sel-line'),
    };
  });
  expect(darkTokens).toEqual({
    primary: 'rgb(10, 132, 255)',
    danger: 'rgb(255, 69, 58)',
    toneRed: 'rgb(255, 69, 58)',
    toneOrange: 'rgb(255, 159, 10)',
    overflowOrange: 'rgb(255, 159, 10)',
    line: 'rgba(84, 84, 88, 0.65)',
  });
  await page.goto(`${WEB}/s/`);
  const card = page.locator('.pick-button:visible').first();
  await expect.poll(() => card.evaluate(el => getComputedStyle(el).transitionDuration)).toContain('0.16s');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(() => card.evaluate(el => getComputedStyle(el).transitionDuration)).toBe('0s');
});

test('参考答案与你写的：公式排版、原文逐字保留（#329）', async ({ page }) => {
  await pair(page);
  // 单跑（-g）时错题本是空的：自传一张偏红合成照片造题；整串跑时已有题，不额外加题（后面 spec 的数量断言不受影响）。
  await expect(page.getByTestId('item-card').first().or(page.getByText('拍下试卷，选出想收进错题本的题。'))).toBeVisible();
  let card = page.getByTestId('item-card').filter({ hasText: '对称轴' });
  if (await card.count() === 0) {
    const camera = page.locator('#home-capture-input:visible, #camera-input:visible').last();
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), camera.click()]);
    await chooser.setFiles([await synthetic('#efb7b2')]);
    await expect.poll(() => url(page)).toBe('/s/new');
    await expect(page.locator('section.intake-photo[data-state="done"]').getByTestId('intake-question')).toHaveCount(3, { timeout: 40_000 });
    await page.getByTestId('intake-done').click();
    await expect.poll(() => url(page)).toMatch(/^\/s\/?$/);
    card = page.getByTestId('item-card').filter({ hasText: '对称轴' });
  }
  await card.first().click();
  await expect(page.getByTestId('item-answer')).toContainText('AI 解答，仅供参考', { timeout: 20_000 });
  // 你写的（Unicode 公式）在记录弹层走排版路径，不再 <pre> 直显；原文可查看。
  await page.getByTestId('item-work').click();
  const trace = page.getByTestId('trace-sheet');
  await expect(trace.locator('.answer-content math')).not.toHaveCount(0);
  await trace.locator('.answer-original summary').click();
  // 串跑时首道二次函数题的 n 不固定，断言与 n 无关的原文特征。
  await expect(trace.locator('.answer-original pre')).toContainText('x = √');
  await page.locator('ion-modal[data-testid="trace-sheet"] ion-backdrop').click({ position: { x: 20, y: 20 } });
  await expect(trace).toHaveClass(/overlay-hidden/);
  // 解答弹层的参考答案：$…$ / $$…$$ 排成 MathML，排版内容里不得出现 $。
  await page.getByTestId('item-answer').click();
  const sheet = page.getByTestId('solution-sheet').filter({ visible: true });
  const ref = sheet.locator('section.sheet-card').filter({ hasText: '照片里的参考答案' });
  await expect(ref.locator('.answer-content math')).not.toHaveCount(0);
  await expect(ref.locator('.answer-content')).not.toContainText('$');
  await ref.locator('.answer-original summary').click();
  await expect(ref.locator('.answer-original pre')).toContainText('$x = ');
  await expect(ref.locator('.answer-original pre')).toContainText('$$x = \\frac{');
  await page.getByTestId('solution-close').click();
});

// ---------- 安卓：「添加到桌面」的壳没有文件选择器 ----------
const ANDROID_SHELL = 'Mozilla/5.0 (Linux; U; Android 14; zh-cn; 23013RK75C Build/UKQ1.230804.001) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/118.0.0.0 Mobile Safari/537.36 XiaoMi/MiuiBrowser/18.4.30';
test.describe('安卓桌面图标壳', () => {
  test.use({ userAgent: ANDROID_SHELL });
  test('点相册两秒内页面没被盖住也没选到文件，就提示换手机浏览器打开；manifest 给安卓的是 browser', async ({ page }) => {
    await pair(page);
    // Playwright 拦下文件选择器、页面不会被盖住——正好就是小米「添加到桌面」壳的样子。
    await page.locator('#home-capture-input:visible, #camera-input:visible').last().click();
    const hint = page.locator('ion-toast.chooser-blocked');
    await expect(hint).toBeVisible({ timeout: 5000 });
    await expect(hint).toContainText('打不开相册');
    await expect(hint).toContainText('127.0.0.1:3196/s/');
    await hint.getByRole('button', { name: '知道了' }).click();
    await expect(hint).toBeHidden();
    const manifest = await (await page.request.get(`${WEB}/s/manifest.webmanifest`)).json() as { display: string };
    expect(manifest.display).toBe('browser');
  });
});
