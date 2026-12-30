// #397. The fixtures and expectations are handwritten synthetic evidence, independent
// of the replay tool, databases, model responses and the production matching helpers.
import { describe, expect, it } from 'vitest';
import type { Fragment } from '../../src/materials/contracts.js';
import { buildPaperStructure } from '../../src/materials/paperStructure.js';

type Page = Parameters<typeof buildPaperStructure>[0][number];
type Result = ReturnType<typeof buildPaperStructure>;
type Row = Pick<Fragment, 'fragmentId' | 'number' | 'text'> & Partial<Fragment>;

function page(printedPage: number, rows: Row[], overrides: Partial<Omit<Page, 'fragments'>> = {}): Page {
  const info = {
    assetId: `paper-${printedPage}`, sourceHash: `source-${printedPage}`, pageIndex: printedPage,
    printedPage, pageKind: 'paper' as const, ...overrides,
  };
  const fragments = rows.map((row, order): Fragment => ({
    assetId: info.assetId, sourceHash: info.sourceHash, revision: 1, page: info.printedPage,
    role: 'question', order, box: { x: 0.1, y: order / rows.length, width: 0.8, height: 0.9 / rows.length },
    subpart: null, requiresDiagram: false, check: 'passed', uncertainties: [], ...row,
  }));
  return { ...info, fragments };
}

function question(number: number, fragmentId: string, text = `${number}. 计算 ${number} × 7 + 5。`): Row {
  return { fragmentId, number: String(number), text };
}

function warnings(result: Result) {
  return [...result.issues, ...result.questions.flatMap(q => q.issues), ...result.pending.map(p => p.reason)]
    .filter(reason => reason.trim().length > 0);
}

