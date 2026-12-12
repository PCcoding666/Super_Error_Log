import { describe, expect, it } from 'vitest';
import { listedCandidate, rowVisual } from '../../client/src/lib/intakeRow.js';

/** #292: the stem-first row only falls back to a crop when the text cannot carry the question. */
describe('rowVisual', () => {
  it('keeps a plain text row compact, even while the verdict is undecided', () => {
    expect(rowVisual({ excerpt: '已知等腰三角形的顶角为 40°，求它的底角。', crop: '/crop/list.jpg' })).toEqual({ crop: false, missing: false });
    expect(rowVisual({ excerpt: '计算 23+45。', status: 'verified', crop: '/crop/list.jpg' })).toEqual({ crop: false, missing: false });
    expect(rowVisual({ excerpt: '计算 23+45。', status: 'preliminary', crop: '/crop/list.jpg' })).toEqual({ crop: false, missing: false });
  });

  it('shows a crop when the text is missing or only whitespace', () => {
    expect(rowVisual({ excerpt: '', crop: '/crop/empty.jpg' })).toEqual({ crop: true, missing: false });
    expect(rowVisual({ excerpt: '   ', crop: '/crop/space.jpg' })).toEqual({ crop: true, missing: false });
  });

  it('shows a crop when the stem explicitly references a figure', () => {
    for (const excerpt of ['如图，在△ABC中，AB=AC。', '见图，求阴影面积。', '图中∠A=40°。', '求下面图形的周长。', '结合下图回答。', '如上图所示。']) {
      expect(rowVisual({ excerpt, crop: '/crop/figure.jpg' })).toEqual({ crop: true, missing: false });
    }
  });

  it('uses a linked diagram even without textual hints and keeps the stem crop when the figure is inline', () => {
    expect(rowVisual({ excerpt: '求∠B。', crop: null, figureCrop: '/crop/diagram.jpg' })).toEqual({ crop: true, missing: false });
    expect(rowVisual({ excerpt: '求∠A。', crop: '/crop/inline.jpg', requiresDiagram: true })).toEqual({ crop: true, missing: false });
    expect(rowVisual({ excerpt: '求∠C。', crop: null, requiresDiagram: true })).toEqual({ crop: false, missing: true });
  });

  it('shows a crop for a row flagged for review even when it has text', () => {
    expect(rowVisual({ excerpt: '看不清的式子', status: 'needs_review', crop: '/crop/review.jpg' })).toEqual({ crop: true, missing: false });
  });

  it('never fabricates an image: a needed visual without a crop points to the detail', () => {
    expect(rowVisual({ excerpt: '', crop: null })).toEqual({ crop: false, missing: true });
    expect(rowVisual({ excerpt: '如图，求∠B。', crop: null })).toEqual({ crop: false, missing: true });
    expect(rowVisual({ excerpt: '看不清的式子', status: 'needs_review', crop: null })).toEqual({ crop: false, missing: true });
    expect(rowVisual({ excerpt: '计算 9+9。', crop: null })).toEqual({ crop: false, missing: false });
  });
});

it('keeps the exact source and revision when finding a submitted group row outside this date page', () => {
  const row = { photoId: 'paper', id: 'q1:3', label: '(1)', excerpt: '已提交', crop: null, submitted: true };
  const candidates = [
    { ...row, photoId: 'answer-sheet', submitted: false },
    { ...row, id: 'q1:2', submitted: false },
    row,
  ];
  const data = { mode: 'materials' as const, draftNamespace: null, busy: false, photos: [],
    groups: [{ id: 'group', title: '第 16 题', status: '', thumbs: [], photoIds: ['answer-sheet', 'paper'], questions: [], candidates }] };
  expect(listedCandidate(data, 'paper', 'q1:3')).toBe(row);
  expect(listedCandidate(data, 'paper', 'q1:3')?.submitted).toBe(true);
  expect(listedCandidate(data, 'other-paper', 'q1:3')).toBeUndefined();
  expect(listedCandidate(data, 'paper', 'q1:1')).toBeUndefined();
});
