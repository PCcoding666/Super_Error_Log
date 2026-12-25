/**
 * Reading a teacher's mark as a verdict. Pure text rules, no store access, so the provider can use them
 * while it decides which marks are worth a check of their own.
 */

/**
 * The model sometimes describes a mark instead of transcribing it:「红色叉号(判错)」「红色对勾」「打叉」.
 * Those become the symbol before any rule below runs, as do the other glyphs of a lone cross or tick.
 * Anything else is returned trimmed, unchanged.
 */
export function canonicalMarkText(raw: string): string {
 const text=raw.trim();
 // One cross or one tick in any of its glyphs is the same mark.
 if(/^[×✗✘╳✕❌]$/u.test(text))return '×';
 if(/^[√✓✔☑]$/u.test(text))return '√';
 const note=String.raw`(?:\s*[（(][^）)]{0,12}[)）])?`;
 const colour=String.raw`(?:老师的?)?(?:红色?|红笔|蓝色?)?的?`;
 if(new RegExp(`^${colour}(?:叉号?|叉叉|打叉|画叉|错号)${note}$`,'u').test(text))return '×';
 if(new RegExp(`^${colour}(?:对勾|对号|对钩|勾号|打勾|打钩|钩|勾)${note}$`,'u').test(text))return '√';
 return text;
}
/** Optional score unit after a number: 分, or the prime/apostrophe teachers write（8'、8’、8′）(#389). */
const SCORE_UNIT = "(?:分|['’′])?";
/** Full marks printed with the stem, e.g. 「（6分）」「(本题 12 分)」「（满分10分）」. */
export function fullMarksOf(stem:string):number|null {
 const m=/[（(]\s*(?:本小?题)?\s*(?:满分)?\s*(?:共)?\s*(\d+(?:\.\d+)?)\s*分\s*[)）]/u.exec(stem);
 const n=m?Number(m[1]):NaN;return Number.isFinite(n)&&n>0?n:null;
}
/** Visible teacher marks that mean "not full marks". Whole-mark patterns only, so「没有错误」「不错」never count.
 * Includes ×, half ticks, circles, 「-6」 without 分, 「扣2」, a fraction below full marks,
 * and a bare score below the stem's printed full marks. Scores may carry 分 or a prime unit
 * (「-4'」「扣2’」「8'/14'」「8'」); without full marks a bare positive score never decides (#389). */
