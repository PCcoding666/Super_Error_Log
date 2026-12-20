/**
 * #275 — 手机宽度下长公式不能被裁掉：答案、步骤与拍照答案窄栏中的单行 $$…$$ / 行内 $…$ 各自只有一个横向滚动容器，
 * 滚到末尾后末尾 MathML token 落进视口；含分数与上标的块级公式、表格窄单元格里的长行内 $…$ 没有嵌套滚动条；
 * 卡片/弹层/页面不横向溢出；短公式仍与相邻文字同一行。真实 Ionic 解答弹层 + Markdown 组件，合成网关临时端口。
 */
import { expect, test as base, type Locator, type Page } from '@playwright/test';
import type { ItemDetailResponse, ItemInsight } from '../../src/web/apiTypes.js';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';

const test = base.extend<{ gateway: MaterialGateway }>({
  gateway: async ({}, use) => {
    const gateway = await materialGateway();
    try {
      await use(gateway);
    } finally {
      await gateway.close();
    }
  },
});
test.use({
  isMobile: true,
  hasTouch: true,
  viewport: { width: 390, height: 844 },
  serviceWorkers: 'block',
});

const longTex = (baseValue: number, token: string, terms = 12): string =>
  `${Array.from({ length: terms }, (_, i) => `${baseValue + i}\\frac{x_{${i + 1}}^{2}}{${i + 2}}`).join('+')}+\\frac{\\text{${token}}^{2}}{2}`;
const T = { ansBlock: 'ANSBLOCK275', ansInline: 'ANSINLINE275', stepInline: 'STEPINLINE275', stepBlock: 'STEPBLOCK275', scanInline: 'SCANINLINE275', scanBlock: 'SCANBLOCK275', table: 'TABLEMATH275' };
const PAPER = '化简代数式并求值。';
const ANSWER = `$$${longTex(110, T.ansBlock)}$$\n\n**判断**：因为 $${longTex(140, T.ansInline)}$，所以原式成立。`;
const SOLUTION = [
  `1. **化简**：先合并同类项，得 $${longTex(210, T.stepInline)}$；`,
  '2. **代入**：取 $q=7$ 即可。',
  '', '$$', longTex(310, T.stepBlock, 14), '$$', '',
  `| 步骤 | 说明 | 公式 |\n| --- | --- | --- |\n| 移项 | 合并同类项 | $${longTex(510, T.table)}$ |`,
].join('\n');
const SCANNED = `转写：$${longTex(410, T.scanInline)}$。\n\n$$${longTex(440, T.scanBlock)}$$`;
const INSIGHT: ItemInsight = { state: 'ready', answer: ANSWER, solution: SOLUTION, warnings: [], figures: [], figureUrl: null };
const DETAIL: ItemDetailResponse = {
  item: { id: 'syn-275', shortId: null, subject: '数学', grade: '初中', chapter: '代数式', knowledgeTags: [], excerpt: PAPER, thumb: '', intakeDay: '2026-01-01' },
  questionText: PAPER, badge: 'ok', textOnly: true, revision: null, images: [], work: [], marking: [], sourceAnswers: [],
  answerPhotos: [{ id: 'syn', status: 'done', text: SCANNED, imageUrl: '/s/synthetic-thumb' }],
  editable: false, insight: INSIGHT, remark: { text: '', updatedAt: null }, intakeJudgment: null, intakeJudgmentHistory: [], canDiscard: true,
  category: { grade: '初中', subject: '数学', chapter: '代数式', stages: ['初中'], subjects: ['数学'], chapterOptions: [{ grade: '初中', subject: '数学', chapters: ['代数式'] }] },
  materialUrl: null, trace: null,
};
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"><rect width="72" height="72" fill="#d9d9d9"/></svg>';

