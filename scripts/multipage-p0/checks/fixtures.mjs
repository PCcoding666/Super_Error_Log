// Hand-authored unit examples. Keep independent of extraction, projection adapters and scoring.
// Positions are cells of an imaginary 10 × 10 worksheet with a margin on all four sides.
export function cells(x, y, width = 1, height = 1) {
  return [x, y, x + width, y + height].map((v) => 50 + 90 * v);
}

const sides = { p1: 'paper', p2: 'paper', s1: 'answer_sheet', s2: 'answer_sheet' };
const roles = {
  stem: ['question', 'stem'],
  figure: ['diagram', 'figures'],
  template: ['diagram', 'figures'],
  drawing: ['student_drawing', 'work'],
  work: ['student_work', 'work'],
  draft: ['student_work', 'work'],
  mark: ['teacher_mark', 'marks'],
  correction: ['correction', 'work'],
};
function region(id, page, kind, location, text, annotations = {}) {
  return { id, page, kind, box: cells(...location), part: '', text, ...annotations };
}

function geometry() {
  return {
    pages: ['p1', 's1'],
    questions: [
      {
        n: 1,
        type: 'long',
        wrong: true,
        knownRight: false,
        red: true,
        wrongParts: ['1', '2'],
        parts: { 1: 'answered', 2: 'partial', 3: 'uncertain', 4: 'unanswered' },
        score: { earned: 3, total: 5, basis: 'written' },
        evidence: [
          region('rectangle', 'p1', 'stem', [0, 0, 9], '长方形长四格宽两格。求周长和面积，画出对角线，再填单位。', {
            tokens: ['长四格宽两格'],
          }),
          region('grid', 'p1', 'figure', [0, 1, 4, 2], ''),
          region('scratch', 'p1', 'draft', [5, 1, 3], '4+2=6', { tokens: ['4+2=6'] }),
          region('length', 's1', 'work', [0, 0, 4], '周长=10', { part: '1', tokens: ['周长=10'] }),
          region('area', 's1', 'work', [0, 1, 4], '面积=4×', { part: '2', tokens: ['面积=4×'] }),
          region('outline', 's1', 'template', [0, 2, 4, 2], ''),
          region('diagonal', 's1', 'drawing', [0, 2, 4, 2], '', { part: '3' }),
          region('units', 's1', 'blank', [0, 4, 4], '', { part: '4' }),
          region('points', 's1', 'mark', [8, 0], '3分', { markValue: '3' }),
          region('deduction', 's1', 'mark', [8, 1], '扣1分', { markValue: '-1', part: '2' }),
          region('revision', 's1', 'correction', [5, 5, 3], '应填8格', { ink: 'blue', inkAnchor: '应填8格' }),
        ],
      },
      {
        n: 2,
        type: 'long',
        wrong: false,
        knownRight: true,
        red: false,
        wrongParts: [],
        parts: { '': 'answered' },
        evidence: [
          region('pencils', 'p1', 'stem', [0, 7, 8], '两盒铅笔，每盒六支，一共有几支？', { tokens: ['两盒铅笔'] }),
          region('sum', 's1', 'work', [0, 6, 4], '共有12支', { tokens: ['共有12支'] }),
          region('tick', 's1', 'mark', [8, 6], '✓', { symbol: 'tick' }),
        ],
      },
    ],
  };
}

// Keep the independent 5-point header and the local deduction in every variant.
// Only the written score changes its notation, or disappears entirely.
function fraction(text) {
  const sheet = geometry();
  sheet.questions[0].evidence.find((e) => e.id === 'points').text = text;
  return sheet;
}

function subpartScore() {
  const sheet = fraction('3/5');
  const local = sheet.questions[0].evidence.find((e) => e.id === 'deduction');
  Object.assign(local, { id: 'part-points', text: '2/3', markValue: '2', markTotal: 3 });
  return sheet;
}

function deductionOnly(basis) {
  const sheet = geometry();
  const q = sheet.questions[0];
  q.evidence = q.evidence.filter((e) => e.id !== 'points');
  q.score = { earned: 4, total: 5, basis };
  return sheet;
}