export function teacherMarkMeansWrong(raw:string,fullMarks:number|null=null):boolean {
 const text=canonicalMarkText(raw).replace(/[。.!！,，;；]+$/u,'').replace(/\s+/gu,' ');
 if(!text||text.length>60)return false;
 // A cross followed by the teacher's comment, e.g.「× 漏了 x≤5」. The cross itself is the verdict.
 if(/^[×✗✘╳✕❌]\s*\S/u.test(text))return true;
 // A transcribed Latin X: alone, or followed by a comment (not an expression such as「x = 5」).
 if(/^[Xx](?:\s+(?![=<>≤≥+\-−])\S.*)?$/u.test(text)&&!/(?<!不)正确|很好|不错|真棒|满分/u.test(text))return true;
 if(text.length>24)return false;
 if(/^(?:错|错误|答错|做错|不对|不正确|答案错误|错了|半对|对一半|部分正确|不完整|未答|没做|空)$/u.test(text))return true;
 if(/^[^\p{L}\p{N}]*[×✗✘╳✕❌][^\p{L}\p{N}]*$/u.test(text))return true;
 // Half ticks: a tick with a slash through or beside it, or the word on its own.
 if(/^(?:[√✓✔]\s*[\/／\\丿]|[\/／\\]\s*[√✓✔]|半\s*[√✓✔])$/u.test(text))return true;
 // A circle around/next to the answer is a common error mark.
 if(/^[○◯〇⭕◎]$/u.test(text))return true;
 if(new RegExp(String.raw`^(?:[-−－–]\s*\d+(?:\.\d+)?\s*${SCORE_UNIT}|扣\s*\d+(?:\.\d+)?\s*${SCORE_UNIT})(?:\s+.*)?$`,'u').test(text))return true;
 if(new RegExp(String.raw`^(?:[×✗✘╳✕]\s*)?[-−－–]\s*\d+(?:\.\d+)?\s*${SCORE_UNIT}$`,'u').test(text))return true;
 const fraction=new RegExp(String.raw`^(?:得\s*)?(\d+(?:\.\d+)?)\s*${SCORE_UNIT}\s*[\/／]\s*(\d+(?:\.\d+)?)\s*${SCORE_UNIT}$`,'u').exec(text);
 if(fraction){const earned=Number(fraction[1]),total=Number(fraction[2]);return total>0&&earned<total;}
 const bare=new RegExp(String.raw`^(?:得\s*)?[+＋]?\s*(\d+(?:\.\d+)?)\s*${SCORE_UNIT}$`,'u').exec(text);
 if(bare&&fullMarks!==null)return Number(bare[1])<fullMarks;
 return false;
}
/** Crosses and the word for wrong are wrong. Half marks, deductions, and partial credit are partial. */
export function markOutcome(raw: string, fullMarks: number | null = null): 'wrong' | 'partial' | 'right' | null {
  if (teacherMarkMeansRight(raw, fullMarks)) return 'right';
  if (!teacherMarkMeansWrong(raw, fullMarks)) return null;
  const text = canonicalMarkText(raw).replace(/[。.!！,，;；]+$/u, '').replace(/\s+/gu, ' ');
  if (/^[×✗✘╳✕❌]/u.test(text) || /^[Xx](?:\s|$)/u.test(text) || /^(?:错|错误|答错|做错|不对|不正确|答案错误|错了|未答|没做|空)$/u.test(text)) return 'wrong';
  return 'partial';
}
/** A tick on its own (optionally with full marks), or the plain word for "right". Never a half tick. */
export function teacherMarkMeansRight(raw:string,fullMarks:number|null=null):boolean {
 const text=canonicalMarkText(raw).replace(/[。.!！,，;；]+$/u,'').replace(/\s+/gu,' ');
 if(!text||text.length>24||teacherMarkMeansWrong(text,fullMarks))return false;
 if(/^(?:对|正确|全对|满分|[√✓✔☑]+)$/u.test(text))return true;
 const scored=new RegExp(String.raw`^[√✓✔☑]\s*(?:得\s*)?[+＋]?\s*(\d+(?:\.\d+)?)\s*${SCORE_UNIT}$`,'u').exec(text);
 return !!scored&&fullMarks!==null&&Number(scored[1])>=fullMarks;
}
/** A mark that can settle a question either way: a cross, the word for wrong, a deduction, a half tick, or a plain tick. */
export function markDecidesOutcome(raw:string,fullMarks:number|null=null):boolean {
 return teacherMarkMeansWrong(raw,fullMarks)||teacherMarkMeansRight(raw,fullMarks);
}
/** Red-pen mark kinds reported by fast intake (#209). Only fast-mode teacher_mark fragments carry one. */
export const TEACHER_MARK_KINDS = ['tick', 'cross', 'slash', 'half', 'circle', 'score', 'writing'] as const;
export type TeacherMarkKind = typeof TEACHER_MARK_KINDS[number];
/** Praise written in red pen is not a correction. Whole-text match, case-insensitive for `good`. */
const WRITTEN_PRAISE = /^(?:很好|不错|真棒|正确|满分|good)$/iu;
/**
 * Verdict for a teacher-mark fragment. Without `markKind` this is exactly the existing text rules.
 * A red-pen written correction (`markKind: 'writing'`) counts as wrong unless the text is a right mark
 * or praise (#209 maintainer decision); the existing functions themselves are unchanged.
 */
export function markFragmentVerdict(fragment: { text: string; markKind?: TeacherMarkKind }, fullMarks: number | null = null): { meansWrong: boolean; outcome: 'wrong' | 'partial' | 'right' | null } {
 const outcome = markOutcome(fragment.text, fullMarks);
 if (fragment.markKind === 'writing' && outcome !== 'right' && !teacherMarkMeansRight(fragment.text, fullMarks)) {
  const text = fragment.text.trim().replace(/[。.!！,，;；]+$/u, '').replace(/\s+/gu, ' ');
  if (!WRITTEN_PRAISE.test(text)) return { meansWrong: true, outcome: 'wrong' };
 }
 return { meansWrong: outcome === 'wrong' || outcome === 'partial', outcome };
}
