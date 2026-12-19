/** #350 首页工具区与搜索偏好回归：CDP 不刷新页面切换浅/深色与减少透明度，校验原生尺寸、语义色与对比度。 */
import { expect, test, type CDPSession, type Page } from '@playwright/test';
import { materialGateway } from '../helpers/materialGateway.js';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
type State = { scheme: 'light' | 'dark'; reduced: boolean };
type Rgb = [number, number, number];
type ControlId = 'notebook-filters' | 'settings-link' | 'corner-search';
type Reading = { native: boolean; width: number; height: number; hit: boolean; bg: Rgb | null; icon: Rgb | null; opacity: number };
const CONTROLS: ReadonlyArray<{ id: ControlId; min: number }> = [
  { id: 'notebook-filters', min: 44 }, { id: 'settings-link', min: 44 }, { id: 'corner-search', min: 52 },
];
// 减少透明度优先：基线先暴露降级 Ionic 按钮的 42×44 尺寸回归。
const STATES: State[] = [
  { scheme: 'light', reduced: true }, { scheme: 'dark', reduced: true },
  { scheme: 'light', reduced: false }, { scheme: 'dark', reduced: false },
];
const luminance = (rgb: Rgb): number => {
  const f = (v: number): number => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
};
const contrastRatio = (a: Rgb, b: Rgb): number => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);
const composite = ([r, g, b]: Rgb, [br, bg, bb]: Rgb, a: number): Rgb => [r * a + br * (1 - a), g * a + bg * (1 - a), b * a + bb * (1 - a)];
async function applyState(page: Page, cdp: CDPSession, state: State): Promise<void> {
  await cdp.send('Emulation.setEmulatedMedia', { media: 'screen', features: [
    { name: 'prefers-color-scheme', value: state.scheme },
    { name: 'prefers-reduced-transparency', value: state.reduced ? 'reduce' : 'no-preference' },
    { name: 'prefers-contrast', value: 'no-preference' },
  ] });
  await expect.poll(() => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(state.scheme === 'dark');
  await expect.poll(() => page.evaluate(() => matchMedia('(prefers-reduced-transparency: reduce)').matches)).toBe(state.reduced);
}
async function measure(page: Page): Promise<Record<ControlId, Reading> & { glass: number }> {
  return page.evaluate(() => {
    const rgb = (css: string): Rgb | null => {
      const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/.exec(css);
      return m && (m[4] === undefined || Number(m[4]) === 1) ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
    };
    const result: Record<string, unknown> = { glass: document.querySelectorAll('.capsule.is-glass, [data-glass-host]').length };
    for (const id of ['notebook-filters', 'settings-link', 'corner-search'] as const) {
      const host = document.querySelector(`[data-testid="${id}"]`);
      const native = host?.shadowRoot?.querySelector<HTMLElement>('.button-native') ?? null;
      if (!host || !native) { result[id] = { native: false, width: 0, height: 0, hit: false, bg: null, icon: null, opacity: 1 }; continue; }
      const icon = host.querySelector('ion-icon, svg') ?? native.querySelector('ion-icon, svg');
      const rect = native.getBoundingClientRect(), iconRect = icon?.getBoundingClientRect();
      const hits = (x: number, y: number): boolean => { const t = document.elementFromPoint(x, y); return !!t && (t === host || host.contains(t)); };
      const style = icon ? getComputedStyle(icon) : null;
      const surface = id === 'corner-search' ? native : host.closest('.capsule');
      result[id] = {
        native: true, width: rect.width, height: rect.height,
        hit: hits(rect.left + rect.width / 2, rect.top + rect.height / 2) && !!iconRect && iconRect.width > 0 && iconRect.height > 0
          && hits(iconRect.left + iconRect.width / 2, iconRect.top + iconRect.height / 2),
        bg: surface ? rgb(getComputedStyle(surface).backgroundColor) : null, icon: style ? rgb(style.color) : null, opacity: style ? Number(style.opacity || 1) : 1,
      };
    }
    return result as unknown as Record<ControlId, Reading> & { glass: number };
  });
}
test('首页控件在浅深色与减少透明度动态切换下保持原生尺寸、语义色与图标对比度', async ({ page }) => {
  const gateway = await materialGateway();
  const cdp = await page.context().newCDPSession(page);
  try {
    await page.goto(gateway.base + '/s/');
    await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
    await page.getByRole('button', { name: '进入我的错题本' }).tap();
    await page.getByRole('button', { name: '初中', exact: true }).tap();
    await expect(page.getByTestId('empty-notebook')).toBeVisible({ timeout: 20_000 });
    for (const state of STATES) {
      await applyState(page, cdp, state);
      const surface: Rgb = state.scheme === 'light' ? [255, 255, 255] : [44, 44, 46];
      const expected = Object.fromEntries([...CONTROLS.map(c => [c.id, { native: true, size: true, hit: true, bg: surface, contrast: true }]), ['glass', 0]]);
      await expect.poll(async () => {
        const reading = await measure(page);
        return {
          glass: reading.glass,
          ...Object.fromEntries(CONTROLS.map(({ id, min }) => {
            const item = reading[id];
            const painted = item.bg && item.icon ? composite(item.icon, item.bg, item.opacity) : null;
            return [id, { native: item.native, size: item.width >= min && item.height >= min, hit: item.hit, bg: item.bg,
              contrast: !!item.bg && !!painted && contrastRatio(painted, item.bg) >= 4.5 }];
          })),
        };
      }, { message: `${state.scheme === 'light' ? '浅色' : '深色'} / ${state.reduced ? '减少透明度' : '默认'}` }).toEqual(expected);
    }
  } finally { await cdp.detach(); await gateway.close(); }
});
