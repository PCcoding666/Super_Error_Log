/**
 * #306 D2 — 详情页次要提示（答案说明、讲解状态、讲解就绪后的风险提示）在浅色和深色下
 * 对卡片合成背景的对比度都要 ≥ 4.5:1，失败 / 额度耗尽等状态必须有明确文字，不只靠颜色区分。
 * 用合成响应逐态覆盖：答案 等待 / 就绪 / 不可用 / 失败，讲解 等待 / 不可用 / 剩余次数 /
 * 排队或生成中 / 就绪含警示 / 失败 / 额度耗尽。
 * 颜色取样沿用 uiDetails.spec.ts 的算法：从实际承载文字的最深节点读计算样式的前景色，
 * 背景取它身后第一层不透明底色（ion-item 的底色画在 shadow DOM 的 .item-native 上，
 * ion-content 画在 #background-content 上，都要算进合成）。不写死色值、不截假图。
 * 每条用例起一份独立的合成网关（临时端口），不依赖固定端口服务器。
 */
import sharp from 'sharp';
import { expect, test as base, type Locator, type Page } from '@playwright/test';
import type { ItemDetailResponse, ItemExplainer, ItemInsight } from '../../src/web/apiTypes.js';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';

const test = base.extend<{ gateway: MaterialGateway }>({
  gateway: async ({}, use) => {
    const gateway = await materialGateway();
    try { await use(gateway); } finally { await gateway.close(); }
  },
});
test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

const STAGE_HEADING = '你现在读初中还是高中？';

let shade = 0;
async function jpeg(): Promise<{ name: string; mimeType: string; buffer: Buffer }> {
  shade += 1;
  return { name: `synthetic-${shade}.jpg`, mimeType: 'image/jpeg', buffer: await sharp({ create: { width: 240, height: 320, channels: 3, background: { r: (shade * 53) % 256, g: (shade * 97) % 256, b: 120 } } }).jpeg().toBuffer() };
}

