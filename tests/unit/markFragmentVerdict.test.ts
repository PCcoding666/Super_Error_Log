import { describe, expect, it } from 'vitest';
import { markFragmentVerdict, markOutcome, teacherMarkMeansRight, teacherMarkMeansWrong } from '../../src/materials/markText.js';

/** Without markKind the helper must equal the existing text rules exactly, for every input. */
const plainTexts: Array<{ text: string; full: number | null }> = [
  { text: '×', full: null },
  { text: '√', full: null },
  { text: '半√', full: null },
  { text: '○', full: null },
  { text: '-2', full: null },
  { text: '扣2分', full: null },
  { text: '3/6', full: null },
  { text: '错', full: null },
  { text: '很好', full: null },
  { text: '不错', full: null },
  { text: '没有错误', full: null },
  { text: 'x = 5', full: null },
  { text: '红色叉号', full: null },
  { text: '√ 6分', full: 6 },
  { text: '8', full: 10 },
  { text: '10', full: 10 },
  { text: 'Good', full: null },
  { text: '', full: null },
];

describe('markFragmentVerdict', () => {
  it.each(plainTexts)('equals the legacy rules without markKind: $text (full=$full)', ({ text, full }) => {
    const verdict = markFragmentVerdict({ text }, full);
    expect(verdict.meansWrong).toBe(teacherMarkMeansWrong(text, full));
    expect(verdict.outcome).toBe(markOutcome(text, full));
  });

  it('treats a red-pen written correction as wrong', () => {
    expect(markFragmentVerdict({ text: '漏了负号', markKind: 'writing' })).toEqual({ meansWrong: true, outcome: 'wrong' });
    expect(markFragmentVerdict({ text: 'x≤5 漏了', markKind: 'writing' })).toEqual({ meansWrong: true, outcome: 'wrong' });
    expect(markFragmentVerdict({ text: '订正：符号错了', markKind: 'writing' })).toEqual({ meansWrong: true, outcome: 'wrong' });
  });

  it('does not treat written praise as wrong', () => {
    for (const text of ['很好', '不错', '真棒', 'good', 'Good', 'GOOD']) {
      const verdict = markFragmentVerdict({ text, markKind: 'writing' });
      expect(verdict.meansWrong).toBe(false);
      expect(verdict.outcome).not.toBe('wrong');
    }
  });

  it('keeps a written right mark right', () => {
    expect(markFragmentVerdict({ text: '正确', markKind: 'writing' })).toEqual({ meansWrong: false, outcome: 'right' });
    expect(markFragmentVerdict({ text: '满分', markKind: 'writing' })).toEqual({ meansWrong: false, outcome: 'right' });
  });

  it('delegates symbol kinds to the existing rules', () => {
    expect(markFragmentVerdict({ text: '√', markKind: 'tick' })).toEqual({ meansWrong: false, outcome: 'right' });
    expect(markFragmentVerdict({ text: '×', markKind: 'cross' })).toEqual({ meansWrong: true, outcome: 'wrong' });
    expect(markFragmentVerdict({ text: '×', markKind: 'slash' })).toEqual({ meansWrong: true, outcome: 'wrong' });
    expect(markFragmentVerdict({ text: '半√', markKind: 'half' })).toEqual({ meansWrong: true, outcome: 'partial' });
    expect(markFragmentVerdict({ text: '○', markKind: 'circle' })).toEqual({ meansWrong: true, outcome: 'partial' });
    expect(markFragmentVerdict({ text: '-2', markKind: 'score' })).toEqual({ meansWrong: true, outcome: 'partial' });
  });

  it('a writing mark whose text is already a cross stays wrong', () => {
    expect(markFragmentVerdict({ text: '× 漏了', markKind: 'writing' })).toEqual({ meansWrong: true, outcome: 'wrong' });
  });

  it('the legacy functions themselves are unchanged', () => {
    expect(teacherMarkMeansWrong('漏了负号')).toBe(false);
    expect(markOutcome('漏了负号')).toBeNull();
    expect(teacherMarkMeansRight('很好')).toBe(false);
  });
});