function choices() {
  return {
    pages: ['p1', 's1'],
    exclusions: [
      { page: 's1', kind: 'identity', box: cells(0, 0, 4) },
      { page: 's1', kind: 'aggregate', box: cells(8, 0, 2) },
    ],
    questions: [
      {
        n: 1,
        type: 'choice',
        wrong: true,
        knownRight: false,
        red: true,
        wrongParts: [],
        parts: { '': 'answered' },
        evidence: [
          region('week', 'p1', 'stem', [0, 0, 8], '每周几天？ A 六 B 七 C 八 D 九', { tokens: ['每周几天'] }),
          region('days', 's1', 'work', [0, 3, 3], '选中D', { value: 'D' }),
          region('cross', 's1', 'mark', [0, 4], '✗', { symbol: 'cross' }),
          region('revisionB', 's1', 'correction', [0, 5], 'B', { ink: 'red' }),
        ],
      },
      {
        n: 2,
        type: 'choice',
        wrong: false,
        knownRight: true,
        red: false,
        wrongParts: [],
        parts: { '': 'answered' },
        evidence: [
          region('hour', 'p1', 'stem', [0, 2, 8], '一小时几分钟？ A 六十 B 四十 C 五十 D 二十', {
            tokens: ['一小时几分钟'],
          }),
          region('minutes', 's1', 'work', [3, 3, 3], 'A', { value: 'A' }),
        ],
      },
    ],
  };
}

function unmarked() {
  return {
    pages: ['p1', 's1'],
    negatives: true,
    questions: [
      {
        n: 1,
        type: 'long',
        wrong: false,
        knownRight: true,
        red: false,
        wrongParts: [],
        parts: { '': 'answered' },
        evidence: [
          region('books', 'p1', 'stem', [0, 0, 6], '书架有九本书，借走三本，还剩几本？', { tokens: ['书架有九本书'] }),
          region('remaining', 's1', 'work', [0, 0, 6], '还剩六本书', { tokens: ['还剩六本书'] }),
        ],
      },
    ],
  };
}

function continued(missing) {
  return {
    pages: ['p1', 'p2', 's1', 's2'],
    removed: missing ? [missing] : [],
    questions: [
      {
        n: 1,
        type: 'long',
        wrong: false,
        knownRight: true,
        red: false,
        wrongParts: [],
        parts: { 1.1: 'answered', 1.2: 'answered' },
        evidence: [
          region('first', 'p1', 'stem', [0, 9, 6], '每行七块砖，两行共有多少块？', { tokens: ['每行七块砖'] }),
          region('second', 'p2', 'stem', [0, 0, 6], '移走五块后还剩多少块？', { tokens: ['移走五块'] }),
          region('total', 's1', 'work', [0, 8, 6], '共14块', { part: '1.1', tokens: ['共14块'] }),
          region('left', 's2', 'work', [0, 0, 6], '剩9块', { part: '1.2', tokens: ['剩9块'] }),
        ],
      },
    ],
  };
}

const layouts = {
  geometry,
  choices,
  unmarked,
  continued: () => continued(),
  'missing-sheet': () => continued('s1'),
  'missing-paper': () => continued('p2'),
  'split-answer': unmarked,
  'repeated-upload': unmarked,
  'score-fraction': () => fraction('3/5'),
  'score-fullwidth': () => fraction('３／５'),
  'score-subpart': subpartScore,
  'deduction-only': () => deductionOnly('deduction'),
  'inferred-only': () => deductionOnly('inferred'),
};
export const checkIds = Object.keys(layouts);

