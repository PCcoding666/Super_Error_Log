import { describe, expect, it } from 'vitest';
import type { Fragment } from '../../src/materials/contracts.js';
import type { PaperPage } from '../../src/materials/paperStructure.js';
import { buildResponseStructure } from '../../src/materials/responseStructure.js';

type Input = Partial<Fragment> & { text: string };
const point = (x: number, y: number, width = 0.1, height = 0.04) => ({ x, y, width, height });
function page(side: 'paper' | 'answer_sheet', items: Input[], printedPage = 1): PaperPage {
  const assetId = side + printedPage;
  return {
    assetId, sourceHash: assetId, pageIndex: side === 'paper' ? 1 : printedPage + 1,
    printedPage, pageKind: side, documentId: 'same',
    fragments: items.map((input, order) => ({
      assetId, sourceHash: assetId, fragmentId: assetId + '-' + order, page: printedPage, revision: 1, order,
      number: '1', role: side === 'paper' ? 'question' : 'student_work', check: 'passed',
      subpart: null, requiresDiagram: false, uncertainties: [], box: point(0.1, 0.1 * order), ...input,
    })),
  };
}
const print = page('paper', [{ text: '1. 按要求计算。（1）求周长。（2）求面积。' }, { number: '2', text: '2. 请选择正确选项。' }]);
const read = (items: Input[]) => buildResponseStructure([print, page('answer_sheet', items)]);
const all = (result: ReturnType<typeof read>) => result.questions.flatMap(q => q.regions);

