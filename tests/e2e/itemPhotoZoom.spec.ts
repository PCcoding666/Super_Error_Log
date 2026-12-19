/**
 * #345 全屏查看器独立回归（合成图 + mock AI）：1x 适配/滚动、双击锚定与复位、正常/reduced 动效、真实双指限位与四向边界、
 * 短宽图与旋转、指针中断隔离、失败重试、关闭/重开与第二张/答案照片 1x，以及答案弹层保持打开；第二张图经详情 route 注入。
 */
import { expect, test as base, type Locator, type Page } from '@playwright/test';
import sharp from 'sharp';
import type { ItemDetailResponse } from '../../src/web/apiTypes.js';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';

const LONG = { width: 700, height: 1800, color: '#f0e6d8' } as const;
const WIDE = { width: 1600, height: 360, color: '#dbe8f4' } as const;
const ANSWER = { width: 900, height: 620, color: '#e8f0e0' } as const;
const BOUND_TOL = 3, WIDTH_TOL = 12, ANCHOR_TOL = 16;
const ITEM_API = /\/s\/api\/items\/[^/]+$/;
const ASSET_WITH_QUERY = /\/s\/materials\/assets\/[^/]+\/image\?/;
const FULL_IMAGE = /\/s\/materials\/assets\/[^/]+\/image$/;

interface Box { left: number; top: number; right: number; bottom: number; width: number; height: number; cx: number; cy: number }
interface Geometry { content: Box; img: Box; natural: { width: number; height: number }; src: string }
interface Point { x: number; y: number }
interface TouchPoint extends Point { id: number }
type PointerStep = ['down' | 'move' | 'up' | 'cancel' | 'lost', number, number, number, boolean?];
type Dir = 'left' | 'right' | 'up' | 'down';
type Cdp = Awaited<ReturnType<ReturnType<Page['context']>['newCDPSession']>>;

async function jpeg(width: number, height: number, background: string) {
  const buffer = await sharp({ create: { width, height, channels: 3, background } }).jpeg().toBuffer();
  return { name: `synthetic-${width}x${height}.jpg`, mimeType: 'image/jpeg', buffer };
}

const test = base.extend<{ gateway: MaterialGateway; ready: Page; cdp: Cdp }>({
  gateway: async ({}, use) => {
    const gateway = await materialGateway({ pages: [{ parts: [
      { role: 'question', number: '1', text: '如图，△ABC 中 AB = AC，∠A = 40°，求 ∠B。', requiresDiagram: true },
      { role: 'diagram', number: '1', text: '等腰三角形 ABC' },
    ] }] });
    try { await use(gateway); } finally { await gateway.close(); }
  },
  ready: async ({ page, gateway }, use) => {
    await page.goto(gateway.base + '/s/');
    await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
    await page.getByRole('button', { name: '进入我的错题本' }).tap();
    await page.getByRole('button', { name: '初中', exact: true }).tap();
    await expect(page.getByTestId('empty-notebook')).toBeVisible({ timeout: 20_000 });
    await page.locator('#home-capture-input').setInputFiles(await jpeg(LONG.width, LONG.height, LONG.color));
    await expect(page.getByTestId('pick-candidate')).toHaveCount(1, { timeout: 30_000 });
    await page.getByTestId('pick-checkbox').tap();
    await page.getByTestId('pick-submit').tap();
    await expect(page.getByTestId('intake-question')).toHaveCount(1, { timeout: 20_000 });
    await page.getByTestId('intake-done').tap();
    await expect(page.getByTestId('item-card')).toHaveCount(1);
    await use(page);
  },
  cdp: async ({ page }, use) => {
    const cdp = await page.context().newCDPSession(page);
    try { await use(cdp); } finally { await cdp.detach(); }
  },
});
test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
test.setTimeout(120_000);

