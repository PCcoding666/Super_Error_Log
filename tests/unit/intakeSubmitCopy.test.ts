/**
 * Issue #293: the intake page must say, before the press, which questions a submit will take and
 * whether it leaves the page. The in-card button is scoped copy (仅加入本页 / 仅加入本组) counted
 * from that card's own request; the bottom button is the only solid CTA, visible 「加入已选 N 道并完成」
 * with the longer accessible name 「加入全部已选 N 道并完成」, and 完成 when nothing is left.
 * Distinct per-item values throughout so a wrong count cannot pass by coincidence.
 */
import { describe, expect, it } from 'vitest';
import {
  finishButtonAriaLabel, finishButtonLabel, finishPlanCount, intakeFinishPlan, localSubmitLabel,
} from '../../client/src/lib/intakeFinish.js';

describe('bottom finish copy (#293)', () => {
  it('visible label is exactly 加入已选 N 道并完成, counted from the real plan', () => {
    const plan = intakeFinishPlan(
      { 'photo-scope-a': ['q-a1', 'q-a2', 'q-a3'], 'photo-scope-b': ['q-b7'] },
      [
        { id: 'photo-scope-a', candidates: [{ id: 'q-a1' }, { id: 'q-a2' }, { id: 'q-a3' }, { id: 'q-a4' }] },
        { id: 'photo-scope-b', candidates: [{ id: 'q-b7' }, { id: 'q-b8', submitted: true }] },
      ],
    );
    // q-a4 was never picked and q-b8 is already submitted: neither may inflate the count.
    expect(finishPlanCount(plan)).toBe(4);
    expect(finishButtonLabel(4)).toBe('加入已选 4 道并完成');
    expect(finishButtonLabel(1)).toBe('加入已选 1 道并完成');
    expect(finishButtonLabel(12)).toBe('加入已选 12 道并完成');
  });

  it('accessible name spells out 全部已选 so 全部 never reads as unticked rows', () => {
    expect(finishButtonAriaLabel(2)).toBe('加入全部已选 2 道并完成');
    expect(finishButtonAriaLabel(12)).toBe('加入全部已选 12 道并完成');
    expect(finishButtonAriaLabel(0)).toBe('完成');
  });

  it('nothing left to submit keeps the bare 完成 in both labels', () => {
    expect(finishButtonLabel(0)).toBe('完成');
    expect(finishButtonAriaLabel(0)).toBe('完成');
    const plan = intakeFinishPlan({ 'photo-done': ['q-saved'] }, [
      { id: 'photo-done', candidates: [{ id: 'q-saved', submitted: true }] },
    ]);
    expect(finishButtonLabel(finishPlanCount(plan))).toBe('完成');
  });
});

describe('in-card scoped submit copy (#293)', () => {
  it('a page card counts only its own photo picks: 仅加入本页 N 道', () => {
    expect(localSubmitLabel('page', 1)).toBe('仅加入本页 1 道');
    expect(localSubmitLabel('page', 3)).toBe('仅加入本页 3 道');
    expect(localSubmitLabel('page', 12)).toBe('仅加入本页 12 道');
  });

  it('a question card counts the whole group across photos: 仅加入本组 N 道', () => {
    expect(localSubmitLabel('group', 2)).toBe('仅加入本组 2 道');
    expect(localSubmitLabel('group', 5)).toBe('仅加入本组 5 道');
  });

  it('the count equals the ids this card would actually submit', () => {
    // One photo of a group: its own request carries exactly the picked, unsubmitted, addable ids.
    const plan = intakeFinishPlan(
      { 'photo-card-p1': ['q-keep-1', 'q-keep-2', 'q-saved-3', 'q-gone-4'] },
      [{ id: 'photo-card-p1', candidates: [
        { id: 'q-keep-1', verdict: 'wrong' },
        { id: 'q-keep-2', verdict: 'right' },
        { id: 'q-saved-3', submitted: true },
      ] }],
    );
    expect(plan).toEqual([{ photoId: 'photo-card-p1', ids: ['q-keep-1', 'q-keep-2'] }]);
    expect(localSubmitLabel('page', plan[0]!.ids.length)).toBe('仅加入本页 2 道');
    // The bottom button counts the same plan, not the card scope.
    expect(finishButtonLabel(finishPlanCount(plan))).toBe('加入已选 2 道并完成');
  });

  it('a disabled card with no pick keeps the bare scope word, never a 0 count', () => {
    expect(localSubmitLabel('page', 0)).toBe('仅加入本页');
    expect(localSubmitLabel('group', 0)).toBe('仅加入本组');
  });
});
