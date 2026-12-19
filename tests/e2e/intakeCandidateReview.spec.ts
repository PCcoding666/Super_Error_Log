/** Intake candidates: select a source page, keep hidden picks, review details without saving, and the bottom 完成 button saving unsubmitted picks. Synthetic pages only. */
import { fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test, type Page } from '@playwright/test';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';

test.use({ viewport: { width: 360, height: 640 }, serviceWorkers: 'block' });

const shots = '/opt/cursor/artifacts';

async function screenshot(page: Page, name: string): Promise<void> {
  if (!fs.existsSync('/opt/cursor')) return;
  fs.mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, name) });
}

async function jpeg(color: { r: number; g: number; b: number }): Promise<{ name: string; mimeType: string; buffer: Buffer }> {
  return { name: 'synthetic.jpg', mimeType: 'image/jpeg', buffer: await sharp({ create: { width: 240, height: 320, channels: 3, background: color } }).jpeg().toBuffer() };
}

async function login(page: Page, base: string, code: string): Promise<void> {
  await page.goto(base + '/s/');
  await page.getByLabel('12 位邀请码').fill(code);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await expect(page.getByRole('heading', { name: '你现在读初中还是高中？' })).toBeVisible();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

async function uploadOne(page: Page, file: { name: string; mimeType: string; buffer: Buffer }, fromIntake: boolean): Promise<void> {
  // #111：「新增」始终是一个真实文件框（默认单页），直接把文件交给它，不先弹模式层。
  // 空错题本时入口在页身（#home-capture-input），录入页在坞上（#camera-input）。
  await page.locator('#home-capture-input:visible, #camera-input:visible').last().setInputFiles(file);
  if (!fromIntake) await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');
}

async function scrollTop(page: Page): Promise<number> {
  return page.locator('ion-content.intake').evaluate(async element => {
    const content = element as HTMLElement & { getScrollElement: () => Promise<HTMLElement> };
    return (await content.getScrollElement()).scrollTop;
  });
}

test('students can select one source page and review an unsaved candidate without losing filter, selection or scroll', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const long = `1. PAGE-A-ONE ${'甲'.repeat(80)}`;
  const g = await materialGateway({ pages: [
    { parts: [
      { role: 'question', number: '1', text: long },
      { role: 'student_work', number: '1', text: 'PAGE-A-WORK' },
      { role: 'teacher_mark', number: '1', text: '已阅 PAGE-A-MARK' },
      { role: 'reference_answer', number: '1', text: 'PAGE-A-ANSWER' },
      { role: 'question', number: '2', text: '2. PAGE-A-TWO 看不清的式子', check: 'low', uncertainties: ['blurry'] },
    ] },
    { parts: [
      { role: 'question', number: '8', text: '8. PAGE-B-ONE 计算 9+9。' },
      { role: 'question', number: '10', text: '10. PAGE-B-TWO 计算 8+8。' },
      { role: 'question', number: '11', text: '11. PAGE-B-THREE 计算 7+7。' },
      { role: 'question', number: '12', text: '12. PAGE-B-FOUR 计算 6+6。' },
    ] },
    { parts: [
      { role: 'question', number: '9', text: '9. PAGE-C-AUTO' },
      { role: 'teacher_mark', number: '9', text: '×' },
    ] },
  ] });
  const selectPosts: string[] = [];
  const imageUrls: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && /\/intake\/photos\/[^/]+\/select$/.test(new URL(request.url()).pathname)) selectPosts.push(request.postData() ?? '');
    if (request.resourceType() === 'image') imageUrls.push(request.url());
  });
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadOne(page, await jpeg({ r: 210, g: 220, b: 230 }), false);
    await uploadOne(page, await jpeg({ r: 180, g: 210, b: 190 }), true);
    await uploadOne(page, await jpeg({ r: 230, g: 190, b: 190 }), true);
    await expect.poll(async () => (await g.snapshot()).material_job!.every(job => !['running', 'queued'].includes(String(job.state)))).toBe(true);
    await expect(page.getByText('PAGE-A-ONE').first()).toBeVisible({ timeout: 20_000 });
    const pageA = page.locator('section.intake-photo', { hasText: 'PAGE-A-ONE' });
    const pageB = page.locator('section.intake-photo', { hasText: 'PAGE-B-ONE' });
    const saved = page.locator('section.intake-photo', { hasText: 'PAGE-C-AUTO' });
    // #216: page C's cross no longer files itself — it is offered, preselected. File it explicitly
    // so the rest of this test still exercises the filed-row presentation.
    await expect(saved.getByTestId('pick-candidate')).toHaveCount(1, { timeout: 20_000 });
    await expect(saved.getByTestId('pick-checkbox')).toBeChecked();
    await saved.getByTestId('pick-submit').click();
    await expect(saved.getByTestId('intake-question')).toHaveCount(1, { timeout: 20_000 });
    selectPosts.length = 0;
    await expect(pageA.getByTestId('pick-candidate')).toHaveCount(2);
    await expect(pageB.getByTestId('pick-candidate')).toHaveCount(4);
    await expect(saved.getByTestId('pick-page')).toHaveCount(0);
    await expect(saved.getByTestId('pick-candidate')).toHaveCount(0);
    await expect(page.getByTestId('intake-selected')).toHaveText('已选 0 题');

    // #292: at 360 the stem column is ≥250 CSS px, and the checkbox / 查看详情 hit areas are
    // separate ≥44×44 targets that do not overlap.
    const stemBox = await pageA.getByTestId('intake-excerpt').first().boundingBox();
    expect(stemBox).toBeTruthy();
    expect(stemBox!.width).toBeGreaterThanOrEqual(250);
    const checkbox = pageA.getByTestId('pick-checkbox').first().boundingBox();
    const detail = pageA.getByTestId('candidate-detail').first().boundingBox();
    const [checkBox, detailBox] = await Promise.all([checkbox, detail]);
    expect(checkBox!.width).toBeGreaterThanOrEqual(44);
    expect(checkBox!.height).toBeGreaterThanOrEqual(44);
    expect(detailBox!.width).toBeGreaterThanOrEqual(44);
    expect(detailBox!.height).toBeGreaterThanOrEqual(44);
    expect(checkBox!.x + checkBox!.width).toBeLessThanOrEqual(detailBox!.x + 1);
    // #292: single delete moved into the detail; no inline row delete remains.
    await expect(pageA.getByTestId('candidate-delete')).toHaveCount(0);

    await pageA.getByTestId('pick-checkbox').first().focus();
    await page.keyboard.press('Tab');
    await expect(pageA.getByTestId('candidate-detail').first()).toBeFocused();

    const jobsBefore = (await g.snapshot()).material_job!.length;
    await pageA.getByRole('button', { name: '查看第 1 题的详情' }).click();
    const sheet = page.getByTestId('candidate-detail-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText('甲'.repeat(70));
    const content = sheet.locator('ion-content');
    const card = sheet.locator('.sheet-card').first();
    await expect(content).toHaveCSS('--background', '#f2f2f7');
    await expect(card).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(card).toHaveCSS('border-radius', '24px');
    await expect(sheet).toContainText('PAGE-A-WORK');
    await expect(sheet).toContainText('已阅 PAGE-A-MARK');
    await expect(sheet).toContainText('PAGE-A-ANSWER');
    await expect(sheet).toContainText('照片里的');
    await expect(sheet.getByRole('button', { name: /生成|问 AI/ })).toHaveCount(0);
    await expect(sheet.locator('img[alt="题目裁图"]')).toBeVisible();
    await expect(sheet.locator('img[alt="来源页"]')).toHaveCount(0);
    await expect.poll(async () => sheet.locator('img[alt="题目裁图"]').getAttribute('src')).toContain('s=big');
    const rawOriginal = (url: string): boolean => {
      const parsed = new URL(url);
      return /\/materials\/assets\/[^/]+\/image$/.test(parsed.pathname) && !parsed.searchParams.has('s');
    };
    expect(imageUrls.filter(rawOriginal)).toEqual([]);
    await sheet.getByTestId('candidate-source-toggle').click();
    await expect(sheet.locator('img[alt="来源页"]')).toBeVisible();
    await expect(sheet.locator('img[alt="来源页"]')).toHaveAttribute('src', /[?&]s=big(?:&|$)/);
    await expect(sheet.getByRole('link', { name: '查看原图' })).toHaveAttribute('href', /\/materials\/assets\/[^/]+\/image$/);
    expect(imageUrls.filter(rawOriginal)).toEqual([]);
    await expect(sheet.getByRole('checkbox', { name: '勾选这道题' })).not.toBeChecked();
    expect(selectPosts).toEqual([]);
    expect((await g.snapshot()).material_job).toHaveLength(jobsBefore);
    await screenshot(page, 'intake-detail-light.png');
    await page.getByTestId('candidate-detail-close').click();
    await expect(sheet).toBeHidden();
    await expect(pageA.getByRole('checkbox', { name: '选择第 1 题' })).not.toBeChecked();

    await pageA.getByRole('button', { name: '查看第 1 题的详情' }).click();
    await expect(sheet).toContainText('PAGE-A-ANSWER');
    await page.getByTestId('candidate-detail-close').click();
    await expect(sheet).toBeHidden();

    await pageA.getByRole('button', { name: '查看第 2 题的详情' }).click();
    await expect(sheet.getByTestId('candidate-uncertain')).toHaveCount(0);
    await expect(sheet).not.toContainText('不确定');
    await expect(sheet.getByTestId('candidate-judgment-empty')).toHaveText('还没有答案或判断。');
    await expect(sheet).not.toContainText('blurry');
    await expect(sheet).not.toContainText('PAGE-A-ANSWER');
    await page.getByTestId('detail-select').click();
    await page.getByTestId('candidate-detail-close').click();
    await expect(pageA.getByRole('checkbox', { name: '选择第 2 题' })).toBeChecked();
    await expect(pageA.getByRole('checkbox', { name: '选择第 1 题' })).not.toBeChecked();
    expect(selectPosts).toEqual([]);

    await pageA.getByTestId('pick-page').click();
    await expect(pageA.getByTestId('pick-page')).toHaveText('取消全选');
    await expect(pageA.getByTestId('pick-page')).toHaveAttribute('aria-pressed', 'true');
    await expect(pageA.getByRole('checkbox', { name: '选择第 1 题' })).toBeChecked();
    await expect(pageA.getByRole('checkbox', { name: '选择第 2 题' })).toBeChecked();
    for (const box of await pageB.getByTestId('pick-checkbox').all()) await expect(box).not.toBeChecked();
    await screenshot(page, 'intake-candidates-light.png');
    await pageA.getByRole('checkbox', { name: '选择第 2 题' }).click();
    await expect(pageA.getByTestId('pick-page')).toHaveText('全选本页');
    await expect(pageA.getByTestId('pick-page')).toHaveAttribute('aria-pressed', 'mixed');
    await pageA.getByTestId('pick-page').click();
    await expect(pageA.getByTestId('pick-page')).toHaveText('取消全选');
    await pageA.getByTestId('pick-page').click();
    await expect(pageA.getByRole('checkbox', { name: '选择第 1 题' })).not.toBeChecked();
    await expect(pageA.getByRole('checkbox', { name: '选择第 2 题' })).not.toBeChecked();
    for (const box of await pageB.getByTestId('pick-checkbox').all()) await expect(box).not.toBeChecked();

    await pageB.getByRole('checkbox', { name: '选择第 8 题' }).click();
    await expect(page.getByTestId('intake-selected')).toHaveText('已选 1 题');
    await page.getByTestId('day-filter-toggle').click();
    const today = await page.getByTestId('day-filter-date').inputValue();
    await pageB.getByRole('button', { name: '查看第 8 题的详情' }).click();
    await expect(sheet).toContainText('PAGE-B-ONE');
    await expect(sheet.getByTestId('candidate-stem-empty')).toHaveCount(0);
    await page.getByTestId('candidate-detail-close').click();
    await expect(page.getByTestId('day-filter-date')).toHaveValue(today);
    await expect(page.getByTestId('day-filter-date')).toBeVisible();
    await expect(pageB.getByRole('checkbox', { name: '选择第 8 题' })).toBeChecked();

    const detailButton = pageA.getByRole('button', { name: '查看第 1 题的详情' });
    await detailButton.scrollIntoViewIfNeeded();
    const before = await scrollTop(page);
    expect(before).toBeGreaterThan(40);
    await detailButton.click();
    await expect(sheet).toBeVisible();
    await page.getByTestId('candidate-detail-close').click();
    await expect(sheet).toBeHidden();
    await expect.poll(async () => Math.abs(await scrollTop(page) - before)).toBeLessThan(5);
    await expect(page.getByTestId('day-filter-date')).toHaveValue(today);

    await page.getByTestId('day-filter-date').fill('2020-01-01');
    await expect(page.getByTestId('day-filter-empty')).toBeVisible();
    await expect(page.getByTestId('pick-page')).toHaveCount(0);
    await expect(page.getByTestId('intake-selected')).toHaveText('已选 1 题（其中 1 题不在当前列表，仍会保留）');
    await page.getByTestId('day-filter-date').fill(today);
    await expect(pageB.getByRole('checkbox', { name: '选择第 8 题' })).toBeChecked();
    await pageA.getByTestId('pick-page').click();
    await expect(pageA.getByRole('checkbox', { name: '选择第 1 题' })).toBeChecked();
    await expect(pageA.getByRole('checkbox', { name: '选择第 2 题' })).toBeChecked();
    await expect(pageB.getByRole('checkbox', { name: '选择第 8 题' })).toBeChecked();
    await expect(pageB.getByRole('checkbox', { name: '选择第 10 题' })).not.toBeChecked();
    await pageA.getByTestId('pick-page').click();
    await expect(pageA.getByRole('checkbox', { name: '选择第 1 题' })).not.toBeChecked();
    await expect(pageA.getByRole('checkbox', { name: '选择第 2 题' })).not.toBeChecked();
    await expect(pageB.getByRole('checkbox', { name: '选择第 8 题' })).toBeChecked();
    await expect(page.getByTestId('intake-selected')).toHaveText('已选 1 题');

    await page.emulateMedia({ colorScheme: 'dark' });
    await pageA.getByRole('button', { name: '查看第 1 题的详情' }).click();
    await expect(sheet).toBeVisible();
    await expect(content).toHaveCSS('--background', '#1c1c1e');
    await expect(card).toHaveCSS('background-color', 'rgb(44, 44, 46)');
    const toolbar = sheet.locator('ion-toolbar');
    await expect(toolbar).not.toHaveCSS('backdrop-filter', 'none');
    await page.emulateMedia({ contrast: 'more' });
    await expect(toolbar).toHaveCSS('--background', '#1c1c1e');
    await expect(toolbar).toHaveCSS('backdrop-filter', 'none');
    await page.emulateMedia({ contrast: 'no-preference' });
    const colors = await sheet.locator('h2').evaluate(element => {
      const color = getComputedStyle(element).color;
      let node: Element | null = element;
      let background = '';
      while (node) {
        const value = getComputedStyle(node).backgroundColor;
        if (value && value !== 'rgba(0, 0, 0, 0)' && value !== 'transparent') { background = value; break; }
        node = node.parentElement;
      }
      return { color, background };
    });
    const text = colors.color.match(/\d+/g)?.slice(0, 3).map(Number) ?? [];
    expect(Math.max(...text)).toBeGreaterThan(180);
    await screenshot(page, 'intake-detail-dark.png');
    await page.getByTestId('candidate-detail-close').click();

    const row = (await g.snapshot()).material_question!.find(question => question.number === '8')!;
    const detailPath = `/s/api/intake/candidates/${row.id}?revision=${row.revision}`;
    const own = await page.evaluate(async path => {
      const response = await fetch(path, { headers: { accept: 'application/json' } });
      return { status: response.status, text: await response.text() };
    }, detailPath);
    expect(own.status).toBe(200);
    expect(own.text).toContain('PAGE-B-ONE');
    const stale = await page.evaluate(async path => {
      const response = await fetch(path, { headers: { accept: 'application/json' } });
      return { status: response.status, text: await response.text() };
    }, `/s/api/intake/candidates/${row.id}?revision=${Number(row.revision) + 1}`);
    expect(stale.status).toBe(409);
    expect(stale.text).not.toContain('PAGE-B-ONE');
    const other = await browser.newContext();
    const otherPage = await other.newPage();
    try {
      await login(otherPage, g.base, g.codes[1]!);
      const foreign = await otherPage.evaluate(async path => {
        const response = await fetch(path, { headers: { accept: 'application/json' } });
        return { status: response.status, text: await response.text() };
      }, detailPath);
      expect(foreign.status).toBe(404);
      expect(foreign.text).not.toContain('PAGE-B-ONE');
    } finally { await other.close(); }
    const anonymous = await fetch(g.base + detailPath, { headers: { accept: 'application/json' }, redirect: 'manual' });
    expect(await anonymous.text()).not.toContain('PAGE-B-ONE');

    expect(selectPosts).toEqual([]);
    await pageB.getByTestId('pick-submit').click();
    await expect.poll(() => selectPosts.length).toBe(1);
    expect(selectPosts[0]).toContain(String(row.id));
    await expect(pageB.getByRole('checkbox', { name: '选择第 8 题' })).toHaveCount(0);
    await expect(pageA.getByTestId('pick-candidate')).toHaveCount(2);
  } finally { await g.close(); }
});

