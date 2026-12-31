import { canonicalQuestionNumber, isBareHeaderShell } from './answerSheet.js';
import type { Fragment } from './contracts.js';
import { partPath } from './paperParts.js';
import { printedNumber } from './paperStructure.js';
import type { ResponseIssue } from './responseStructure.js';

const number = (f: Fragment) => canonicalQuestionNumber(f.number);
const item = (f: Fragment) => f.role === 'student_work';
const verified = (f: Fragment) => f.check === 'passed' && !f.uncertainties.length;
const tokens = (f: Fragment) => f.text.trim().normalize('NFKC').replace(/\s+/gu, ' ');
const choice = (s: string) => /^(?:第?(\d+)[题.、:]?\s*)?[(\[]?[A-H][)\]]?(?:\s*\(?(?:已?填涂|已?涂黑)\)?)?$/iu.exec(s);

// A line of numbered choices must not be reduced to whichever number the locator chose.
function mixedChoices(s: string): boolean {
  return /(?:^|\s)\d{1,4}[.、:]?\s*\[?[A-H]\]?(?:[.、,;]\s*|\s+)\d{1,4}[.、:]?\s*\[?[A-H]\]?(?=\s|$|[(,.、;])/iu.test(s)
    || /(?:\[[A-H](?:填涂|涂黑)?\].{0,12}){2}/iu.test(s);
}

function grouped(rows: Fragment[], key: (f: Fragment) => string | null) {
  const result = new Map<string, Fragment[]>();
  for (const f of rows) {
    const k = key(f);
    if (!k) continue;
    if (!result.has(k)) result.set(k, []);
    result.get(k)!.push(f);
  }
  return result;
}

function bounds(rows: Fragment[]) {
  return {
    left: Math.min(...rows.map(f => f.box.x)), right: Math.max(...rows.map(f => f.box.x + f.box.width)),
    top: Math.min(...rows.map(f => f.box.y)), bottom: Math.max(...rows.map(f => f.box.y + f.box.height)),
  };
}

function reversed(first: Fragment[], next: Fragment[]): boolean {
  const a = bounds(first), b = bounds(next);
  const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  const width = Math.min(a.right - a.left, b.right - b.left);
  const height = Math.min(a.bottom - a.top, b.bottom - b.top);
  // A crop may include a narrow strip of the next row or column. Require
  // alignment on the other axis so that strip cannot itself prove a reversal.
  return (b.bottom - a.top <= 0.1 * height && overlapX >= 0.5 * width)
    || (b.right - a.left <= 0.1 * width && overlapY >= 0.5 * height);
}

/** A short run of equally spaced cells can contradict a label, but never
 * supplies one. Vertical choice grids allow horizontal drift within a row
 * because only the filled option may have been located. */
function adjacentCells(first: Fragment, middle: Fragment, last: Fragment): boolean {
  const boxes = [first.box, middle.box, last.box];
  const xs = boxes.map(b => b.x + b.width / 2), ys = boxes.map(b => b.y + b.height / 2);
  const widths = boxes.map(b => b.width), heights = boxes.map(b => b.height);
  const w = Math.max(...widths), h = Math.max(...heights);
  if (w > 0.3 || h > 0.06 || Math.min(...heights) < h * 0.6 || Math.min(...widths) < w * 0.6) return false;
  const spaced = (centers: number[], size: number) => {
    const a = centers[1]! - centers[0]!, b = centers[2]! - centers[1]!;
    return Math.min(a, b) >= size * 0.75 && Math.max(a, b) <= size * 2.1 && Math.abs(a - b) <= size * 0.4;
  };
  return (Math.max(...ys) - Math.min(...ys) < h * 0.4 && spaced(xs, w))
    || (w < 0.09 && Math.max(...xs) - Math.min(...xs) <= w * 3.5 && spaced(ys, h));
}

function sameLine(work: Fragment, mark: Fragment): boolean {
  const a = work.box, b = mark.box;
  const overlap = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  const distance = Math.max(a.x - b.x - b.width, b.x - a.x - a.width);
  return distance < 0.2 && overlap >= 0.7 * Math.max(a.height, b.height);
}

function sameBox(a: Fragment, b: Fragment): boolean {
  const left = a.box, right = b.box;
  const w = Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x);
  const h = Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y);
  return w > 0 && h > 0 && w * h >= 0.93 * Math.max(left.width * left.height, right.width * right.height);
}