// Each question has its own candidate, detail and independently copied filed record.
// A blank has an explicit state and no fragment. An absent page carries no visible ink.
export function createCheckCase(id) {
  if (!Object.hasOwn(layouts, id)) throw Error('Unknown synthetic check ' + id);
  const { pages, questions, removed = [], exclusions = [], negatives = false } = layouts[id]();
  const gold = {
    caseId: id,
    order: pages,
    side: Object.fromEntries(pages.map((page) => [page, sides[page]])),
    scenarios: [id],
    exclusions,
    negatives,
    distractors: [],
    questions: questions.map((q) => ({
      ...q,
      evidence: q.evidence.map((e) => {
        const copy = { ...e, n: q.n, id: 'region-' + e.id };
        delete copy.text;
        return copy;
      }),
    })),
  };
  const available = pages.filter((page) => !removed.includes(page));
  const count = questions.length;
  const x = {
    caseId: id,
    scenario: id,
    removed,
    duplicate: null,
    paired: true,
    busy: false,
    pages: available.map((page) => ({ page, tag: sides[page], side: sides[page], failed: false })),
    cards: [],
    fragments: [],
    items: [],
    groups: count,
    internal: count,
    hidden: 0,
    visibleCandidates: count,
    selected: { before: 0, requested: count, included: count, skipped: 0, pending: 0, after: count },
    inspected: { detail: true, filing: true, items: true },
    preview: { complete: true, observed: available.length },
  };
  for (const q of questions) {
    const rowId = 'row-' + q.n,
      itemId = 'item-' + q.n;
    const links = { stem: [], work: [], figures: [], marks: [], labelled: true, stemVerified: true, stemPresent: true };
    const refs = [],
      partStates = { ...q.parts };
    const sources = available.filter((p) => q.evidence.some((e) => e.page === p));
    const missingPages = removed.filter((p) => q.evidence.some((e) => e.page === p));
    for (const e of q.evidence) {
      if (missingPages.includes(e.page)) {
        if (e.part) partStates[e.part] = 'missing_material';
        continue;
      }
      if (e.kind === 'blank') continue;
      const [role, section] = roles[e.kind];
      const fragment = {
        id: e.id,
        page: e.page,
        number: q.n,
        part: e.part,
        role,
        box: [...e.box],
        text: e.text,
        owners: [rowId],
        check: 'passed',
        uncertain: false,
      };
      x.fragments.push(fragment);
      links[section].push(e.id);
      refs.push(e.id);
    }
    const judgment = { verdict: q.wrong ? 'wrong' : 'correct', preselected: q.wrong, unanswered: false };
    const row = {
      id: rowId,
      n: q.n,
      part: '',
      ...judgment,
      refs,
      direct: [...refs],
      filed: itemId,
      unresolved: [],
      labelOk: true,
      header: q.score?.total ?? null,
      list: { excerptVerified: true },
      detail: {
        ...links,
        ...judgment,
        partStates,
        wrongParts: [...q.wrongParts],
        missingPages,
        origin: 'p1',
        workCount: links.work.length,
        markCount: links.marks.length,
        state: missingPages.length ? 'missing_material' : (q.parts[''] ?? null),
        score: q.score?.basis === 'written' ? { earned: q.score.earned, total: q.score.total } : null,
      },
    };
    x.cards.push({ n: q.n, kind: 'group', pages: sources, titleOk: true, rows: [row] });
    x.items.push({ id: itemId, n: q.n, pages: [...sources], ...structuredClone(links) });
  }
  if (id === 'split-answer') {
    const head = x.fragments.find((f) => f.id === 'remaining');
    head.box = cells(0, 0, 3);
    head.text = '还剩';
    const tail = { ...structuredClone(head), id: 'tail', box: cells(3, 0, 3), text: '六本书' };
    x.fragments.push(tail);
    const row = x.cards[0].rows[0];
    row.refs.push(tail.id);
    row.direct.push(tail.id);
    row.detail.work.push(tail.id);
    row.detail.workCount++;
    x.items[0].work.push(tail.id);
  }
  if (id === 'repeated-upload') {
    const copy = structuredClone(x.fragments.find((f) => f.id === 'remaining'));
    x.duplicate = copy.page;
    x.fragments.push({ ...copy, id: 'unused-copy', owners: [] });
  }
  return { gold, projection: x };
}