/** 登录、选学段、传一张合成照片并整页收录，回到错题本时有一道题。 */
async function fileOneItem(page: Page, gateway: MaterialGateway): Promise<void> {
  await page.goto(gateway.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await expect(page.getByRole('heading', { name: STAGE_HEADING })).toBeVisible();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
  await page.locator('#home-capture-input').setInputFiles(await jpeg());
  await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');
  const photo = page.locator('section.intake-photo');
  await expect(photo.getByTestId('pick-candidate')).toHaveCount(1, { timeout: 30_000 });
  await photo.getByTestId('pick-page').click();
  await photo.getByTestId('pick-submit').click();
  await expect(page.locator('section.intake-photo[data-state="done"]')).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId('intake-done').click();
  await expect(page.getByTestId('item-card')).toHaveCount(1);
}

/** 'rgb(r, g, b)' → WCAG 相对亮度。读不懂的写法和半透明的颜色算不准，直接判失败。 */
function luminance(css: string): number {
  const match = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(css);
  if (!match) throw new Error(`读不懂的颜色：${css}`);
  if (match[4] !== undefined && Number(match[4]) !== 1) throw new Error(`半透明的颜色算不出对比度：${css}`);
  const [r, g, b] = [match[1], match[2], match[3]].map(part => {
    const value = Number(part) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(first: string, second: string): number {
  const [lighter, darker] = [luminance(first), luminance(second)].sort((x, y) => y - x);
  return (lighter! + 0.05) / (darker! + 0.05);
}

/**
 * 容器里实际承载这段文字的最深元素（段落本身，或段内 span）的计算前景色，
 * 和它身后第一层不透明的合成底色。找不到这段文字就失败。
 */
async function textColors(container: Locator, text: string): Promise<{ color: string; background: string; node: string }> {
  return container.evaluate((element, expected) => {
    // 从实际绘制的文本节点出发。React 会把数字和相邻文案拆成多个节点。
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let target: HTMLElement | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (parent?.textContent?.trim() === expected && parent.getClientRects().length) {
        target = parent;
        break;
      }
    }
    if (!target) throw new Error('没有可见的提示文字：' + expected);
    const color = getComputedStyle(target).color;
    let background = '';
    for (let node: Element | null = target; node && !background; node = node.parentElement) {
      const layers: Element[] = [];
      const inner = node.shadowRoot?.querySelector('#background-content') ?? node.shadowRoot?.querySelector('.item-native');
      if (inner) layers.push(inner);
      layers.push(node);
      for (const layer of layers) {
        const value = getComputedStyle(layer).backgroundColor;
        if (!background && value !== 'rgba(0, 0, 0, 0)' && value !== 'transparent') background = value;
      }
    }
    return { color, background, node: target.tagName.toLowerCase() };
  }, text);
}

/** 这段文字在浅色和深色下对卡片合成背景的对比度都要到 4.5:1。颜色从计算样式里读，不写死色值。 */
async function expectReadable(page: Page, container: Locator, text: string, where: string): Promise<void> {
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    // 不用固定延迟掩盖文字与背景不同步时的低对比度。
    const { color, background, node } = await textColors(container, text);
    const ratio = contrast(color, background);
    expect(ratio, `${where}「${text}」（${colorScheme}，${node}）：${color} 在 ${background} 上只有 ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

/** 合成响应：详情里的 insight、insight GET/POST、explainer GET/POST 都按当前状态回。
 * explainer 回 503 模拟「状态还没问到」，页面停在等待提示。 */
type Routed = { insight: ItemInsight; explainer: ItemExplainer | 'offline' };
async function routeStates(page: Page, id: string, current: () => Routed): Promise<void> {
  const detailPath = `/s/api/items/${id}`;
  await page.route(url => [detailPath, `${detailPath}/insight`, `${detailPath}/explainer`].includes(url.pathname), async route => {
    const path = new URL(route.request().url()).pathname;
    const { insight, explainer } = current();
    if (path === detailPath) {
      const response = await route.fetch();
      const detail = await response.json() as ItemDetailResponse;
      detail.insight = insight;
      await route.fulfill({ response, json: detail });
    } else if (path === `${detailPath}/insight`) {
      await route.fulfill({ json: insight });
    } else if (explainer === 'offline') {
      await route.fulfill({ status: 503, json: { error: { code: 'synthetic_offline', message: '合成离线' } } });
    } else {
      await route.fulfill({ json: explainer });
    }
  });
}

const READY_INSIGHT: ItemInsight = { state: 'ready', answer: 'x = 4', solution: '移项得 x = 4。', warnings: [], figures: [], figureUrl: null };
const EXPLAINER_NONE: ItemExplainer = { state: 'none', remainingToday: 5 };
const WARNING_TEXT = '识别出的题目文字可能有错，讲解以照片为准。';

test('答案说明各状态：文字明确，明暗两种模式对卡片背景对比度都 ≥ 4.5:1', async ({ page, gateway }) => {
  await fileOneItem(page, gateway);
  await page.getByTestId('item-card').first().click();
  await expect(page.getByTestId('item-answer')).toBeVisible({ timeout: 15_000 });
  const id = new URL(page.url()).pathname.split('/').pop()!;
  let routed: Routed = { insight: { state: 'queued' }, explainer: EXPLAINER_NONE };
  await routeStates(page, id, () => routed);
  const answerNote = page.getByTestId('item-answer').locator('p');
  const show = async (insight: ItemInsight, expected: string): Promise<void> => {
    routed = { insight, explainer: EXPLAINER_NONE };
    await page.goto(`${gateway.base}/s/q/${id}`);
    await expect(answerNote).toHaveText(expected, { timeout: 15_000 });
    await expectReadable(page, page.getByTestId('item-answer').locator('ion-label'), expected, '答案说明');
  };

  // 等待（没轮到 / 排队 / 生成中）都只是淡淡一句「稍后就好」，但也要读得清。
  await show({ state: 'none' }, '稍后就好');
  await show({ state: 'queued' }, '稍后就好');
  await show({ state: 'generating' }, '稍后就好');
  await show(READY_INSIGHT, 'AI 解答，仅供参考');
  await show({ state: 'unavailable', message: '题目文字不完整，没法生成解答。' }, '题目文字不完整，没法生成解答。');
  // 失败：文字说清原因；可重试的才有「重试」，状态含义不只靠颜色。
  await show({ state: 'failed', message: '模型这次没解出来，可以重试。', retryable: true }, '模型这次没解出来，可以重试。');
  await expect(page.getByTestId('insight-retry')).toBeVisible();
  await show({ state: 'failed', message: '这一小时问得太多，过一会儿再试。', retryable: false }, '这一小时问得太多，过一会儿再试。');
  await expect(page.getByTestId('insight-retry')).toHaveCount(0);
});

test('解答按小问配图（#331）：两小问各一张卡片，有图的跑 iframe，无需图的只给一句理由', async ({ page, gateway }) => {
  await fileOneItem(page, gateway);
  await page.getByTestId('item-card').first().click();
  await expect(page.getByTestId('item-answer')).toBeVisible({ timeout: 15_000 });
  const id = new URL(page.url()).pathname.split('/').pop()!;
  // 先等真实解答就绪：注入的第一张图指向服务器真实的 figure/0（mock 的 html 交互图）。
  await expect.poll(async () => {
    const res = await page.request.get(`${gateway.base}/s/api/items/${id}/insight`, { headers: { accept: 'application/json' } });
    return res.ok() ? ((await res.json()) as ItemInsight).state : 'pending';
  }, { timeout: 30_000 }).toBe('ready');
  const twoParts: ItemInsight = {
    state: 'ready', answer: 'x = 4', solution: '移项得 x = 4。', warnings: [],
    figures: [
      { part: '(1)', kind: 'html', caption: '沿图中的虚线作高。', url: `/s/api/items/${id}/figure/0?v=synthetic` },
      { part: '(2)', caption: '纯代数小问，看图无益。', url: null },
    ],
    figureUrl: `/s/api/items/${id}/figure/0?v=synthetic`,
  };
  await routeStates(page, id, () => ({ insight: twoParts, explainer: EXPLAINER_NONE }));
  await page.goto(`${gateway.base}/s/q/${id}`);
  await page.getByTestId('item-answer').click();
  const sheet = page.getByTestId('solution-sheet');
  await expect(sheet).toContainText('AI 解答，仅供参考');
  // 每一小问各一张「看图理解」卡片，标题带小问标识。
  await expect(page.getByTestId('solution-figure-card')).toHaveCount(2);
  await expect(page.getByTestId('solution-figure-card').nth(0)).toContainText('看图理解 · (1)');
  await expect(page.getByTestId('solution-figure-card').nth(1)).toContainText('看图理解 · (2)');
  await expect(page.getByTestId('solution-figure-card').first()).toContainText('沿图中的虚线作高。');
  // 有图的小问：只有一个 iframe（另一问声明无需图），沙箱页里的脚本真的跑起来了。
  await expect(page.locator('iframe[data-testid="solution-figure"]')).toHaveCount(1);
  await expect(page.frameLocator('[data-testid="solution-figure"]').locator('#t')).toContainText('mock 交互图已运行');
  // 无需图的小问：不占 iframe，只显示一句理由。
  await expect(page.getByTestId('solution-figure-none')).toHaveText('纯代数小问，看图无益。');
});

test('讲解状态各状态：文字明确，明暗两种模式对卡片背景对比度都 ≥ 4.5:1', async ({ page, gateway }) => {
  await fileOneItem(page, gateway);
  await page.getByTestId('item-card').first().click();
  await expect(page.getByTestId('item-explainer')).toBeVisible({ timeout: 15_000 });
  const id = new URL(page.url()).pathname.split('/').pop()!;
  let routed: Routed = { insight: READY_INSIGHT, explainer: EXPLAINER_NONE };
  await routeStates(page, id, () => routed);
  const status = page.getByTestId('explainer-status');
  const label = page.getByTestId('item-explainer').locator('ion-label');
  const show = async (explainer: ItemExplainer | 'offline', expected: string): Promise<void> => {
    routed = { insight: READY_INSIGHT, explainer };
    await page.goto(`${gateway.base}/s/q/${id}`);
    await expect(status).toHaveText(expected, { timeout: 15_000 });
    await expectReadable(page, label, expected, '讲解状态');
  };

  // 状态还没问到（接口失败）：停在等待提示。
  await show('offline', '稍后就好');
  await show({ state: 'unavailable', message: '当前 AI 模式不支持讲解视频。' }, '当前 AI 模式不支持讲解视频。');
  await expect(page.getByTestId('explainer-generate')).toHaveCount(0);
  // 剩余次数：数字写进文字，不靠颜色传达。
  await show({ state: 'none', remainingToday: 3 }, '今天还能生成 3 条');
  await expect(page.getByTestId('explainer-generate')).toBeVisible();
  await show({ state: 'queued', stage: 'script', remainingToday: 5 }, '正在写讲解稿…');
  await show({ state: 'generating', stage: 'voice', remainingToday: 5 }, '正在配音…');
  // 就绪：状态说明和风险提示都要读得清，警示保留原有橙色语义。
  await show({ state: 'ready', script: { version: 1, title: 't', answer: 'x', lines: [], scenes: [] }, audio: [], remainingToday: 4, warnings: [WARNING_TEXT] }, 'AI 讲解，仅供参考');
  await expect(page.getByTestId('explainer-play')).toBeVisible();
  await expect(label).toContainText(WARNING_TEXT);
  await expectReadable(page, label, WARNING_TEXT, '讲解风险提示');
  // 失败：原因写成文字；可重试的才有「重试」。
  await show({ state: 'failed', message: 'AI 写的脚本没通过校验，没有生成。', retryable: true, remainingToday: 5 }, 'AI 写的脚本没通过校验，没有生成。');
  await expect(page.getByTestId('explainer-retry')).toBeVisible();
  await show({ state: 'failed', message: '这道题这一小时试得太多了，过一会儿再试。', retryable: false, remainingToday: 5 }, '这道题这一小时试得太多了，过一会儿再试。');
  await expect(page.getByTestId('explainer-retry')).toHaveCount(0);
  // 额度耗尽：明确文字说明天再来，没有生成入口。
  await show({ state: 'limit', remainingToday: 0, message: '今天的 5 条讲解视频用完了，明天再来。' }, '今天的 5 条讲解视频用完了，明天再来。');
  await expect(page.getByTestId('explainer-generate')).toHaveCount(0);
});
