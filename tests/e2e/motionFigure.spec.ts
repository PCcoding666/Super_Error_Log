import { expect, test, type FrameLocator, type Page } from '@playwright/test';
import { validateInsight } from '../../src/ai/evidence.js';
import { FIGURE_CSP, figureDocument, figureUrlFor, toItemInsight } from '../../src/web/api.js';
import type { ItemDetailResponse } from '../../src/web/apiTypes.js';
import { materialGateway } from '../helpers/materialGateway.js';

test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

/** 仅合成题目和模型输出。使用实际的校验、详情映射、作图文档、沙箱及 Ionic 弹层。 */
async function openQuestion(page: Page, base: string): Promise<void> {
  const id = 'syn-motion';
  const stem = 'AB 长 5，点 C 在以 B 为圆心、半径为 2 的圆上。C 绕 A 顺时针转 60° 得 D，求 D 到直线 AB 的最大距离。';
  const insight = validateInsight({
    nextSteps: [{ part: '本题', start: '点 C 沿圆周运动。', question: '哪条线段长度不变？', why: '半径固定，旋转也保持长度。' }],
    answer: '$2+\\frac{5\\sqrt{3}}{2}$', uncertain: null,
    solution: '把圆心也绕 A 旋转得到 B′，则 B′D 始终等于 2。等边三角形 ABB′ 的高为 $\\frac{5\\sqrt{3}}{2}$。当 D 在 B′ 正下方时，距离最大，恰好是高加上半径。',
    figures: [{
      part: '整题', kind: 'motion', points: [{ name: 'A', x: 0, y: 0, z: 0 }, { name: 'B', x: 5, y: 0, z: 0 }],
      edges: [['A', 'B']], caption: '旋转时，哪条线段长度不变？', html: null, faces: null, highlights: null,
      motion: { path: 'circle', from: 'B', to: null, radius: 2, point: 'C', start: 30, pivot: 'A', degrees: -60,
        image: 'D', centerImage: 'B′', line: ['A', 'B'], foot: 'H' },
    }],
  });
  const figure = insight.figures[0];
  if (figure?.kind !== 'motion') throw Error('合成的动点图未通过校验');
  const detail: ItemDetailResponse = {
    item: { id, shortId: null, subject: '数学', grade: '初中', chapter: '旋转', knowledgeTags: [], excerpt: stem, thumb: '', intakeDay: '2026-01-01' },
    questionText: stem, badge: 'ok', textOnly: true, revision: null, images: [], work: [], marking: [], sourceAnswers: [], answerPhotos: [],
    insight: toItemInsight({ state: 'ready', insight, requiresDiagram: false, images: 0 }, false, figureUrlFor(id)),
    editable: false, remark: { text: '', updatedAt: null }, intakeJudgment: null, intakeJudgmentHistory: [], canDiscard: true,
    category: { grade: '初中', subject: '数学', chapter: '旋转', stages: ['初中'], subjects: ['数学'], chapterOptions: [] },
    materialUrl: null,
  };
  const item = base + '/s/api/items/' + id;
  await page.route(item, route => route.fulfill({ json: detail }));
  await page.route(item + '/explainer', route => route.fulfill({ json: { state: 'unavailable', message: '合成' } }));
  await page.route(base + figureUrlFor(id)(figure, 0), route => route.fulfill({
    contentType: 'text/html; charset=utf-8', headers: { 'Content-Security-Policy': FIGURE_CSP }, body: figureDocument(figure),
  }));
  await page.goto(base + '/s/q/' + id);
}

/** 从 C 拖到原圆正上方。用真实触摸输入，检查拖动未被页面滚动截走。 */
async function dragToTop(page: Page, frame: FrameLocator): Promise<void> {
  const handle = frame.locator('#handle');
  await handle.tap({ trial: true });
  const from = (await handle.boundingBox())!;
  const circle = (await frame.locator('#track').boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from.x + from.width / 2, y: from.y + from.height / 2 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: circle.x + circle.width / 2, y: circle.y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally { await cdp.detach(); }
}

test('手机动点图：引导不泄题，展开后能拖动、看最值，再从答案入口打开', async ({ page }, info) => {
  const gateway = await materialGateway();
  try {
    await page.goto(gateway.base + '/s/');
    await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
    await page.getByRole('button', { name: '进入我的错题本' }).tap();
    await page.getByRole('button', { name: '初中', exact: true }).tap();
    await expect(page.getByTestId('empty-notebook')).toBeVisible();
    await openQuestion(page, gateway.base);
    await page.getByTestId('item-guide').tap();
    const sheet = page.getByTestId('solution-sheet').filter({ visible: true });
    const iframe = sheet.getByTestId('solution-figure');
    await expect(sheet).toContainText('哪条线段长度不变');
    await expect(iframe).toHaveCount(0);
    await expect(sheet.getByTestId('solution-answer')).toHaveCount(0);
    await sheet.getByText('查看完整推导和答案').tap();
    await expect(sheet.getByTestId('solution-figure-card')).toContainText('动手试一试');
    await expect(sheet.getByText('旋转时，哪条线段长度不变？', { exact: true })).toHaveCount(1);
    await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts');
    const frame = iframe.contentFrame();
    const distance = frame.locator('output');
    await expect(distance).toContainText('5.33');
    await expect(iframe).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath('motion-start.png') });
    const imageY = () => frame.locator('#image').evaluate(point => point.getBoundingClientRect().y);
    const before = await imageY();
    await dragToTop(page, frame);
    await expect.poll(imageY).toBeLessThan(before - 10);
    // 手指落点取整会产生几百分之一的误差，理论值为 5√3/2 − 1。
    await expect(distance).toContainText(/3\.[23]\d/);
    for (const [label, value] of [['最远位置', '6.33'], ['最近位置', '2.33'], ['题图位置', '5.33']] as const) {
      const button = frame.getByRole('button', { name: label });
      await button.tap();
      await expect(button).toHaveAttribute('aria-pressed', 'true');
      await expect(distance).toContainText(value);
      if (label === '最远位置') await page.screenshot({ path: info.outputPath('motion-max.png') });
    }
    await sheet.getByTestId('solution-close').tap();
    await expect(sheet).toBeHidden();
    await page.getByTestId('item-answer').tap();
    await expect(distance).toContainText('5.33');
    await expect(sheet.getByTestId('solution-steps')).toContainText('等边三角形');
    await frame.getByRole('slider').press('Home');
    await expect(distance).toContainText('6.06');
  } finally { await gateway.close(); }
});
