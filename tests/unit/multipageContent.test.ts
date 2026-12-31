import { describe, expect, it } from 'vitest';
import { contentHit } from '../../scripts/multipage-p0/lib/content.mjs';

// Synthetic regression for the cross-line digit-fusion false positive (#399).
// A wrapped solution ends a line with "…=16.9" and the next line begins with
// "(1+x)²=1.69"; stripping the newline fused them into "16.91" and the
// adjacent-number guard then rejected a perfectly correct anchor match.
type Obs = { page: string; box: number[]; text: string; role: string; number?: number; part?: string };
const obs = (text: string, extra: Partial<Obs> = {}): Obs => ({
  page: 'p', box: [0, 0, 1, 1], text, role: 'student_work', ...extra,
});
const gold = (tokens: string[], part = '1') => ({ id: 'g', tokens, kind: 'work', page: 'p', box: [0, 0, 1, 1], part });

describe('content anchor matching across line boundaries (#399)', () => {
  const q22 = gold(['10(1+x)^2=16.9', '10(1+x)²=16.9']);
  const full = '解：(1)设增长率为x\n10(1+x)²=16.9\n(1+x)²=1.69\n1+x 解得\nx₁=0.3=30%\nx₂=-2.3(舍)\n∴平均增长率为30%';

  it('matches the growth-rate anchor in the full wrapped solution', () => {
    expect(contentHit(q22, [obs(full)])).toBe(true);
  });

  it('matches when only the first two lines are present', () => {
    expect(contentHit(q22, [obs('解：(1)设增长率为x\n10(1+x)²=16.9')])).toBe(true);
  });

  it('still rejects a same-line longer number (16.9 must not match 16.91)', () => {
    expect(contentHit(gold(['16.9']), [obs('a16.91')])).toBe(false);
  });

  it('accepts the exact number with a letter prefix', () => {
    expect(contentHit(gold(['16.9']), [obs('a16.9')])).toBe(true);
  });

  it('accepts a digit junction that is genuinely across a line break', () => {
    expect(contentHit(gold(['16.9']), [obs('a16.9\n1xx')])).toBe(true);
    expect(contentHit(gold(['16.9']), [obs('a16.9\n.5')])).toBe(true);
  });

  it('does not fuse a leading digit across the previous line', () => {
    expect(contentHit(gold(['9cd']), [obs('19cd')])).toBe(false);
    expect(contentHit(gold(['9cd']), [obs('1\n9cd')])).toBe(true);
  });

  it('keeps the exponent guard: v=-½t is not v=-½t²', () => {
    expect(contentHit(gold(['v=-½t']), [obs('v=-½t²')])).toBe(false);
  });

  it('joins adjacent fragments without fusing their boundary digits', () => {
    const g = { ...gold(['16.9']), box: [0, 0, 1, 1] };
    const a = obs('a16.9', { box: [0, 0, 0.5, 0.5] });
    const b = obs('1xx', { box: [0, 0.5, 0.5, 1] });
    expect(contentHit(g, [a, b])).toBe(true);
  });
});
