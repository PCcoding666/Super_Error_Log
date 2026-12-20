import { describe, expect, it } from 'vitest';
import type { Fragment } from '../../src/materials/contracts.js';
import { answerSubpartLabels, materialReplayValidator } from '../../src/materials/provider.js';

/**
 * Independent behavior tests for #365: material answer output must cover clearly labelled
 * subquestions of one question, while math/non-question text must not invent requirements.
 * Reached through the real replay parser (materialReplayValidator) for the answer stage.
 * All fixtures are synthetic.
 */
const questionId = 'q-synthetic-365';
const basisKey = 'basis-synthetic-365';
const source = { assetId: 'asset-synthetic-365', revision: 1, sourceHash: 'synthetic-hash-365' };
let nextId = 0;

function fragment(role: Fragment['role'], text: string, subpart: string | null = null): Fragment {
  nextId += 1;
  return {
    ...source,
    box: { x: 0, y: 0, width: 1, height: 0.2 },
    fragmentId: `mfr_synthetic_${nextId}`,
    role,
    text,
    number: role === 'question' ? '12' : null,
    subpart,
    page: 1,
    order: nextId,
    requiresDiagram: false,
    check: 'passed',
    uncertainties: [],
  };
}

function parseAnswer(fragments: Fragment[], text: string): unknown {
  // Reproduce the ordered labels sent in the new request. Legacy requests omit the field.
  const subparts = answerSubpartLabels(fragments);
  const validate = materialReplayValidator({ operation: 'answer', questionId, basisKey, fragments, subparts });
  expect(validate).toBeTypeOf('function');
  return validate!({ questionId, basisKey, text, fragmentIds: fragments.map(f => f.fragmentId) });
}

const fullWidthStem = fragment('question', [
  '仓库原有 12 箱货物，第一天运走 4 箱，第二天运走 5 箱。',
  '（1）求第一天运走的箱数。',
  '（2）求第二天运走的箱数。',
  '（3）求两天共运走的箱数。',
].join('\n'));
const halfWidthStem = fragment('question', [
  '仓库原有 12 箱货物，第一天运走 4 箱，第二天运走 5 箱。',
  '(1) 求第一天运走的箱数。',
  '(2) 求第二天运走的箱数。',
  '(3) 求两天共运走的箱数。',
].join('\n'));
const completeHalf = '(1) 4 箱\n(2) 5 箱\n(3) 9 箱';
const completeFull = '（1）4 箱\n（2）5 箱\n（3）9 箱';

describe('material answer subquestion coverage (#365)', () => {
  it('accepts complete answers labelled in order, mixing half-width and full-width labels', () => {
    expect(parseAnswer([fullWidthStem], completeHalf)).toMatchObject({ text: completeHalf });
    expect(parseAnswer([halfWidthStem], completeFull)).toMatchObject({ text: completeFull });
    expect(parseAnswer([fullWidthStem], completeFull)).toMatchObject({ text: completeFull });
    expect(parseAnswer([halfWidthStem], completeHalf)).toMatchObject({ text: completeHalf });
  });

  it('accepts an explicit uncertain part when every subquestion label is present in order', () => {
    const text = [
      '（1）4 箱',
      '（2）无法确定：题干未说明第二天运走的箱数。',
      '（3）无法确定：缺少第二天的数据。',
    ].join('\n');
    expect(parseAnswer([fullWidthStem], text)).toMatchObject({ text });
  });

  it('rejects answers that omit a required subquestion label (including a middle one)', () => {
    expect(() => parseAnswer([fullWidthStem], '（1）4 箱\n（3）9 箱')).toThrow();
    expect(() => parseAnswer([fullWidthStem], '(1) 4 箱\n(2) 5 箱')).toThrow();
    expect(() => parseAnswer([halfWidthStem], '（2）5 箱\n（3）9 箱')).toThrow();
  });

  it('rejects answers whose required subquestion labels are out of order', () => {
    expect(() => parseAnswer([fullWidthStem], '（1）4 箱\n（3）9 箱\n（2）5 箱')).toThrow();
    expect(() => parseAnswer([halfWidthStem], '(2) 5 箱\n(1) 4 箱\n(3) 9 箱')).toThrow();
  });

  it('applies coverage to a single question split across question fragments with subpart labels', () => {
    const split = [
      fragment('question', '求第一天运走的箱数。', '(1)'),
      fragment('question', '求第二天运走的箱数。', '(2)'),
      fragment('question', '求两天共运走的箱数。', '(3)'),
    ];
    expect(parseAnswer(split, completeHalf)).toMatchObject({ text: completeHalf });
    expect(() => parseAnswer(split, '(1) 4 箱\n(3) 9 箱')).toThrow();
    expect(() => parseAnswer(split, '(1) 4 箱\n(3) 9 箱\n(2) 5 箱')).toThrow();
  });

  it('does not create requirements from math expressions such as |x| or (1,2)', () => {
    const math = fragment('question', '在平面直角坐标系中，点 (1,2) 满足 |x| + |y| = 3，求 |x| 的最大值。');
    expect(parseAnswer([math], '最大值为 2。')).toMatchObject({ text: '最大值为 2。' });
  });

  it('does not create requirements from labelled text in non-question fragments', () => {
    const unrelated = [
      fragment('question', '求 |x| 在点 (1,2) 处对应的最大值。'),
      fragment('diagram', '（1）图一\n（2）图二\n（3）图三'),
      fragment('reference_answer', '(1) 4 箱\n(2) 5 箱\n(3) 9 箱'),
    ];
    expect(parseAnswer(unrelated, '最大值为 2。')).toMatchObject({ text: '最大值为 2。' });
  });

  it('still accepts an ordinary single question that has no labelled subquestions', () => {
    const plain = fragment('question', '计算 1 + 1 的值。');
    expect(parseAnswer([plain], '2')).toMatchObject({ text: '2' });
  });
});