/** 登录、进入空错题本后只用合成详情/讲解/图片路由，直接打开真实题目页与解答弹层。 */
async function openSheet(page: Page, gateway: MaterialGateway, guide?: Extract<ItemInsight, { state: 'ready' }>['nextSteps']): Promise<Locator> {
  await page.goto(gateway.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
  const itemPath = '/s/api/items/syn-275';
  const explainerPath = `${itemPath}/explainer`;
  const thumbnailPath = '/s/synthetic-thumb';
  const detail = guide ? { ...DETAIL, insight: { ...INSIGHT, nextSteps: guide } } : DETAIL;
  await page.route(url => url.pathname === itemPath, route => route.fulfill({ json: detail }));
  await page.route(url => url.pathname === explainerPath, route => route.fulfill({ json: { state: 'unavailable', message: '合成' } }));
  await page.route(url => url.pathname === thumbnailPath, route => route.fulfill({ contentType: 'image/svg+xml', body: SVG }));
  await page.goto(gateway.base + '/s/q/syn-275');
  await page.getByTestId(guide ? 'item-guide' : 'item-answer').click();
  const sheet = page.getByTestId('solution-sheet').filter({ visible: true });
  await expect(sheet).toHaveClass(/show-modal/);
  const card = guide ? sheet.locator('.solution-guide') : sheet.getByTestId('solution-answer');
  await expect(card.locator('span.md-math').first()).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => {
    const box = await sheet.locator('.sheet-card').first().boundingBox(); return !!box && box.y >= -1 && box.y + box.height <= page.viewportSize()!.height + 1;
  }).toBe(true);
  return sheet;
}

/** 末尾 token 只能有一个横向滚动所有者；滚到末尾后 token 落在容器与视口内，含分式与上标的公式竖直方向在容器内，滚回起点为 0，卡片/正文不溢出。 */
async function expectScrollsToEnd(end: Locator, label: string, kind: 'math' | 'table' = 'math'): Promise<void> {
  await expect(end, `${label}：末尾标记唯一`).toHaveCount(1);
  await end.evaluate(node => node.scrollIntoView({ block: 'center', inline: 'nearest' }));
  const info = await end.evaluate((node, kind) => {
    const card = node.closest('.sheet-card') as HTMLElement | null;
    if (!card) throw new Error('missing .sheet-card');
    window.scrollTo(0, window.scrollY);
    for (let el: HTMLElement | null = card; el; el = el.parentElement) el.scrollLeft = 0;
    for (const el of card.closest('ion-content')?.shadowRoot?.querySelectorAll('*') ?? []) (el as HTMLElement).scrollLeft = 0;
    const owners: HTMLElement[] = [];
    for (let el: Element | null = node; el && el !== card; el = el.parentElement) {
      if (/(auto|scroll|overlay)/.test(getComputedStyle(el).overflowX) && el.scrollWidth > el.clientWidth + 1) owners.push(el as HTMLElement);
    }
    const box = (r: DOMRect) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    const owner = owners.length === 1 ? owners[0]! : null;
    const maxScroll = owner ? owner.scrollWidth - owner.clientWidth : 0;
    if (owner) owner.scrollLeft = owner.scrollWidth;
    const scrollLeftAtEnd = owner?.scrollLeft ?? 0;
    const ownerRect = owner ? box(owner.getBoundingClientRect()) : null;
    const nodeRect = box(node.getBoundingClientRect());
    const mathNode = node.closest('math');
    let vertical: { top: number; bottom: number } | null = null;
    if (mathNode) {
      const rects = [mathNode, ...mathNode.querySelectorAll('mi,mn,mo,mtext')].map(el => el.getBoundingClientRect());
      vertical = { top: Math.min(...rects.map(r => r.top)), bottom: Math.max(...rects.map(r => r.bottom)) };
    }
    if (owner) owner.scrollLeft = 0;
    const scrollLeftAfterReset = owner?.scrollLeft ?? 0;
    const math = kind === 'math' ? node.closest('span.md-math') : null;
    const md = card.querySelector('.md') as HTMLElement | null;
    return { owners: owners.map(el => `${el.tagName.toLowerCase()}.${String(el.className).replace(/\s+/g, '.')}`),
      mathClass: math?.className ?? null, hasMath: !!mathNode, maxScroll, scrollLeftAtEnd, scrollLeftAfterReset,
      ownerRect, nodeRect, vertical, vw: innerWidth, vh: innerHeight,
      cardOverflow: card.scrollWidth - card.clientWidth, mdOverflow: md ? md.scrollWidth - md.clientWidth : 0 };
  }, kind);
  expect(info.owners, `${label}：只有一个横向滚动所有者`).toHaveLength(1);
  if (kind === 'math') {
    expect(info.mathClass, `${label}：由 span.md-math 承载`).toContain('md-math');
    expect(info.hasMath, `${label}：渲染为 MathML`).toBe(true);
  } else {
    expect(info.owners[0], `${label}：表格滚动属于 .stem-table-wrap`).toContain('stem-table-wrap');
  }
  expect(info.maxScroll, `${label}：公式比滚动容器宽`).toBeGreaterThan(0);
  expect(info.scrollLeftAtEnd, `${label}：能滚到末尾`).toBeGreaterThan(0);
  expect(Math.abs(info.scrollLeftAtEnd - info.maxScroll), `${label}：滚到最右`).toBeLessThanOrEqual(2);
  expect(Math.abs(info.scrollLeftAfterReset), `${label}：滚回起点为 0`).toBeLessThanOrEqual(1);
  const owner = info.ownerRect!;
  const token = info.nodeRect;
  expect(token.left, `${label}：末尾 token 左界`).toBeGreaterThanOrEqual(Math.max(owner.left, 0) - 1);
  expect(token.right, `${label}：末尾 token 右界`).toBeLessThanOrEqual(Math.min(owner.right, info.vw) + 1);
  expect(token.top, `${label}：末尾 token 上界`).toBeGreaterThanOrEqual(-1);
  expect(token.bottom, `${label}：末尾 token 下界`).toBeLessThanOrEqual(info.vh + 1);
  expect(info.vertical, `${label}：存在渲染的 MathML`).not.toBeNull();
  const formula = info.vertical!;
  expect(formula.top, `${label}：含分式与上标的公式上界`).toBeGreaterThanOrEqual(owner.top - 1);
  expect(formula.bottom, `${label}：含分式与上标的公式下界`).toBeLessThanOrEqual(owner.bottom + 1);
  for (const [area, overflow] of [['卡片', info.cardOverflow], ['Markdown 正文', info.mdOverflow]] as const) {
    expect(overflow, `${label}：${area}不横向溢出`).toBeLessThanOrEqual(1);
  }
}

