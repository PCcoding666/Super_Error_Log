import assert from 'node:assert/strict';
import { demo } from '../demo.mjs';
import { cleanN, cleanPart } from '../lib/common.mjs';
import { goldFor } from '../lib/gold.mjs';
import { scoreResponses } from '../lib/responses.mjs';
import { validTrace } from '../lib/project.mjs';

const { test } = process.env.VITEST ? await import('vitest') : await import('node:test');
test('checked candidate links require a unique matching response, current input and scope', () => {
  const common = { fragmentId: 'f', text: '12', role: 'student_work', revision: 1 };
  const page = { pageKind: 'answer_sheet', source: 'synthetic', assetId: 'a' };
  const claim = { id: 'x', kind: 'formal', part: '2' };
  const context = {
    id: 'x', row: { n: 1, part: '', direct: [] }, page,
    line: { ...common, ...page, part: '2', pending: false },
    f: { ...common, assetId: 'a', check: 'passed', uncertainties: [], number: '1' },
    responses: { pending: [], questions: [{ number: '1', regions: [claim] }] },
  };
  assert.equal(validTrace(context), true);
  for (const change of [{ part: '1' }, { source: 'elsewhere' }, { revision: 2 }, { text: '13' },
    { role: 'diagram' }, { pageKind: 'paper' }, { fragmentId: 'other' }, { pending: true }])
    assert.equal(validTrace({ ...context, line: { ...context.line, ...change } }), false);
  assert.equal(validTrace({ ...context, row: { ...context.row, part: '1' } }), false);
  assert.equal(validTrace({ ...context, row: { ...context.row, n: 2 } }), false);
  context.responses.questions[0].regions.push(claim);
  assert.equal(validTrace(context), false);
  context.responses.questions = [];
  assert.equal(validTrace(context), false);
  context.responses.pending.push({ id: 'x' });
  context.row.direct.push('x');
  assert.equal(validTrace(context), false);
  assert.equal(validTrace({ ...context, line: { ...context.line, part: null, pending: true } }), true);
});
const { doc } = await demo();
const gold = goldFor(doc, ['tagged_all']);
const ref = (id, kind = 'formal', part = null) => ({ id, kind, part });
const question = (number, ...regions) => ({ number, regions, issues: [], missingParts: [] });
// Hand-written API observations, with a separate image-only stroke on the answer
// sheet. Never synthesize a prediction by walking the expected inventory.
const observed = {
  removed: [],
  pages: doc.pages.map(({ id }) => ({ page: id, failed: false })),
  fragments: [
    ...doc.pages.flatMap((page, i) => page.fragments.map((f, j) => ({
      ...f, id: 'p' + (i + 1) + 'r' + (j + 1), page: page.id,
      number: cleanN(f.number), part: cleanPart(f.part), uncertain: !!f.uncertainties?.length,
    }))),
    { id: 'stroke', page: 's2', role: 'diagram', number: 5, part: '', check: 'passed', text: '', box: [211, 683, 448, 727] },
  ],
  structure: {
    questions: [['p1r1'], ['p1r2'], ['p1r6', 'p2r1'], ['p2r3'], ['p2r4']].map((stems, i) => ({ number: i + 1, stems })),
  },
  responses: {
    snapshotValid: true, issues: [], pending: [],
    questions: [
      question(1, ref('p3r1'), ref('p3r2', 'mark'), ref('p3r3', 'correction')),
      question(2, ref('p3r5', 'formal', '1'), ref('p3r7', 'formal', '2'), ref('p1r5', 'draft', '2'),
        ref('p3r6', 'mark', '1'), ref('p3r8', 'mark', '2'), ref('p3r9', 'mark')),
      question(3, ref('p3r10', 'formal', '1'), ref('p4r1', 'formal', '2')),
      question(4),
      question(5, ref('stroke', 'drawing')),
    ],
  },
};
const photos = { p1: {}, p2: {}, s1: {}, s2: {} };
function run(change) {
  const [c, x, images] = structuredClone([gold, observed, photos]);
  change(x.responses.questions, id => x.fragments.find(f => f.id === id), x, c, images);
  return scoreResponses(c, x, images);
}

