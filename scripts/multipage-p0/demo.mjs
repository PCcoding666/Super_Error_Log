// Fictional pages rendered locally. The physical layout, simulated extraction
// and independently specified review rectangles are intentionally separate.
import sharp from 'sharp';
import { hash } from './lib/common.mjs';

const dark = '#192c40',
  pen = '#224c90',
  red = '#b83229';
const line = (x, y, t, color = dark, size = 32) =>
  `<text x="${x}" y="${y}" fill="${color}" font-size="${size}" font-family="Arial, sans-serif">${t}</text>`;
const triangle = '<path d="M170 646 V792 H438 Z M170 771 h21 v21" fill="none" stroke="#192c40" stroke-width="4"/>';
const circle = '<circle cx="330" cy="705" r="118" fill="none" stroke="#3a5267" stroke-width="3"/>';
const print = {
  p1: [
    line(80, 165, '1.   8 + 5 = ?'),
    ...['A  12', 'B  13', 'C  14', 'D  16'].map((v, i) => line(116 + i * 149, 219, v, dark, 26)),
    line(80, 337, '2.   Given a = 4 and b = 6, find'),
    line(118, 411, '(1)   2a + b'),
    line(118, 475, '(2)   ab'),
    line(638, 413, '4 + 6 = 10', pen),
    line(80, 594, '3.   Use the right triangle below.'),
    triangle,
    line(127, 735, '5'),
    line(287, 832, '12'),
    line(619, 877, 'Continued on page 2', dark, 24),
  ],
  p2: [
    line(80, 148, '3.   Continued'),
    line(118, 227, '(1)   Find the area.'),
    line(118, 307, '(2)   Find the length of the hypotenuse.'),
    line(80, 445, '4.   36 / 6 = _______'),
    line(80, 543, '5.   Draw a diameter of the circle.'),
    circle,
  ],
  s1: [
    line(80, 183, '1.'),
    line(173, 183, 'A', pen),
    line(265, 184, '×', red, 44),
    line(341, 183, 'B', red),
    line(80, 295, '2.     (6 pts)'),
    line(109, 389, '(1)', dark, 24),
    line(209, 389, '2 × 4 + 6 = 14', pen),
    '<path d="M795 377 l12 12 27 -32" fill="none" stroke="#b83229" stroke-width="5"/>',
    line(109, 503, '(2)', dark, 24),
    line(209, 503, '4 + 6 = 10', pen),
    line(796, 503, '×', red, 44),
    line(653, 305, '3', red, 40),
    line(80, 665, '3.     (1)'),
    line(200, 764, '5 × 12 / 2 = 30', pen),
    line(637, 873, 'Continued on page 2', dark, 24),
  ],
  s2: [
    line(80, 157, '3.     (2)'),
    line(200, 248, '25 + 144 = 169', pen),
    line(200, 305, 'c = 13', pen),
    line(80, 439, '4.'),
    '<path stroke="#95a0ae" d="M178 448 H700"/>',
    line(80, 553, '5.'),
    circle,
    '<path d="M210 695 L449 716" stroke="#224c90" stroke-width="6" stroke-linecap="round"/>',
  ],
};

