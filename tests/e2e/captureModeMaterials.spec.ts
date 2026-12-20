/**
 * 生产学生空间走材料上传（/s/materials/uploads），多页在这里合成一次提交。
 * 邀请码网关每个用例单独起，不碰 3196 那台共用的旧流程服务器。
 *
 * #111：空闲材料页的「新增」是一个真实文件框，按记住的模式直接打开系统相机/相册，不再先弹单页/多页层。
 * 单页/多页层只从显式模式入口（角标坞的 chip、录入坞的文字链接）打开；层里的「开始」仍是真实文件框。
 * 模式只在文件真正到达时写入；取消选择器不改记住的模式。托盘开着时模式入口禁用，先上传或放弃这组。
 */
import { fork } from 'node:child_process';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test as base, type Page } from '@playwright/test';

const test = base.extend<{ gateway: { base: string; codes: string[] } }>({
  gateway: async ({}, use) => {
    const child = fork(path.resolve('tests/e2e/studentHostServer.ts'), [], {
      execArgv: ['--import', 'tsx'], env: { ...process.env, NODE_ENV: 'test', SEL_AI_MODE: 'mock', SEL_E2E_MATERIAL_CAPTURE: '1' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    try {
      const ready = await new Promise<{ base: string; codes: string[] }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('fixture startup timeout')), 20000);
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.once('exit', () => { clearTimeout(timer); reject(new Error('fixture exited')); });
        child.once('message', message => { clearTimeout(timer); resolve(message as { base: string; codes: string[] }); });
      });
      await use(ready);
    } finally {
      if (child.exitCode === null) await new Promise<void>(resolve => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        if (child.connected) child.send({ stop: true }, () => {}); else child.kill('SIGTERM');
      });
    }
  },
});
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });

const dock = (page: Page) => page.locator('[data-testid="capture-dock"]:visible');
const shot = (name: string): string => test.info().outputPath(`${name}.png`);
/**
 * The visible capture entry: the empty-notebook body entry (#home-capture-input) or, once a tray is
 * open / on the intake page, the dock's #camera-input. Both are the same real file label. Ionic keeps
 * HomePage mounted behind /s/new, so both can count as visible; the active one comes last in the DOM.
 */
const entryInput = (page: Page) => page.locator('#home-capture-input:visible, #camera-input:visible').last();
/** The sheet's 开始 file label (distinct id so it never collides with the always-present dock entry). */
const sheetInput = (page: Page) => page.locator('#capture-start-input');

let shade = 0;
async function jpeg(): Promise<{ name: string; mimeType: string; buffer: Buffer }> {
  shade += 1;
  return { name: `page-${shade}.jpg`, mimeType: 'image/jpeg', buffer: await sharp({ create: { width: 240, height: 320, channels: 3, background: { r: 40 + shade * 30, g: 80, b: 140 } } }).jpeg().toBuffer() };
}

async function enterMaterials(page: Page, gateway: { base: string; codes: string[] }): Promise<void> {
  await page.goto(gateway.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

/** Open the single/multi sheet from the explicit mode control (never from a normal 新增 tap). */
async function openSheet(page: Page): Promise<void> {
  await expect(dock(page)).toHaveAttribute('data-capture-route', 'materials');
  await page.locator('[data-testid="capture-mode-control"]:visible').last().click();
  await expect(page.getByTestId('capture-mode-sheet')).toBeVisible();
}

/** Real tap on a file input. Playwright holds the dialog open until setFiles or Escape. */
async function openChooser(page: Page, selector: string) {
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.locator(selector).click(),
  ]);
  return chooser;
}

async function setCovered(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate(isHidden => {
    const doc = document as Document & { __selVis?: string };
    doc.__selVis = isHidden ? 'hidden' : 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => doc.__selVis ?? 'visible' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => (doc.__selVis ?? 'visible') === 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event(isHidden ? 'blur' : 'focus'));
  }, hidden);
}