/**
 * Spatial context can veto an assignment. It never supplies a missing number
 * or moves handwriting to a neighbouring question. Multiple columns make a
 * surrounding mark inconclusive unless exactly one answer shares its line.
 */
export function responseConflicts(evidence: readonly Fragment[]): Map<string, ResponseIssue> {
  const blocked = new Map<string, ResponseIssue>();
  const work = evidence.filter(item);
  const headings = evidence.filter(f => f.role === 'question' && verified(f) && f.box.x < 0.35
    && f.box.height < 0.1 && !f.subpart && number(f) && printedNumber(f.text) === number(f)
    && (isBareHeaderShell(f.text) || /[（(]\s*[0-9０-９]+\s*分\s*[）)]/u.test(f.text)));
  const selections = new Map<string, Fragment[]>();
  for (const f of work) {
    const n = number(f);
    if (!n || !verified(f)) continue;
    // Two printed, aligned headings delimit the earlier answer block. Do
    // not accept a locator that crosses either boundary. A single heading
    // is insufficient to infer a block or the direction of reading.
    const own = headings.filter(h => number(h) === n);
    if (own.length === 1) {
      const header = own[0]!;
      const crossed = headings.some(h => Math.abs(h.box.x - header.box.x) < 0.07 && (
        (h.box.y < header.box.y && h.box.y <= f.box.y && f.box.y + f.box.height < header.box.y)
        || (h.box.y > header.box.y && h.box.y + h.box.height <= f.box.y)));
      if (crossed) blocked.set(f.fragmentId, 'number_conflict');
    }
    const text = tokens(f);
    const selected = choice(text);
    if (mixedChoices(text) || (selected?.[1] && selected[1] !== n)) blocked.set(f.fragmentId, 'number_conflict');
    else if (!f.subpart && selected) {
      if (!selections.has(n)) selections.set(n, []);
      selections.get(n)!.push(f);
    }
  }
  for (const group of selections.values()) {
    if (group.length > 1) for (const f of group) blocked.set(f.fragmentId, 'competing_work');
  }
  // Require both a contiguous numbered pair and corroborating layout. A
  // gap, a change of row or a lone neighbouring answer proves nothing.
  const cells = work.filter(f => verified(f) && number(f) && !f.subpart && tokens(f).length <= 20);
  for (let i = 2; i < cells.length; i++) {
    const first = cells[i - 2]!, middle = cells[i - 1]!, last = cells[i]!;
    const a = Number(number(first)), b = Number(number(middle)), c = Number(number(last));
    if (a <= c || !adjacentCells(first, middle, last)) continue;
    if (c === b + 1) blocked.set(first.fragmentId, 'number_conflict');
    if (b === a + 1) blocked.set(last.fragmentId, 'number_conflict');
  }
  // A whole row labelled (2) above a separate row labelled (1) is a
  // conflict, never permission to swap their assignments automatically.
  for (const group of grouped(work.filter(verified), number).values()) {
    const parts = grouped(group, f => partPath(f.subpart));
    for (const [key, first] of parts) {
      const next = parts.get(key.replace(/\d+$/u, d => String(Number(d) + 1)));
      if (!next || !reversed(first, next)) continue;
      for (const f of [...first, ...next]) blocked.set(f.fragmentId, 'part_conflict');
    }
  }
  for (const mark of evidence) {
    if (mark.role !== 'teacher_mark' || !verified(mark) || !number(mark)) continue;
    const adjacent = work.filter(f => sameLine(f, mark));
    const row = adjacent[0];
    if (adjacent.length !== 1 || !row || !number(row) || !verified(row)) continue;
    const workPart = partPath(row.subpart), markPart = partPath(mark.subpart);
    const reason = number(row) !== number(mark) ? 'number_conflict'
      : workPart && markPart && workPart !== markPart ? 'part_conflict' : null;
    if (reason) {
      blocked.set(row.fragmentId, reason);
      blocked.set(mark.fragmentId, reason);
    }
  }
  for (let i = 0; i < work.length; i++) {
    const a = work[i]!;
    if (!verified(a)) continue;
    for (const b of work.slice(i + 1)) {
      if (!verified(b) || !sameBox(a, b)) continue;
      if (number(a) === number(b) && a.subpart === b.subpart && tokens(a) === tokens(b)) continue;
      blocked.set(a.fragmentId, 'competing_work');
      blocked.set(b.fragmentId, 'competing_work');
    }
  }
  return blocked;
}
