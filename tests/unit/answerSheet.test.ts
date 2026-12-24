import { describe, expect, it } from 'vitest';
import { canonicalQuestionNumber, normalizeSubpart, pageLooksLikePaper, pageLooksLikeSheet, recognizePairing } from '../../src/materials/answerSheet.js';
import { markOutcome } from '../../src/materials/learning.js';
import { numberKey } from '../../src/evaluation/materialRegression.js';
import { previewDiagrams } from '../../src/web/intakeProgressView.js';
import { questionLabel } from '../../src/web/questionLabel.js';
import type { Fragment } from '../../src/materials/contracts.js';

describe('answer sheet pairing', () => {
  it('trusts page tags and does not infer over a mixed worksheet page', () => {
    expect(recognizePairing([
      { pageKind: 'answer_sheet', roles: [] },
      { pageKind: 'paper', roles: [] },
    ])).toBe('paired');
    expect(recognizePairing([
      { pageKind: null, roles: ['question', 'teacher_mark'] },
      { pageKind: null, roles: ['teacher_mark'] },
    ])).toBe('worksheet');
    expect(recognizePairing([{ pageKind: 'paper', roles: ['question', 'teacher_mark'] }])).toBe('worksheet');
  });

  it('infers a pair only when every untagged page is unambiguously one side', () => {
    expect(pageLooksLikePaper(['question', 'diagram'])).toBe(true);
    expect(pageLooksLikeSheet(['teacher_mark', 'student_work'])).toBe(true);
    expect(recognizePairing([
      { pageKind: null, roles: ['question', 'diagram'] },
      { pageKind: null, roles: ['teacher_mark', 'student_work'] },
    ])).toBe('paired');
    expect(recognizePairing([
      { pageKind: 'answer_sheet', roles: ['teacher_mark'] },
      { pageKind: null, roles: ['question'] },
    ])).toBe('paired');
    expect(recognizePairing([
      { pageKind: null, roles: ['question'] },
      { pageKind: null, roles: ['question'] },
    ])).toBe('worksheet');
  });

  it('normalizes a printed subpart without changing a different blank into the same one', () => {
    expect(normalizeSubpart(' （2） ')).toBe('(2)');
    expect(normalizeSubpart('（１）')).toBe('(1)');
    expect(normalizeSubpart('(2)')).not.toBe(normalizeSubpart('(2)⑤'));
    expect(normalizeSubpart(null)).toBeNull();
  });

  it('keeps a cross wrong and a deduction partial', () => {
    expect(markOutcome('×', null)).toBe('wrong');
    expect(markOutcome('√', null)).toBe('right');
    expect(markOutcome('-2', null)).toBe('partial');
    expect(markOutcome('半对', null)).toBe('partial');
    expect(markOutcome('写了步骤', null)).toBeNull();
  });
});

describe('#381 canonicalQuestionNumber', () => {
  it('folds fullwidth digits, strips trailing punctuation and unwraps 第 N 题', () => {
    expect(canonicalQuestionNumber('22.')).toBe('22');
    expect(canonicalQuestionNumber('22、')).toBe('22');
    expect(canonicalQuestionNumber('２２')).toBe('22');
    expect(canonicalQuestionNumber('第 22 题')).toBe('22');
    expect(canonicalQuestionNumber(' 17： ')).toBe('17');
    expect(canonicalQuestionNumber('第２２题。')).toBe('22');
  });

  it('keeps distinct numbers and subparts from colliding', () => {
    expect(canonicalQuestionNumber('1')).not.toBe(canonicalQuestionNumber('10'));
    expect(canonicalQuestionNumber('(1)')).not.toBe(canonicalQuestionNumber('1'));
    expect(canonicalQuestionNumber('1(2)')).toBe('1(2)');
  });

  it('reads absent or punctuation-only numbers as null', () => {
    expect(canonicalQuestionNumber(null)).toBeNull();
    expect(canonicalQuestionNumber(undefined)).toBeNull();
    expect(canonicalQuestionNumber('   ')).toBeNull();
    expect(canonicalQuestionNumber('...')).toBeNull();
  });

  it('materialRegression numberKey delegates to the same canonical rules', () => {
    expect(numberKey('22.')).toBe('22');
    expect(numberKey('第 22 题')).toBe('22');
    expect(numberKey('２２')).toBe('22');
    expect(numberKey('...')).toBe('');
    expect(numberKey('1')).not.toBe(numberKey('10'));
  });
});

