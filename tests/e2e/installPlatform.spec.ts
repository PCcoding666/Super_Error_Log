import { expect, test } from '@playwright/test';
import { materialGateway } from '../helpers/materialGateway.js';

test.use({
  viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
  userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36',
});

test('#347: settings opens platform-specific instructions, both jump links work, ambiguous agents retain both', async ({ page }) => {
  const g = await materialGateway();
  try {
    await page.goto(g.base + '/s/');
    await page.getByLabel('12 位邀请码').fill(g.codes[0]!);
    await page.getByRole('button', { name: '进入我的错题本' }).click();
    await page.getByRole('button', { name: '初中', exact: true }).click();
    await expect(page.getByTestId('empty-notebook')).toBeVisible();
    await page.goto(g.base + '/s/me');
    await page.getByTestId('settings-install').tap();
    await expect(page).toHaveURL(g.base + '/s/install');
    await expect(page.locator('section[id^="install-"] h2')).toHaveText([/安卓 · Chrome/, /iPhone · Safari/]);
    await expect(page.getByTestId('install-android').locator('li')).toHaveCount(3);
    await expect(page.getByTestId('install-ios').locator('li')).toHaveCount(4);
    for (const [label, id] of [['我用 iPhone', 'install-ios'], ['我用安卓', 'install-android']] as const) {
      await page.getByRole('link', { name: label }).tap();
      await expect(page).toHaveURL(g.base + '/s/install#' + id);
      await expect(page.locator('#' + id + ':target h2')).toBeInViewport({ ratio: 1 });
    }

    // Exercise the authenticated server route, independently of the browser's own UA.
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)';
    for (const [agent, first] of [
      [iphone + ' CriOS/126.0 Mobile', 'ios'],
      [iphone + ' EdgiOS/126.0 Mobile', 'ios'],
      ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15', 'ios'],
      ['Mozilla/5.0 (Linux; Android 13) MicroMessenger/8.0', 'android'],
    ] as const) {
      const response = await page.request.get(g.base + '/s/install', { headers: { 'User-Agent': agent } });
      expect(response.status()).toBe(200);
      const html = await response.text();
      expect(html).toContain('在浏览器打开');
      expect(html).toContain('重新输入自己的邀请码');
      expect([...html.matchAll(/<section [^>]*data-testid="install-(ios|android)"/g)].map(m => m[1]))
        .toEqual(first === 'ios' ? ['ios', 'android'] : ['android', 'ios']);
    }
  } finally { await g.close(); }
});
