import { expect, it } from 'vitest';
import type { Fragment } from '../../src/materials/contracts.js';
import { resolvePaperSides } from '../../src/materials/paperCapture.js';
import { buildPaperStructure, type PaperPage } from '../../src/materials/paperStructure.js';

type Piece = Partial<Fragment> & Pick<Fragment, 'text'>;
function sheet(page: number, pieces: Piece[], kind: PaperPage['pageKind'] = 'paper'): PaperPage {
  const assetId = 'photo-' + page;
  const sourceHash = 'hash-' + page;
  const fragments = pieces.map((f, order): Fragment => ({
    fragmentId: assetId + '-' + order, sourceHash, revision: 1, assetId, role: 'question', number: '1',
    subpart: null, page, order, requiresDiagram: false, check: 'passed', uncertainties: [],
    box: { x: 0, y: order / pieces.length, width: 0.8, height: 0.9 / pieces.length }, ...f,
  }));
  return { assetId, sourceHash, fragments, pageIndex: page, printedPage: page, pageKind: kind };
}

const root = { text: '1. 已知矩形的两边分别是 8 厘米和 3 厘米。' };
const child = { text: '（1）求周长。', subpart: '（1）' };
const next = { number: '2', text: '2. 求 36 和 48 的最大公因数。' };
const continuation = { text: '（续上页）求面积。' };

it.each([continuation, { text: '（1）求周长。' }, { text: '①求面积。' }, { text: 'A. 22 B. 16' }])(
  '孤立片段 $text 没有主干不能建题', f => {
    const result = buildPaperStructure([sheet(2, [f])]);
    expect(result.questions).toEqual([]);
    expect(result.pending).toMatchObject([{ text: f.text, reason: 'no_stem' }]);
  },
);

it('印刷页连续且开头是同一道题的续文时保留原顺序，缺页、倒置或跨过另一题时暂存', () => {
  const from = sheet(1, [root]);
  expect(buildPaperStructure([sheet(2, [continuation]), from]).questions[0]!.stems.map(f => f.text))
    .toEqual([root.text, continuation.text]);
  for (const pages of [
    [from, sheet(3, [continuation])], [sheet(1, [continuation]), sheet(2, [root])],
    [from, sheet(2, [next, continuation])], [sheet(1, [root, next]), sheet(2, [continuation])],
    [from, { ...sheet(2, [continuation]), printedPage: null }],
  ]) {
    const result = buildPaperStructure(pages);
    expect(result.questions[0]!.stems.map(f => f.text)).toEqual([root.text]);
    expect(result.pending).toMatchObject([{ text: continuation.text }]);
  }
});

it('句子在页底断开，次页页首续写且没有另一题时，题干按印刷页拼接', () => {
  const from = sheet(1, [{ text: '1. 一个正方形的边长为', box: { x: .1, y: .8, width: .8, height: .1 } }]);
  const to = sheet(2, [{ text: '五米，请求出面积。' }, next]);
  const result = buildPaperStructure([{ ...to, pageIndex: 1 }, { ...from, pageIndex: 2 }]);
  expect(result.questions[0]!.stems.map(f => f.page)).toEqual([1, 2]);
  expect(result.pending).toEqual([]);
});

it('跨页同一小问编号不能把两个独立要求无提示合并，明确印刷题号优先防止串入', () => {
  const result = buildPaperStructure([sheet(1, [root, child]), sheet(2, [
    { ...child, text: '（1）求圆面积。' }, { ...child, text: '第２题（1）求半径。' },
  ])]);
  expect(result.questions[0]!.stems).toHaveLength(2);
  expect(result.pending.map(f => f.reason).sort()).toEqual(['number_conflict', 'uncertain_part']);
});

it.each([
  { subpart: '②' }, { subpart: null }, { subpart: '(1)', check: 'low' as const },
  { subpart: '(1)', uncertainties: ['unreadable'] },
])('配图需要同一小问，且核验通过 %j', diagram => {
  const result = buildPaperStructure([sheet(1, [
    root, { ...child, requiresDiagram: true }, { text: '示意图', role: 'diagram', ...diagram },
  ])]);
  expect(result.questions[0]!.issues).toContain('missing_diagram');
  if (diagram.subpart === '②') expect(result.pending[0]!.reason).toBe('orphan_diagram');
});

it('小问换行和层级可溯源，选项、文中引用、坐标不另建小问', () => {
  const result = buildPaperStructure([sheet(1, [{
    text: '1. 点为（1，2）。\n（1）下列结论正确的有：①甲；②乙；③丙；④丁。\n（2）参考（1）作图。\n①标出原点。\n②画出坐标轴。',
  }])]);
  expect(result.questions[0]!.parts.map(p => p.key)).toEqual(['1', '2', '2.1', '2.2']);
  expect(result.questions[0]!.parts.every(p => p.fragmentIds[0] === 'photo-1-0')).toBe(true);
});

it('小问不连续时保留真实编号，不能补齐缺少的编号', () => {
  const result = buildPaperStructure([sheet(1, [root, child, { subpart: '(3)', text: '（3）求面积。' }])]);
  expect(result.questions[0]!.parts.map(p => p.key)).toEqual(['1', '3']);
  expect(result.questions[0]!.issues).toContain('uncertain_part');
});