function viewerParts(page: Page) {
  const viewer = page.getByTestId('photo-viewer');
  return { viewer, content: viewer.locator('ion-content').first(), img: viewer.locator('.photo-viewer-body img').first() };
}
async function openDetail(page: Page, wideJpeg: Buffer): Promise<void> {
  await page.route(ITEM_API, async route => {
    const response = await route.fetch(); const detail: ItemDetailResponse = await response.json();
    const first = detail.images[0]!;
    if (detail.images.length === 1) detail.images.push({ ...first, url: first.url + '&page=2', fullUrl: first.fullUrl + '?page=2' });
    await route.fulfill({ response, json: detail });
  });
  await page.route(ASSET_WITH_QUERY, route => new URL(route.request().url()).searchParams.get('page') === '2' ? route.fulfill({ contentType: 'image/jpeg', body: wideJpeg }) : route.continue());
  await page.getByTestId('item-card').first().tap();
  await expect(page.getByTestId('question-text')).toContainText('求 ∠B');
  const photos = page.getByTestId('item-photo'); await expect(photos).toHaveCount(2);
  for (const photo of await photos.all()) await expect.poll(() => photo.locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
}
const toBox = (r: { left: number; top: number; width: number; height: number }): Box => ({
  left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + r.height, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2,
});
async function readGeometry(page: Page): Promise<Geometry> {
  const { content, img } = viewerParts(page);
  const [c, i] = await Promise.all([
    content.evaluate(el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; }),
    img.evaluate((el: HTMLImageElement) => { const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height, naturalWidth: el.naturalWidth, naturalHeight: el.naturalHeight, src: el.currentSrc || el.src }; }),
  ]);
  return { content: toBox(c), img: toBox(i), natural: { width: i.naturalWidth, height: i.naturalHeight }, src: i.src };
}
/** 唯一几何轮询助手：等待连续两次采样完全一致，且满足断言条件。 */
async function settled(page: Page, ok: (g: Geometry) => boolean = () => true): Promise<Geometry> {
  let previous = ''; let found: Geometry | null = null;
  await expect.poll(async () => {
    const g = await readGeometry(page);
    const key = [g.content.left, g.content.top, g.content.width, g.content.height, g.img.left, g.img.top, g.img.width, g.img.height].map(v => v.toFixed(2)).join('|');
    const stable = previous !== '' && key === previous; previous = key; found = g;
    return stable && ok(g);
  }, { timeout: 8_000, intervals: [50, 80, 120] }).toBe(true);
  return found!;
}
function expectNear(actual: number, expected: number, tolerance: number, label: string): void {
  expect(Math.abs(actual - expected), `${label}: actual=${actual.toFixed(2)} expected=${expected.toFixed(2)} tol=${tolerance}`).toBeLessThanOrEqual(tolerance);
}
function expectAspect(g: Geometry, label: string): void {
  expect(g.natural.width, `${label} naturalWidth`).toBeGreaterThan(0);
  expect(g.natural.height, `${label} naturalHeight`).toBeGreaterThan(0);
  const expectedHeight = g.img.width * g.natural.height / g.natural.width;
  expect(Math.abs(g.img.height - expectedHeight), `${label} 宽高比`).toBeLessThanOrEqual(Math.max(2, expectedHeight * 0.01));
}
/** 溢出轴不得露空隙；短于内容区的轴只要求完全在内容区内（允许居中）。 */
function expectViewWithinContent(g: Geometry, label: string): void {
  const { content: c, img: i } = g;
  const axes = [{ size: 'width', pos: 'left', end: 'right', cStart: c.left, cEnd: c.right }, { size: 'height', pos: 'top', end: 'bottom', cStart: c.top, cEnd: c.bottom }] as const;
  for (const a of axes) {
    if (i[a.size] > c[a.size] + BOUND_TOL) {
      expect(i[a.pos], `${label} ${a.pos} 空隙`).toBeLessThanOrEqual(a.cStart + BOUND_TOL);
      expect(i[a.end], `${label} ${a.end} 空隙`).toBeGreaterThanOrEqual(a.cEnd - BOUND_TOL);
    } else {
      expect(i[a.pos], `${label} ${a.pos} 越界`).toBeGreaterThanOrEqual(a.cStart - BOUND_TOL);
      expect(i[a.end], `${label} ${a.end} 越界`).toBeLessThanOrEqual(a.cEnd + BOUND_TOL);
    }
  }
}
function expectInScaleRange(g: Geometry, label: string): void {
  const ratio = g.img.width / g.content.width;
  expect(ratio, `${label} 缩放下界`).toBeGreaterThanOrEqual(1 - 0.03);
  expect(ratio, `${label} 缩放上界`).toBeLessThanOrEqual(4 + 0.05);
}
async function expectSteadyViewport(page: Page): Promise<void> {
  const s = await page.evaluate(() => ({ scale: window.visualViewport?.scale ?? 1, vw: window.visualViewport?.width ?? window.innerWidth, iw: window.innerWidth, overflow: document.documentElement.scrollWidth - window.innerWidth }));
  expectNear(s.scale, 1, 0.01, 'visualViewport.scale');
  expectNear(s.vw, s.iw, 2, 'visualViewport.width');
  expect(s.overflow, '页面横向溢出').toBeLessThanOrEqual(1);
}
async function expectNoReturnToFrame(page: Page): Promise<void> {
  await expect(page.getByRole('button', { name: /回到题框/ })).toHaveCount(0);
  await expect(page.getByText('回到题框')).toHaveCount(0);
}
async function waitLoaded(img: Locator): Promise<void> {
  await expect(img).toBeVisible();
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0 && el.getBoundingClientRect().width > 0)).toBe(true);
}
async function waitForPresented(page: Page, open: () => Promise<void>): Promise<void> {
  const { viewer } = viewerParts(page);
  await viewer.evaluate(modal => {
    delete modal.dataset.photoPresented;
    modal.addEventListener('ionModalDidPresent', () => {
      modal.dataset.photoPresented = 'true';
    }, { once: true });
  });
  await open();
  await expect(viewer).toHaveAttribute('data-photo-presented', 'true');
}
async function openPhoto(page: Page, index: number): Promise<Geometry> {
  const photo = page.getByTestId('item-photo').nth(index);
  const { img } = viewerParts(page);
  await waitForPresented(page, async () => {
    await photo.scrollIntoViewIfNeeded();
    await photo.tap();
  });
  await waitLoaded(img);
  const geometry = await settled(page, g => g.img.width > 0 && g.content.width > 0);
  await expectNoReturnToFrame(page);
  return geometry;
}
async function closeViewer(page: Page): Promise<void> {
  await page.getByTestId('photo-back').click();
  await expect(page.getByTestId('photo-viewer')).toBeHidden();
  await expectNoReturnToFrame(page);
}
async function expectReducedMotionClean(page: Page): Promise<void> {
  const bad = await page.evaluate(() => {
    const body = document.querySelector('[data-testid="photo-viewer"] .photo-viewer-body');
    if (!body) return ['missing .photo-viewer-body'];
    return [body, ...body.querySelectorAll('*')].flatMap(el => {
      const s = getComputedStyle(el);
      return [s.transitionDuration, s.transitionDelay, s.animationDuration, s.animationDelay].flatMap(v => v.split(',').filter(part => parseFloat(part) > 0.001));
    });
  });
  expect(bad, 'reduced motion 下查看器不应有非零过渡/动画').toEqual([]);
}
const nextFrame = (page: Page): Promise<void> => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
async function sendTouch(cdp: Cdp, type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', points: TouchPoint[]): Promise<void> {
  await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(p => ({ x: Math.round(p.x), y: Math.round(p.y), id: p.id, radiusX: 1, radiusY: 1, force: 1 })) });
}
async function drag(page: Page, cdp: Cdp, from: Point, to: Point, steps = 6): Promise<void> {
  await sendTouch(cdp, 'touchStart', [{ ...from, id: 1 }]); await nextFrame(page);
  for (let step = 1; step <= steps; step += 1) {
    const t = step / steps;
    await sendTouch(cdp, 'touchMove', [{ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t, id: 1 }]); await nextFrame(page);
  }
  await sendTouch(cdp, 'touchEnd', []); await nextFrame(page);
}
async function pinch(page: Page, cdp: Cdp, from: [TouchPoint, TouchPoint], to: [TouchPoint, TouchPoint], steps = 10): Promise<void> {
  await sendTouch(cdp, 'touchStart', from); await nextFrame(page);
  for (let step = 1; step <= steps; step += 1) {
    const t = step / steps;
    await sendTouch(cdp, 'touchMove', from.map((p, i) => { const q = to[i]!; return { id: p.id, x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t }; })); await nextFrame(page);
  }
  await sendTouch(cdp, 'touchEnd', []); await nextFrame(page);
}
const doubleTap = async (page: Page, x: number, y: number): Promise<void> => { await page.touchscreen.tap(x, y); await page.touchscreen.tap(x, y); };
async function panOnce(page: Page, cdp: Cdp, dir: Dir): Promise<void> {
  const { content: c, img: i } = await readGeometry(page);
  const x1 = Math.max(c.left, i.left), x2 = Math.min(c.right, i.right), y1 = Math.max(c.top, i.top), y2 = Math.min(c.bottom, i.bottom);
  const cx = Math.min(Math.max((x1 + x2) / 2, c.left + 12), c.right - 12), cy = Math.min(Math.max((y1 + y2) / 2, c.top + 12), c.bottom - 12);
  const pad = 24;
  const start = dir === 'right' ? { x: Math.max(x1 + 12, c.left + 12), y: cy } : dir === 'left' ? { x: Math.min(x2 - 12, c.right - 12), y: cy } : dir === 'down' ? { x: cx, y: Math.max(y1 + 12, c.top + 12) } : { x: cx, y: Math.min(y2 - 12, c.bottom - 12) };
  const end = { x: dir === 'right' ? c.right - pad : dir === 'left' ? c.left + pad : start.x, y: dir === 'down' ? c.bottom - pad : dir === 'up' ? c.top + pad : start.y };
  await drag(page, cdp, start, end, 6);
}
async function panUntil(page: Page, cdp: Cdp, dir: Dir, atEdge: (g: Geometry) => boolean): Promise<Geometry> {
  for (let round = 0; round < 8; round += 1) {
    const g = await settled(page);
    if (atEdge(g)) return g;
    await panOnce(page, cdp, dir);
  }
  return settled(page, atEdge);
}
// 在同一帧内派发中断序列，避免高负载时首击提前超时。
async function dispatchPointers(page: Page, origin: Point, steps: PointerStep[]): Promise<void> {
  await viewerParts(page).img.evaluate((image, { origin: p, steps: list }) => {
    for (const [kind, id, dx, dy, primary] of list) {
      const eventName = kind === 'lost' ? 'lostpointercapture' : 'pointer' + kind;
      image.dispatchEvent(new PointerEvent(eventName, {
        pointerId: id, pointerType: 'touch', isPrimary: primary ?? true,
        clientX: p.x + dx, clientY: p.y + dy, button: 0, bubbles: true, composed: true,
      }));
    }
  }, { origin, steps });
}

