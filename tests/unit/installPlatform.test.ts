import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { installPlatformOf, isIOSAgent } from '../../src/web/inAppBrowser.js';
import { InstallPage } from '../../src/web/views/today.js';

const IPHONE_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const ANDROID_CHROME = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const DESKTOP_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';

describe('installPlatformOf（#347 只依据 UA，判断不了归 unknown）', () => {
  it('识别 iPhone / iPad / Android，桌面与空 UA 归 unknown', () => {
    expect(installPlatformOf(IPHONE_SAFARI)).toBe('ios');
    expect(installPlatformOf('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)')).toBe('ios');
    expect(installPlatformOf('Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0 like Mac OS X)')).toBe('ios');
    expect(installPlatformOf(ANDROID_CHROME)).toBe('android');
    expect(installPlatformOf(DESKTOP_MAC)).toBe('unknown');
    expect(installPlatformOf(undefined)).toBe('unknown');
    expect(installPlatformOf('')).toBe('unknown');
  });

  it('微信内置浏览器仍按 underlying 平台判断（iPhone 上的微信归 ios）', () => {
    expect(installPlatformOf(`${IPHONE_SAFARI} MicroMessenger/8.0.0`)).toBe('ios');
    expect(installPlatformOf(`${ANDROID_CHROME} MicroMessenger/8.0.0`)).toBe('android');
  });

  it('isIOSAgent 不把桌面 Macintosh 当 iOS（iPadOS 伪装 Mac 时交给 unknown）', () => {
    expect(isIOSAgent(DESKTOP_MAC)).toBe(false);
    expect(isIOSAgent(IPHONE_SAFARI)).toBe(true);
  });
});

describe('InstallPage 平台排序（#347 两个平台入口都保留，可手动切换）', () => {
  const order = (platform: 'ios' | 'android' | 'unknown') => {
    const html = renderToStaticMarkup(InstallPage({ invitation: true, platform }));
    return { html, ios: html.indexOf('data-testid="install-ios"'), android: html.indexOf('data-testid="install-android"') };
  };

  it('安卓访问时安卓步骤置顶；iPhone 访问时 iPhone 步骤置顶', () => {
    const a = order('android');
    expect(a.android).toBeGreaterThan(-1);
    expect(a.ios).toBeGreaterThan(-1);
    expect(a.android).toBeLessThan(a.ios);
    const i = order('ios');
    expect(i.ios).toBeLessThan(i.android);
  });

  it('unknown 不臆断，沿用 iPhone 在前，但两个平台步骤都在', () => {
    const u = order('unknown');
    expect(u.ios).toBeGreaterThan(-1);
    expect(u.android).toBeGreaterThan(-1);
    expect(u.ios).toBeLessThan(u.android);
  });

  it('默认（未传 platform）与 unknown 一致，且提供手动切换锚点', () => {
    const html = renderToStaticMarkup(InstallPage({ invitation: true }));
    expect(html.indexOf('data-testid="install-ios"')).toBeLessThan(html.indexOf('data-testid="install-android"'));
    expect(html).toContain('data-testid="install-switch"');
    expect(html).toContain('href="#install-ios"');
    expect(html).toContain('href="#install-android"');
    expect(html).toContain('id="install-ios"');
    expect(html).toContain('id="install-android"');
  });
});
