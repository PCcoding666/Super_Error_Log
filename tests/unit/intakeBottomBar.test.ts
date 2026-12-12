import { describe, expect, it } from 'vitest';
import { intakeSelectedLine } from '../../client/src/lib/intakeBottomBar.js';
import { selectionCountText } from '../../src/web/intakeSelection.js';

describe('intake bottom bar selected line (#128)', () => {
  it('hides the redundant count line when every pick is on screen', () => {
    // The main button already says 「加入已选 N 道并完成」, so a plain count earns no row.
    expect(intakeSelectedLine(0, 0)).toEqual({ visible: false, text: '已选 0 题' });
    expect(intakeSelectedLine(1, 0)).toEqual({ visible: false, text: '已选 1 题' });
    expect(intakeSelectedLine(3, 0)).toEqual({ visible: false, text: '已选 3 题' });
  });

  it('keeps the line visible when picks are hidden from the current list', () => {
    // Hidden picks are information the button count does not convey; the note must show.
    expect(intakeSelectedLine(3, 2)).toEqual({ visible: true, text: '已选 3 题（其中 2 题不在当前列表，仍会保留）' });
    expect(intakeSelectedLine(1, 1)).toEqual({ visible: true, text: '已选 1 题（其中 1 题不在当前列表，仍会保留）' });
  });

  it('always keeps the full status text in the DOM, visible or not', () => {
    // role="status" / data-testid="intake-selected" keep reading the same text either way.
    for (const [total, hidden] of [[0, 0], [2, 0], [5, 1], [4, 4]] as const) {
      const line = intakeSelectedLine(total, hidden);
      expect(line.text).toBe(selectionCountText(total, hidden));
      expect(line.visible).toBe(hidden > 0);
    }
  });
});
