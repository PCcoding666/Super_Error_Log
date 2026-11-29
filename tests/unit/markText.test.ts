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
