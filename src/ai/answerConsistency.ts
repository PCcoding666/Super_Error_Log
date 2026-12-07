/**
 * AI 解答的答案栏和解题过程的最终结论是否一致（#232）。
 * 模型先写 answer、再写 solution 时，推导到最后改了主意，答案栏没跟着改（2026-12-07 线上测试账号选择题 4 条，例如答案栏 A、
 * 解题过程最后「综上，正确答案为 B」）。讲解视频照答案栏核对，又会讲出「答案条写 A、口播说 B」的视频。
 *
 * 只在能可靠取到结论时判断，取不到就当一致（不因为写法少见把好解答打回）：
 * - 答案栏是选项字母（A、BD、A,C）：从解题过程里找最后一处「故选 X」「正确答案为 X」「对应选项 X」「X 为正确答案」「答案：X」，比字母集合；
 *   逐项分析里的「选项 C 错误」「故选项 A 正确」「结论：D 选项说……」、被驳斥的说法（「有同学认为答案是 A，这是错误的」）不算结论；
 *   「综上，选项 B 正确」「综上，B 正确」这种总结句算。
 * - 其他题：只看解题过程最后一行「答案：…」，用讲解视频同一套答案比对（answersMatch，两个方向都试）；分小问的答案不判断；
 *   比不上但里面的数一样（x=±3 和 x=3 或 x=-3、200 m 和 200 米）也算一致，只是写法、单位不同。
 * 纯函数，不碰数据库、不碰网络。
 */
import { answersMatch } from '../explainer/script.js';

const LETTERS = String.raw`([A-G](?:\s*[、,，和与及或]?\s*[A-G])*)(?![A-Za-z])`;
/**
 * 后面跟着这些字的不是最终结论：
 * - 逐项判断：「选项 C 错误」「故选项 A 正确」「因此选项 A 符合题意」「D 选项说……」。多选题逐项写「故选项 X 正确」时，
 *   取最后一处只剩一个字母，会把对的 ABD 判成和 D 矛盾（独立审查发现）；
 * - 被驳斥的说法：「有同学认为答案是 A，这是错误的」「「答案为 A」是错误的」（易错点常这样写在结论后面）。
 */
const VERDICT = String.raw`(?:错|不正确|不对|正确|对(?!应)|符合|不符合|满足|不满足|成立|不成立|正确与否|说|的说法|是错)`;
const REFUTED = String.raw`[」”"']?\s*[，,]?\s*(?:这|此)?(?:种说法|说法)?\s*(?:是|为)?\s*(?:错|不正确|不对)`;
const NOT_FINAL = String.raw`(?!\s*(?:项|选项)?\s*${VERDICT}|\s*${REFUTED})`;
const CHOICE_CONCLUSIONS = [
  String.raw`(?:故|所以|因此|即|应|综上[^。\n]{0,8}?|只能|应该)\s*(?:本题|此题|该题)?\s*(?:应该|应|只能)?\s*选\s*(?:择)?\s*(?:项)?\s*${LETTERS}${NOT_FINAL}`,
  // 总结句：「综上，选项 B 正确」「综上所述，B 符合题意」（逐项判断不算，总结算）。
  String.raw`综上[^。\n]{0,8}?(?:选项)?\s*${LETTERS}\s*(?:选项|项)?\s*(?:正确|符合题意)(?!与否)`,
  String.raw`(?:对应|正确的?|符合题意的)选项\s*(?:为|是|：|:)?\s*${LETTERS}${NOT_FINAL}`,
  String.raw`(?:正确|最终)?答案\s*(?:应)?(?:为|是|选|：|:)\s*(?:选项)?\s*${LETTERS}${NOT_FINAL}`,
  String.raw`结论\s*[：:]\s*(?:选)?\s*${LETTERS}${NOT_FINAL}`,
  String.raw`${LETTERS}\s*(?:选项)?\s*为(?:严谨|正确|最终|本题)?的?答案`,
  String.raw`(?:不正确|正确|符合题意|错误|不符合题意)的(?:是|有|选项是|选项为)\s*${LETTERS}${NOT_FINAL}`,
].map(source => new RegExp(source, 'g'));
/** 分小问的答案：（1）… （2）…、①②、分号隔开。这类不和「答案：」行逐字比。 */
const MULTI_PART = /[（(]\s*[1-9一二三四]\s*[)）]|[①②③④⑤]|[；;]/;

/** 答案里的数（± 拆成正负两个），去重排序；没有数就 null。 */
function numbersOf(s: string): string | null {
  const t = plain(s).replace(/\\pm(?![a-zA-Z])/g, '±').replace(/[−–—]/g, '-');
  const out = new Set<string>();
  for (const [, sign = '', n] of t.matchAll(/(?<![\d.])(?:([-±])\s*)?(\d+(?:\.\d+)?)/g)) {
    if (sign === '±') { out.add(n!); out.add('-' + n); } else out.add(sign + n!);
  }
  return out.size ? [...out].sort().join(' ') : null;
}

const plain = (s: string): string => s.replace(/\*\*/g, '');
const sortedLetters = (s: string): string => [...new Set(s.match(/[A-G]/g) ?? [])].sort().join('');

/**
 * 答案栏是选项字母时返回排好序的字母（「BD」「A」），否则 null。
 * 兼容选项字母后紧跟成对括号补充值（如「B（$k = 4$）」「BD (均为正确项)」），
 * 不误匹配几何线段或代数式（如「AB = 5」「A + B = 10」）。
 */
export function choiceLetters(answer: string): string | null {
  const t = plain(answer).trim().replace(/[。.]+$/, '').replace(/\s+/g, '');
  const m = t.match(/^(?:选项|选)?\$?([A-G](?:[、,，和与及或]?[A-G])*)\$?(?:选项)?(?:（[^（）]{1,60}）|\([^()]{1,60}\))?$/);
  return m ? sortedLetters(m[1]!) : null;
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
    if (!conclusion || MULTI_PART.test(conclusion) || answersMatch(conclusion, answer) || answersMatch(answer, conclusion)) return { ok: true };
    const numbers = numbersOf(answer);
    if (numbers && numbers === numbersOf(conclusion)) return { ok: true };
  }
  return {
    ok: false, conclusion,
    message: `answer 写的是「${answer.trim()}」，但 solution 最后的结论是「${conclusion}」，两者不一致。请重新核对推导，改正错的那一处，让 answer 和 solution 的结论一致后重新输出完整 JSON。`,
  };
}
