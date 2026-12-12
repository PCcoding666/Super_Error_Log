/**
 * The intake bottom bar (#128) is one compact row. The main button already reads
 * 「加入已选 N 道并完成」 (#126, #293), so a separate 「已选 N 题」 line is redundant — unless it
 * carries information the button does not: picks hidden by the day filter live on photos
 * outside the current list, and the note 「其中 N 题不在当前列表，仍会保留」 must stay visible.
 *
 * This decides only whether the line earns visible space. The full text is always kept in
 * the DOM (role="status", data-testid="intake-selected") so the count is still announced and
 * existing assertions keep reading it; when it is redundant the line is visually hidden.
 */
import { selectionCountText } from '../../../src/web/intakeSelection.js';

export interface IntakeSelectedLine {
  /** True only when the line says something the main button does not (hidden picks). */
  visible: boolean;
  /** Full status text, kept in the DOM whether or not the line is visible. */
  text: string;
}

export function intakeSelectedLine(total: number, hidden: number): IntakeSelectedLine {
  return { visible: hidden > 0, text: selectionCountText(total, hidden) };
}
