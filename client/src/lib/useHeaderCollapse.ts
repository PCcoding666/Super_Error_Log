import { useEffect, useState } from 'react';
// HTMLIonContentElement 的全局声明来自 @ionic/core；显式引入让本文件在 node 侧单测里也自包含。
import type {} from '@ionic/core';

/**
 * #305 交接判定：大标题下沿到达或越过导航下沿才轮到小标题。两个下沿都是同一视口坐标系里
 * 实测的 getBoundingClientRect().bottom（各自含安全区），不再叠加内容区顶部偏移或固定 44——
 * 内容区宿主本就排在导航下方，叠加会把导航高度算两遍，滚 3px 就冒出第二个标题。
 */
export function navTitleTakesOver(titleBottom: number, headerBottom: number): boolean {
  return titleBottom <= headerBottom;
}

/**
 * Watches an IonContent scroll container: the in-page large title stays the only readable
 * title until its bottom edge reaches the nav bar's bottom edge, then the compact nav title
 * takes over. Re-measures on scroll, window resize, title/header size changes (font size,
 * long-title wrapping, safe-area insets) and page re-entry. Measurement only reads layout;
 * `is-scrolled` changes opacity/background but no sizes, so there is no read-write loop.
 * With reduced motion the CSS drops transitions and the handoff switches directly.
 */
export function useHeaderCollapse(
  contentEl: HTMLIonContentElement | null,
  titleEl: HTMLElement | null,
): boolean {
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    if (!contentEl || !titleEl) {
      setCollapsed(false);
      return;
    }
    let cancelled = false;
    let scroller: HTMLElement | null = null;
    const findHeader = (): Element | null =>
      (contentEl.closest('.ion-page') ?? document).querySelector('ion-header.ios-nav-header');
    const measure = (): void => {
      if (cancelled) return;
      const header = findHeader();
      // 导航还没挂出来时只保留大标题，不猜一个高度。
      if (!header) {
        setCollapsed(false);
        return;
      }
      const titleRect = titleEl.getBoundingClientRect();
      const headerRect = header.getBoundingClientRect();
      // 隐藏页（ion-page-hidden）的矩形全为 0：不在隐藏时翻转状态，等重新可见、尺寸恢复再测。
      if (titleRect.height === 0 && headerRect.height === 0) return;
      setCollapsed(navTitleTakesOver(titleRect.bottom, headerRect.bottom));
    };
    void contentEl.getScrollElement().then(element => {
      if (cancelled) return;
      scroller = element;
      measure();
      element.addEventListener('scroll', measure, { passive: true });
    });
    window.addEventListener('resize', measure, { passive: true });
    // 标题换行 / 字号变化、导航安全区变化、页面重入时尺寸恢复，都会触发重测。
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(titleEl);
    const header = findHeader();
    if (header) observer?.observe(header);
    return () => {
      cancelled = true;
      scroller?.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [contentEl, titleEl]);

  return collapsed;
}