test('a legacy candidate opens details from the crop it already has and does not pretend to know the answer', async ({ page }) => {
  test.setTimeout(90_000);
  const port = 3188;
  const controlPort = 3189;
  const child: ChildProcess = fork(path.resolve('tests/e2e/webClientServer.ts'), [], {
    execArgv: ['--import', 'tsx'],
    env: { ...process.env, SEL_WEB_E2E_PORT: String(port), SEL_WEB_E2E_CONTROL_PORT: String(controlPort), SEL_AI_MODE: 'mock', NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let log = '';
  child.stdout?.on('data', chunk => { log += String(chunk); });
  child.stderr?.on('data', chunk => { log += String(chunk); });
  const base = `http://127.0.0.1:${port}`;
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 10_000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      child.kill('SIGTERM');
    });
  };
  try {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(log);
      try {
        if ((await fetch(`${base}/s/manifest.webmanifest`)).ok) break;
      } catch { /* still booting */ }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (!(await fetch(`${base}/s/manifest.webmanifest`)).ok) throw new Error(log || 'legacy fixture did not start');
    const { link } = await (await fetch(`http://127.0.0.1:${controlPort}/pairing-link`)).json() as { link: string };
    await page.goto(link.replace('https://study.pccoding666.com', base));
    await page.getByTestId('next-step-primary').click();
    await page.waitForURL(/\/s\/\?paired=1$/);
    await expect(page.locator('[data-testid="capture-dock"]:visible')).toHaveAttribute('data-capture-route', 'legacy');
    await page.locator('[data-testid="capture-add"]:visible input').setInputFiles(await jpeg({ r: 176, g: 211, b: 224 }));
    await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');
    const unmarked = page.locator('section.intake-photo[data-state="needsPick"]');
    await expect(unmarked.getByTestId('pick-candidate')).toHaveCount(3, { timeout: 40_000 });
    // #292: legacy rows have no stem text — each offers its readable crop on its own line.
    await expect(unmarked.getByTestId('intake-crop')).toHaveCount(3);
    const posts: string[] = [];
    page.on('request', request => { if (request.method() === 'POST') posts.push(new URL(request.url()).pathname); });
    await unmarked.getByRole('button', { name: '查看第 4 题的详情' }).click();
    const sheet = page.getByTestId('candidate-detail-sheet');
    await expect(sheet.getByTestId('candidate-stem-empty')).toHaveText('还没有读出题目文字。');
    await expect(sheet.getByTestId('candidate-judgment-empty')).toHaveText('还没有答案或判断。');
    await expect(sheet.getByTestId('candidate-traces-empty')).toBeVisible();
    await expect(sheet.locator('img[alt="题目裁图"]')).toBeVisible();
    await expect(sheet.locator('img[alt="来源页"]')).toBeVisible();
    await expect(sheet.getByRole('checkbox', { name: '勾选这道题' })).not.toBeChecked();
    await expect(sheet).not.toContainText('讲解视频');
    await screenshot(page, 'intake-detail-legacy.png');
    await page.getByTestId('candidate-detail-close').click();
    await expect(sheet).toBeHidden();
    await expect(unmarked.getByRole('checkbox', { name: '选择第 4 题' })).not.toBeChecked();
    expect(posts.filter(pathname => pathname.includes('/select'))).toEqual([]);
    await unmarked.getByTestId('pick-page').click();
    await expect(unmarked.getByTestId('pick-page')).toHaveText('取消全选');
    await expect(unmarked.getByRole('checkbox')).toHaveCount(3);
    for (const box of await unmarked.getByRole('checkbox').all()) await expect(box).toBeChecked();
    await unmarked.getByTestId('pick-page').click();
    for (const box of await unmarked.getByRole('checkbox').all()) await expect(box).not.toBeChecked();
  } finally { await stop(); }
});

