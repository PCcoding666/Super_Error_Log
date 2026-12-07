/** Row label for a printed question number. Digits (and 1(2)-style subparts) read 第 N 题;
 * a word heading such as 易错点睛 is shown as is; a missing number reads 题号不清. */
export function questionLabel(number: string | number | null | undefined): string {
  const text = number == null ? '' : String(number).trim();
  if (!text) return '题号不清';
  return /^[0-9０-９]/.test(text) ? `第 ${text} 题` : text;
}
