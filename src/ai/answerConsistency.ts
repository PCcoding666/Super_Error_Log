/**
 * AI 解答的答案栏和解题过程的最终结论是否一致（#232）。
 * 模型先写 answer、再写 solution 时，推导到最后改了主意，答案栏没跟着改（2026-12-07 线上测试账号选择题 4 条，例如答案栏 A、
 * 解题过程最后「综上，正确答案为 B」）。讲解视频照答案栏核对，又会讲出「答案条写 A、口播说 B」的视频。
 *
 * 只在能可靠取到结论时判断，取不到就当一致（不因为写法少见把好解答打回）：
 * - 答案栏是选项字母（A、BD、A,C）：从解题过程里找最后一处「故选 X」「正确答案为 X」「对应选项 X」「X 为正确答案」「答案：X」，比字母集合；
 *   逐项分析里的「选项 C 错误」「结论：D 选项说……」不算结论。
 * - 其他题：只看解题过程最后一行「答案：…」，用讲解视频同一套答案比对（answersMatch，两个方向都试）；分小问的答案不判断。
 * 纯函数，不碰数据库、不碰网络。
 */
import { answersMatch } from '../explainer/script.js';

const LETTERS = String.raw`([A-G](?:\s*[、,，和与及]?\s*[A-G])*)(?![A-Za-z])`;
/** 后面跟着这些字的是逐项判断（「选项 C 错误」「D 选项说……」），不是最终结论。 */
const NOT_FINAL = String.raw`(?!\s*(?:项|选项)?\s*(?:错|不正确|不对|正确与否|说|的说法|是错))`;
const CHOICE_CONCLUSIONS = [
  String.raw`(?:故|所以|因此|即|应|综上[^。\n]{0,8}?|只能|应该)\s*选\s*(?:择)?\s*(?:项)?\s*${LETTERS}${NOT_FINAL}`,
  String.raw`(?:对应|正确的?|符合题意的)选项\s*(?:为|是|：|:)?\s*${LETTERS}${NOT_FINAL}`,
  String.raw`(?:正确|最终)?答案\s*(?:应)?(?:为|是|选|：|:)\s*(?:选项)?\s*${LETTERS}${NOT_FINAL}`,
  String.raw`结论\s*[：:]\s*(?:选)?\s*${LETTERS}${NOT_FINAL}`,
  String.raw`${LETTERS}\s*(?:选项)?\s*为(?:严谨|正确|最终|本题)?的?答案`,
  String.raw`(?:不正确|正确|符合题意|错误|不符合题意)的(?:是|有|选项是|选项为)\s*${LETTERS}${NOT_FINAL}`,
].map(source => new RegExp(source, 'g'));
/** 分小问的答案：（1）… （2）…、①②、分号隔开。这类不和「答案：」行逐字比。 */
const MULTI_PART = /[（(]\s*[1-9一二三四]\s*[)）]|[①②③④⑤]|[；;]/;

const plain = (s: string): string => s.replace(/\*\*/g, '');
const sortedLetters = (s: string): string => [...new Set(s.match(/[A-G]/g) ?? [])].sort().join('');

/** 答案栏是纯选项字母时返回排好序的字母（「BD」「A」），否则 null。 */
export function choiceLetters(answer: string): string | null {
  const t = plain(answer).replace(/[$\s。.]/g, '').replace(/^(?:选项|选)/, '').replace(/选项$/, '');
  return /^[A-G](?:[、,，和与及]?[A-G])*$/.test(t) ? sortedLetters(t) : null;
}

/** 解题过程里最后一处选择题结论的字母；没有就 null。 */
export function choiceConclusion(solution: string): string | null {
  const text = plain(solution);
  let best: { at: number; letters: string } | null = null;
  for (const re of CHOICE_CONCLUSIONS) {
    for (const m of text.matchAll(re)) {
      if (!best || m.index! > best.at) best = { at: m.index!, letters: sortedLetters(m[1]!) };
    }
  }
  return best?.letters ?? null;
}

/** 解题过程最后一行「答案：…」（可带列表符号、加粗）里的内容；最后一个非空行不是这种写法就 null。 */
export function finalAnswerLine(solution: string): string | null {
  const lines = plain(solution).split('\n').map(line => line.trim()).filter(Boolean);
  const last = lines[lines.length - 1] ?? '';
  const m = last.replace(/^(?:[-*>#]+|\d+[.、)])\s*/, '').match(/^(?:最终)?答案\s*[：:]\s*(.+?)[。.]?$/);
  return m ? m[1]!.trim() : null;
}

export type Consistency = { ok: true } | { ok: false; conclusion: string; message: string };

/** 答案栏和解题过程的结论是否一致；不一致时给出要回传给模型的说明。 */
export function checkAnswerConsistency(answer: string, solution: string): Consistency {
  const letters = choiceLetters(answer);
  let conclusion: string | null;
  if (letters) {
    conclusion = choiceConclusion(solution);
    if (!conclusion || conclusion === letters) return { ok: true };
  } else {
    if (MULTI_PART.test(answer)) return { ok: true };
    conclusion = finalAnswerLine(solution);
    if (!conclusion || answersMatch(conclusion, answer) || answersMatch(answer, conclusion)) return { ok: true };
  }
  return {
    ok: false, conclusion,
    message: `answer 写的是「${answer.trim()}」，但 solution 最后的结论是「${conclusion}」，两者不一致。请重新核对推导，改正错的那一处，让 answer 和 solution 的结论一致后重新输出完整 JSON。`,
  };
}