describe('P2 answer conflicts never supply an assignment', () => {
  it('keeps incompatible final values pending, while preserving separate steps and a drawing', () => {
    const dispute = read([
      { text: '12', subpart: '(1)' }, { text: '（1）15', subpart: '(1)' },
      { text: '×', role: 'teacher_mark', subpart: '(1)' }, { text: '3×4=12', subpart: '(2)' },
      { text: '所以结果是 12', subpart: '(2)' }, { text: '学生手绘图', role: 'diagram', subpart: '(2)' },
    ]);
    expect(dispute.pending.map(f => f.reason)).toEqual(Array(3).fill('competing_work'));
    expect(all(dispute).map(f => f.kind)).toEqual(['formal', 'formal', 'drawing']);
    expect(dispute.questions[0]?.missingParts).toEqual(['1']);
  });

  it('retains blank paper fields for inspection without asserting there is a draft', () => {
    const paper = page('paper', [{ text: '1. 计算各式。' }, { text: '  ', role: 'student_work' },
      { text: '第 1 题：', role: 'student_work' }]);
    const result = buildResponseStructure([paper, page('answer_sheet', [{ text: '12' }])]);
    expect(all(result).map(f => f.kind)).toEqual(['formal']);
    expect(result.pending.map(f => f.reason)).toEqual(['uncertain_region', 'uncertain_region']);
  });

  it('holds the two sides of an otherwise isolated line with opposing numbers', () => {
    const result = read([
      { text: '12', box: point(0.22, 0.4) },
      { text: '×', role: 'teacher_mark', number: '2', box: point(0.33, 0.4) },
    ]);
    expect(all(result)).toEqual([]);
    expect(result.pending.map(p => p.reason)).toEqual(['number_conflict', 'number_conflict']);
  });

  it('does not veto separate columns just because the mark overlaps both lines vertically', () => {
    const result = read([
      { text: '12', box: point(0.22, 0.4) },
      { text: '15', number: '2', box: point(0.48, 0.4) },
      { text: '×', role: 'teacher_mark', number: '2', box: point(0.33, 0.4) },
    ]);
    expect(result.pending).toEqual([]);
    expect(result.questions[1]!.regions.map(r => r.kind)).toEqual(['formal', 'mark']);
  });

  it('requires two aligned, independently checked headings before using a boundary', () => {
    const headers: Input[] = [
      { text: '1.（5 分）', role: 'question', box: point(0.08, 0.05) },
      { text: '2.（5 分）', role: 'question', number: '2', box: point(0.08, 0.4) },
      { text: '32', box: point(0.14, 0.5) },
    ];
    expect(read(headers).pending[0]?.reason).toBe('number_conflict');
    expect(all(read(headers.slice(1)))).toHaveLength(1);
    expect(all(read([{ ...headers[0]!, check: 'unchecked' }, ...headers.slice(1)]))).toHaveLength(1);
  });

  it('deduplicates an exact retry before detecting conflicting bubbles', () => {
    const bubble: Input = { text: '2 [C] 填涂', number: '2', box: point(0.2, 0.5) };
    const once = read([bubble, { ...bubble }]);
    expect(once.pending).toHaveLength(0);
    expect(all(once)).toHaveLength(1);
    const conflicting = read([bubble, { ...bubble, text: '[D]涂黑', box: point(0.35, 0.5) }]);
    expect(all(conflicting)).toEqual([]);
    expect(conflicting.pending.every(p => p.reason === 'competing_work')).toBe(true);
  });

  it.each(['1 A；2 B', '1 [A]、2 [C]', '1 A; 2 C; 3 D（填涂）', '2 [D] 填涂'])('does not attach incompatible selection %s to one number', text => {
    const result = read([{ text }]);
    expect(all(result)).toEqual([]);
    expect(result.pending[0]).toMatchObject({ reason: 'number_conflict', lookupNumber: '1' });
  });

  it('does not split two interpretations of the same crop between questions', () => {
    const box = point(0.1, 0.2);
    const result = read([{ box, text: '42' }, { box, text: '42', number: '2' }]);
    expect(all(result)).toEqual([]);
    expect(result.pending).toHaveLength(2);
  });

  it.each(['column', 'row'])('flags a number contradicting a compact answer grid in a %s, without renumbering it', layout => {
    const numbers = ['8', '3', '4'];
    const paper = page('paper', numbers.map(number => ({ number, text: number + '. 根据图示选择。' })));
    const boxes = layout === 'column'
      ? [point(0.22, 0.22, 0.025, 0.012), point(0.16, 0.235, 0.026, 0.012), point(0.19, 0.25, 0.024, 0.011)]
      : [point(0.12, 0.42, 0.19), point(0.4, 0.42, 0.19), point(0.68, 0.42, 0.19)];
    const sheet = page('answer_sheet', numbers.map((number, i) => ({ number, text: 'C', box: boxes[i]! })));
    const result = buildResponseStructure([paper, sheet]);
    expect(result.pending).toMatchObject([{ reason: 'number_conflict', lookupNumber: '8', number: '8' }]);
    expect(all(result).map(r => r.number).sort()).toEqual(['3', '4']);
  });

  it('does not extrapolate missing numbers or carry a grid across rows', () => {
    const numbers = ['1', '3', '4', '2'];
    const paper = page('paper', numbers.map(number => ({ number, text: number + '. 求结果。' })));
    const sheet = page('answer_sheet', numbers.map((number, i) => ({ number, text: '3',
      box: point(0.12 + 0.2 * (i % 3), i < 3 ? 0.3 : 0.36, 0.14, 0.04) })));
    expect(buildResponseStructure([paper, sheet]).pending).toEqual([]);
  });

  it.each([
    [point(0.30, 0.30, 0.30), point(0.05, 0.337, 0.20)],
    [point(0.30, 0.30, 0.04, 0.30), point(0.337, 0.05, 0.04, 0.20)],
  ])('a narrow crop overlap does not make staggered rows or columns run backwards', (first, next) => {
    const result = read([
      { text: '设长为 x', subpart: '(1)', box: first },
      { text: '5', subpart: '(2)', box: next },
    ]);
    expect(result.pending).toEqual([]);
    expect(all(result).map(f => f.part)).toEqual(['1', '2']);
    expect(result.questions[0]?.missingParts).toEqual([]);
  });

  it.each([point(0.5, 0.25), point(0.25, 0.5), point(0.5, 0.463)])('keeps reversed rows or columns pending without swapping', box => {
    const result = read([
      { text: '结果为 45', subpart: '(1)', box: point(0.5, 0.5) },
      { text: '大约 15', subpart: '(2)', box },
    ]);
    expect(all(result)).toEqual([]);
    expect(result.pending.map(p => p.reason)).toEqual(['part_conflict', 'part_conflict']);
  });

  it.each([
    '第１题（２）周长 8', '（1）A （2）B', '（1）A（2）B', '（1）6（2）7', '面积 6（2）周长 7',
    '（1）是（2）否', '（1）A.（2）B', '（1）AB（2）CD', '（1）10（1）12',
    '（1）12米（2）-3米', '（1）5\n（2）\n7', '（1）3（2）：5', '（1）√（2）×',
    '（1）×（2）√', '（1）a（2）b', '（1）A（2）（0，1）', '（1）1（2）\\frac{1}{2}',
    '（1）A（2）', '（1）12\n（2）\n', '（1）12（2）。', '（1）由（1）得 x=3\n（2）',
    '（1）A×（2）B', '（1）甲×（2）乙', '（1）g（2）h', '（1）f（2）g', '（1）A（ 2 ）B', '（1）A（2　）B',
  ])('rejects a scope mismatch even inside a single crop %s', text => {
    const result = read([{ text, subpart: '(1)' }]);
    expect(result.pending[0]?.reason).toBe('part_conflict');
    expect(result.questions[0]!.missingParts).toEqual(['1', '2']);
  });

  it('does not treat adjacent choice cells as functions or products', () => {
    for (const a of 'ABCDEFGHabcdefgh') for (const b of 'ABCDEFGHabcdefgh') {
      const text = '(1)' + a + '(2)' + b;
      expect(read([{ text }]).pending[0]?.reason, text).toBe('part_conflict');
    }
    for (const a of 'ABCDEFGH') for (const suffix of ['(2)', '×(2)B']) {
      const text = '(1)' + a + suffix;
      expect(read([{ text }]).pending[0]?.reason, text).toBe('part_conflict');
    }
  });

  it.each([['12厘米', '15厘米'], ['12.5 cm', '15 cm'], ['x=3', 'x=5'], ['答案：2.5米', '答：3.5米']])(
    'holds conflicting values %s and %s in separate boxes of the same part', (a, b) => {
      const result = read([{ text: a, subpart: '(1)' }, { text: b, subpart: '(1)' }]);
      expect(all(result)).toEqual([]);
      expect(result.pending.map(f => f.reason)).toEqual(['competing_work', 'competing_work']);
    });

  it('preserves steps for separate variables and references to another part', () => {
    const result = read(['由（2）可知', 'x=3', 'y=5'].map(text => ({ text, subpart: '(1)' })));
    expect(all(result)).toHaveLength(3);
    expect(result.pending).toEqual([]);
  });

  it('holds steps relying on either disputed label, even if the conflicting heading arrives last', () => {
    const result = read([
      { text: '所以周长为八米', subpart: '(1)' },
      { text: '周长： （２）先算一条边', subpart: '(1)' },
      { text: '再乘以宽', subpart: '(2)' },
      { text: '✓', role: 'teacher_mark', subpart: '(2)' },
    ]);
    expect(all(result)).toEqual([]);
    expect(result.pending.map(f => f.reason)).toEqual(Array(4).fill('part_conflict'));
    expect(result.questions[0]?.missingParts).toEqual(['1', '2']);
  });

  it('preserves independent headings and scopes a conflict to its question and sheet', () => {
    const original = page('paper', [
      { text: '1. 按要求计算。（1）求周长。（2）求面积。（3）求边长。' },
      { number: '2', text: '2. 回答问题。（1）求角度。' },
    ]);
    const result = buildResponseStructure([original, page('answer_sheet', [
      { text: '（２）面积', subpart: '(1)' },
      { text: '所以结果为 12', subpart: '(1)' },
      { text: '（2）面积为 24', subpart: '(2)' },
      { text: '边长为六', subpart: '(3)' },
      { text: '直角', subpart: '(1)', number: '2' },
    ]), page('answer_sheet', [{ text: '周长等于 20', subpart: '(1)' }], 2)]);
    expect(all(result).map(f => f.text)).toEqual(['（2）面积为 24', '边长为六', '周长等于 20', '直角']);
    expect(result.pending.map(f => f.reason)).toEqual(['part_conflict', 'part_conflict']);
  });

  it('limits a child disagreement to its disputed branches and retains independently labelled children', () => {
    const paper = page('paper', [{ text: '1. 填空。（1）①长度。②宽度。③高度。' }]);
    const result = buildResponseStructure([paper, page('answer_sheet', [
      { text: '② 宽度为五', subpart: '(1)①' },
      { text: '再量一次', subpart: '(1)①' },
      { text: '① 长度为七', subpart: '(1)①' },
      { text: '宽度为五', subpart: '(1)②' },
      { text: '高度为三', subpart: '(1)③' },
    ])]);
    expect(all(result).map(f => f.part)).toEqual(['1.1', '1.3']);
    expect(result.pending.map(f => f.reason)).toEqual(Array(3).fill('part_conflict'));
  });

  it('does not use low confidence or a draft to dispute a checked answer on the sheet', () => {
    const paper = page('paper', [
      { text: '1. 计算。（1）求周长。（2）求面积。' },
      { text: '（2）草稿', subpart: '(1)', role: 'student_work' },
    ]);
    const result = buildResponseStructure([paper, page('answer_sheet', [
      { text: '（2）面积', subpart: '(1)', check: 'low', uncertainties: ['unclear'] },
      { text: '周长为 50', subpart: '(1)' },
    ])]);
    expect(all(result).map(f => f.text)).toEqual(['周长为 50']);
    expect(result.pending).toHaveLength(2);
  });

  it('requires a full heading when the parent itself is disputed, even if the circled digit matches', () => {
    const paper = page('paper', [{ text: '1. 计算。（1）①长度。②宽度。（2）①面积。②周长。' }]);
    const result = buildResponseStructure([paper, page('answer_sheet', [
      { text: '（2）① 面积为十二', subpart: '(1)①' },
      { text: '② 再乘二', subpart: '(1)②' },
      { text: '最后相加', subpart: '(2)②' },
      { text: '（2）② 周长为十四', subpart: '(2)②' },
    ])]);
    expect(all(result).map(f => f.text)).toEqual(['（2）② 周长为十四']);
    expect(result.pending.map(f => f.reason)).toEqual(Array(3).fill('part_conflict'));
  });

  it.each([
    ['diagram', '（2）学生手绘三角形'],
    ['correction', '（2）订正为二十四'],
    ['teacher_mark', '（2）此处有误'],
    ['correction', '（2）未作答，订正为24'],
    ['teacher_mark', '（2）空白；订正为二十四'],
    ['teacher_mark', '（2）✓'],
  ] as const)('uses a verified %s heading to hold dependent steps, not the whole question', (role, text) => {
    const result = read([
      { role, text, subpart: '(1)' },
      { text: '面积为二十四', subpart: '(1)' },
      { text: '以下是验算' },
      { text: '（2）长乘宽', subpart: '(2)' },
    ]);
    expect(all(result).map(f => f.part)).toEqual([null, '2']);
    expect(result.pending.map(f => f.reason)).toEqual(['part_conflict', 'part_conflict']);
  });

  it.each([
    ['diagram', '（2）备用图'], ['teacher_mark', '（2）'], ['student_work', '（2）'],
    ['correction', '（2）空白'], ['unknown', '（2）内容待查'],
    ['teacher_mark', '（2）（5分）'], ['teacher_mark', '（2）①②'],
    ['teacher_mark', '（2）。，'], ['correction', '（2）（1）'],
    ['correction', '（2）未作答，空白'],
  ] as const)('ignores bare labels and unverified content as a veto: %s %s', (role, text) => {
    const result = read([{ role, text, subpart: '(1)' }, { text: '继续验算', subpart: '(1)' }]);
    expect(all(result).map(f => f.text)).toEqual(['继续验算']);
    expect(result.pending).toHaveLength(1);
  });

  it('does not trust a moved annotation to dispute the original part', () => {
    const sheet = page('answer_sheet', [
      { text: '（2）第二步错误', role: 'teacher_mark', subpart: '(1)' },
      { text: '按原式计算', subpart: '(1)' },
    ]);
    const result = buildResponseStructure([print, { ...sheet, scopeConflicts: [sheet.fragments[0]!.fragmentId] }]);
    expect(all(result).map(f => f.text)).toEqual(['按原式计算']);
    expect(result.pending).toMatchObject([{ reason: 'part_conflict' }]);
  });

  it('anchors a checked child independently of a doubtful parent or stem, never an unrelated whole', () => {
    const printed = page('paper', [
      { text: '1. 已知一个长方形。', check: 'low', uncertainties: ['missing_diagram'] },
      { text: '（1）求面积。', subpart: '(1)' },
      { text: '（2）求周长。', subpart: '(2)', check: 'low', uncertainties: ['unclear'] },
    ]);
    const result = buildResponseStructure([printed, page('answer_sheet', [
      { text: '（1）长乘宽' }, { text: '（2）长宽相加再乘二' }, { text: '总数为 48' },
    ])]);
    // #399: a checked answer with a matching heading anchors even when its own
    // stem is low-confidence; the whole-question answer still needs a trusted root.
    expect(all(result).map(f => f.part)).toEqual(['1', '2']);
    expect(result.pending).toMatchObject([{ text: '总数为 48', reason: 'uncertain_region' }]);
    expect(result.questions[0]?.issues).toContain('uncertain_region');
  });

  it('treats a note about missing ink as pending even when tagged as work', () => {
    const result = read([{ text: '未见学生手绘图形' }]);
    expect(all(result)).toEqual([]);
    expect(result.pending).toHaveLength(1);
  });

  it.each([
    '第1题：（1）未作答', '（1）空白', '图中未见学生手绘痕迹', '请学生手绘一个三角形', '请在答题区内作答',
    '请作图：（1）三角形', '未作答：（1）略', '填写结果：未作答', '第1题：未作答：（1）略',
    '答：请画出：（1）图形', '填写结果：请作图：（1）三角形',
  ])(
    'keeps a numbered blank or drawing instruction out of confirmed work: %s', text => {
      const result = read([{ text, subpart: '(1)' }]);
      expect(all(result)).toEqual([]);
      expect(result.pending).toMatchObject([{ text, reason: 'uncertain_region' }]);
    });

  it('guards explicit child numbers even when the parent number is omitted in the handwriting', () => {
    const printed = page('paper', [{ text: '1. 估算。（1）①长度是多少？②宽度是多少？（2）求面积。' }]);
    const result = buildResponseStructure([printed, page('answer_sheet', [
      { text: '② 大约八米', subpart: '(1)①' },
      { text: '① 六米 ② 八米', subpart: '(1)' },
      { text: '约六米\n（2）四十八平方米' },
      { text: '① 六米', subpart: '(1)①' },
    ])]);
    expect(all(result).map(f => f.text)).toEqual(['① 六米']);
    expect(result.pending.map(r => r.reason)).toEqual(Array(3).fill('part_conflict'));
  });

  it.each([['2', '（1）A（2）B'], ['1', '面积 6（2）周长 7']])('keeps a mixed crop pending without part metadata: %s %s', (number, text) => {
    const result = read([{ number, text }]);
    expect(all(result)).toEqual([]);
    expect(result.pending).toMatchObject([{ reason: 'part_conflict' }]);
  });

  it('checks the first heading after a caption against the existing scope and still rejects mixed labels', () => {
    const printed = page('paper', [{ text: '1. 计算。（1）求长度。（2）①求面积。②求体积。' }]);
    const result = buildResponseStructure([printed, page('answer_sheet', [
      { text: '填写结果：\n（1）8', subpart: '(1)' },
      { text: '计算题（满分 6 分）作答区：解：（2）①12', subpart: '(2)①' },
      { text: '填写结果：（2）②15', subpart: '(2)①' },
      { text: '填写结果：（1）8\n（2）15', subpart: '(1)' },
      { text: '（1）8，另解：（1）10', subpart: '(1)' },
    ])]);
    expect(all(result).map(f => f.part)).toEqual(['1', '2.1']);
    expect(result.pending.map(f => f.reason)).toEqual(Array(3).fill('part_conflict'));
  });

  it('does not let a caption conceal blanks or contradictory final values', () => {
    const result = read([
      { text: '填写结果：（1）未作答', subpart: '(1)' },
      { text: '填写结果：（2）10', subpart: '(2)' },
      { text: '（2）12', subpart: '(2)' },
    ]);
    expect(all(result)).toEqual([]);
    expect(result.pending.map(f => f.reason)).toEqual(['uncertain_region', 'competing_work', 'competing_work']);
  });

  it.each(['共有 (2) 个', '有(2)个', '答案为(2)个', '有(2)人'])('keeps an inline count without a corresponding printed heading: %s', text => {
    const paper = page('paper', [{ text: '1. 计算。（1）求个数。' }]);
    const result = buildResponseStructure([paper, page('answer_sheet', [{ text, subpart: '(1)' }])]);
    expect(result.pending).toEqual([]);
    expect(all(result).map(r => r.part)).toEqual(['1']);
  });

  it.each([
    '（1）f(2)=3', '（1）由（2）可知 x=3', '(1) 由 (2) 可得 x=3', '(1) 2×(3)+f(2)', '(1) x=(2)²',
    '(1) f(2)-3=0', '(1) y=(2)x+1', '（1）根据（1）可得 y=5', '(1) 3×(2)x',
    '由（1）（2）可得 x=3', '（1）联立(1)(2)解得 x=3', '（1）结合（1）和（2）可得',
    '2f(2)的值是6', '（1）3g(2)', '（1）f(2)', '（1）将（2）代入（1）',
  ])(
    'does not read a function argument or part reference as another heading: %s', text => {
      const result = read([{ text, subpart: '(1)' }]);
      expect(result.pending).toEqual([]);
      expect(all(result).map(r => r.part)).toEqual(['1']);
    });

  it('requires independent evidence for a later part in the same contradictory crop', () => {
    const printed = page('paper', [
      { text: '1. 按要求计算。' }, { text: '（2）求面积。（3）求体积。', subpart: '(1)' },
    ]);
    const result = buildResponseStructure([printed, page('answer_sheet', [{ text: '体积是 8', subpart: '(3)' }])]);
    expect(all(result)).toEqual([]);
    expect(result.pending).toMatchObject([{ reason: 'part_conflict' }]);
  });

  it.each([
    ['（2）求面积。', '(1)'],
    ['第 1 题：（２）求面积。', '（1）'],
    ['（1）②求面积。', '(1)①'],
  ])('rejects a conflicting printed anchor %s without blocking an independent sibling', (text, subpart) => {
    const paper = page('paper', [
      ...(text.startsWith('第') ? [] : [{ text: '1. 按要求计算。' }]),
      { text, subpart }, { text: '（2）求长度。', subpart: '(2)' },
    ]);
    const result = buildResponseStructure([paper, page('answer_sheet', [
      { text: '面积是 20', subpart }, { text: '长度是 15', subpart: '(2)' },
    ])]);
    expect(all(result).map(r => r.part)).toEqual(['2']);
    expect(result.pending).toMatchObject([{ reason: 'part_conflict', text: '面积是 20' }]);
  });

  it('does not infer any answers when the paper has two conflicting roots', () => {
    const paper = page('paper', [
      { text: '1. 按要求计算。' }, { text: '第 1 题：（２）求面积。', subpart: '(1)' },
      { text: '（2）求长度。', subpart: '(2)' },
    ]);
    const result = buildResponseStructure([paper, page('answer_sheet', [{ text: '长度是 15', subpart: '(2)' }])]);
    expect(all(result)).toEqual([]);
    expect(result.pending).toMatchObject([{ reason: 'number_conflict' }]);
  });

  it('keeps a labelled computation that refers to another result or lists options', () => {
    const result = read([
      { text: '由（2）可得 10', subpart: '(1)' },
      { text: '选①和③', subpart: '(2)' },
    ]);
    expect(all(result)).toHaveLength(2);
  });

  it('does not attach a mixed box with an answer lead-in or two circled subparts to a single leaf', () => {
    const printed = page('paper', [{ text: '1. 计算。（1）①求周长。②求面积。（2）估计。' }]);
    const result = buildResponseStructure([printed, page('answer_sheet', [
      { text: '答：（1）求得 15\n（2）大约 20', subpart: '(1)' },
      { text: '（1）① 10 ② 15', subpart: '(1)①' },
      { text: '解：（1）周长 12\n（2）估计 20' },
    ])]);
    expect(all(result)).toEqual([]);
    expect(result.pending.map(r => r.reason)).toEqual(Array(3).fill('part_conflict'));
  });

  it('matches a labelled continuation to the same checked part, without relying on upload order', () => {
    const a = page('answer_sheet', [{ text: '解：（1）作辅助线' }], 1);
    const b = page('answer_sheet', [{ text: '第 1 题（1）（续上页）计算完毕', subpart: '(1)' }], 2);
    const result = buildResponseStructure([b, print, a]);
    expect(all(result).map(f => [f.assetId, f.part])).toEqual([[a.assetId, '1'], [b.assetId, '1']]);
    expect(result.pending).toEqual([]);
  });

  it.each([['12', '（1）（续上页）15'], ['x=3', '续上页：x=5'], ['答：10 cm', '（接上页）答：20 cm'],
    ['20', '（续上页）第1题（1）30']])(
    'an explicit continuation cannot override contradictory answers %s and %s', (left, right) => {
      const first = page('answer_sheet', [{ text: left, subpart: '(1)' }], 1);
      const second = page('answer_sheet', [{ text: right, subpart: '(1)' }], 2);
      const result = buildResponseStructure([second, print, first]);
      expect(all(result)).toEqual([]);
      expect(result.pending.map(r => r.reason)).toEqual(['competing_work', 'competing_work']);
    });

  it('keeps a single current reference if an extraction retry changes only spacing or fullwidth digits', () => {
    const box = point(0.3, 0.4);
    const result = read([{ text: '（１） 答 １２', box, subpart: '（１）' }, { text: '(1) 答 12', box, subpart: '(1)' }]);
    expect(all(result)).toHaveLength(1);
    expect(result.pending).toEqual([]);
  });

  it('checks the printed number even after a continuation marker', () => {
    const a = page('answer_sheet', [{ text: '（1）写出步骤' }]);
    const b = page('answer_sheet', [{ text: '（续上页）第2题（1）计算完毕', subpart: '(1)' }], 2);
    const result = buildResponseStructure([a, b, print]);
    expect(all(result).map(r => r.assetId)).toEqual([a.assetId]);
    expect(result.pending).toMatchObject([{ reason: 'number_conflict' }]);
  });
});