async function image(page) {
  const side = page[0] === 'p' ? 'QUESTION PAPER' : 'ANSWER SHEET';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1200" viewBox="0 0 1000 1000">
  <rect width="1000" height="1000" fill="#fffefa"/>
  ${line(74, 65, 'SYNTHETIC    /    ' + side, '#486775', 21)} ${line(836, 65, '0' + page[1] + ' / 02', '#486775', 21)}
  <path stroke="#b4c8cf" stroke-width="2" d="M74 88 H926 M74 920 H926"/>
  ${print[page].join('')}${line(75, 963, 'P0    /    LOCAL DEMO', '#486775', 18)}</svg>`;
  return sharp(Buffer.from(svg)).webp({ lossless: true }).toBuffer();
}

const fragment = (role, number, text, box, part = '', extra = {}) => ({
  role,
  number: String(number),
  text,
  box,
  part,
  check: 'passed',
  ...extra,
});
const observed = {
  p1: [
    fragment('question', 1, '1. 8 + 5 = ? A 12 B 13 C 14 D 16', [71, 114, 741, 240]),
    fragment('question', 2, '2. Given a = 4 and b = 6, find', [76, 286, 590, 356]),
    fragment('question', 2, '(1) 2a + b', [101, 366, 415, 423], '(1)'),
    fragment('question', 2, '(2) ab', [100, 434, 421, 491], '(2)'),
    fragment('student_work', 2, '4 + 6 = 10', [606, 365, 866, 456], '(2)'),
    fragment('question', 3, '3. Use the right triangle below.', [66, 538, 718, 612], '', { requiresDiagram: true }),
    fragment('diagram', 3, 'triangle', [95, 619, 493, 850]),
  ],
  p2: [
    fragment('question', 3, '(1) Find the area.', [97, 175, 605, 248], '(1)'),
    fragment('question', 3, '(2) Find the length of the hypotenuse.', [108, 261, 831, 329], '(2)'),
    fragment('question', 4, '4. 36 / 6 = _______', [77, 395, 541, 479]),
    fragment('question', 5, '5. Draw a diameter of the circle.', [71, 500, 767, 566], '', { requiresDiagram: true }),
    fragment('diagram', 5, 'circle', [194, 571, 467, 841]),
  ],
  s1: [
    fragment('student_work', 1, 'A', [144, 132, 222, 204]),
    fragment('teacher_mark', 1, '×', [244, 125, 317, 206]),
    fragment('correction', 1, 'B', [319, 122, 411, 203]),
    fragment('question', 2, '2. (6分)', [62, 250, 389, 316]),
    fragment('student_work', 2, '2 × 4 + 6 = 14', [186, 339, 632, 409], '(1)'),
    fragment('teacher_mark', 2, '√', [764, 345, 890, 419], '(1)'),
    fragment('student_work', 2, '4 + 6 = 10', [191, 451, 592, 527], '(2)'),
    fragment('teacher_mark', 2, '×', [764, 449, 890, 523], '(2)'),
    fragment('teacher_mark', 2, '3', [612, 247, 741, 333]),
    fragment('student_work', 3, '5 × 12 / 2 = 30', [167, 704, 698, 791], '(1)'),
  ],
  s2: [
    fragment('student_work', 3, '25 + 144 = 169\nc = 13', [171, 191, 718, 341], '(2)'),
    fragment('question', 4, '4.', [62, 382, 151, 464]),
    fragment('diagram', 5, 'circle', [198, 574, 465, 852], '', { check: 'low', uncertainties: ['ambiguous_content'] }),
  ],
};

const area = (kind, page, box, part = '', extra = {}) => ({ kind, page, box, part, ...extra });
const questions = [
  {
    n: 1,
    type: 'choice',
    parts: { '': 'answered' },
    wrong: true,
    red: true,
    wrongParts: [],
    evidence: [
      area('stem', 'p1', [65, 111, 748, 245], '', { tokens: ['1. 8 + 5 = ?'] }),
      area('work', 's1', [139, 123, 224, 214], '', { value: 'A' }),
      area('mark', 's1', [239, 122, 310, 211], '', { symbol: 'cross' }),
      area('correction', 's1', [318, 117, 412, 215], '', { ink: 'red', tokens: ['B'] }),
    ],
  },
  {
    n: 2,
    type: 'long',
    parts: { 1: 'answered', 2: 'answered' },
    wrong: true,
    red: true,
    wrongParts: ['2'],
    score: { earned: 3, total: 6, basis: 'written' },
    evidence: [
      area('stem', 'p1', [67, 280, 595, 361], '', { tokens: ['a=4'] }),
      area('stem', 'p1', [94, 363, 421, 426], '1'),
      area('stem', 'p1', [93, 431, 425, 498], '2'),
      area('draft', 'p1', [605, 358, 877, 461], '2'),
      area('work', 's1', [178, 333, 639, 421], '1', { tokens: ['2×4+6=14'] }),
      area('work', 's1', [182, 445, 605, 533], '2', { tokens: ['4+6=10'] }),
      area('mark', 's1', [755, 332, 899, 426], '1', { symbol: 'tick' }),
      area('mark', 's1', [753, 438, 901, 533], '2', { symbol: 'cross' }),
      area('mark', 's1', [605, 235, 749, 341], '', { markValue: '3' }),
    ],
  },
  {
    n: 3,
    type: 'long',
    parts: { 1: 'answered', 2: 'answered' },
    wrong: false,
    red: false,
    wrongParts: [],
    evidence: [
      area('stem', 'p1', [58, 531, 724, 616]),
      area('figure', 'p1', [90, 618, 502, 859]),
      area('stem', 'p2', [96, 167, 610, 257], '1'),
      area('stem', 'p2', [101, 260, 840, 336], '2'),
      area('work', 's1', [165, 703, 702, 799], '1', { tokens: ['5×12/2=30'] }),
      area('work', 's2', [153, 182, 721, 349], '2', { tokens: ['c=13'] }),
    ],
  },
  {
    n: 4,
    type: 'fill',
    parts: { '': 'unanswered' },
    wrong: false,
    red: false,
    wrongParts: [],
    evidence: [area('stem', 'p2', [72, 386, 557, 483]), area('blank', 's2', [62, 376, 733, 482])],
  },
  {
    n: 5,
    type: 'long',
    parts: { '': 'uncertain' },
    wrong: false,
    red: false,
    wrongParts: [],
    evidence: [
      area('stem', 'p2', [63, 497, 771, 573]),
      area('figure', 'p2', [183, 574, 470, 842]),
      area('template', 's2', [188, 568, 473, 845]),
      area('drawing', 's2', [209, 680, 451, 733]),
    ],
  },
];

// Independently list the questions printed on each page. This index must
// also agree with the required regions, even when extraction misses a page.
const pageIndex = { p1: [1, 2, 3], p2: [3, 4, 5], s1: [1, 2, 3], s2: [3, 4, 5] };
export async function demo() {
  const images = new Map(),
    pages = [];
  for (const [id, fragments] of Object.entries(observed)) {
    const file = id + '.webp',
      bytes = await image(id);
    images.set(file, bytes);
    pages.push({
      id,
      questions: pageIndex[id],
      side: id[0] === 'p' ? 'paper' : 'answer_sheet',
      printedPage: Number(id[1]),
      image: { file, sha256: hash(bytes), reviewed: true, masks: [] },
      fragments,
    });
  }
  return { doc: { schema: 1, subject: '数学', pages, questions }, images };
}
