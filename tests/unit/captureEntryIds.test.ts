/**
 * #111 round 2: the capture entry input ids. Ionic keeps HomePage mounted while /s/new is shown, so
 * the empty-notebook body entry and the dock entry must not share one id (the body entry used to fall
 * back to the dock's default camera-input). The repo's root tsconfig (NodeNext, no DOM lib) cannot
 * typecheck an import of the client component graph, so — like the existing #109 guard — this checks
 * the wiring in source: the page passes the distinct id, the dock keeps its default, and PickLabel
 * puts that id on the real input. The behavioural arrival-time tests live in captureModeArrival.test.ts.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (name: string): string => readFileSync(path.resolve('client/src', name), 'utf8');

describe('capture entry input ids (#111)', () => {
  it('the empty-notebook body entry passes its own id, distinct from the dock default', () => {
    const home = read('pages/HomePage.tsx');
    // HomePage has exactly one CaptureEntry — the empty-notebook body entry. It must not fall back
    // to the dock's default id: both stay mounted when /s/new opens over an empty notebook.
    expect(home.match(/<CaptureEntry/g)).toHaveLength(1);
    expect(home).toMatch(/<CaptureEntry[^>]*inputId="home-capture-input"[^>]*>/);
    const dock = read('components/CaptureDock.tsx');
    expect(dock).toMatch(/inputId=\{props\.inputId \?\? 'camera-input'\}/);
    expect('home-capture-input').not.toBe('camera-input');
  });

  it('the id prop lands on the real file input (and its test id), not on a wrapper', () => {
    const input = read('components/CaptureInput.tsx');
    expect(input).toMatch(/<input\s+id=\{props\.inputId\}/);
    expect(input).toMatch(/data-testid=\{props\.inputId\}/);
    // The sheet's 开始 keeps a third, separate id so it never collides with either entry.
    const dock = read('components/CaptureDock.tsx');
    expect(dock).toMatch(/inputId="capture-start-input"/);
  });
});