// #399 fix ①: answer association is decoupled from stem verification. A checked
// answer that carries the right number and part is associated even when the
// printed stem is low-confidence or missing its figure; stem doubt survives as a
// question-level warning. Self-low, conflicting and mis-scoped answers stay held.
describe('P2 checked answers anchor despite doubtful stems (#399)', () => {
  const paper21 = page('paper', [
    { number: '21', text: '21. 如图，按要求求解。', check: 'low', uncertainties: ['missing_diagram'] },
    { number: '21', text: '（1）求比值。', subpart: '(1)', check: 'low', uncertainties: ['missing_diagram'] },
    { number: '21', text: '（2）求长度。', subpart: '(2)', check: 'low', uncertainties: ['missing_diagram'] },
  ]);
  const sheet = (items: Input[]) => buildResponseStructure([paper21, page('answer_sheet', items)]);

  it('associates checked part answers and a mark, keeping a question-level stem warning', () => {
    const result = sheet([
      { number: '21', text: '（1）1/2', subpart: '(1)' },
      { number: '21', text: '（2）OB=30cm', subpart: '(2)' },
      { number: '21', text: '√', role: 'teacher_mark' },
    ]);
    expect(all(result).map(f => [f.kind, f.part])).toEqual([['formal', '1'], ['formal', '2'], ['mark', null]]);
    expect(result.pending).toEqual([]);
    expect(result.questions[0]?.issues).toContain('uncertain_region');
  });

  it('still holds an answer that is itself low-confidence', () => {
    const result = sheet([
      { number: '21', text: '（1）1/2', subpart: '(1)', check: 'low', uncertainties: ['unclear'] },
    ]);
    expect(all(result)).toEqual([]);
    expect(result.pending).toMatchObject([{ reason: 'uncertain_region' }]);
  });

  it('still holds an answer whose heading has no matching printed part', () => {
    const result = sheet([{ number: '21', text: '（3）9', subpart: '(3)' }]);
    expect(all(result)).toEqual([]);
    expect(result.pending).toMatchObject([{ reason: 'part_conflict' }]);
  });

  it('still requires a trusted root for a whole-question formal answer', () => {
    const result = sheet([{ number: '21', text: '答案是 30cm' }]);
    expect(all(result)).toEqual([]);
    expect(result.pending).toMatchObject([{ reason: 'uncertain_region' }]);
  });
});