/** Issue #126: the bottom primary button must save unsubmitted picks before finishing the batch. */
function trackSelects(page: Page): string[] {
  const posts: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && /\/intake\/photos\/[^/]+\/select$/.test(new URL(request.url()).pathname)) posts.push(new URL(request.url()).pathname);
  });
  return posts;
}

async function toastText(page: Page): Promise<string> {
  const toasts = page.locator('ion-toast');
  const messages: string[] = [];
  for (let index = 0; index < await toasts.count(); index += 1) messages.push(await toasts.nth(index).evaluate(element => (element as { message?: string }).message ?? ''));
  return messages.join('\n');
}

test('the main button saves ticks without the card button: home grows and intake shows them submitted', async ({ page }) => {
  test.setTimeout(120_000);
  const g = await materialGateway({ pages: [{ parts: [
    { role: 'question', number: '1', text: '1. FINISH-A 计算 1+1。' },
    { role: 'question', number: '2', text: '2. FINISH-B 计算 2+2。' },
  ] }] });
  const selectPosts = trackSelects(page);
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadOne(page, await jpeg({ r: 200, g: 210, b: 220 }), false);
    const photo = page.locator('section.intake-photo');
    await expect(photo.getByTestId('pick-candidate')).toHaveCount(2, { timeout: 30_000 });
    await expect(page.getByTestId('intake-done')).toHaveText('完成');
    await photo.getByTestId('pick-page').click();
    await expect(page.getByTestId('intake-selected')).toHaveText('已选 2 题');
    await expect(page.getByTestId('intake-done')).toHaveText('加入已选 2 道并完成');
    // No pick-submit press: the main button alone must file both picks.
    await page.getByTestId('intake-done').click();
    await expect.poll(() => new URL(page.url()).pathname).toMatch(/^\/s\/?$/);
    await expect(page.getByTestId('item-card')).toHaveCount(2, { timeout: 20_000 });
    expect(selectPosts).toHaveLength(1);
    await page.goto(g.base + '/s/new');
    await expect(page.getByTestId('intake-question')).toHaveCount(2, { timeout: 20_000 });
    await expect(page.getByTestId('pick-checkbox')).toHaveCount(0);
    await expect(page.getByTestId('intake-selected')).toHaveText('已选 0 题');
    await expect(page.getByTestId('intake-done')).toHaveText('完成');
  } finally { await g.close(); }
});