test('材料流程的多页一次提交，两张照片共用一个拍摄批次', async ({ page, gateway }) => {
  test.setTimeout(120_000);
  const uploads: string[] = [];
  const legacy: string[] = [];
  await page.route('**/s/materials/uploads', async route => {
    uploads.push(route.request().postDataBuffer()?.toString('latin1') ?? '');
    await route.continue();
  });
  page.on('request', request => { if (request.method() === 'POST' && /\/s\/capture$/.test(request.url())) legacy.push(request.url()); });
  await enterMaterials(page, gateway);
  await expect(dock(page)).toHaveAttribute('data-capture-route', 'materials');
  // #111: a normal tap is a direct file label, not a chooser sheet; no persistent mode bar over the idle list.
  await expect(dock(page)).toHaveAttribute('data-capture-choice', 'direct');
  await expect(page.getByTestId('capture-mode-bar')).toHaveCount(0);
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  await expect(entryInput(page)).toBeAttached();
  await expect(entryInput(page)).not.toHaveAttribute('capture');
  await expect(entryInput(page)).toHaveAttribute('multiple', '');
  const entryBox = await entryInput(page).boundingBox();
  expect(entryBox?.width ?? 0).toBeGreaterThan(40);
  expect(entryBox?.height ?? 0).toBeGreaterThan(40);
  await expect(page.locator('[data-testid="capture-mode-control"]:visible').last()).toContainText('单页');
  await page.screenshot({ path: shot('browser-test-idle-home-mobile') });

  // A normal tap opens the system picker straight away — the mode sheet does not appear.
  const direct = await openChooser(page, '#home-capture-input');
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  await direct.setFiles([]).catch(() => {});

  // The sheet is reached only from the explicit control; its 单页/多页 options are not file inputs.
  await openSheet(page);
  await expect(page.getByTestId('capture-mode-note')).toHaveText('一张纸拍完就用单页');
  let opened = false;
  const mark = () => { opened = true; };
  page.on('filechooser', mark);
  await page.getByTestId('capture-mode-multi').click();
  await expect(page.getByTestId('capture-mode-note')).toHaveText('适用于答题卡与试卷不在一页上的情况');
  await page.getByTestId('capture-mode-single').click();
  await expect(page.getByTestId('capture-mode-note')).toHaveText('一张纸拍完就用单页');
  await page.waitForTimeout(80);
  page.off('filechooser', mark);
  expect(opened, '拍摄模式不是文件框，不该打开系统选择器').toBe(false);
  await page.getByTestId('capture-mode-cancel').click();
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);

  // Choose 多页 and hand a file to 开始 (a real file label): it stages a tray, it does not upload yet.
  await openSheet(page);
  // #252：CaptureModeSheet 原生抽屉抓手、28px 顶部圆角与 ≥44px 单页/多页按钮。
  const sheetMeta = await page.evaluate(() => {
    const sheet = document.querySelector('.capture-choice-sheet') as HTMLElement | null;
    const grabber = document.querySelector('.capture-choice-sheet .sheet-grabber') as HTMLElement | null;
    const single = document.querySelector('[data-testid="capture-mode-single"]') as HTMLElement | null;
    const multi = document.querySelector('[data-testid="capture-mode-multi"]') as HTMLElement | null;
    return {
      topLeftRadius: sheet ? getComputedStyle(sheet).borderTopLeftRadius : '',
      grabberWidth: grabber ? Math.round(grabber.getBoundingClientRect().width) : 0,
      grabberHeight: grabber ? Math.round(grabber.getBoundingClientRect().height) : 0,
      singleH: single ? single.getBoundingClientRect().height : 0,
      multiH: multi ? multi.getBoundingClientRect().height : 0,
    };
  });
  expect(sheetMeta.topLeftRadius).toBe('28px');
  expect(sheetMeta.grabberWidth).toBe(36);
  expect(sheetMeta.grabberHeight).toBe(5);
  expect(sheetMeta.singleH).toBeGreaterThanOrEqual(44);
  expect(sheetMeta.multiH).toBeGreaterThanOrEqual(44);
  await page.getByTestId('capture-mode-multi').click();
  await page.screenshot({ path: shot('browser-test-mode-chooser-mobile') });
  await sheetInput(page).setInputFiles(await jpeg());
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
  expect(uploads).toEqual([]);
  // While the set is open the mode control is disabled with a hint; it never discards or submits the set.
  await expect(page.locator('[data-testid="capture-mode-control"]:visible').last()).toBeDisabled();
  await expect(page.getByTestId('capture-mode-hold')).toHaveText('先上传或放弃这组');
  // Camera and album append to the open set through the dock entry.
  await entryInput(page).setInputFiles(await jpeg());
  await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
  // #252：多页托盘内按钮全部 ≥44×44px 且邻接按钮互不重叠。
  const trayHitCheck = await page.evaluate(() => {
    const boxOf = (el: Element | null) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const overlaps = (a: NonNullable<ReturnType<typeof boxOf>>, b: NonNullable<ReturnType<typeof boxOf>>) =>
      Math.min(a.right, b.right) > Math.max(a.left, b.left) + 0.5 &&
      Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) + 0.5;
    const discard = boxOf(document.querySelector('[data-testid="capture-set-discard"]'));
    const done = boxOf(document.querySelector('[data-testid="capture-set-done"]'));
    const del = boxOf(document.querySelector('[data-testid="capture-page-delete"]'));
    const kinds = [...document.querySelectorAll('.capture-film li:first-child .capture-kinds button')].map(el => boxOf(el));
    const kindPair = kinds.length === 2 && kinds[0] && kinds[1] ? { k0: kinds[0], k1: kinds[1], overlaps: overlaps(kinds[0], kinds[1]) } : null;
    return {
      discard,
      done,
      del,
      kindPair,
      headOverlaps: !!(discard && done && overlaps(discard, done)),
      delOverlapsKinds: !!(del && kinds[0] && kinds[1] && (overlaps(del, kinds[0]) || overlaps(del, kinds[1]))),
    };
  });
  expect(trayHitCheck.discard?.width).toBeGreaterThanOrEqual(44);
  expect(trayHitCheck.discard?.height).toBeGreaterThanOrEqual(44);
  expect(trayHitCheck.done?.width).toBeGreaterThanOrEqual(44);
  expect(trayHitCheck.done?.height).toBeGreaterThanOrEqual(44);
  expect(trayHitCheck.del?.width).toBeGreaterThanOrEqual(44);
  expect(trayHitCheck.del?.height).toBeGreaterThanOrEqual(44);
  expect(trayHitCheck.kindPair?.k0.width).toBeGreaterThanOrEqual(44);
  expect(trayHitCheck.kindPair?.k0.height).toBeGreaterThanOrEqual(44);
  expect(trayHitCheck.kindPair?.k1.width).toBeGreaterThanOrEqual(44);
  expect(trayHitCheck.kindPair?.k1.height).toBeGreaterThanOrEqual(44);
  expect(trayHitCheck.headOverlaps).toBe(false);
  expect(trayHitCheck.kindPair?.overlaps).toBe(false);
  expect(trayHitCheck.delOverlapsKinds).toBe(false);
  await page.screenshot({ path: shot('browser-test-multipage-tray-mobile') });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.screenshot({ path: shot('browser-test-multipage-tray-desktop') });
  await page.getByTestId('capture-page').nth(0).getByRole('button', { name: '试卷' }).click();
  await page.getByTestId('capture-page').nth(1).getByRole('button', { name: '答题卡' }).click();
  await page.getByTestId('capture-page-delete').first().click();
  await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
  await page.getByTestId('capture-set-discard').click();
  await expect(page.getByTestId('capture-tray')).toHaveCount(0);
  await expect(dock(page)).toHaveAttribute('data-capture-choice', 'direct');
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  await expect(entryInput(page)).toBeAttached();
  await expect(page.locator('[data-testid="capture-mode-control"]:visible').last()).toBeEnabled();
  await page.screenshot({ path: shot('browser-test-idle-home-desktop') });

  // Stage a fresh two-page set and finish it: one submission, shared capture id, numbered multi hints.
  await page.setViewportSize({ width: 390, height: 844 });
  await openSheet(page);
  await page.getByTestId('capture-mode-multi').click();
  await sheetInput(page).setInputFiles(await jpeg());
  // Let the tray render before the next pick, as a real second tap would.
  await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
  await entryInput(page).setInputFiles(await jpeg());
  await page.getByTestId('capture-page').nth(1).getByRole('button', { name: '答题卡' }).click();
  expect(uploads).toEqual([]);
  await page.getByTestId('capture-set-done').click();
  await expect.poll(() => uploads.length, { timeout: 20_000 }).toBe(2);
  expect(legacy).toEqual([]);
  expect(uploads.every(body => body.includes('"captureMode":"multi"'))).toBe(true);
  expect(uploads.some(body => body.includes('"pageIndex":1'))).toBe(true);
  expect(uploads.some(body => body.includes('"pageIndex":2'))).toBe(true);
  expect(uploads.some(body => body.includes('"pageKind":"answer_sheet"'))).toBe(true);
  const captureIds = uploads.map(body => body.match(/cap_[0-9a-f]{16}/)?.[0]);
  expect(captureIds[0]).toBeTruthy();
  expect(captureIds[1]).toBe(captureIds[0]);
  await expect(page.locator('section.intake-question, section.intake-photo').first()).toBeVisible({ timeout: 30_000 });
});

