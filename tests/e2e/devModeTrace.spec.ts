/**
 * 开发者模式开关与追踪编号显隐（#255）：
 * - 非开发者模式下，页面隐藏所有 trace-badge 与非白名单账号的设置开关；
 * - 在设置页连点版本号 5 次呼出开关并开启后，录入页展示可复制的 traceId 与 ruleCode；
 * - 关闭开发者模式后立即重新隐藏。
 */
import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test } from '@playwright/test';

let base: string;
let codes: string[];
let child: ChildProcess;
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: IPHONE, locale: 'zh-CN', serviceWorkers: 'block' });

test.beforeAll(async () => {
  const materialConfig = JSON.stringify({
    pages: [{ subject: '语文', parts: [{ role: 'question', text: '古诗词默写' }] }],
  });
  child = fork(path.resolve('tests/e2e/studentHostServer.ts'), [], {
    execArgv: ['--import', 'tsx'],
    env: {
      ...process.env,
      NODE_ENV: 'test',
      SEL_AI_MODE: 'mock',
      SEL_E2E_MATERIAL_JOURNEY: '1',
      SEL_E2E_MATERIAL_CAPTURE: '1',
      SEL_E2E_MATERIAL_CONFIG: materialConfig,
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const ready = await new Promise<{ base: string; codes: string[] }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('devMode fixture startup timed out')), 20000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', () => { clearTimeout(timer); reject(new Error('devMode fixture exited during startup')); });
    child.once('message', message => { clearTimeout(timer); resolve(message as { base: string; codes: string[] }); });
  });
  base = ready.base;
  codes = ready.codes;
});

test.afterAll(async () => {
  if (!child || child.exitCode !== null) return;
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    if (child.connected) child.send({ stop: true }, () => {}); else child.kill('SIGTERM');
  });
});

test('hides trace badges by default, unlocks developer mode via 5 version taps, and toggles visibility', async ({ page }) => {
  await page.goto(base + '/s/');
  await page.getByLabel('12 位邀请码').fill(codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  const junior = page.getByRole('button', { name: '初中', exact: true });
  if (await junior.isVisible().catch(() => false)) await junior.click();

  await expect(page.getByTestId('subject-switch')).toBeVisible();
  const camera = page.locator('#home-capture-input:visible, #camera-input:visible').last();
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), camera.click()]);
  const img = await sharp({ create: { width: 800, height: 1000, channels: 3, background: '#f5efe6' } }).jpeg({ quality: 85 }).toBuffer();
  await chooser.setFiles([{ name: 'chinese.jpg', mimeType: 'image/jpeg', buffer: img }]);

  await expect.poll(() => new URL(page.url()).pathname).toBe('/s/new');
  await expect(page.locator('section.intake-photo[data-state="unsupported"]')).toHaveCount(1, { timeout: 30_000 });
  // Non-developer mode: trace-badge must be hidden even though ai-trace.db has recorded the blocked run.
  await expect(page.getByTestId('trace-badge')).toHaveCount(0);

  // Settings page: switch is hidden by default for non-allowlisted accounts; 5 taps on version unlocks it.
  await page.goto(base + '/s/me');
  await expect(page.getByTestId('dev-mode-toggle')).toHaveCount(0);
  const version = page.getByTestId('app-version');
  await expect(version).toBeVisible();
  for (let i = 0; i < 5; i += 1) await version.click();
  const toggle = page.getByTestId('dev-mode-toggle');
  await expect(toggle).toBeVisible();
  await toggle.click();

  // Revisit /s/new: trace-badge and copy button are visible with traceId and ruleCode.
  await page.goto(base + '/s/new');
  const badge = page.getByTestId('trace-badge').first();
  await expect(badge).toBeVisible();
  await expect(badge).toContainText(/编号 tr_[a-z0-9]{8}/);
  await expect(badge).toContainText('intake.unsupported_subject');
  await expect(badge.getByTestId('trace-copy')).toBeVisible();

  // Turn developer mode off: badge disappears again.
  await page.goto(base + '/s/me');
  await page.getByTestId('dev-mode-toggle').click();
  await page.goto(base + '/s/new');
  await expect(page.locator('section.intake-photo[data-state="unsupported"]')).toHaveCount(1);
  await expect(page.getByTestId('trace-badge')).toHaveCount(0);
});