// #399 fix ④: correction dedup with part inheritance. Distinct-part corrections
// are never merged; only a part-less duplicate of a trusted part-scoped crop inherits.
describe('P2 correction dedup (#399)', () => {
  const paper22 = page('paper', [
    { number: '22', text: '22. 应用题。' },
    { number: '22', text: '（1）求增长率。', subpart: '(1)' },
    { number: '22', text: '（2）求降价。', subpart: '(2)' },
  ]);
  const box = (x: number, y: number, width = 0.2, height = 0.1) => ({ x, y, width, height });
  const build = (items: Input[]) => buildResponseStructure([paper22, page('answer_sheet', items)]);

  it('fix④: a part-less correction duplicating a trusted part-scoped mark inherits the part', () => {
    const result = build([
      { number: '22', text: '红圈圈住1元，旁写3元', role: 'teacher_mark', subpart: '(2)', box: box(0.4, 0.5, 0.1, 0.05) },
      { number: '22', text: '圈出1元，旁写3元', role: 'correction', box: box(0.4, 0.5, 0.11, 0.055) },
    ]);
    expect(all(result).find(f => f.kind === 'correction')?.part).toBe('2');
    expect(result.pending).toEqual([]);
  });

  it('fix④: corrections that already carry distinct parts are not merged', () => {
    const result = build([
      { number: '22', text: '改为3', role: 'correction', subpart: '(1)', box: box(0.4, 0.5) },
      { number: '22', text: '改为5', role: 'correction', subpart: '(2)', box: box(0.4, 0.7) },
    ]);
    expect(all(result).filter(f => f.kind === 'correction').map(f => f.part)).toEqual(['1', '2']);
  });

  it('fix③ conservative: a low-confidence answer stays held even beside a trusted mark', () => {
    // The evidence contract forbids uncertain regions from serving as proof; the
    // red-pen-overlap case (#399 q22) is therefore retained pending, not promoted.
    const result = build([
      { number: '22', text: '（2）设降价a元，解得a=1，∴应降价1元', subpart: '(2)', check: 'low', uncertainties: ['红笔圈出'], box: box(0.3, 0.5, 0.3, 0.15) },
      { number: '22', text: '○', role: 'teacher_mark', subpart: '(2)', box: box(0.45, 0.6, 0.03, 0.03) },
    ]);
    expect(all(result).filter(f => f.kind === 'formal')).toEqual([]);
    expect(result.pending).toMatchObject([{ reason: 'uncertain_region' }]);
  });
});