test('默认单页直接上传，相册同模式；录入页不常驻模式条，托盘开着时模式入口禁用', async ({ page, gateway }) => {
  test.setTimeout(90_000);
  const uploads: string[] = [];
  await page.route('**/s/materials/uploads', async route => {
    uploads.push(route.request().postDataBuffer()?.toString('latin1') ?? '');
    await route.continue();
  });
  await enterMaterials(page, gateway);
  await expect(dock(page)).toHaveAttribute('data-capture-choice', 'direct');
  // First use defaults to single: a direct album-style pick uploads as separate single pages, no sheet.
  const albumSingle = entryInput(page);
  await expect(albumSingle).toHaveAttribute('multiple', '');
  await expect(albumSingle).not.toHaveAttribute('capture');
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    albumSingle.click(),
  ]);
  expect(chooser.isMultiple()).toBe(true);
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  await chooser.setFiles(await jpeg());
  await expect.poll(() => uploads.length, { timeout: 20_000 }).toBe(1);
  expect(uploads[0]).toContain('"captureMode":"single"');
  expect(uploads[0]).not.toContain('"pageIndex"');
  await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');
  expect(await page.evaluate(() => localStorage.getItem('sel-capture-mode'))).toBe('single');
  const inline = page.locator('.capture-inline');
  await expect(inline).toHaveAttribute('data-capture-choice', 'direct');
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  await expect(inline.getByTestId('capture-mode-bar')).toHaveCount(0);
  await expect(inline.locator('[data-testid="capture-mode-control"]')).toContainText('单页');

  // Switch to multi through the inline control, stage a page, and confirm the control locks on the open tray.
  await inline.locator('[data-testid="capture-mode-control"]').click();
  await expect(page.getByTestId('capture-mode-sheet')).toBeVisible();
  await page.getByTestId('capture-mode-multi').click();
  await sheetInput(page).setInputFiles(await jpeg());
  await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
  await expect(uploads).toHaveLength(1);
  await expect(inline.locator('[data-testid="capture-mode-control"]')).toBeDisabled();
  await expect(page.getByTestId('capture-mode-hold')).toHaveText('先上传或放弃这组');
  // A disabled control cannot open the sheet or change the set; appending still works.
  await inline.locator('[data-testid="capture-mode-control"]').click({ force: true });
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
  await entryInput(page).setInputFiles(await jpeg());
  await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
  await page.getByTestId('capture-set-discard').click();
  await expect(page.getByTestId('capture-tray')).toHaveCount(0);
  await expect(inline).toHaveAttribute('data-capture-choice', 'direct');
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  await expect(inline.getByTestId('capture-mode-bar')).toHaveCount(0);
  expect(uploads).toHaveLength(1);
});

