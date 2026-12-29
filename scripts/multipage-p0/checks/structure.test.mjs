import assert from 'node:assert/strict';
import { demo } from '../demo.mjs';
import { cleanN, cleanPart } from '../lib/common.mjs';
import { goldFor } from '../lib/gold.mjs';
import { validPaperPage } from '../lib/project.mjs';
import { scoreStructure } from '../lib/structure.mjs';

// The same cases run standalone via node --test and inside the repository's Vitest gate.
const { test } = process.env.VITEST ? await import('vitest') : await import('node:test');

// Explicit synthetic predictions, independent of the annotation and scorer.
const { doc } = await demo();
const gold = goldFor(doc, ['tagged_all']);

test('a sheet with no stems still needs the correct side, availability, printed page and inference flag', () => {
  const input = { assetId: 'a', pageIndex: 4, pageKind: 'answer_sheet', tag: null,
    extraction: { document: { page: 2 }, warnings: [] } };
  const page = { assetId: 'a', pageIndex: 4, pageKind: 'answer_sheet', printedPage: 2,
    inferred: true, status: 'ready', source: 'a.jpg' };
  const valid = (change, source = input) => validPaperPage({ ...page, ...change }, source, 'a.jpg');
  assert.equal(valid({}), true);
  for (const change of [{ pageKind: 'paper' }, { pageKind: null }, { status: 'partial' },
    { status: 'unavailable' }, { inferred: false }, { printedPage: 3 }, { source: 'b.jpg' }])
    assert.equal(valid(change), false);
  assert.equal(valid({ inferred: false }, { ...input, tag: 'answer_sheet' }), true);
  const partial = { ...input, extraction: { ...input.extraction, warnings: ['fragment_unavailable:2'] } };
  assert.equal(valid({}, partial), false);
  assert.equal(valid({ status: 'partial' }, partial), true);
  const failed = { ...input, tag: 'answer_sheet', extraction: null };
  assert.equal(valid({ inferred: false, status: 'unavailable', printedPage: null }, failed), true);
  assert.equal(valid({ inferred: false, printedPage: null }, failed), false);
  const unavailable = { ...page, pageKind: null, status: 'unavailable', inferred: false, printedPage: null };
  const warned = { ...input, extraction: { ...input.extraction, warnings: ['unsupported_subject'] } };
  assert.equal(validPaperPage(unavailable, warned, 'a.jpg'), true);
  assert.equal(validPaperPage(page, warned, 'a.jpg'), false);
  assert.equal(validPaperPage(unavailable, input, 'a.jpg', { unsupported: true }), true);
  const unknown = { ...page, pageKind: null, inferred: false };
  assert.equal(validPaperPage(unknown, input, 'a.jpg'), false);
  assert.equal(validPaperPage(unknown, input, 'a.jpg', { unknownSide: true }), true);
  assert.equal(validPaperPage(unknown, { ...input, tag: 'answer_sheet' }, 'a.jpg', { unknownSide: true }), false);
});
const part = (key, ...fragmentIds) => ({ key, fragmentIds });
const question = (number, stems, diagrams = [], parts = []) => ({ number, stems, diagrams, parts, issues: [] });
const sample = {
  removed: [],
  pages: doc.pages.map(({ id }) => ({ page: id, failed: false })),
  fragments: doc.pages.flatMap((page, i) => page.fragments.map((f, j) => ({
    ...f, id: 'p' + (i + 1) + 'r' + (j + 1), page: page.id,
    number: cleanN(f.number), part: cleanPart(f.part), uncertain: !!f.uncertainties?.length,
  }))),
  structure: {
    pending: [], issues: [],
    questions: [
      question('1', ['p1r1']),
      question('2', ['p1r2', 'p1r3', 'p1r4'], [], [part('1', 'p1r3'), part('2', 'p1r4')]),
      question('3', ['p1r6', 'p2r1', 'p2r2'], ['p1r7'], [part('1', 'p2r1'), part('2', 'p2r2')]),
      question('4', ['p2r3']),
      question('5', ['p2r4'], ['p2r5']),
    ],
  },
};
function run(change = () => {}) {
  const x = structuredClone(sample);
  const c = structuredClone(gold);
  change(x.structure.questions, (id) => x.fragments.find((f) => f.id === id), x, c);
  return scoreStructure(c, x);
}
function fails(result, n, flag) {
  assert.equal(result.pass, false);
  const q = result.questions.find((r) => r.n === n);
  assert.equal(q.verified, false);
  assert.ok(q.flags.includes(flag), JSON.stringify(q));
}