test('P2 按人工证据分别统计作答、作图、分问、跨页、草稿和批改，已核空白不贡献作答', () => {
  const before = structuredClone([gold, observed]);
  const r = scoreResponses(gold, observed, photos);
  assert.equal(r.pass, true, JSON.stringify(r.questions));
  for (const [name, value] of Object.entries({ recall: 6, precision: 6, allWork: 4, continued: 1, parts: 4,
    formalRecall: 5, drawingRecall: 1, marks: 4, corrections: 1, drafts: 1, wrongWork: 2 })) {
    assert.deepEqual(r.counts[name], [value, value], name);
  }
  assert.deepEqual([gold, observed], before);
  assert.equal(run(q => q[3].issues.push('missing_work')).pass, true);
  assert.equal(run((q, f) => { f('p3r2').text = ''; f('stroke').role = 'student_work'; }).pass, true);
});

test('同一人工区域的两个不同最终值不能靠拼接覆盖同时得分', () => {
  const both = run((q, f, x, c) => {
    c.questions[1].evidence.find(e => e.id === 'q2e5').tokens = ['12厘米'];
    const a = f('p3r5');
    a.text = '12厘米';
    a.box = [186, 339, 404, 409];
    x.fragments.push({ ...a, id: 'other', text: '15厘米', box: [410, 339, 632, 409] });
    q[1].regions.push(ref('other', 'formal', '1'));
  });
  const disputed = both.claims.filter(r => ['p3r5', 'other'].includes(r.id));
  assert.equal(disputed.length, 2);
  assert.ok(disputed.every(r => !r.verified && r.flags.includes('competing_work')), JSON.stringify(disputed));
  assert.deepEqual(both.counts.precision, [5, 7]);
});

test('重复、借用和错题号对源题及显示题分别追责，额外预测不能抵消漏检', () => {
  const duplicate = run(q => q[0].regions.push(ref('p3r1')));
  assert.deepEqual(duplicate.counts.precision, [5, 7]);
  assert.deepEqual(duplicate.counts.duplicate, [2, 7]);
  const copy = run((q, f, x) => {
    x.fragments.push({ ...f('p3r5'), id: 'copy' });
    q[1].regions.push(ref('copy', 'formal', '1'));
  });
  assert.deepEqual(copy.counts.recall, [5, 6]);
  const stolen = run(q => q[1].regions.push(q[0].regions.shift()));
  assert.deepEqual(stolen.counts.wrongOwner, [1, 6]);
  assert.deepEqual(stolen.counts.allWork, [2, 4]);
  assert.deepEqual(stolen.questions[0].area[0].matched, []);
  const extra = run(q => q.push(question(999, q[0].regions.shift())));
  assert.deepEqual(extra.extra, [999]);
  assert.deepEqual(extra.counts.precision, [5, 6]);
  assert.deepEqual(run(q => q.push(question('１'))).counts.recall, [5, 6]);
  assert.deepEqual(run(q => q[3].regions.push(ref(null))).counts.precision, [6, 7]);
});

test('错小问、整框多问、仅有上级框、漏掉整题和被错分的草稿均不得冒充完整作答', () => {
  const swapped = run(q => { q[1].regions[0].part = '2'; q[1].regions[1].part = '1'; });
  assert.deepEqual(swapped.counts.wrongPart, [2, 6]);
  assert.deepEqual(swapped.counts.parts, [2, 4]);
  const block = run((q, f) => { f('p3r5').box = [178, 333, 639, 533]; q[1].regions.splice(1, 1); });
  assert.deepEqual(block.counts.parts, [2, 4]);
  assert.deepEqual(block.counts.recall, [4, 6]);
  const mixed = run((q, f, x, c) => {
    Object.assign(c.questions[1].evidence.find(a => a.kind === 'work' && a.part === '2'),
      { kind: 'drawing', box: [182, 450, 299, 500] });
    f('p3r5').box = [178, 333, 639, 510];
    q[1].regions.splice(1, 1);
  });
  assert.deepEqual(mixed.counts.parts, [2, 4]);
  const parent = run((q, f, x, c) => {
    c.questions[1].evidence = c.questions[1].evidence.filter(a => a.kind !== 'work' || a.part === '1');
    c.questions[1].evidence.find(a => a.kind === 'work').part = '';
    q[1].regions[0].part = null;
    q[1].regions.splice(1, 1);
  });
  assert.deepEqual(parent.counts.parts, [2, 4]);
  assert.equal(parent.questions[1].complete, false);
  assert.deepEqual(run(q => q.splice(1, 1)).counts.recall, [4, 6]);
  const draft = run(q => { q[1].regions[2].kind = 'formal'; });
  assert.deepEqual(draft.counts.draftLeak, [1, 7]);
  assert.deepEqual(draft.counts.allWork, [3, 4]);
});

