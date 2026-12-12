/** #302 — 学生笔记保存失败后可原地重试。真实学生网关（临时端口），只注入网络失败 / 延迟。 */
import { expect, test as base, type Page } from '@playwright/test';
import sharp from 'sharp';
import { materialGateway } from '../helpers/materialGateway.js';

const test = base.extend<{ detail: string }>({
  detail: async ({ page }, use) => {
    const gateway = await materialGateway({ pages: [{ parts: [{ role: 'question', number: '1', text: '计算 12 + 5。' }] }] });
    try {
      await page.goto(gateway.base + '/s/');
      await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
      await page.getByRole('button', { name: '进入我的错题本' }).tap();
      await page.getByRole('button', { name: '初中', exact: true }).tap();
      await expect(page.getByTestId('empty-notebook')).toBeVisible();
      const jpeg = {
        name: 'synthetic.jpg', mimeType: 'image/jpeg',
        buffer: await sharp({ create: { width: 240, height: 320, channels: 3, background: '#efe9dd' } }).jpeg().toBuffer(),
      };
      await page.locator('#home-capture-input').setInputFiles(jpeg);
      const rows = page.getByTestId('pick-candidate');
      await expect(rows).toHaveCount(1, { timeout: 30_000 });
      await rows.first().getByTestId('pick-checkbox').tap();
      await page.getByTestId('pick-submit').tap();
      const filed = page.getByTestId('intake-question').filter({ hasText: '12 + 5' });
      await expect(filed).toBeVisible({ timeout: 20_000 });
      await filed.getByText(/12 \+ 5/).tap();
      await expect(page.getByTestId('question-text')).toContainText('12 + 5');
      await use(page.url());
    } finally {
      await gateway.close();
    }
  },
});

test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
test.setTimeout(120_000);

const note = (page: Page) => page.getByRole('textbox', { name: '我的笔记', exact: true });
const status = (page: Page) => page.getByTestId('remark-status');
const retry = (page: Page) => page.getByTestId('remark-retry');
const remarkPosts = (page: Page) => {
  let count = 0;
  page.on('request', request => { if (request.method() === 'POST' && /\/remark$/.test(new URL(request.url()).pathname)) count++; });
  return () => count;
};

test('断网失败后文字仍在，恢复网络点重试（同时失焦）只存一次，刷新只出现一次', async ({ page, detail }) => {
  const posts = remarkPosts(page);
  // 阻断保存请求，模拟断网。
  await page.route('**/remark', route => route.abort());
  await note(page).fill('断网反思甲');
  await expect(status(page)).toHaveText('未保存', { timeout: 10_000 });
  await expect(retry(page)).toBeVisible();
  await expect(note(page)).toHaveValue('断网反思甲'); // 失败后文字仍在
  expect(posts()).toBe(1);
  // 恢复网络，不改文字，直接点重试（点按钮会让输入框失焦，两者须合并成一次请求）。
  await page.unroute('**/remark');
  await retry(page).tap();
  await expect(status(page)).toHaveText('已保存', { timeout: 10_000 });
  await expect(retry(page)).toHaveCount(0);
  expect(posts()).toBe(2); // 失败那次 + 合并后的唯一一次重试
  await page.reload();
  await expect(note(page)).toHaveValue('断网反思甲');
  expect(posts()).toBe(2); // 刷新不再重复保存
  void detail;
});

test('A 在途时输入 B，A 成功不能把 B 标为已保存；B 随后存下，刷新读到 B', async ({ page, detail }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  await page.route('**/remark', async route => {
    if (first) { first = false; await gate; }
    await route.continue();
  });
  await note(page).fill('A甲');
  await expect(status(page)).toHaveText('保存中…', { timeout: 10_000 }); // A 发出并被挂起
  await note(page).fill('B乙'); // A 在途时改写成 B
  await expect(status(page)).toHaveText('未保存');
  release(); // A 成功返回
  await expect(status(page)).toHaveText('未保存'); // 旧响应不能把 B 标为已保存
  await expect(status(page)).toHaveText('已保存', { timeout: 10_000 }); // B 停笔后存下
  await page.reload();
  await expect(note(page)).toHaveValue('B乙');
  void detail;
});

test('清空文本也能保存，刷新读到空', async ({ page, detail }) => {
  const posts = remarkPosts(page);
  await note(page).fill('丙旧');
  await expect(status(page)).toHaveText('已保存', { timeout: 10_000 });
  expect(posts()).toBe(1);
  await note(page).fill('');
  await expect.poll(() => posts(), { timeout: 10_000 }).toBe(2); // 空串那次保存真的发出
  await expect(status(page)).toHaveText('已保存', { timeout: 10_000 });
  await page.reload();
  await expect(note(page)).toHaveValue('');
  void detail;
});

test('停笔等待中离页，补发一次；重进详情读到最终原文', async ({ page, detail }) => {
  const posts = remarkPosts(page);
  await note(page).fill('丁离页');
  await expect(status(page)).toHaveText('未保存');
  const saved = page.waitForResponse(response => /\/remark$/.test(new URL(response.url()).pathname) && response.request().method() === 'POST', { timeout: 10_000 });
  await page.getByTestId('back-link').tap(); // 停笔 1 秒内离页
  await saved; // 离页补发的那一次
  await expect.poll(() => posts()).toBe(1);
  await page.goto(detail);
  await expect(note(page)).toHaveValue('丁离页');
  expect(posts()).toBe(1); // 只补发一次
});
