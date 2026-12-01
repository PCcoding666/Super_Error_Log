import { persistedModeAfterPick, pickedFileDestination, resolvePickRoute, type CaptureRouteKind } from './captureEntry.js';
import { captureSession, type CaptureMode, type CaptureSession } from './captureSession.js';
import { uploader } from './uploader.js';

/** Injectable seams so the arrival-time commit can be exercised without a browser. */
export interface PickCommitDeps {
  session?: CaptureSession;
  knownRoute?: () => CaptureRouteKind | null;
  fetchRoute?: () => Promise<CaptureRouteKind>;
  addUpload?: (files: File[]) => void;
  waitMs?: number;
}

/**
 * Commit a file that just arrived (#111). The route is resolved here, at arrival time, not when the picker
 * opened: a cold-load picker may outlive the /s/api/upload probe. Only a materials commit persists the
 * mode, so a cancelled picker (no file) and a legacy / unresolved commit never overwrite the remembered
 * value. An open materials tray always appends to the same set; it is never discarded or submitted here.
 */
export async function commitPickedFiles(files: File[], explicit: CaptureMode | undefined, navigate: (path: string) => void, deps: PickCommitDeps = {}): Promise<void> {
  // A cancelled picker delivers no file. Nothing arrives, nothing is committed, and the remembered
  // mode is never touched — the same invariant the input's change handler keeps one layer up.
  if (files.length === 0) return;
  const session = deps.session ?? captureSession;
  const knownRoute = deps.knownRoute ?? (() => uploader.knownRoute()?.kind ?? null);
  const fetchRoute = deps.fetchRoute ?? (() => uploader.route().then(mode => mode.kind));
  const route = await resolvePickRoute(knownRoute(), fetchRoute, deps.waitMs);
  const mode = explicit ?? session.mode;
  const destination = pickedFileDestination(route, mode, session.pages.length);
  const persist = persistedModeAfterPick(route, destination);
  if (persist) session.setMode(persist);
  if (destination === 'tray') {
    session.add(files);
    return;
  }
  // Legacy, or a route still unknown after the brief wait: upload as single pages and keep the stored mode.
  (deps.addUpload ?? (picked => uploader.add(picked)))(files);
  navigate('/new');
}