describe('#397 整卷原题结构，独立合成回归', () => {
  it.each([
    [1, 2, 3, 4, 5],
    [4, 1, 5, 3, 2],
  ])('按印刷页、题号和原片段逐一核对 25 题，上传顺序 %i %i %i %i %i', (...uploadOrder) => {
    // Uneven page boundaries and non-numeric fragment IDs expose positional joins.
    const pages = [
      page(1, [question(1, 'a'), question(2, 'b'), question(3, 'c'), question(4, 'd'), question(5, 'e'), question(6, 'f')]),
      page(2, [question(7, 'g'), question(8, 'h'), question(9, 'i'), question(10, 'j')]),
      page(3, [question(11, 'k'), question(12, 'l'), question(13, 'm'), question(14, 'n'), question(15, 'o')]),
      page(4, [question(16, 'p'), question(17, 'q'), question(18, 'r'), question(19, 's'), question(20, 't'), question(21, 'u')]),
      page(5, [question(22, 'v'), question(23, 'w'), question(24, 'x'), question(25, 'y')]),
    ];
    const result = buildPaperStructure(uploadOrder.map((n, i) => ({ ...pages[n - 1]!, pageIndex: i + 1 })));
    const expectedPage = [1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 3, 4, 4, 4, 4, 4, 4, 5, 5, 5, 5];
    expect(result.questions.map(q => q.number)).toEqual(expectedPage.map((_, i) => String(i + 1)));
    result.questions.forEach((q, i) => {
      expect(q.stems, `第 ${i + 1} 题的来源`).toMatchObject([{
        fragmentId: 'abcdefghijklmnopqrstuvwxy'[i], assetId: `paper-${expectedPage[i]}`, check: 'passed',
      }]);
      expect(q.parts).toEqual([]);
      expect(q.diagrams).toEqual([]);
    });
    expect(warnings(result)).toEqual([]);
  });

  it('相同原图重复上传产生新 ID，题干与配图仍各保留一份且来自同一张原图', () => {
    const copy = (assetId: string, pageIndex: number) => page(1, [
      { ...question(1, `${assetId}-stem`, '1. 如图，求矩形的面积。'), requiresDiagram: true },
      { ...question(1, `${assetId}-fig`, '长 8，宽 3'), role: 'diagram' },
    ], { assetId, pageIndex });
    const result = buildPaperStructure([copy('first', 1), copy('second', 2)]);
    expect(result.questions.map(q => q.number)).toEqual(['1']);
    const q = result.questions[0]!;
    const id = q.stems[0]?.assetId;
    expect(['first', 'second']).toContain(id);
    expect(q.stems).toMatchObject([{ assetId: id, fragmentId: `${id}-stem` }]);
    expect(q.diagrams).toMatchObject([{ assetId: id, fragmentId: `${id}-fig` }]);
  });

  it('缺号不补题，答题卡的同号重印题干、缺号题干和学生作答都不能成为原题', () => {
    const sheet = page(1, [
      question(1, 'sheet-copy', '1. 请将答案写在横线上。'),
      question(2, 'sheet-only'),
      { ...question(2, 'work', '答案是 19。'), role: 'student_work' },
      { ...question(2, 'mark', '✓'), role: 'teacher_mark' },
    ], { assetId: 'sheet', sourceHash: 'answer-source', pageKind: 'answer_sheet' });
    expect(buildPaperStructure([sheet]).questions).toEqual([]);
    const paper = page(1, [question(1, 'one'), question(3, 'three')], { pageIndex: 2 });
    const result = buildPaperStructure([sheet, paper]);
    expect(result.questions.map(q => [q.number, q.stems.map(s => s.fragmentId)])).toEqual([
      ['1', ['one']], ['3', ['three']],
    ]);
    expect(warnings(buildPaperStructure([{ ...paper, pageIndex: 1 }]))).not.toEqual([]);
  });

  it('原卷上的草稿、批改、参考答案和孤立配图均不能生题或补成题干', () => {
    const result = buildPaperStructure([page(1, [
      question(1, 'actual'),
      { ...question(1, 'draft', '草稿 7 + 5'), role: 'student_work' },
      { ...question(2, 'answer', '答案为 19。'), role: 'reference_answer' },
      { ...question(2, 'tick', '✓'), role: 'teacher_mark' },
      { ...question(2, 'diagram', '线段 AB'), role: 'diagram' },
    ])]);
    expect(result.questions).toMatchObject([{
      number: '1', stems: [{ fragmentId: 'actual' }], diagrams: [], parts: [],
    }]);
  });

  it('题号连续也要暴露印刷页缺口，不能把上传顺序当页码', () => {
    const result = buildPaperStructure([
      page(1, [question(1, 'one')]),
      page(3, [question(2, 'two')], { pageIndex: 2 }),
    ]);
    expect(result.questions.map(q => q.number)).toEqual(['1', '2']);
    expect(warnings(result)).not.toEqual([]);
  });

  it('中间页提取失败时保留两侧证据，并明确报出缺口', () => {
    const result = buildPaperStructure([
      page(1, [question(1, 'one')]), page(2, [], { unavailable: true }), page(3, [question(2, 'two')]),
    ]);
    expect(result.questions.flatMap(q => q.stems.map(s => s.fragmentId))).toEqual(['one', 'two']);
    expect(warnings(result)).not.toEqual([]);
  });

  it('跨页保留主干、两级小问和配图，各叶子回指实际所在片段', () => {
    const start = page(1, [
      { ...question(1, 'intro', '1. 如图，在直角三角形 ABC 中，已知两直角边长分别是 3 和 4。'), requiresDiagram: true },
      { ...question(1, 'parent', '（1）计算下列各量。'), subpart: '（1）' },
      { ...question(1, 'side', '① 求斜边长。'), subpart: '（1）①' },
    ], { pageIndex: 2 });
    const end = page(2, [
      { ...question(1, 'area', '② 求三角形面积。'), subpart: '（1）②' },
      { ...question(1, 'radius', '（2）求内切圆半径。'), subpart: '（2）' },
      { ...question(1, 'triangle', '图1 三角形 ABC'), role: 'diagram' },
      question(2, 'next'),
    ], { pageIndex: 1 });
    const result = buildPaperStructure([end, start]);
    expect(result.questions.map(q => q.number)).toEqual(['1', '2']);
    const [first, second] = result.questions;
    expect(first!.stems.map(s => [s.fragmentId, s.assetId])).toEqual([
      ['intro', 'paper-1'], ['parent', 'paper-1'], ['side', 'paper-1'], ['area', 'paper-2'], ['radius', 'paper-2'],
    ]);
    expect(first!.parts.map(p => p.key)).toEqual(['1', '1.1', '1.2', '2']);
    expect(first!.parts[0]!.fragmentIds).toContain('parent');
    expect(first!.parts.slice(1).map(p => p.fragmentIds)).toEqual([['side'], ['area'], ['radius']]);
    expect(first!.diagrams).toMatchObject([{ fragmentId: 'triangle', assetId: 'paper-2' }]);
    expect(second!.stems).toMatchObject([{ fragmentId: 'next' }]);
    expect(second!.diagrams).toEqual([]);
    expect(warnings(result)).toEqual([]);
  });

  it('保留选项和图的出处，选项、图号和坐标都不应生成小问', () => {
    const result = buildPaperStructure([page(1, [
      { ...question(1, 'prompt', '1. 见图1，点 P（1，2）在第几象限？'), requiresDiagram: true },
      { ...question(1, 'a', 'A. 第一象限'), subpart: 'A' },
      { ...question(1, 'b', 'B. 第二象限'), subpart: 'B' },
      { ...question(1, 'plot', '图1 坐标系'), subpart: '图1', role: 'diagram' },
    ])]);
    expect(result.questions).toHaveLength(1);
    const q = result.questions[0]!;
    expect(q.stems.map(s => s.fragmentId)).toEqual(['prompt', 'a', 'b']);
    expect(q.diagrams.map(d => d.fragmentId)).toEqual(['plot']);
    expect(q.parts).toEqual([]);
  });

  it.each(['low', 'failed', 'unchecked'] as const)('校验状态 %s 不能静默提升为可信原题', check => {
    const result = buildPaperStructure([page(1, [
      { ...question(1, 'uncertain'), check, uncertainties: ['看不清运算符'] },
      question(2, 'verified'),
    ])]);
    expect(result.questions.find(q => q.number === '2')?.stems).toMatchObject([{ fragmentId: 'verified', check: 'passed' }]);
    const q = result.questions.find(item => item.number === '1');
    if (q) expect(q.stems).toMatchObject([{ fragmentId: 'uncertain', check }]);
    const pending = result.pending.some(p => p.fragmentId === 'uncertain' && p.reason.trim());
    expect(pending || Boolean(q?.issues.length)).toBe(true);
  });

  it('两个不同的完整题干共用题号，无论上传顺序都不能默认为同一道可信题', () => {
    const a = page(1, [question(1, 'algebra', '1. 解方程 2x + 5 = 9。')]);
    const b = page(2, [question(1, 'geometry', '1. 半径为 6 的圆的面积是多少？')]);
    for (const pages of [[a, b], [b, a]]) {
      const result = buildPaperStructure(pages.map((p, i) => ({ ...p, pageIndex: i + 1 })));
      expect(warnings(result)).not.toEqual([]);
      const held = result.pending.filter(p => p.reason.trim()).map(p => p.fragmentId);
      const stems = result.questions.flatMap(q => q.stems.map(s => s.fragmentId));
      expect(new Set([...held, ...stems])).toEqual(new Set(['algebra', 'geometry']));
      expect(result.questions.every(q => q.issues.length > 0 || held.length > 0)).toBe(true);
    }
  });

  it('两题均需图且图无题号时保留待核图，不能按距离硬配', () => {
    const result = buildPaperStructure([page(1, [
      { ...question(1, 'first', '1. 如图，求角 A。'), requiresDiagram: true },
      { fragmentId: 'ambiguous', role: 'diagram', number: null, text: '三角形 ABC' },
      { ...question(2, 'second', '2. 如图，求角 B。'), requiresDiagram: true },
    ])]);
    expect(result.questions.map(q => q.number)).toEqual(['1', '2']);
    expect(result.questions.flatMap(q => q.diagrams)).toEqual([]);
    expect(result.pending.find(p => p.fragmentId === 'ambiguous')?.reason.trim()).toBeTruthy();
  });
});