test('逐问引导中提问与折叠理由各自能滑到公式末尾，切换后完整答案仍可滑动', async ({ page, gateway }) => {
  const sheet = await openSheet(page, gateway, [{
    part: '第（1）问', start: '先观察各项的分母。',
    question: `怎样化简 $${longTex(610, 'QUESTION359')}$？`,
    why: `先把各项写成同分母的形式。\n\n$$${longTex(710, 'WHY359')}$$`,
  }]);
  await expect(sheet.getByTestId('solution-answer')).toHaveCount(0);
  await expectScrollsToEnd(sheet.locator('mtext', { hasText: 'QUESTION359' }), '引导提问');
  const why = sheet.locator('mtext', { hasText: 'WHY359' });
  await expect(why).toBeHidden();
  await sheet.getByText('为什么这样想？').click();
  await expectScrollsToEnd(why, '展开理由');
  await sheet.getByText('查看完整推导和答案').click();
  await expectScrollsToEnd(sheet.getByTestId('solution-answer').locator('mtext', { hasText: T.ansBlock }), '展开完整答案');
});

test('长公式在答案、步骤与拍照答案窄栏中各自滚动到末尾，短公式保持行内，卡片与页面不横向溢出', async ({ page, gateway }) => {
  const sheet = await openSheet(page, gateway);
  const answer = sheet.getByTestId('solution-answer'), steps = sheet.getByTestId('solution-steps'), photo = sheet.getByTestId('answer-photo');
  await expect(answer.locator('strong')).toHaveText('判断');
  await expect(answer).toContainText('，所以原式成立。');
  await expectScrollsToEnd(answer.locator('mtext', { hasText: T.ansBlock }), '答案单行 $$');
  await expectScrollsToEnd(answer.locator('mtext', { hasText: T.ansInline }), '答案行内 $');
  await expect(steps.locator('ol > li')).toHaveCount(2); await expect(steps.locator('ol > li strong')).toHaveText(['化简', '代入']);
  for (const [index, marks] of [[0, '：，；'], [1, '。']] as const) for (const mark of marks) await expect(steps.locator('ol > li').nth(index)).toContainText(mark);
  await expect(steps).not.toContainText('$');
  await expectScrollsToEnd(steps.locator('ol mtext', { hasText: T.stepInline }), '步骤列表行内 $');
  const block = steps.locator('.md-math-block'); await expect(block).toHaveCount(1);
  await expectScrollsToEnd(block.locator('mtext', { hasText: T.stepBlock }), '步骤块级 $$');
  const table = steps.locator('.stem-table-wrap'); await expect(table).toHaveCount(1);
  await expectScrollsToEnd(table.locator('mtext', { hasText: T.table }), '步骤表格行内 $', 'table');
  await expect(photo.locator('.answer-photo-body')).toBeVisible();
  await expectScrollsToEnd(photo.locator('mtext', { hasText: T.scanInline }), '拍照答案行内 $');
  await expectScrollsToEnd(photo.locator('mtext', { hasText: T.scanBlock }), '拍照答案单行 $$');
  const short = steps.locator('ol > li').nth(1).locator('span.md-math');
  await expect(short).toHaveCount(1);
  const layout = await short.evaluate(span => {
    const nodes = [...span.parentElement!.childNodes]; const index = nodes.indexOf(span);
    const rectOf = (node: ChildNode, last: boolean) => { const range = document.createRange(); range.selectNodeContents(node);
      const rects = [...range.getClientRects()]; return rects[last ? rects.length - 1 : 0]!; };
    const box = (rect: DOMRect) => ({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
    const rollers: string[] = [];
    for (let el: Element | null = span; el && !el.classList.contains('sheet-card'); el = el.parentElement) if (/(auto|scroll|overlay)/.test(getComputedStyle(el).overflowX) && el.scrollWidth > el.clientWidth + 1) rollers.push(String(el.className));
    return { math: box(span.getBoundingClientRect()), before: box(rectOf(nodes[index - 1]!, true)), after: box(rectOf(nodes[index + 1]!, false)), rollers };
  });
  expect(layout.rollers).toEqual([]); expect(layout.math.right - layout.math.left).toBeLessThan(120);
  expect(layout.before.right).toBeLessThanOrEqual(layout.math.left + 4); expect(layout.math.right).toBeLessThanOrEqual(layout.after.left + 4);
  const mid = (rect: { top: number; bottom: number }) => (rect.top + rect.bottom) / 2;
  for (const near of [layout.before, layout.after]) expect(Math.abs(mid(layout.math) - mid(near))).toBeLessThanOrEqual(8);
  const leaks = await sheet.evaluate(modal => {
    const solution = modal.querySelector('.solution') as HTMLElement;
    const innerScroll = modal.querySelector('ion-content')?.shadowRoot?.querySelector<HTMLElement>('.inner-scroll');
    return { doc: document.documentElement.scrollWidth - innerWidth, solution: solution.scrollWidth - solution.clientWidth,
      inner: innerScroll ? innerScroll.scrollWidth - innerScroll.clientWidth : null,
      cards: [...modal.querySelectorAll('.sheet-card')].map(card => card.scrollWidth - card.clientWidth),
      mds: [...modal.querySelectorAll('.md')].map(md => md.scrollWidth - md.clientWidth) };
  });
  expect(leaks.inner, 'ion-content 的 .inner-scroll 必须存在').not.toBeNull();
  expect(leaks.inner!, 'ion-content 滚动根不横向溢出').toBeLessThanOrEqual(1);
  expect(leaks.doc, '页面不横向溢出').toBeLessThanOrEqual(1);
  expect(leaks.solution, '弹层不横向溢出').toBeLessThanOrEqual(1);
  for (const overflow of [...leaks.cards, ...leaks.mds]) expect(overflow, '卡片/Markdown 不横向溢出').toBeLessThanOrEqual(1);
});