describe('#381 questionLabel', () => {
  it('drops trailing punctuation on digit labels but keeps subparts and word headings', () => {
    expect(questionLabel('22.')).toBe('第 22 题');
    expect(questionLabel('22、')).toBe('第 22 题');
    expect(questionLabel('1(2)')).toBe('第 1(2) 题');
    expect(questionLabel('易错点睛')).toBe('易错点睛');
  });
});

describe('#381 recognizePairing mixed pages', () => {
  it('explicit two-sided tags are never vetoed by an untagged mixed page', () => {
    expect(recognizePairing([
      { pageKind: 'paper', roles: ['question'] },
      { pageKind: 'answer_sheet', roles: ['teacher_mark', 'student_work'] },
      { pageKind: null, roles: ['question', 'teacher_mark'] },
    ])).toBe('paired');
  });

  it('unambiguous untagged two-sided evidence survives an additional mixed page', () => {
    expect(recognizePairing([
      { pageKind: null, roles: ['question', 'diagram'] },
      { pageKind: null, roles: ['teacher_mark', 'student_work'] },
      { pageKind: null, roles: ['question', 'teacher_mark'] },
    ])).toBe('paired');
  });

  it('a mixed page plus a mark-only page without any paper-like page stays a worksheet', () => {
    expect(recognizePairing([
      { pageKind: null, roles: ['question', 'teacher_mark'] },
      { pageKind: null, roles: ['teacher_mark'] },
    ])).toBe('worksheet');
  });

  it('pairs untagged paper + answer sheet when every question on the sheet emits a bare printed header alongside marks', () => {
    expect(recognizePairing([
      {
        pageKind: null,
        roles: ['question', 'diagram'],
        fragments: [
          { role: 'question', number: '16', text: '16.（9分）合成试卷题干甲：阅读下列实验流程说明，并结合图示完整回答全部小问。' },
          { role: 'question', number: '17', text: '17.（6分）合成试卷题干乙：设计对照实验验证某物质对反应速率的影响，写出步骤与结论。' },
        ],
      },
      {
        pageKind: null,
        roles: ['question', 'student_work', 'teacher_mark'],
        fragments: [
          { role: 'question', number: '16', text: '16.（9分）' },
          { role: 'student_work', number: '16', text: '合成作答甲' },
          { role: 'teacher_mark', number: '16', text: '×' },
          { role: 'question', number: '17', text: '17.（6分）（1）' },
          { role: 'student_work', number: '17', text: '合成作答乙' },
        ],
      },
    ])).toBe('paired');
  });

  it('pairs untagged paper + unmarked answer sheet (short header + student_work, no teacher_mark)', () => {
    expect(recognizePairing([
      {
        pageKind: null,
        roles: ['question'],
        fragments: [
          { role: 'question', number: '23', text: '23.（12分）合成试卷题干丙：已知平面图形满足给定长度与面积条件，求未知量并写出完整过程。' },
        ],
      },
      {
        pageKind: null,
        roles: ['question', 'student_work'],
        fragments: [
          { role: 'question', number: '23', text: '23.（12分）' },
          { role: 'student_work', number: '23', text: '合成作答丙' },
        ],
      },
    ])).toBe('paired');
  });

  it('keeps two untagged marked worksheet pages with disjoint question numbers as worksheet', () => {
    expect(recognizePairing([
      {
        pageKind: null,
        roles: ['question', 'student_work', 'teacher_mark'],
        fragments: [
          { role: 'question', number: '1', text: '1. 计算下列算式的结果。' },
          { role: 'teacher_mark', number: '1', text: '×' },
        ],
      },
      {
        pageKind: null,
        roles: ['question', 'student_work', 'teacher_mark'],
        fragments: [
          { role: 'question', number: '2', text: '2. 解一元二次方程并验根。' },
          { role: 'teacher_mark', number: '2', text: '✓' },
        ],
      },
    ])).toBe('worksheet');
  });

  it('does not falsely pair a multi-page worksheet whose same question spans different subparts (16(1) vs 16(2)) and handles long numeric prefixes linearly', () => {
    const start = Date.now();
    expect(recognizePairing([
      {
        pageKind: null,
        roles: ['question'],
        fragments: [
          { role: 'question', number: '16', subpart: '(1)', text: '16.(1) 合成长题干：已知多步条件与完整说明，求解第一小题。' },
        ],
      },
      {
        pageKind: null,
        roles: ['question', 'student_work', 'teacher_mark'],
        fragments: [
          { role: 'question', number: '16', subpart: '(2)', text: `${'1'.repeat(40)}x` },
          { role: 'student_work', number: '16', subpart: '(2)', text: '合成作答' },
          { role: 'teacher_mark', number: '16', subpart: '(2)', text: '×' },
        ],
      },
    ])).toBe('worksheet');
    expect(Date.now() - start).toBeLessThan(100);
  });

  it('keeps a mixed page with an uncovered extra stem from being classified as answer_sheet', () => {
    expect(recognizePairing([
      {
        pageKind: null,
        roles: ['question'],
        fragments: [
          { role: 'question', number: '20', text: '20. 合成试卷完整长题干，包含全部已知条件与求解目标。' },
        ],
      },
      {
        pageKind: null,
        roles: ['question', 'teacher_mark'],
        fragments: [
          { role: 'question', number: '20', text: '20.（6分）' },
          { role: 'teacher_mark', number: '20', text: '×' },
          { role: 'question', number: '21', text: '21. 仅出现在本页的另一道独立完整题干。' },
          { role: 'teacher_mark', number: '21', text: '×' },
        ],
      },
    ])).toBe('worksheet');
  });

  it('requires every (number, subpart) stem key to be covered so a shorter 16(1) continuation plus uncovered 16(2) stays worksheet', () => {
    expect(recognizePairing([
      {
        pageKind: null,
        roles: ['question'],
        fragments: [
          { role: 'question', number: '16', subpart: '(1)', text: '16.(1) 合成长题干：已知几何与代数条件以及多步说明，证明两三角形全等并求边长。' },
        ],
      },
      {
        pageKind: null,
        roles: ['question', 'teacher_mark'],
        fragments: [
          { role: 'question', number: '16', subpart: '(1)', text: '16.(1) 续：写出结论。' },
          { role: 'question', number: '16', subpart: '(2)', text: '16.(2) 独立第二小问：求动点满足面积最小时的坐标。' },
          { role: 'teacher_mark', number: '16', subpart: '(2)', text: '×' },
        ],
      },
    ])).toBe('worksheet');
  });

  it('still allows bare subpart headers on an answer sheet when covered by the parent paper question stem', () => {
    expect(recognizePairing([
      {
        pageKind: null,
        roles: ['question'],
        fragments: [
          { role: 'question', number: '16', text: '16.（9分）合成完整大题题干，包含（1）求解析式；（2）求面积最大值。' },
        ],
      },
      {
        pageKind: null,
        roles: ['question', 'student_work', 'teacher_mark'],
        fragments: [
          { role: 'question', number: '16', text: '16.（9分）' },
          { role: 'question', number: '16', subpart: '(1)', text: '（1）' },
          { role: 'student_work', number: '16', subpart: '(1)', text: '合成作答一' },
          { role: 'question', number: '16', subpart: '(2)', text: '（2）' },
          { role: 'teacher_mark', number: '16', subpart: '(2)', text: '×' },
        ],
      },
    ])).toBe('paired');
  });
});

describe('#381 previewDiagrams canonical number', () => {
  const fragment = (over: Partial<Fragment>): Fragment => ({
    assetId: 'ast', fragmentId: 'mfr', revision: 1, sourceHash: 'hash', box: { x: 0, y: 0, width: 1, height: 1 },
    role: 'question', text: '合成题干', number: '22.', subpart: null, page: 1, order: 0,
    requiresDiagram: false, check: 'passed', uncertainties: [], ...over,
  });
  it('matches a diagram whose printed number differs only in trailing punctuation', () => {
    const question = fragment({ fragmentId: 'q', number: '22.' });
    const same = fragment({ fragmentId: 'd1', role: 'diagram', number: '22' });
    const otherNumber = fragment({ fragmentId: 'd2', role: 'diagram', number: '2' });
    const otherSubpart = fragment({ fragmentId: 'd3', role: 'diagram', number: '22', subpart: '(1)' });
    expect(previewDiagrams(question, [same, otherNumber, otherSubpart]).map(f => f.fragmentId)).toEqual(['d1']);
  });
});