test('one press of the main button submits picks on two photos', async ({ page }) => {
  test.setTimeout(120_000);
  const g = await materialGateway({ pages: [
    { parts: [{ role: 'question', number: '1', text: '1. TWO-A 计算 3+3。' }] },
    { parts: [
      { role: 'question', number: '2', text: '2. TWO-B 计算 4+4。' },
      { role: 'question', number: '3', text: '3. TWO-C 计算 5+5。' },
    ] },
  ] });
  const selectPosts = trackSelects(page);
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadOne(page, await jpeg({ r: 210, g: 200, b: 190 }), false);
    await uploadOne(page, await jpeg({ r: 190, g: 210, b: 200 }), true);
    await expect.poll(async () => (await g.snapshot()).material_job!.every(job => !['running', 'queued'].includes(String(job.state)))).toBe(true);
    const photoA = page.locator('section.intake-photo', { hasText: 'TWO-A' });
    const photoB = page.locator('section.intake-photo', { hasText: 'TWO-B' });
    await expect(photoA.getByTestId('pick-candidate')).toHaveCount(1, { timeout: 30_000 });
    await expect(photoB.getByTestId('pick-candidate')).toHaveCount(2);
    await photoA.getByTestId('pick-page').click();
    await photoB.getByTestId('pick-page').click();
    await expect(page.getByTestId('intake-selected')).toHaveText('已选 3 题');
    await expect(page.getByTestId('intake-done')).toHaveText('加入已选 3 道并完成');
    await page.getByTestId('intake-done').click();
    await expect.poll(() => new URL(page.url()).pathname).toMatch(/^\/s\/?$/);
    await expect(page.getByTestId('item-card')).toHaveCount(3, { timeout: 20_000 });
    expect(selectPosts).toHaveLength(2);
    expect(new Set(selectPosts).size).toBe(2);
    await page.goto(g.base + '/s/new');
    await expect(page.getByTestId('intake-question')).toHaveCount(3, { timeout: 20_000 });
    await expect(page.getByTestId('pick-checkbox')).toHaveCount(0);
  } finally { await g.close(); }
});

