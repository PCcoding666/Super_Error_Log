/**
 * 学生端单页应用在邀请码网关 + 材料流程上的主流程：登录 → 先选学段 → 拍照 → 录入态勾选收录 → 错题本 → 详情（整页原图）→ 设置退出。
 */
import { fork } from 'node:child_process';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test as base, type Page } from '@playwright/test';
import { MOCK_TRANSCRIPT } from '../../src/ai/asr.js';

const test = base.extend<{ gateway: { base: string; codes: string[] } }>({
  gateway: async ({}, use) => {
    const child = fork(path.resolve('tests/e2e/studentHostServer.ts'), [], {
      // 走完整的合成提取和录入批改流程，生成真实保存在该题上的 AI 判断。
      execArgv: ['--import', 'tsx'], env: { ...process.env, NODE_ENV: 'test', SEL_AI_MODE: 'mock', SEL_E2E_MATERIAL_CAPTURE: '1', SEL_E2E_MATERIAL_DELAY: '0' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    try {
      const ready = await new Promise<{ base: string; codes: string[] }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('fixture startup timeout')), 20000);
        child.once('error', e => { clearTimeout(timer); reject(e); });
        child.once('exit', () => { clearTimeout(timer); reject(new Error('fixture exited')); });
        child.once('message', m => { clearTimeout(timer); resolve(m as { base: string; codes: string[] }); });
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
test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block', permissions: ['microphone'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] } });

let shade = 0;
async function jpeg(): Promise<{ name: string; mimeType: string; buffer: Buffer }> {
  shade += 1;
  return { name: `synthetic-${shade}.jpg`, mimeType: 'image/jpeg', buffer: await sharp({ create: { width: 240, height: 320, channels: 3, background: { r: (shade * 53) % 256, g: (shade * 97) % 256, b: 120 } } }).jpeg().toBuffer() };
}
const url = (page: Page): string => new URL(page.url()).pathname;

test('邀请码登录后拍照收录，详情显示整页原图、AI 判断和我的笔记，可以退出', async ({ page, gateway }) => {
  await page.goto(gateway.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await expect(page).toHaveURL(/login=1/);
  // 新账号先在服务端的选学段页选一次，然后才进单页应用。
  await expect(page.getByRole('heading', { name: '你现在读初中还是高中？' })).toBeVisible();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
  // 首次从首页选照片：上传队列先问 /s/api/upload，材料空间不接受旧的 /s/capture。
  // #111：默认单页，「新增」是真实文件框，直接把文件交给它，不先弹模式层。
  const legacyUploads: string[] = [];
  page.on('request', request => { if (request.method() === 'POST' && /\/s\/capture$/.test(request.url())) legacyUploads.push(request.url()); });
  const dock = page.locator('[data-testid="capture-dock"]:visible');
  await expect(dock).toHaveAttribute('data-capture-choice', 'direct');
  await expect(page.getByTestId('capture-mode-bar')).toHaveCount(0);
  await expect(page.getByTestId('capture-mode-sheet')).toHaveCount(0);
  await page.locator('#home-capture-input').setInputFiles([await jpeg()]);
  await expect.poll(() => url(page)).toBe('/s/new');
  // 合成提取：一道题「1 + 1 = ?」带作答和参考答案，没有老师批改痕迹 → 等学生勾选。
  const photo = page.locator('section.intake-photo[data-state="needsPick"]');
  await expect(photo).toHaveCount(1, { timeout: 30_000 });
  await expect(photo.getByTestId('pick-candidate')).toHaveCount(1);
  await photo.getByTestId('pick-checkbox').first().click();
  await photo.getByTestId('pick-submit').click();
  await expect(page.locator('section.intake-photo[data-state="done"]')).toHaveCount(1, { timeout: 30_000 });
  await expect(page.locator('.intake-top p')).toContainText('找到 1 道');
  // 按上传日筛选：当天仍能看到刚拍的这张；没有材料的日子是空态，关掉后又回到全部。
  await page.getByTestId('day-filter-toggle').click();
  await expect(page.getByTestId('day-filter-date')).toBeVisible();
  await expect(page.locator('section.intake-photo')).toHaveCount(1);
  await page.getByTestId('day-filter-date').fill('2020-01-01');
  await expect(page.getByTestId('day-filter-empty')).toBeVisible();
  await expect(page.locator('section.intake-photo')).toHaveCount(0);
  await page.getByTestId('day-filter-toggle').click();
  await expect(page.locator('section.intake-photo')).toHaveCount(1);
  expect(legacyUploads).toEqual([]);
  await page.getByTestId('intake-done').click();
  await expect(page.getByTestId('item-card')).toHaveCount(1);
  await page.getByTestId('item-card').first().click();
  await expect(page.getByTestId('question-text')).toContainText('1 + 1');
  const detailPhoto = page.locator('.item-photo img').first();
  await expect(detailPhoto).toHaveAttribute('src', /\/s\/materials\/assets\/[^/]+\/image\?s=big$/);
  await expect(page.getByTestId('item-photo-note')).toContainText('整张照片');
  // 合成原图高 320，宽 240，显示尺寸不会再缩小。题目裁框只占页高的三分之一，整页才到得了 300。
  await expect.poll(() => detailPhoto.evaluate((img: HTMLImageElement) => img.complete && img.naturalHeight >= 300)).toBe(true);
  await page.getByTestId('item-photo').click();
  const viewer = page.locator('ion-modal.photo-viewer img');
  await expect(viewer).toBeVisible();
  await expect(viewer).toHaveAttribute('src', /\/s\/materials\/assets\/[^/]+\/image$/);
  await page.getByTestId('photo-back').click();
  await expect(viewer).toBeHidden();
  // 材料流程的题：你写的来自作答片段；照片里的参考答案和 AI 解答放在「正确答案」里。
  await expect(page.getByTestId('item-work')).toHaveCount(1);
  await expect(page.getByTestId('item-answer')).toContainText('AI 解答，仅供参考', { timeout: 20_000 });
  await page.getByTestId('item-answer').click();
  await expect(page.getByTestId('solution-sheet')).toContainText('Synthetic reference answer: 2');
  await expect(page.getByTestId('solution-answer')).toContainText('【mock】', { timeout: 20_000 });
  // 经过邀请码网关：交互图那一页用的是 worker 给的 CSP（网关不覆盖），脚本能跑；材料流程的裁图也发给了模型。
  await expect(page.frameLocator('[data-testid="solution-figure"]').locator('#t')).toContainText(/mock 交互图已运行（看到 [1-9]/);
  await page.getByTestId('solution-close').click();
  await expect(page.getByTestId('solution-sheet')).toHaveClass(/overlay-hidden/);
  const judgmentHeading = page.getByRole('heading', { name: 'AI 判断', exact: true });
  const judgmentPanel = page.getByTestId('item-intake-judgment');
  const judgment = judgmentPanel.getByText(/还不能判断对错\s*合成测试批改建议，无法确定真实正确性。/);
  await expect(judgmentHeading).toBeVisible();
  await expect(judgment).toBeVisible();
  await expect(judgmentPanel.getByRole('textbox')).toHaveCount(0);
  const note = page.getByRole('textbox', { name: '我的笔记', exact: true });
  await expect(note).toHaveValue('');
  const typed = '下次想试试在草稿上画图。';
  await note.fill(typed);
  await expect(page.getByTestId('remark-status')).toHaveText('已保存');
  // #351 两个胶囊保留各自的高度和按压色，外层点击区域不随内部外观缩小。
  const voicePill = page.getByTestId('voice-button');
  const stemPill = page.getByTestId('stem-edit');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const [pill, height, pressed] of [
    [stemPill, '34px', 'rgba(0, 102, 214, 0.18)'],
    [voicePill, '36px', 'rgba(0, 102, 214, 0.2)'],
  ] as const) {
    await expect(pill).toBeVisible();
    const box = await pill.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
    const native = pill.locator('.button-native');
    await expect(native).toHaveCSS('height', height);
    await pill.hover();
    await page.mouse.down();
    try {
      // Ionic 的 clear 按钮通过整个按钮的透明度提供按压反馈，底色变量仍由不同变体指定。
      await expect(pill).toHaveCSS('opacity', '0.4');
      await expect(native).toHaveCSS('background-color', pressed, { pseudo: 'after' });
    } finally {
      await page.mouse.move(0, 0);
      await page.mouse.up();
    }
  }
  // 动态切换「减少动态」只去掉录音脉冲，保留红色提示和语音转写。
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await voicePill.click();
  await expect(voicePill).toContainText(/说完了 0:0[1-9]/);
  await expect(voicePill).toHaveCSS('animation-name', 'voice-pulse');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(voicePill).toHaveCSS('animation-name', 'none');
  await expect(voicePill.locator('.button-native')).toHaveCSS('background-color', 'rgb(255, 59, 48)');
  const voiceResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/s/voice');
  await voicePill.click();
  expect((await voiceResponse).status()).toBe(200);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const combined = `${typed}\n${MOCK_TRANSCRIPT}`;
  await expect(note).toHaveValue(combined);
  await expect(page.getByTestId('remark-status')).toHaveText('已保存');
  await page.reload();
  await expect(judgmentHeading).toBeVisible();
  await expect(judgment).toBeVisible();
  await expect(note).toHaveValue(combined);
  await page.getByTestId('back-link').click();
  await page.getByTestId('settings-link').click();
  await expect(page.getByTestId('settings-my-invite')).toHaveAttribute('href', '/s/account');
  await page.getByTestId('logout').click();
  await expect(page.getByLabel('12 位邀请码')).toBeVisible();
});