test('原题、小问、配图和续页分母独立，评分不改写观察或金标', () => {
  const before = structuredClone([gold, sample]);
  const result = scoreStructure(gold, sample);
  assert.equal(result.pass, true);
  assert.deepEqual([result.detected, result.expected, result.matched, result.verified], [5, 5, 5, 5]);
  assert.deepEqual(result.stems, { verified: 9, expected: 9 });
  assert.deepEqual(result.diagrams, { verified: 2, expected: 2 });
  assert.deepEqual(result.parts, { verified: 4, expected: 4, unassessed: 0, matched: 4, detected: 4 });
  assert.deepEqual(result.continued, { verified: 1, expected: 1 });
  assert.deepEqual([gold, sample], before);
  assert.deepEqual(run((_, __, x) => { x.fragments = x.fragments.filter((f) => f.page.startsWith('p')); }), result);
});

test('即使正确原卷同时存在，不能使用同号答题卡题头、同文底图和草稿', () => {
  fails(run((q) => q[1].stems.push('p3r4')), 2, 'sheet_reference');
  fails(run((q, f) => {
    Object.assign(f('p4r3'), { check: 'passed', uncertain: false });
    q[4].diagrams.push('p4r3');
  }), 5, 'sheet_reference');
  fails(run((q) => q[1].stems.push('p1r5')), 2, 'unassigned_region');
  fails(run((q) => q[2].diagrams.pop()), 3, 'incomplete_diagram');
});

test('题号只算唯一命中，错号、借用、伪题和拆成两条的续题不能通过', () => {
  assert.equal(run((_, __, x) => x.structure.issues.push('duplicate_page')).pass, true);
  const split = run((q) => q.push(question('３', q[2].stems.splice(1), [], q[2].parts.splice(0))));
  fails(split, 3, 'duplicate_question');
  assert.equal(split.matched, 4);
  assert.equal(split.continued.verified, 0);
  const wrong = run((q) => { q[0].number = '999'; });
  fails(wrong, 1, 'missing_question');
  assert.deepEqual(wrong.extra, [999]);
  const extra = run((q) => q.push(question('6', [])));
  assert.equal(extra.pass, false);
  assert.equal(extra.verified, 5);
  assert.deepEqual(extra.issues, ['extra_question']);
  const stolen = run((q) => q[1].stems.push('p1r1'));
  fails(stolen, 1, 'duplicate_reference');
  fails(stolen, 2, 'duplicate_reference');
  fails(run((_, f) => { f('p1r1').number = 2; }), 1, 'wrong_number');
});

test('原卷缺页、提取失败和单独漏掉续题框都保留整卷分母', () => {
  for (const removed of [true, false]) {
    const result = run((_, __, x) => {
      if (removed) {
        x.removed.push('p1');
        x.pages.shift();
      } else x.pages[0].failed = true;
      x.fragments = x.fragments.filter((f) => f.page !== 'p1');
    });
    for (const n of [1, 2, 3]) fails(result, n, 'missing_paper');
    assert.deepEqual([result.expected, result.matched, result.verified], [5, 5, 2]);
    assert.deepEqual(result.continued, { verified: 0, expected: 1 });
    assert.deepEqual(result.stems, { verified: 4, expected: 9 });
  }
  const truncated = run((q) => q[2].stems.pop());
  fails(truncated, 3, 'incomplete_stem');
  assert.deepEqual(truncated.questions[2].failedParts, ['2']);
});