it('括号和圈号紧邻时按层级拆分，坐标、选项和连续圈号不拆成小问', () => {
  const parts = (text: string) => buildPaperStructure([sheet(1, [{ text }])]).questions[0]!.parts.map(p => p.key);
  expect(parts('１．（１） ①求长度；②求宽度。\n(2)①求面积；②作图。'))
    .toEqual(['1', '1.1', '1.2', '2', '2.1', '2.2']);
  expect(parts('1. 如图，点（1，2）在第一象限。（1）①②③；（2）求值。')).toEqual(['2']);
  expect(parts('1. 下列说法正确的是：（1）①甲；②乙。')).toEqual([]);
  expect(parts('1. 计算（1）①与②之和。')).toEqual([]);
});

it('同图挑选可用且完整的副本去重，不打乱其他页的续题顺序', () => {
  const first = sheet(1, [root, { text: '图 1', role: 'diagram' }, next]);
  const copy = { ...sheet(3, [root]), printedPage: 1, sourceHash: first.sourceHash, partial: true };
  copy.fragments[0]!.sourceHash = first.sourceHash;
  const second = sheet(2, [{ ...continuation, number: '2' }]);
  for (const order of [[copy, second, first], [first, second, copy]]) {
    const result = buildPaperStructure(order.map((p, i) => ({ ...p, pageIndex: i + 1 })));
    expect(result.issues).toEqual(['duplicate_page']);
    expect(result.questions.map(q => q.number)).toEqual(['1', '2']);
    expect(result.questions[0]!.diagrams[0]!.assetId).toBe(first.assetId);
    expect(result.questions[1]!.stems.map(f => f.assetId)).toEqual([first.assetId, second.assetId]);
  }
  const partial = { ...first, pageIndex: 2, partial: true };
  const empty = { ...copy, pageIndex: 1, partial: false, fragments: [] };
  expect(buildPaperStructure([empty, partial]).questions).toHaveLength(2);
  const diagram = { ...empty, fragments: [{ ...copy.fragments[0]!, role: 'diagram' as const }] };
  expect(buildPaperStructure([diagram, partial]).questions).toHaveLength(2);
  expect(buildPaperStructure([{ ...copy, pageIndex: 1 }, partial]).questions).toHaveLength(2);
});

it('同框印刷题号后的小问正常拆分，圈号没有明确父问时提示核对，不补造父问', () => {
  const numbered = buildPaperStructure([sheet(1, [{ text: '１．（１）求长；（２）求宽。' }])]);
  expect(numbered.questions[0]!.parts.map(p => p.key)).toEqual(['1', '2']);
  for (const text of ['1.①求长；②求宽。', '第 1 题 ①求长度。']) {
    const result = buildPaperStructure([sheet(1, [{ text }])]);
    expect(result.questions[0]!.issues).toContain('uncertain_part');
    expect(result.questions[0]!.parts).toEqual([]);
  }
  const options = buildPaperStructure([sheet(1, [{ text: '1. 下列说法正确的是：①甲；②乙。' }])]);
  expect(options.questions[0]!.issues).not.toContain('uncertain_part');
});

it('相邻页重叠拍摄的相同续文只展示一次，保留另一张照片上的来源', () => {
  const result = buildPaperStructure([sheet(2, [continuation]), sheet(1, [root, continuation])]);
  expect(result.questions[0]!.stems.map(f => f.text)).toEqual([root.text, continuation.text]);
  expect(result.questions[0]!.issues).toContain('duplicate_region');
  expect(result.pending).toMatchObject([{ page: 2, reason: 'duplicate_region' }]);
});

it('次页配图跨过下一题的主干时暂存，不能用它消除上一题的缺图提示', () => {
  const diagram = { text: '矩形图', role: 'diagram' as const };
  const from = sheet(1, [{ ...root, requiresDiagram: true }]);
  const attached = buildPaperStructure([from, sheet(2, [diagram, next])]);
  expect(attached.questions[0]!.diagrams).toHaveLength(1);
  const result = buildPaperStructure([from, sheet(2, [next, diagram])]);
  expect(result.questions[0]!.diagrams).toEqual([]);
  expect(result.questions[0]!.issues).toContain('missing_diagram');
  expect(result.pending).toMatchObject([{ page: 2, role: 'diagram', reason: 'uncertain_continuation' }]);
});

it('未标页别的原卷可带批改，答题指引和答题卡副本不能造题', () => {
  const work: Piece = { role: 'student_work', text: '答题笔迹' };
  const mark: Piece = { role: 'teacher_mark', text: '批改' };
  const marked = sheet(1, [root, work, next, mark], null);
  const sheetOnly = sheet(2, [
    { number: '3', text: '3. 请将答案填写在指定的答题区域内。' },
    { number: '4', text: '4. 答题卡：请在方框内填写你的答案。' }, work, mark,
  ], null);
  const original = sheet(3, [{ number: '5', text: '5. 计算 5 + 5。' }], 'answer_sheet');
  const copy = sheet(4, [{ number: '5', text: '5. 计算 5 + 5。' }], null);
  copy.sourceHash = original.sourceHash;
  copy.fragments[0]!.sourceHash = copy.sourceHash;
  const pages = resolvePaperSides([marked, sheetOnly, original, copy]);
  expect(pages.map(p => p.pageKind)).toEqual(['paper', 'answer_sheet', 'answer_sheet', 'answer_sheet']);
  expect(buildPaperStructure(pages).questions.map(q => q.number)).toEqual(['1', '2']);
  expect(buildPaperStructure(resolvePaperSides([sheet(2, [sheetOnly.fragments[0]!, work], null)])).questions).toEqual([]);
});