test('打开选择器之后材料路由才返回：记住的多页在文件到达时进托盘', async ({ page, gateway }) => {
  test.setTimeout(90_000);
  const uploads: string[] = [];
  await page.addInitScript(() => localStorage.setItem('sel-capture-mode', 'multi'));
  let release = (): void => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/s/api/upload', async route => { await gate; await route.continue(); });
  await page.route('**/s/materials/uploads', async route => {
    uploads.push(route.request().postDataBuffer()?.toString('latin1') ?? '');
    await route.continue();
  });
  await enterMaterials(page, gateway);
  // Do not wait for the route: that wait hides this race. The entry is a direct label while pending.
  await expect(dock(page)).toHaveAttribute('data-capture-route', 'pending');
  await expect(dock(page)).toHaveAttribute('data-capture-choice', 'direct');
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  await expect(entryInput(page)).toBeAttached();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    entryInput(page).click(),
  ]);
  release();
  await expect(dock(page)).toHaveAttribute('data-capture-route', 'materials');
  await expect(entryInput(page)).toBeAttached();
  await chooser.setFiles(await jpeg());
  // #111: the route resolved to materials, so the remembered multi stages a tray instead of a single upload.
  await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
  expect(uploads).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem('sel-capture-mode'))).toBe('multi');
  await expect.poll(() => new URL(page.url()).pathname).not.toBe('/s/new');
});