async function expectWidthStays(page: Page, expected: number, label: string): Promise<void> {
  await nextFrame(page);
  await nextFrame(page);
  expectNear((await readGeometry(page)).img.width, expected, BOUND_TOL, label);
}

test('长卷 1x 适配并拖到底部，reduced-motion 下双击 2x 锚定立即到位、再双击回 1x 复位且视口稳定', async ({ ready: page, cdp }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), '应启用 reducedMotion').toBe(true);
  await openDetail(page, (await jpeg(WIDE.width, WIDE.height, WIDE.color)).buffer);
  const base = await openPhoto(page, 0);
  expect(base.natural.height).toBeGreaterThan(base.natural.width * 2);
  expectNear(base.img.width, base.content.width, BOUND_TOL, '1x 宽适配');
  expect(base.img.height, '长卷应高于内容区').toBeGreaterThan(base.content.height + 40);
  expectAspect(base, '1x 长卷'); expectViewWithinContent(base, '1x 长卷');
  await expectSteadyViewport(page);
  await dispatchPointers(page, { x: base.content.cx, y: base.content.cy }, [
    ['down', 41, 0, 0], ['move', 41, 0, -6], ['cancel', 41, 0, -6],
  ]);
  const afterJitter = await readGeometry(page);
  expectNear(afterJitter.img.top - afterJitter.content.top, base.img.top - base.content.top, 1, '轻点时的小幅抖动不滚动长图');
  await drag(page, cdp, { x: base.content.cx, y: base.content.bottom - 60 }, { x: base.content.cx, y: base.content.top + 50 }, 8);
  const bottom = await settled(page, g => Math.abs(g.img.bottom - g.content.bottom) <= BOUND_TOL);
  expectNear(bottom.img.bottom, bottom.content.bottom, BOUND_TOL, '1x 拖到底部');
  expect(bottom.img.top, '拖到底部后长页上部移出视口').toBeLessThan(bottom.content.top);
  await drag(page, cdp, { x: base.content.cx, y: base.content.top + 60 }, { x: base.content.cx, y: base.content.bottom - 50 }, 8);
  const top = await settled(page, g => Math.abs(g.img.top - g.content.top) <= BOUND_TOL);
  expectNear(top.img.top, top.content.top, BOUND_TOL, '1x 回到顶部');
  const tapX = top.content.cx, tapY = top.content.top + top.content.height * 0.42;
  const fx = (tapX - top.img.left) / top.img.width, fy = (tapY - top.img.top) / top.img.height;
  for (const f of [fx, fy]) { expect(f).toBeGreaterThan(0.2); expect(f).toBeLessThan(0.8); }
  await doubleTap(page, tapX, tapY);
  await nextFrame(page); await nextFrame(page);
  expectNear((await readGeometry(page)).img.width, 2 * base.img.width, WIDTH_TOL, 'reduce 下双击立即 2x');
  await expectReducedMotionClean(page);
  const zoomed = await settled(page, g => Math.abs(g.img.width - 2 * base.img.width) <= WIDTH_TOL);
  expectAspect(zoomed, '双击 2x');
  expectNear(zoomed.img.left + fx * zoomed.img.width, tapX, ANCHOR_TOL, '双击横向锚定');
  expectNear(zoomed.img.top + fy * zoomed.img.height, tapY, ANCHOR_TOL, '双击纵向锚定');
  expectViewWithinContent(zoomed, '双击 2x 后'); await expectSteadyViewport(page);
  await drag(page, cdp, { x: base.content.cx, y: base.content.cy }, { x: base.content.cx, y: base.content.top + 90 }, 6);
  const panned = await settled(page, g => g.img.top < zoomed.img.top - 10);
  expectNear(panned.img.width, 2 * base.img.width, WIDTH_TOL, '2x 拖动不改缩放');
  // 缩回 1x 时，保留落点对应的阅读位置，直至 1x 的滚动边界。
  const zoomOutY = Math.round(base.content.top + base.content.height * 0.36);
  const pointInImage = (zoomOutY - panned.img.top) / panned.img.height;
  const scrollAtAnchor = pointInImage * base.img.height - (zoomOutY - base.content.top);
  const scrollAtFit = Math.max(0, Math.min(base.img.height - base.content.height, scrollAtAnchor));
  await doubleTap(page, base.content.cx, zoomOutY);
  const reset = await settled(page, g => Math.abs(g.img.width - base.img.width) <= BOUND_TOL);
  expectNear(reset.img.width, reset.content.width, BOUND_TOL, '再次双击回 1x');
  expectNear(reset.img.left, reset.content.left, BOUND_TOL, '回 1x 左沿贴齐');
  expectNear(reset.content.top - reset.img.top, scrollAtFit, BOUND_TOL, '回 1x 保留可达的落点');
  await expectNoReturnToFrame(page);
});