test('a failed select keeps the student on intake with the picks and a reason', async ({ page }) => {
  test.setTimeout(120_000);
  const g = await materialGateway({ pages: [
    { parts: [{ role: 'question', number: '1', text: '1. FAIL-A 计算 6+6。' }] },
    { parts: [{ role: 'question', number: '2', text: '2. FAIL-B 计算 7+7。' }] },
  ] });
  let failSecond = true;
  let selectCount = 0;
  await page.route(/\/intake\/photos\/[^/]+\/select$/, async route => {
    selectCount += 1;
    if (selectCount === 2 && failSecond) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'select_failed', message: '这张照片暂时加不进去，请稍后再试。' } }),
      });
      return;
    }
    await route.continue();
  });
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadOne(page, await jpeg({ r: 220, g: 200, b: 200 }), false);
    await uploadOne(page, await jpeg({ r: 200, g: 220, b: 210 }), true);
    await expect.poll(async () => (await g.snapshot()).material_job!.every(job => !['running', 'queued'].includes(String(job.state)))).toBe(true);
    const photoA = page.locator('section.intake-photo', { hasText: 'FAIL-A' });
    const photoB = page.locator('section.intake-photo', { hasText: 'FAIL-B' });
    await expect(photoA.getByTestId('pick-candidate')).toHaveCount(1, { timeout: 30_000 });
    await expect(photoB.getByTestId('pick-candidate')).toHaveCount(1);
    await photoA.getByTestId('pick-checkbox').click();
    await photoB.getByTestId('pick-checkbox').click();
    await expect(page.getByTestId('intake-done')).toHaveText('加入已选 2 道并完成');
    await page.getByTestId('intake-done').click();
    // The second photo's select fails: stay on intake, show the reason, keep that photo's tick.
    await expect.poll(() => toastText(page)).toContain('这张照片暂时加不进去，请稍后再试。');
    expect(new URL(page.url()).pathname).toBe('/s/new');
    await expect(photoB.getByTestId('pick-checkbox')).toBeChecked();
    // The first photo already succeeded: its pick is filed and no longer counted.
    await expect(photoA.getByTestId('intake-question')).toHaveCount(1, { timeout: 20_000 });
    await expect(photoA.getByTestId('pick-checkbox')).toHaveCount(0);
    await expect(page.getByTestId('intake-selected')).toHaveText('已选 1 题');
    await expect(page.getByTestId('intake-done')).toHaveText('加入已选 1 道并完成');
    expect(selectCount).toBe(2);
    // Once the failure clears, pressing the main button again submits the rest and goes home.
    failSecond = false;
    await page.getByTestId('intake-done').click();
    await expect.poll(() => new URL(page.url()).pathname).toMatch(/^\/s\/?$/);
    await expect(page.getByTestId('item-card')).toHaveCount(2, { timeout: 20_000 });
    expect(selectCount).toBe(3);
  } finally { await g.close(); }
});