test('按框核对小问路径，不能交换、重复或用作答补齐小问', () => {
  const swapped = run((q) => { q[1].parts = [part('1', 'p1r4'), part('2', 'p1r3')]; });
  fails(swapped, 2, 'wrong_part');
  assert.equal(swapped.parts.verified, 2);
  const duplicate = run((q) => q[1].parts.push(part('1', 'p1r3')));
  fails(duplicate, 2, 'duplicate_part');
  assert.equal(duplicate.parts.verified, 3);
  assert.equal(duplicate.parts.matched, 3);
  assert.equal(duplicate.parts.detected, 5);
  fails(run((_, f) => { f('p1r3').part = '2'; }), 2, 'wrong_part');
  fails(run((q) => q[1].parts.push(part('10', 'p1r3'))), 2, 'unexpected_part');
  const contaminated = run((q) => q[1].parts[0].fragmentIds.push('p3r5'));
  fails(contaminated, 2, 'invalid_reference');
  assert.equal(contaminated.parts.verified, 3);
  const unknown = run((q, _, __, c) => {
    c.questions[1].evidence = c.questions[1].evidence.filter((e) => !(e.kind === 'stem' && e.part === '2'));
    q[1].parts[1].fragmentIds = ['p1r2'];
    q[1].stems.pop();
  });
  fails(unknown, 2, 'unassessed_part');
  assert.deepEqual(unknown.parts, { verified: 3, expected: 4, unassessed: 1, matched: 4, detected: 4 });
  assert.deepEqual(unknown.questions[1].failedParts, []);
  assert.deepEqual(unknown.questions[1].flags, ['unassessed_part']);
});

test('嵌套小问须有父层及真实叶子引用，不能把 1 当成 1.1', () => {
  function nested(q, f, _, c) {
    c.questions[1].parts = { '1.1': 'answered', '1.2': 'answered' };
    for (const e of c.questions[1].evidence) if (e.part) e.part = '1.' + e.part;
    f('p1r3').part = '1.1';
    f('p1r4').part = '1.2';
    q[1].parts = [part('1'), part('1.1', 'p1r3'), part('1.2', 'p1r4')];
  }
  assert.equal(run(nested).pass, true);
  fails(run((...args) => { nested(...args); args[0][1].parts.shift(); }), 2, 'incomplete_part');
});

test('同一题相邻切块可以合并，重复框、错文本、过小和串题的框不能通过', () => {
  const split = run((q, f, x) => {
    const left = f('p1r1');
    Object.assign(left, { text: '1. 8 +', box: [71, 114, 295, 240] });
    x.fragments.push({ ...left, id: 'p1r8', text: '5 = ? A 12 B 13 C 14 D 16', box: [296, 114, 550, 240] });
    q[0].stems.push('p1r8');
  });
  assert.equal(split.pass, true);
  const repeated = run((q, f, x) => {
    x.fragments.push({ ...f('p1r1'), id: 'p1r8' });
    q[0].stems.push('p1r8');
  });
  fails(repeated, 1, 'duplicate_region');
  assert.equal(repeated.stems.verified, 8);
  fails(run((_, f) => { f('p1r1').text = '1. 8 + 9 = ?'; }), 1, 'incomplete_stem');
  fails(run((_, f) => { f('p1r1').box = [80, 130, 148, 217]; }), 1, 'incomplete_stem');
  fails(run((_, f) => { f('p1r1').box = [60, 110, 760, 374]; }), 1, 'unassigned_region');
});

test('无效引用、未核状态及待核证据不能被计为可信结果，也不输出原文', () => {
  fails(run((q) => q[0].stems.push(null)), 1, 'invalid_reference');
  const warning = run((_, __, x) => x.structure.issues.push('missing_page'));
  assert.equal(warning.pass, false);
  assert.deepEqual(warning.issues, ['paper_warning']);
  for (const check of ['unchecked', 'low', 'failed'])
    fails(run((_, f) => { f('p1r1').check = check; }), 1, 'uncertain_region');
  fails(run((_, f) => { f('p1r1').uncertain = true; }), 1, 'uncertain_region');
  const blocked = run((q, f, x) => {
    q[0].issues.push('private_marker');
    x.structure.issues.push('private_marker');
    x.structure.pending.push({ fragmentId: 'p1r7', reason: 'private_marker' });
    f('p1r1').text += ' private_marker';
  });
  fails(blocked, 1, 'question_warning');
  fails(blocked, 3, 'pending_region');
  assert.doesNotMatch(JSON.stringify(blocked), /private_marker/);
});

test('题干引用集合相同也要检查续页顺序和小问顺序，整页来源不可串换', () => {
  fails(run(nodes => { nodes[2].stems.reverse(); }), 3, 'wrong_order');
  fails(run(nodes => { nodes[1].parts.reverse(); }), 2, 'wrong_order');
  const result = run((_nodes, _find, x) => { x.structure.pagesValid = false; });
  assert.equal(result.pass, false);
  assert.ok(result.issues.includes('invalid_page'));
});