test('正常动效下真实双指含中点移动、4x 上限与四向拖过边界、1x 下限，旋转后仍为有效视图', async ({ ready: page, cdp }) => {
  expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), '应为正常动效').toBe(false);
  await openDetail(page, (await jpeg(WIDE.width, WIDE.height, WIDE.color)).buffer);
  const base = await openPhoto(page, 0);
  const m0 = { x: base.content.cx, y: base.content.top + base.content.height * 0.4 }, m1 = { x: m0.x + 28, y: m0.y + 24 };
  await pinch(page, cdp, [{ x: m0.x - 50, y: m0.y, id: 1 }, { x: m0.x + 50, y: m0.y, id: 2 }], [{ x: m1.x - 100, y: m1.y, id: 1 }, { x: m1.x + 100, y: m1.y, id: 2 }]);
  const pinched = await settled(page, g => Math.abs(g.img.width - 2 * base.img.width) <= WIDTH_TOL);
  const fx = (m0.x - base.img.left) / base.img.width; const fy = (m0.y - base.img.top) / base.img.height;
  expectAspect(pinched, '双指 2x');
  expectNear(pinched.img.left + fx * pinched.img.width, m1.x, ANCHOR_TOL, '捏合中点移动横向锚定');
  expectNear(pinched.img.top + fy * pinched.img.height, m1.y, ANCHOR_TOL, '捏合中点移动纵向锚定');
  await expectSteadyViewport(page);
  await page.setViewportSize({ width: 844, height: 390 });
  const landscape = await settled(page, g => g.content.width > 700);
  expectInScaleRange(landscape, '长卷横屏'); expectAspect(landscape, '长卷横屏'); expectViewWithinContent(landscape, '长卷横屏');
  await expectSteadyViewport(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const portrait = await settled(page, g => g.content.width < 500);
  expectInScaleRange(portrait, '长卷回竖屏'); expectAspect(portrait, '长卷回竖屏'); expectViewWithinContent(portrait, '长卷回竖屏');
  const c = { x: base.content.cx, y: base.content.cy };
  await pinch(page, cdp, [{ x: c.x - 45, y: c.y, id: 3 }, { x: c.x + 45, y: c.y, id: 4 }], [{ x: c.x - 180, y: c.y, id: 3 }, { x: c.x + 180, y: c.y, id: 4 }]);
  const maxed = await settled(page, g => Math.abs(g.img.width - 4 * base.img.width) <= WIDTH_TOL);
  expect(maxed.img.width, '不得超过 4x').toBeLessThanOrEqual(4 * base.img.width + BOUND_TOL); expectAspect(maxed, '4x');
  await panUntil(page, cdp, 'right', g => Math.abs(g.img.left - g.content.left) <= BOUND_TOL);
  const corner = await panUntil(page, cdp, 'down', g => Math.abs(g.img.left - g.content.left) <= BOUND_TOL && Math.abs(g.img.top - g.content.top) <= BOUND_TOL);
  expectNear(corner.img.left, corner.content.left, BOUND_TOL, '右拖过界后左沿贴齐');
  expectNear(corner.img.top, corner.content.top, BOUND_TOL, '下拖过界后上沿贴齐');
  expectNear(corner.img.width, 4 * base.img.width, WIDTH_TOL, '拖到左上边界保持 4x');
  await panUntil(page, cdp, 'left', g => Math.abs(g.img.right - g.content.right) <= BOUND_TOL);
  const opposite = await panUntil(page, cdp, 'up', g => Math.abs(g.img.right - g.content.right) <= BOUND_TOL && Math.abs(g.img.bottom - g.content.bottom) <= BOUND_TOL);
  expectNear(opposite.img.right, opposite.content.right, BOUND_TOL, '左拖过界后右沿贴齐');
  expectNear(opposite.img.bottom, opposite.content.bottom, BOUND_TOL, '上拖过界后下沿贴齐');
  expectNear(opposite.img.width, 4 * base.img.width, WIDTH_TOL, '拖到右下边界保持 4x'); expectViewWithinContent(opposite, '拖到右下边界');
  await pinch(page, cdp, [{ x: c.x - 150, y: c.y, id: 5 }, { x: c.x + 150, y: c.y, id: 6 }], [{ x: c.x - 2, y: c.y, id: 5 }, { x: c.x + 18, y: c.y, id: 6 }]);
  const minBack = await settled(page, g => Math.abs(g.img.width - base.img.width) <= BOUND_TOL);
  expect(minBack.img.width, '不得小于 1x').toBeGreaterThanOrEqual(base.img.width - BOUND_TOL);
  expectNear(minBack.img.left, minBack.content.left, BOUND_TOL, '回到 1x 下限左沿贴齐');
  expectViewWithinContent(minBack, '回到 1x 下限保留可读区域');
  await expectNoReturnToFrame(page);
});

