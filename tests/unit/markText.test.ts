import { describe, expect, it } from 'vitest';
import { canonicalMarkText, markDecidesOutcome, markOutcome, teacherMarkMeansRight, teacherMarkMeansWrong } from '../../src/materials/markText.js';

describe('teacher marks the model described in words', () => {
  it('reads a described cross as wrong and a described tick as right', () => {
    for (const text of ['红色叉号(判错)', '红叉', '打叉', '老师的红色叉号', '叉（判错）']) {
      expect(canonicalMarkText(text)).toBe('×');
      expect(markOutcome(text)).toBe('wrong');
    }
    for (const text of ['红色对勾', '红勾', '打勾', '对勾（判对）', '红笔打钩']) {
      expect(canonicalMarkText(text)).toBe('√');
      expect(teacherMarkMeansRight(text)).toBe(true);
      expect(teacherMarkMeansWrong(text)).toBe(false);
    }
  });

  it('treats every glyph of a lone cross or tick as the same mark', () => {
    expect(['×', '✗', '✘', '╳', '✕'].map(canonicalMarkText)).toEqual(['×', '×', '×', '×', '×']);
    expect(['√', '✓', '✔'].map(canonicalMarkText)).toEqual(['√', '√', '√']);
  });

  it('leaves words that only contain the characters alone', () => {
    for (const text of ['没有错误', '不错', '勾股定理', '叉乘', '红色叉号与扣分', '120°', '圈']) {
      expect(canonicalMarkText(text)).toBe(text);
      expect(markDecidesOutcome(text)).toBe(false);
    }
    expect(markDecidesOutcome('-3')).toBe(true);
  });
});

describe('#389 prime/apostrophe score units', () => {
  it('reads a prime-unit earned score below full marks as partial, in every prime glyph', () => {
    expect(markOutcome("8'", 14)).toBe('partial');
    expect(markOutcome("1'", 14)).toBe('partial');
    expect(markOutcome('8’', 14)).toBe('partial');
    expect(markOutcome('8′', 14)).toBe('partial');
    expect(markOutcome("+8'", 14)).toBe('partial');
    expect(markOutcome("得8'", 14)).toBe('partial');
    expect(teacherMarkMeansWrong("8'", 14)).toBe(true);
  });

  it('reads prime-unit deductions and fractions without full marks, like their 分 forms', () => {
    expect(markOutcome("-4'", null)).toBe('partial');
    expect(markOutcome('−2.5′', null)).toBe('partial');
    expect(markOutcome('扣2’', null)).toBe('partial');
    expect(markOutcome('扣 3’', null)).toBe('partial');
    expect(markOutcome("8'/14'", null)).toBe('partial');
    expect(markOutcome("8'/14分", null)).toBe('partial');
    expect(markOutcome("得2'/6'", null)).toBe('partial');
    expect(markOutcome("× -4'", null)).toBe('wrong');
    // The 分 forms keep working exactly as before.
    expect(markOutcome('-4分', null)).toBe('partial');
    expect(markOutcome('扣3分', null)).toBe('partial');
    expect(markOutcome('3/5', null)).toBe('partial');
    expect(markOutcome('得2/6分', null)).toBe('partial');
  });

  it('reads a ticked prime-unit full score as right; a ticked score below full marks decides nothing', () => {
    expect(markOutcome("√ 14'", 14)).toBe('right');
    expect(markOutcome('✓+10′', 10)).toBe('right');
    expect(markOutcome('√ 得14’', 14)).toBe('right');
    expect(teacherMarkMeansRight("√ 14'", 14)).toBe(true);
    // Consistent with the bare-number rule on origin/main: √ 8 on a 14-point question is undecided.
    expect(teacherMarkMeansRight('√ 8', 14)).toBe(false);
    expect(markOutcome('√ 8', 14)).toBeNull();
    expect(markOutcome("√ 8'", 14)).toBeNull();
    expect(markOutcome("√ 14'", null)).toBeNull();
  });

  it('never decides a bare prime score without full marks, or at/above full marks without a tick', () => {
    expect(markOutcome("8'", null)).toBeNull();
    expect(markOutcome("1'", null)).toBeNull();
    expect(markOutcome('9', null)).toBeNull();
    expect(markOutcome("14'", 14)).toBeNull();
    expect(markOutcome("15'", 14)).toBeNull();
    expect(teacherMarkMeansWrong("14'", 14)).toBe(false);
    expect(teacherMarkMeansWrong("15'", 14)).toBe(false);
    expect(markOutcome("14'/14'", null)).toBeNull();
  });

  it('never reads algebraic or angle text with primes as a score', () => {
    for (const text of ["1''", "x'", "f'(x)", "30°15'", "30° 15'", "A'B'", "1'2'"]) {
      expect(markOutcome(text, 14), text).toBeNull();
      expect(teacherMarkMeansWrong(text, 14), text).toBe(false);
      expect(teacherMarkMeansRight(text, 14), text).toBe(false);
    }
  });
});
