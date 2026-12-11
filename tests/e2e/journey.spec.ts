/**
 * 本地演示版的串行验收。各用例共享这次运行的合成数据库。
 * 启动：playwright.config.ts webServer 以 mock AI + data-e2e 独立数据目录启动。
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { WEEK1_DIR } from '../../src/fixtures/generate.js';

test.describe.configure({ mode: 'serial' });

const fixturePaths = fs.readdirSync(WEEK1_DIR).sort().map((f) => path.join(WEEK1_DIR, f));

async function waitBatchDone(page: Page): Promise<void> {
  // 后台异步识别：轮询批次页直到出现 20 道题（短 ID 链接）
  for (let i = 0; i < 40; i++) {
    await page.reload();
    const text = await page.locator('body').innerText();
    const shortIds = text.match(/\b[MPCX]-\d{2}\b/g) ?? [];
    if (new Set(shortIds).size >= 20) return;
    await page.waitForTimeout(500);
  }
  throw new Error('批次处理超时');
}

test('J1 首次使用：建档 + 隐私确认', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/onboarding/);
  await page.fill('#nickname', '小舟');
  await page.check('input[name="subjects"][value="数学"]');
  await page.check('input[name="subjects"][value="物理"]');
  await page.check('input[name="subjects"][value="化学"]');
  await page.check('input[name="privacy_ack"]');
  await page.getByRole('button', { name: '完成设置，开始使用' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('body')).toContainText('小舟');
});

let batchUrl = '';

test('J2 批量采集：19 文件 → 20 题，3 道待校正', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('body')).toContainText('演示模式'); // J7：无 Key 降级可见
  await page.setInputFiles('#files', fixturePaths);
  await page.getByRole('button', { name: '开始上传并识别' }).click();
  await expect(page).toHaveURL(/\/batches\/.+/);
  batchUrl = page.url();
  await waitBatchDone(page);
  await page.goto(`${batchUrl}/review`);
  await expect(page.locator('body')).toContainText('剩余 3 道');
});

test('J2 校正：3 道低置信题全部订正', async ({ page }) => {
  await page.goto(`${batchUrl}/review`);
  for (let i = 0; i < 3; i++) {
    await page.locator('form button[type="submit"]').first().click();
    await page.waitForURL(/\/batches\/.+\/review/);
  }
  await expect(page.locator('body')).toContainText('没有需要校正');
});

test('J3 最小反思：一键采纳或逐项四选，AI 不预选、掌握感永远手选', async ({ page }) => {
  let adopted = 0;
  let manual = 0;
  for (let i = 0; i < 25; i++) {
    await page.goto('/reflect');
    if ((await page.locator('form').count()) === 0) break;
    // AI 建议仅展示：没有任何 radio 被预选
    expect(await page.locator('input[type="radio"]:checked').count()).toBe(0);
    const adoptBtn = page.getByRole('button', { name: '采纳建议，完成本题' });
    if ((await adoptBtn.count()) > 0) {
      // 高置信路径：三项建议已列出，学生只需手选掌握感后一键提交（2 次点击）
      await page.locator('form.adopt input[name="mastery_feeling"][value="2"]').check();
      await adoptBtn.click();
      adopted++;
    } else {
      // 低置信/无建议路径：逐项四选
      const detailsToggle = page.locator('details > summary');
      if ((await detailsToggle.count()) > 0) await detailsToggle.first().click();
      await page.locator('form.manual input[name="attempt_state"]').first().check();
      await page.locator('form.manual input[name="cause"]').first().check();
      await page.locator('form.manual input[name="mastery_feeling"]').first().check();
      await page.locator('form.manual input[name="review_value"]').first().check();
      await page.getByRole('button', { name: '确认，下一题' }).click();
      manual++;
    }
  }
  expect(adopted + manual).toBe(20);
  expect(adopted).toBeGreaterThan(0); // mock 约 2/3 高置信，采纳路径必须被真实走到
  expect(manual).toBeGreaterThan(0); // 低置信路径同样走到
  await page.goto('/reflect');
  await expect(page.locator('form')).toHaveCount(0);
});

test('旧练习下线后，错题仍可查看，选题、打印和回传均已关闭', async ({ page }) => {
  for (const path of ['/', '/reflect', '/items']) {
    await page.goto(path);
    await expect(page.locator('a[href="/plan"], a[href^="/packets/"]')).toHaveCount(0);
  }
  const firstItem = page.locator('main a[href^="/items/"]').first();
  await expect(firstItem).toBeVisible();
  const itemPath = (await firstItem.getAttribute('href'))!;
  await firstItem.click();
  await expect(page).toHaveURL(new URL(itemPath, page.url()).href);

  const itemId = itemPath.split('/').at(-1)!;
  const packetPath = '/packets/pkt_retired';
  for (const path of ['/plan', packetPath, packetPath + '/print-preview', packetPath + '/pdf', packetPath + '/return']) {
    expect((await page.request.get(path, { maxRedirects: 0 })).status(), path).toBe(404);
  }
  for (const path of ['/plan', packetPath + '/generate', packetPath + '/return', packetPath + '/return-upload']) {
    expect((await page.request.post(path, { form: { item_ids: itemId }, maxRedirects: 0 })).status(), path).toBe(404);
  }
});

test('J6 趋势：薄弱标签与复发预警可见', async ({ page }) => {
  await page.goto('/trends');
  await expect(page.locator('body')).toContainText('薄弱');
  await expect(page.locator('body')).toContainText('复发');
  await expect(page.getByRole('heading', { name: '掌握状态分布' })).toHaveCount(0);
});

test('J7 幂等：同批文件重复上传全部标记重复', async ({ page }) => {
  await page.goto('/');
  await page.setInputFiles('#files', fixturePaths);
  await page.getByRole('button', { name: '开始上传并识别' }).click();
  await expect(page).toHaveURL(/\/batches\/.+/);
  await page.waitForTimeout(1000);
  await page.reload();
  await expect(page.locator('body')).toContainText('重复');
});

test('J8 权限：家长只见聚合，受限资源 403', async ({ page }) => {
  await page.goto('/role/parent');
  await expect(page).toHaveURL(/\/parent/);
  await expect(page.getByRole('heading', { name: /知识点/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /每周任务完成情况|各学科掌握趋势/ })).toHaveCount(0);

  const denied = await page.request.get('/items');
  expect(denied.status()).toBe(403);
  const deniedApi = await page.request.get('/api/items');
  expect(deniedApi.status()).toBe(403);
  const agg = await page.request.get('/api/parent/aggregate');
  expect(agg.status()).toBe(200);
  const aggJson = await agg.json();
  expect(JSON.stringify(aggJson)).not.toContain('反思');

  // 学生页面在家长态 403
  await page.goto('/items');
  await expect(page.locator('body')).toContainText('仅学生本人可见');
  await page.goto('/role/student');
  await expect(page).toHaveURL(/\/$/);
});