test('a pending select result carries the notice home once, and a reload does not repeat it', async ({ page }) => {
  test.setTimeout(120_000);
  const g = await materialGateway({ pages: [{ parts: [
    { role: 'question', number: '1', text: '1. NOTICE-A 计算 1+1。' },
    { role: 'question', number: '2', text: '2. NOTICE-B 计算 2+2。' },
  ] }] });
  const selectPosts = trackSelects(page);
  // The server keeps the picks pending verification: select succeeds with a pending count.
  await page.route(/\/intake\/photos\/[^/]+\/select$/, async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, included: 0, pending: 2, skipped: 0 }),
    });
  });
  // Same copy the in-card 加入 shows for a pending result on this photo (no progress stage once the job settles).
  const notice = '已保存 2 道选择，校验通过后会加入错题本。';
  const noticeToasts = async (): Promise<number> => page.locator('ion-toast')
    .evaluateAll((elements, message) => elements.filter(element => (element as { message?: string }).message === message).length, notice);
  try {
    await login(page, g.base, g.codes[0]!);
    await uploadOne(page, await jpeg({ r: 205, g: 215, b: 225 }), false);
    // Let verification finish first, so the photo state (and so the copy) is settled before the press.
    await expect.poll(async () => (await g.snapshot()).material_job!.every(job => !['running', 'queued'].includes(String(job.state)))).toBe(true);
    const photo = page.locator('section.intake-photo');
    await expect(photo.getByTestId('pick-candidate')).toHaveCount(2, { timeout: 30_000 });
    await photo.getByTestId('pick-page').click();
    await expect(page.getByTestId('intake-done')).toHaveText('加入已选 2 道并完成');
    await page.getByTestId('intake-done').click();
    await expect.poll(() => new URL(page.url()).pathname).toMatch(/^\/s\/?$/);
    expect(selectPosts).toHaveLength(1);
    // The notice shows on home exactly once…
    await expect.poll(() => toastText(page)).toContain(notice);
    expect(await noticeToasts()).toBe(1);
    // …dismisses on its own and does not come back while staying on home…
    await expect.poll(() => toastText(page), { timeout: 10_000 }).not.toContain(notice);
    // …and a reload must not resurrect it: the navigation state was consumed.
    await page.reload();
    // #307: 两道题都待校验（pending=2），空本让位给 intake-hint，不显示拍摄引导。
    await expect(page.getByTestId('intake-hint')).toContainText('照片里还有 2 道没收进错题本', { timeout: 20_000 });
    await expect(page.getByTestId('empty-notebook')).toHaveCount(0);
    expect(await noticeToasts()).toBe(0);
    expect(await toastText(page)).not.toContain(notice);
  } finally { await g.close(); }
});
