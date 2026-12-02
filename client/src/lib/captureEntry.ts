import type { CaptureMode } from './captureSession.js';

export type CaptureRouteKind = 'legacy' | 'materials';

/** The sentence under the 单页 / 多页 pill. It follows the selected tab. */
export const CAPTURE_MODE_NOTE = {
  single: '一张纸拍完就用单页',
  multi: '适用于答题卡与试卷不在一页上的情况',
} as const;

/**
 * direct: the capture entry is always a real file label opened by the student's own tap (#111).
 * The remembered mode decides where the file goes, not whether a chooser sheet appears first.
 * The single/multi sheet is reached only from the explicit mode control (chip / text link).
 * Legacy has no multi-page tray; an open multi-page tray appends another page to the same set.
 *
 * A null (pending) route stays direct so a picker opened while /s/api/upload is in flight keeps
 * its input. The destination is decided when the file arrives, not when the picker opens.
 */
export type CaptureEntryAction = 'direct';

export function captureEntryAction(_route: CaptureRouteKind | null, _pageCount: number, _mode: CaptureMode): CaptureEntryAction {
  return 'direct';
}

/**
 * Where a file that just arrived should go.
 * Unknown and legacy routes upload as 单页 even if localStorage still says 多页.
 * An open materials tray stays one set. Otherwise the explicit (remembered or sheet-chosen) mode
 * decides: 多页 stages a tray, 单页 uploads. Camera and album share this one policy.
 */
export function pickedFileDestination(route: CaptureRouteKind | null, explicit: CaptureMode | undefined, pageCount: number): 'tray' | 'upload' {
  if (route !== 'materials') return 'upload';
  if (pageCount > 0) return 'tray';
  if (explicit === 'multi') return 'tray';
  return 'upload';
}

/**
 * Which mode a just-arrived file should persist, or null to leave the remembered value untouched.
 * Only a materials commit writes the mode: a legacy answer or a route still unknown after the brief
 * wait must not erase a remembered 多页. A cancelled picker never reaches here (no file arrived).
 */
export function persistedModeAfterPick(route: CaptureRouteKind | null, destination: 'tray' | 'upload'): CaptureMode | null {
  if (route !== 'materials') return null;
  return destination === 'tray' ? 'multi' : 'single';
}

/**
 * The mode control (chip on the corner dock, text link on the inline dock) is a materials-only
 * affordance — except while a tray is open: pages > 0 means a materials arrival staged them, even if
 * this dock's one-shot route probe failed and mapped to 'legacy'. The control must stay visible (and
 * locked, see captureModeControlLocked) so the open set keeps its 完成 / 放弃这组 context; it never
 * sits over the idle list as a mode bar. Legacy with no tray must not offer a mode change.
 */
export function showCaptureModeControl(route: CaptureRouteKind | null, pageCount = 0): boolean {
  return route === 'materials' || pageCount > 0;
}

/** While a set is open the mode control is disabled: finish or discard the set first. */
export function captureModeControlLocked(pageCount: number): boolean {
  return pageCount > 0;
}

/** How long a file that arrives before the route is known waits for /s/api/upload before falling back to 单页. */
export const PENDING_ROUTE_WAIT_MS = 1500;

/**
 * Resolve the route at file-arrival time. A known route is used as-is. A pending route is given a
 * brief window to resolve; if it is still unknown (or the probe fails) when the window closes, the
 * caller falls back to a single upload. This lets a cold-load picker honour a remembered 多页 once
 * the route arrives as materials, instead of pinning every cold-load file to 单页.
 */
export async function resolvePickRoute(
  known: CaptureRouteKind | null,
  fetchRoute: () => Promise<CaptureRouteKind>,
  waitMs: number = PENDING_ROUTE_WAIT_MS,
): Promise<CaptureRouteKind | null> {
  if (known) return known;
  return new Promise<CaptureRouteKind | null>(resolve => {
    let settled = false;
    const settle = (value: CaptureRouteKind | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => settle(null), waitMs);
    fetchRoute().then(kind => settle(kind)).catch(() => settle(null));
  });
}

type Listener = () => void;

/** True while a file input the student already tapped may still receive a change event. */
class PickerLease {
  private count = 0;
  private listeners = new Set<Listener>();
  get open(): boolean { return this.count > 0; }
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  begin(): () => void {
    this.count += 1;
    this.emit();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.count -= 1;
      this.emit();
    };
  }
  private emit(): void { for (const listener of this.listeners) listener(); }
}

export const pickerLease = new PickerLease();

/** The mode sheet. One instance, shared by the empty notebook, the corner button, and the intake page. */
class CaptureSheet {
  open = false;
  private listeners = new Set<Listener>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  show(): void {
    if (this.open) return;
    this.open = true;
    this.emit();
  }
  hide(): void {
    if (!this.open) return;
    this.open = false;
    this.emit();
  }
  private emit(): void { for (const listener of this.listeners) listener(); }
}

export const captureSheet = new CaptureSheet();