test('未检测、已检测未展示、无号待核、删页、提取失败和缺图保持分母并分列原因', () => {
  for (const status of ['not_detected', 'not_exposed', 'pending', 'missing_page', 'page_failed', 'missing_photo']) {
    const result = run((q, f, x, c, images) => {
      q[2].regions.pop();
      if (status === 'not_detected') x.fragments = x.fragments.filter(f => f.id !== 'p4r1');
      if (status === 'pending') {
        f('p4r1').number = null;
        x.responses.pending.push({ id: 'p4r1', reason: 'missing_number' });
      }
      if (status === 'missing_page') { x.pages.pop(); x.removed.push('s2'); }
      if (status === 'page_failed') x.pages[3].failed = true;
      if (status === 'missing_photo') delete images.s2;
    });
    assert.equal(result.pass, false);
    assert.equal(result.questions[2].area[1].status, status);
    assert.deepEqual(result.counts.continued, [0, 1]);
    assert.deepEqual(result.counts.parts, [3, 4]);
    assert.equal(result.counts.recall[1], 6);
  }
  const held = run((q, f, x) => x.responses.pending.push({ id: 'p3r1', reason: 'unknown' }));
  assert.deepEqual(held.counts.pending, [1, 6]);
  assert.deepEqual(held.counts.recall, [5, 6]);
});

test('同一作答拆成两块需共同核对，漏掉独立区域不能靠另一块的文字锚点补齐', () => {
  const split = (visible) => run((q, f, x) => {
    const lower = f('p4r1');
    Object.assign(lower, { text: 'c = 13', box: [161, 259, 718, 343] });
    x.fragments.push({ ...lower, id: 'upper', text: '25 + 144 = 169', box: [162, 189, 708, 251] });
    if (visible) q[2].regions.push(ref('upper', 'formal', '2'));
  });
  assert.deepEqual(split(true).counts.recall, [6, 6]);
  assert.deepEqual(split(true).counts.precision, [7, 7]);
  assert.deepEqual(split(false).counts.recall, [5, 6]);
  assert.deepEqual(split(false).counts.continued, [0, 1]);
});

test('低置信、待核引用损坏、原卷错题、快照不一致和答题底图均不能作证', () => {
  const stale = run((q, f, x) => { x.responses.snapshotValid = false; });
  assert.deepEqual(stale.counts.precision, [0, 6]);
  assert.equal(stale.pass, false);
  // #399: removing the printed stem no longer vetoes a checked answer that carries
  // the right number and part (paper still present); stem doubt is a question hint.
  assert.deepEqual(run((q, f, x) => { x.structure.questions[0].stems = ['p1r2']; }).counts.recall, [6, 6]);
  assert.equal(run((q, f, x) => x.responses.pending.push({ id: null })).pass, false);
  for (const check of ['low', 'unchecked', 'failed'])
    assert.deepEqual(run((q, f) => { f('p3r1').check = check; }).counts.recall, [5, 6]);
  const template = run((q, f) => {
    Object.assign(f('p4r3'), { check: 'passed', uncertain: false });
    q[4].regions[0].id = 'p4r3';
  });
  assert.deepEqual(template.counts.drawingRecall, [0, 1]);
  assert.deepEqual(template.counts.drawingPrecision, [0, 1]);
  const privacy = run((q, f, x) => {
    q[1].issues.push('private_marker');
    x.responses.issues.push('private_marker');
    x.responses.pending.push({ id: 'p4r1', reason: 'private_marker' });
    f('p3r5').text = 'private_marker';
  });
  assert.doesNotMatch(JSON.stringify(privacy), /private_marker/);
  assert.deepEqual(privacy.counts.formalRecall, [3, 5]);
});