test('短宽图 1x 居中、取消与第二指离开后单击不继承，新双击有效，2x 水平边界与竖直收容，旋转保持有效视图', async ({ ready: page, cdp }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openDetail(page, (await jpeg(WIDE.width, WIDE.height, WIDE.color)).buffer);
  const base = await openPhoto(page, 1);
  expect(base.natural.width).toBeGreaterThan(base.natural.height * 3);
  expectNear(base.img.width, base.content.width, BOUND_TOL, '短宽图 1x 宽适配');
  expect(base.img.height, '短宽图 1x 应矮于内容区').toBeLessThan(base.content.height - 20);
  expectAspect(base, '短宽图 1x'); expectViewWithinContent(base, '短宽图 1x'); await expectSteadyViewport(page);
  const p = { x: base.img.cx, y: base.img.cy };
  await dispatchPointers(page, p, [
    ['down', 1, 0, 0, true], ['up', 1, 0, 0, true],
    ['down', 2, 0, 0, true], ['move', 2, 5, 3, true], ['cancel', 2, 5, 3, true],
    ['down', 3, 0, 0, true], ['up', 3, 0, 0, true],
  ]);
  await expectWidthStays(page, base.img.width, 'pointercancel 后单击不触发缩放');
  await dispatchPointers(page, p, [
    ['down', 4, 0, 0], ['cancel', 4, 0, 0],
    ['down', 5, 0, 0], ['up', 5, 0, 0],
    ['down', 6, 0, 0], ['lost', 6, 0, 0],
    ['down', 7, 0, 0], ['up', 7, 0, 0],
  ]);
  await expectWidthStays(page, base.img.width, '失去捕获后单击不触发缩放');
  await dispatchPointers(page, p, [
    ['down', 10, 0, 0], ['cancel', 10, 0, 0],
    ['down', 11, 0, 0, true], ['up', 11, 0, 0, true],
    ['down', 12, -30, 0, true], ['down', 13, 30, 0, false],
    ['move', 12, -10, 0, true], ['move', 13, 40, 0, false],
    ['up', 13, 40, 0, false], ['up', 12, -10, 0, true],
    ['down', 14, 0, 0, true], ['up', 14, 0, 0, true],
  ]);
  await expectWidthStays(page, base.img.width, '第二指离开后单击不触发缩放');
  await dispatchPointers(page, p, [['down', 15, 0, 0], ['cancel', 15, 0, 0]]);
  await doubleTap(page, p.x, p.y);
  const zoomed = await settled(page, g => Math.abs(g.img.width - 2 * base.img.width) <= WIDTH_TOL);
  expectAspect(zoomed, '短宽图 2x'); expectNear(zoomed.img.height, 2 * base.img.height, 8, '短宽图 2x 高度');
  const rightEdge = await panUntil(page, cdp, 'right', g => Math.abs(g.img.left - g.content.left) <= BOUND_TOL);
  expectViewWithinContent(rightEdge, '短宽图 2x 右拖');
  const leftEdge = await panUntil(page, cdp, 'left', g => Math.abs(g.img.right - g.content.right) <= BOUND_TOL);
  expectViewWithinContent(leftEdge, '短宽图 2x 左拖');
  expectNear(leftEdge.img.width, 2 * base.img.width, WIDTH_TOL, '短宽图拖动不改缩放');
  for (const dir of ['down', 'up'] as const) {
    await panOnce(page, cdp, dir); const g = await settled(page);
    expectAspect(g, `短宽图纵向拖 ${dir}`); expectViewWithinContent(g, `短宽图纵向拖 ${dir}`);
  }
  await page.setViewportSize({ width: 844, height: 390 });
  const landscape = await settled(page, g => g.content.width > 700);
  expectInScaleRange(landscape, '短宽图横屏'); expectAspect(landscape, '短宽图横屏'); expectViewWithinContent(landscape, '短宽图横屏');
  await expectSteadyViewport(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const portrait = await settled(page, g => g.content.width < 500);
  expectInScaleRange(portrait, '短宽图回竖屏'); expectAspect(portrait, '短宽图回竖屏'); expectViewWithinContent(portrait, '短宽图回竖屏');
  await expectSteadyViewport(page); await expectNoReturnToFrame(page);
});

test('失败一次重试成功从 1x 开始；缩放后关闭重开与第二张均回 1x 且重置滚动；答案照片放大返回后答案弹层仍打开', async ({ ready: page, cdp }) => {
  await openDetail(page, (await jpeg(WIDE.width, WIDE.height, WIDE.color)).buffer);
  const { viewer, img } = viewerParts(page);
  let block = true;
  await page.route(FULL_IMAGE, route => (block ? route.abort() : route.continue()));
  const firstPhoto = page.getByTestId('item-photo').nth(0);
  await waitForPresented(page, async () => {
    await firstPhoto.scrollIntoViewIfNeeded(); await firstPhoto.tap();
  });
  await expect(viewer).toBeVisible();
  await expect(page.getByTestId('photo-viewer-error')).toBeVisible();
  await expect(page.getByTestId('photo-viewer-retry')).toBeVisible(); await expect(page.getByTestId('photo-back')).toBeVisible();
  await expectNoReturnToFrame(page);
  block = false;
  await page.getByTestId('photo-viewer-retry').tap();
  await expect(page.getByTestId('photo-viewer-error')).toHaveCount(0, { timeout: 10_000 });
  await waitLoaded(img);
  const firstBase = await settled(page, g => Math.abs(g.img.width - g.content.width) <= BOUND_TOL);
  expectNear(firstBase.img.width, firstBase.content.width, BOUND_TOL, '重试成功后 1x'); expectAspect(firstBase, '重试成功后');
  const p = { x: firstBase.content.cx, y: firstBase.content.top + firstBase.content.height * 0.42 };
  await drag(page, cdp, { x: p.x, y: firstBase.content.cy }, { x: p.x, y: firstBase.content.top + 65 });
  await settled(page, g => g.img.top < g.content.top - 20);
  await img.evaluate(image => {
    image.addEventListener('transitionrun', event => {
      if (event instanceof TransitionEvent && event.propertyName === 'transform') {
        image.dataset.zoomTransitionRan = 'true';
      }
    }, { once: true });
  });
  await doubleTap(page, p.x, p.y);
  await expect(img).toHaveAttribute('data-zoom-transition-ran', 'true');
  const zoomed = await settled(page, g => Math.abs(g.img.width - 2 * firstBase.img.width) <= WIDTH_TOL);
  await drag(page, cdp, { x: p.x, y: firstBase.content.cy }, { x: p.x, y: firstBase.content.top + 80 }, 6);
  const panned = await settled(page, g => g.img.top < zoomed.img.top - 10 && g.img.top < g.content.top);
  expectNear(panned.img.width, 2 * firstBase.img.width, WIDTH_TOL, '缩放拖动后保持 2x');
  const scrollBeforeClose = await viewer.evaluate(async modal => {
    const image = modal.querySelector('.photo-viewer-body img')!;
    const content = modal.querySelector('ion-content') as HTMLElement & { getScrollElement(): Promise<HTMLElement> };
    const scroll = await content.getScrollElement();
    const frames: Array<{ scale: number; left: number; top: number; scroll: number }> = [];
    let dismissed = false;
    const sample = () => {
      if (dismissed) return;
      const viewport = content.getBoundingClientRect();
      const photo = image.getBoundingClientRect();
      if (viewport.width > 0 && viewport.height > 0 && photo.width > 0) {
        frames.push({
          scale: photo.width / viewport.width,
          left: (photo.left - viewport.left) / viewport.width,
          top: (photo.top - viewport.top) / viewport.height,
          scroll: scroll.scrollTop,
        });
      }
      requestAnimationFrame(sample);
    };
    modal.addEventListener('ionModalWillDismiss', sample, { once: true });
    modal.addEventListener('ionModalDidDismiss', () => {
      dismissed = true;
      modal.dataset.dismissFrames = JSON.stringify(frames);
    }, { once: true });
    return scroll.scrollTop;
  });
  expect(scrollBeforeClose, '关闭前已离开长图顶部').toBeGreaterThan(20);
  await closeViewer(page);
  await expect(viewer).toHaveAttribute('data-dismiss-frames', /.+/);
  const frames: Array<{ scale: number; left: number; top: number; scroll: number }> =
    JSON.parse((await viewer.getAttribute('data-dismiss-frames'))!);
  expect(frames.length, '收起过程中采样到可见图片').toBeGreaterThan(1);
  for (const frame of frames) {
    expectNear(frame.scale, 2, 0.05, '返回动画过程中保持 2x');
    expectNear(frame.left, (panned.img.left - panned.content.left) / panned.content.width, 0.02, '退场保持横向位置');
    expectNear(frame.top, (panned.img.top - panned.content.top) / panned.content.height, 0.02, '退场保持纵向位置');
    expectNear(frame.scroll, scrollBeforeClose, BOUND_TOL, '退场保持长图滚动位置');
  }
  await expect(page.getByTestId('question-text')).toBeVisible();
  const reopened = await openPhoto(page, 0);
  expectNear(reopened.img.width, reopened.content.width, BOUND_TOL, '重开后回到 1x');
  expectNear(reopened.img.top, reopened.content.top, BOUND_TOL, '重开后滚动复位');
  expectNear(reopened.img.left, reopened.content.left, BOUND_TOL, '重开后左沿复位'); expectAspect(reopened, '重开后');
  await closeViewer(page);
  const second = await openPhoto(page, 1);
  expect(second.src, '第二张应为不同合成图').not.toBe(reopened.src);
  expect(second.natural.width, '第二张应为短宽图').toBeGreaterThan(second.natural.height * 3);
  expectNear(second.img.width, second.content.width, BOUND_TOL, '第二张从 1x 开始');
  expectAspect(second, '第二张 1x'); expectViewWithinContent(second, '第二张 1x');
  await page.keyboard.press('Escape');
  await expect(viewer).toBeHidden();
  await page.getByTestId('answer-photo-input').setInputFiles(await jpeg(ANSWER.width, ANSWER.height, ANSWER.color));
  await expect(page.getByTestId('answer-photo-add')).toContainText('已录 1 张', { timeout: 20_000 });
  await page.getByTestId('item-answer').scrollIntoViewIfNeeded(); await page.getByTestId('item-answer').tap();
  const sheet = page.getByTestId('solution-sheet'); await expect(sheet).toBeVisible();
  const answerPhoto = page.getByTestId('answer-photo'); await expect(answerPhoto).toHaveCount(1);
  const thumb = answerPhoto.getByRole('button', { name: '查看答案照片' }); await expect(thumb).toBeVisible();
  await waitForPresented(page, () => thumb.tap());
  await expect(viewer).toBeVisible(); await expect(img).toHaveAttribute('src', /\/answer-photos\/[^/]+\/image/); await waitLoaded(img);
  const answerBase = await settled(page, g => Math.abs(g.img.width - g.content.width) <= BOUND_TOL);
  expectNear(answerBase.natural.width / answerBase.natural.height, ANSWER.width / ANSWER.height, 0.02, '答案照片宽高比'); expectAspect(answerBase, '答案照片 1x');
  // 用定位器等待叠在答案弹层上的查看器完成入场并可接收鼠标事件。
  await img.dblclick();
  const answerZoom = await settled(page, g => Math.abs(g.img.width - 2 * answerBase.img.width) <= WIDTH_TOL);
  expectNear(answerZoom.img.width, 2 * answerBase.img.width, WIDTH_TOL, '答案照片鼠标双击 2x'); expectAspect(answerZoom, '答案照片 2x');
  await closeViewer(page);
  await expect(sheet).toBeVisible(); await expect(answerPhoto).toBeVisible();
  await expectNoReturnToFrame(page);
  await page.unroute(FULL_IMAGE);
});
