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
