import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CAPTURE_MODE_NOTE, captureEntryAction, captureModeControlLocked, pickedFileDestination, resolvePickRoute, showCaptureModeControl } from '../../client/src/lib/captureEntry.js';

describe('capture entry', () => {
  it('keeps the pill note with the selected tab', () => {
    expect(CAPTURE_MODE_NOTE.single).toBe('一张纸拍完就用单页');
    expect(CAPTURE_MODE_NOTE.multi).toBe('适用于答题卡与试卷不在一页上的情况');
  });

  it('opens the camera directly on a normal tap: no chooser sheet on idle materials, no held dead end', () => {
    // #111: a routine shot must not cost a mode-selection tap. Idle materials is a real file label.
    expect(captureEntryAction('materials', 0, 'single')).toBe('direct');
    expect(captureEntryAction('materials', 0, 'multi')).toBe('direct');
    // An open tray appends; it is never locked back into a held single button.
    expect(captureEntryAction('materials', 2, 'multi')).toBe('direct');
    expect(captureEntryAction('materials', 2, 'single')).toBe('direct');
    // Legacy and a still-pending route stay a direct label so the picker keeps its input.
    expect(captureEntryAction('legacy', 0, 'single')).toBe('direct');
    expect(captureEntryAction(null, 0, 'multi')).toBe('direct');
  });

  it('shows the mode control on materials or an open tray, and locks it while a set is open', () => {
    expect(showCaptureModeControl('materials')).toBe(true);
    expect(showCaptureModeControl('legacy')).toBe(false);
    expect(showCaptureModeControl(null)).toBe(false);
    expect(showCaptureModeControl('materials', 0)).toBe(true);
    // A failed route probe maps to 'legacy', but a tray staged by a later successful arrival is
    // materials by definition: the control stays visible (locked) instead of disappearing.
    expect(showCaptureModeControl('legacy', 2)).toBe(true);
    expect(showCaptureModeControl(null, 1)).toBe(true);
    expect(showCaptureModeControl('legacy', 0)).toBe(false);
    expect(showCaptureModeControl(null, 0)).toBe(false);
    // Idle: enabled. Open tray: disabled (finish or discard first), never a persistent mode bar.
    expect(captureModeControlLocked(0)).toBe(false);
    expect(captureModeControlLocked(1)).toBe(true);
    expect(captureModeControlLocked(8)).toBe(true);
  });

  it('routes a file by the remembered mode for camera and album alike, and keeps a tray one set', () => {
    // Album follows the same remembered mode as camera: multi stages a tray, single uploads.
    expect(pickedFileDestination('materials', 'multi', 0)).toBe('tray');
    expect(pickedFileDestination('materials', 'single', 0)).toBe('upload');
    expect(pickedFileDestination('materials', undefined, 0)).toBe('upload');
    // An open tray appends regardless of the incoming mode; it is not split into a second upload.
    expect(pickedFileDestination('materials', 'single', 2)).toBe('tray');
    expect(pickedFileDestination('materials', undefined, 2)).toBe('tray');
    // Legacy and unknown routes upload as single even if the stored mode says multi.
    expect(pickedFileDestination('legacy', 'multi', 0)).toBe('upload');
    expect(pickedFileDestination('legacy', undefined, 2)).toBe('upload');
    expect(pickedFileDestination(null, 'multi', 0)).toBe('upload');
    expect(pickedFileDestination(null, undefined, 0)).toBe('upload');
  });

  it('resolves a pending route at file arrival, honouring materials and falling back on timeout', async () => {
    // A known route is used immediately; the remembered mode then applies.
    expect(await resolvePickRoute('materials', () => new Promise(() => {}), 5)).toBe('materials');
    expect(await resolvePickRoute('legacy', () => new Promise(() => {}), 5)).toBe('legacy');
    // A pending route that resolves to materials within the window lets a remembered multi stage a tray.
    expect(await resolvePickRoute(null, async () => 'materials', 1000)).toBe('materials');
    // Still pending when the window closes -> null, so the caller falls back to a single upload.
    expect(await resolvePickRoute(null, () => new Promise(() => {}), 20)).toBeNull();
    // A failed probe also falls back rather than hanging.
    expect(await resolvePickRoute(null, () => Promise.reject(new Error('offline')), 1000)).toBeNull();
  });

  it('does not open the capture picker by calling click() on an input', () => {
    const source = ['components/CaptureDock.tsx', 'components/CaptureInput.tsx', 'pages/HomePage.tsx', 'pages/IntakePage.tsx']
      .map(name => readFileSync(path.resolve('client/src', name), 'utf8'))
      .join('\n');
    expect(source).not.toMatch(/\.click\s*\(/);
  });
});