test('文件到达才记住模式，取消系统选择器不改记住的模式', async ({ page, gateway }) => {
  test.setTimeout(90_000);
  await enterMaterials(page, gateway);
  await expect(dock(page)).toHaveAttribute('data-capture-choice', 'direct');
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  // Establish a remembered multi by actually delivering a file in multi mode.
  await openSheet(page);
  await page.getByTestId('capture-mode-multi').click();
  await sheetInput(page).setInputFiles(await jpeg());
  await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
  expect(await page.evaluate(() => localStorage.getItem('sel-capture-mode'))).toBe('multi');
  await page.getByTestId('capture-set-discard').click();
  await expect(page.getByTestId('capture-tray')).toHaveCount(0);

  // Open a single-mode picker from the sheet and cancel it: the remembered multi must survive.
  await openSheet(page);
  await page.getByTestId('capture-mode-single').click();
  const chooser = await openChooser(page, '#capture-start-input');
  await page.keyboard.press('Escape');
  await chooser.setFiles([]).catch(() => {});
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  await expect(page.getByTestId('capture-tray')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('sel-capture-mode'))).toBe('multi');
  await page.reload();
  await expect(dock(page)).toHaveAttribute('data-capture-choice', 'direct');
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  await expect(page.getByTestId('capture-tray')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('sel-capture-mode'))).toBe('multi');
  // A remembered multi still opens the tray directly on a normal tap after reload.
  await entryInput(page).setInputFiles(await jpeg());
  await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
});

const ANDROID_SHELL = 'Mozilla/5.0 (Linux; U; Android 14; zh-cn; 23013RK75C Build/UKQ1.230804.001) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/118.0.0.0 Mobile Safari/537.36 XiaoMi/MiuiBrowser/18.4.30';
/** Matches client/src/lib/chooserWatch.ts. Android with no cover ends the lease after this. */
const NO_COVER_MS = 2000;
/** Matches PICKER_RETURN_GRACE_MS. A late change inside this window must beat focus/visibility. */
const RETURN_GRACE_MS = 1000;

test('页面重新可见后，迟到的 change 仍能送出照片，空等超过宽限才算取消', async ({ page, gateway }) => {
  test.setTimeout(90_000);
  let release = (): void => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/s/api/upload', async route => { await gate; await route.continue(); });
  await enterMaterials(page, gateway);
  await expect(dock(page)).toHaveAttribute('data-capture-route', 'pending');
  const chooser = await openChooser(page, '#home-capture-input');
  release();
  await expect(dock(page)).toHaveAttribute('data-capture-route', 'materials');
  await expect(entryInput(page)).toBeAttached();
  await setCovered(page, true);
  await setCovered(page, false);
  await page.waitForTimeout(250);
  await expect(entryInput(page)).toBeAttached();
  await chooser.setFiles(await jpeg());
  await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');
});

test('选择器盖住页面后又露出、且没有文件，宽限结束后才算取消并收起模式层', async ({ page, gateway }) => {
  test.setTimeout(90_000);
  await enterMaterials(page, gateway);
  await openSheet(page);
  await page.getByTestId('capture-mode-multi').click();
  const chooser = await openChooser(page, '#capture-start-input');
  await setCovered(page, true);
  await setCovered(page, false);
  await page.waitForTimeout(250);
  // The parked sheet keeps the tapped 开始 input alive while the picker may still return a file.
  await expect(sheetInput(page)).toBeAttached();
  await page.waitForTimeout(RETURN_GRACE_MS + 400);
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  await expect(sheetInput(page)).toHaveCount(0);
  await expect(page.getByTestId('capture-tray')).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).pathname).not.toBe('/s/new');
  await chooser.setFiles([]).catch(() => {});
});

