import { useEffect, useState } from 'react';

/**
 * Watches an IonContent scroll container and reports once the in-page large title
 * has scrolled above the top bar threshold so the frosted compact bar can fade in.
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
    const measure = (): void => {
      if (cancelled) return;
      const scrollTop = scroller?.scrollTop ?? 0;
      if (scrollTop <= 2) {
        setCollapsed(false);
        return;
      }
      const page = contentEl.closest('.ion-page') ?? document;
      const header = page.querySelector('ion-header.ios-nav-header');
      const headerHeight = header && !header.classList.contains('intake-floating-header')
        ? header.getBoundingClientRect().height
        : 44;
      const threshold = contentEl.getBoundingClientRect().top + Math.max(44, headerHeight);
      setCollapsed(titleEl.getBoundingClientRect().bottom <= threshold);
    };
    void contentEl.getScrollElement().then(element => {
      if (cancelled) return;
      scroller = element;
      measure();
      element.addEventListener('scroll', measure, { passive: true });
    });
    window.addEventListener('resize', measure, { passive: true });
    return () => {
      cancelled = true;
      scroller?.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, [contentEl, titleEl]);

  return collapsed;
}