test('非安卓页面一直可见时，两秒内不放开租约；cancel 事件会放开', async ({ page, gateway }) => {
  test.setTimeout(90_000);
  await enterMaterials(page, gateway);
  await openSheet(page);
  await page.getByTestId('capture-mode-multi').click();
  const chooser = await openChooser(page, '#capture-start-input');
  await page.waitForTimeout(NO_COVER_MS + 400);
  await expect(sheetInput(page)).toBeAttached();
  await sheetInput(page).evaluate((input: HTMLInputElement) => input.dispatchEvent(new Event('cancel', { bubbles: true })));
  await expect(sheetInput(page)).toHaveCount(0);
  await expect(page.getByTestId('capture-tray')).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).pathname).not.toBe('/s/new');
  await chooser.setFiles([]).catch(() => {});
});

test.describe('安卓壳没有盖住页面', () => {
  test.use({ userAgent: ANDROID_SHELL });
  test('点了输入框但页面从未被盖住，宽限后放开租约，不把没打开的选择器一直占着', async ({ page, gateway }) => {
    test.setTimeout(90_000);
    await enterMaterials(page, gateway);
    await openSheet(page);
    await page.getByTestId('capture-mode-multi').click();
    const chooser = await openChooser(page, '#capture-start-input');
    await expect(sheetInput(page)).toBeAttached();
    await page.waitForTimeout(NO_COVER_MS + 400);
    await expect(sheetInput(page)).toHaveCount(0);
    await expect(page.getByTestId('capture-tray')).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).pathname).not.toBe('/s/new');
    await chooser.setFiles([]).catch(() => {});
  });
});

test('取消选择器后离开再回来，不会自己弹出系统选择器', async ({ page, gateway }) => {
  test.setTimeout(90_000);
  await enterMaterials(page, gateway);
  await expect(dock(page)).toHaveAttribute('data-capture-choice', 'direct');
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  await openSheet(page);
  const chooser = await openChooser(page, '#capture-start-input');
  await page.keyboard.press('Escape');
  await chooser.setFiles([]).catch(() => {});
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  await page.getByTestId('settings-link').click();
  await expect.poll(() => new URL(page.url()).pathname).toBe('/s/me');
  await page.goBack();
  await expect(dock(page)).toBeVisible();
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
});

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

test.describe('手机入口不按系统拆开', () => {
  for (const [name, ua] of [
    ['iPhone', IPHONE],
    ['Android', ANDROID_SHELL],
  ] as const) {
    test.describe(name, () => {
      test.use({ userAgent: ua });
      test('只有一个「新增」，直接拍；模式入口选多页后再拍', async ({ page, gateway }) => {
        test.setTimeout(90_000);
        await enterMaterials(page, gateway);
        await expect(dock(page)).toHaveAttribute('data-capture-choice', 'direct');
        await expect(page.locator('[data-testid="capture-add"]:visible').last()).toHaveText('新增');
        await expect(entryInput(page)).toBeAttached();
        await expect(page.locator('#library-input')).toHaveCount(0);
        // A normal tap opens the picker directly, no sheet.
        const direct = await openChooser(page, '#home-capture-input');
        expect(direct.isMultiple()).toBe(true);
        await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
        await direct.setFiles([]).catch(() => {});
        // The mode control opens the sheet; choosing 多页 and handing a file to 开始 stages a tray.
        await openSheet(page);
        let opened = false;
        page.on('filechooser', () => { opened = true; });
        await page.getByTestId('capture-mode-multi').click();
        await page.waitForTimeout(150);
        expect(opened).toBe(false);
        await sheetInput(page).setInputFiles(await jpeg());
        await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
        await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
        await page.screenshot({ path: shot(`${name}-mode-then-tray`) });
      });
    });
  }
});

test('托盘开着时点开的输入框，迟到的文件仍并进这一组', async ({ page, gateway }) => {
  test.setTimeout(90_000);
  await enterMaterials(page, gateway);
  await openSheet(page);
  await page.getByTestId('capture-mode-multi').click();
  await sheetInput(page).setInputFiles(await jpeg());
  await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
  // The dock entry stays a real label on an open tray; a file picked from it appends to the same set.
  const chooser = await openChooser(page, '#camera-input');
  await expect(entryInput(page)).toBeAttached();
  await chooser.setFiles(await jpeg());
  await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
  await expect.poll(() => new URL(page.url()).pathname).not.toBe('/s/new');
});
