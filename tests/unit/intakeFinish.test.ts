import { describe, expect, it } from 'vitest';
import {
  finishButtonLabel, finishIntake, finishPlanCount, intakeFinishPlan, selectNotice,
  type IntakeSelectResult,
} from '../../client/src/lib/intakeFinish.js';
import { intakePickKey, selectionTotals } from '../../src/web/intakeSelection.js';

function picks(source: Record<string, string[]>): Record<string, Set<string>> {
  return Object.fromEntries(Object.entries(source).map(([photoId, ids]) => [photoId, new Set(ids)]));
}

function photo(id: string, candidates: { id: string; submitted?: boolean; verdict?: string }[]) {
  return { id, candidates };
}

describe('intake finish plan and button label', () => {
  it('plan-groups-unsubmitted-picks-per-photo-with-exact-ids', () => {
    const plan = intakeFinishPlan(picks({ p1: ['a', 'b'], p2: ['c'] }), [
      photo('p1', [{ id: 'a' }, { id: 'b' }]),
      photo('p2', [{ id: 'c' }]),
    ]);
    expect(plan).toEqual([{ photoId: 'p1', ids: ['a', 'b'] }, { photoId: 'p2', ids: ['c'] }]);
    expect(finishPlanCount(plan)).toBe(3);
    expect(finishButtonLabel(finishPlanCount(plan))).toBe('加入已选 3 道并完成');
  });

  it('label-is-完成-only-when-nothing-is-left-to-submit', () => {
    expect(finishButtonLabel(0)).toBe('完成');
    expect(finishButtonLabel(1)).toBe('加入已选 1 道并完成');
    expect(intakeFinishPlan(picks({}), [])).toEqual([]);
    expect(finishPlanCount(intakeFinishPlan(picks({ p1: [] }), [photo('p1', [])]))).toBe(0);
  });

  // #216: a right pick is addable now (every verdict is offered), so only submitted and vanished ids drop out.
  it('plan-excludes-already-submitted-and-vanished-candidates-but-keeps-a-right-pick', () => {
    const plan = intakeFinishPlan(picks({ p1: ['saved', 'right', 'keep', 'gone'] }), [
      photo('p1', [{ id: 'saved', submitted: true }, { id: 'right', verdict: 'right' }, { id: 'keep', verdict: 'wrong' }]),
    ]);
    expect(plan).toEqual([{ photoId: 'p1', ids: ['right', 'keep'] }]);
    expect(finishButtonLabel(finishPlanCount(plan))).toBe('加入已选 2 道并完成');
    // A photo whose every pick is already submitted drops out of the plan entirely.
    expect(intakeFinishPlan(picks({ p1: ['saved'] }), [photo('p1', [{ id: 'saved', submitted: true }])])).toEqual([]);
  });

  it('plan-and-count-include-picks-hidden-by-the-day-filter', () => {
    const plan = intakeFinishPlan(picks({ shown: ['a'], hidden: ['x', 'y'] }), [photo('shown', [{ id: 'a' }])]);
    expect(plan).toEqual([{ photoId: 'shown', ids: ['a'] }, { photoId: 'hidden', ids: ['x', 'y'] }]);
    expect(finishPlanCount(plan)).toBe(3);
    expect(finishButtonLabel(finishPlanCount(plan))).toBe('加入已选 3 道并完成');
    // The status line uses the same plan: hidden picks count towards N and are announced as retained.
    const totals = selectionTotals(Object.fromEntries(plan.map(batch => [batch.photoId, batch.ids])), new Set([intakePickKey('shown', 'a')]));
    expect(totals).toEqual({ total: 3, visible: 1, hidden: 2 });
  });
});

describe('selectNotice', () => {
  it('pending-and-skipped-copy-match-the-in-card-button', () => {
    expect(selectNotice({ pending: 2, skipped: 0 }, false)).toBe('已保存 2 道选择，校验通过后会加入错题本。');
    expect(selectNotice({ pending: 2, skipped: 0 }, true)).toBe('已保存选择；未通过校验的题暂未收录，请重试或补拍清楚的照片。');
    expect(selectNotice({ skipped: 1 }, false)).toBe('1 道未加入，请查看更新后的题目再试。');
    expect(selectNotice({ skipped: 0 }, false)).toBeNull();
  });
});

describe('finishIntake', () => {
  function harness(options: {
    plan: { photoId: string; ids: string[] }[];
    selectLimit?: number;
    results?: Record<string, IntakeSelectResult | Error>;
    terminal?: string[];
  }) {
    const events: string[] = [];
    const calls: { photoId: string; ids: string[] }[] = [];
    const notices: string[] = [];
    const outcome = finishIntake({
      plan: options.plan,
      selectLimit: options.selectLimit ?? 120,
      select: async (photoId, ids) => {
        events.push(`select:${photoId}`);
        calls.push({ photoId, ids });
        const result = options.results?.[photoId] ?? { skipped: 0 };
        if (result instanceof Error) throw result;
        return result;
      },
      isTerminal: photoId => (options.terminal ?? []).includes(photoId),
      clearPicks: (photoId, ids) => { events.push(`clear:${photoId}:${ids.join(',')}`); },
      notify: message => { events.push(`notify:${message}`); notices.push(message); },
      finishBatch: () => { events.push('finish'); },
      goHome: notice => { events.push(`home:${notice ?? ''}`); },
    });
    return { events, calls, notices, outcome };
  }

  it('all-succeed-finishes-and-navigates-once-after-every-select', async () => {
    const { events, calls, outcome } = harness({ plan: [{ photoId: 'p1', ids: ['a', 'b'] }, { photoId: 'p2', ids: ['c'] }] });
    expect(await outcome).toEqual({ finished: true });
    expect(calls).toEqual([{ photoId: 'p1', ids: ['a', 'b'] }, { photoId: 'p2', ids: ['c'] }]);
    expect(events).toEqual([
      'select:p1', 'clear:p1:a,b',
      'select:p2', 'clear:p2:c',
      'finish', 'home:',
    ]);
    expect(events.filter(event => event === 'finish')).toHaveLength(1);
    expect(events.filter(event => event.startsWith('home:'))).toHaveLength(1);
  });

  it('one-photo-fails-stays-keeps-its-picks-and-clears-only-succeeded-ones', async () => {
    const { events, calls, outcome } = harness({
      plan: [{ photoId: 'p1', ids: ['a'] }, { photoId: 'p2', ids: ['b'] }, { photoId: 'p3', ids: ['c'] }],
      results: { p2: new Error('这张照片暂时加不进去，请稍后再试。') },
    });
    expect(await outcome).toEqual({ finished: false });
    expect(events).toEqual([
      'select:p1', 'clear:p1:a',
      'select:p2', 'notify:这张照片暂时加不进去，请稍后再试。',
    ]);
    // The failed photo keeps its picks (no clear), later photos are not submitted, no finish, no home.
    expect(events.some(event => event.startsWith('clear:p2'))).toBe(false);
    expect(calls.map(call => call.photoId)).toEqual(['p1', 'p2']);
    expect(events).not.toContain('finish');
    expect(events.some(event => event.startsWith('home:'))).toBe(false);
  });

  it('pending-result-takes-the-success-path-with-the-notice', async () => {
    const { events, outcome } = harness({
      plan: [{ photoId: 'p1', ids: ['a', 'b'] }],
      results: { p1: { pending: 2, skipped: 0 } },
    });
    expect(await outcome).toEqual({ finished: true });
    expect(events).toEqual(['select:p1', 'clear:p1:a,b', 'finish', 'home:已保存 2 道选择，校验通过后会加入错题本。']);
  });

  it('pending-on-a-terminal-photo-carries-the-recovery-notice-home', async () => {
    const { events, outcome } = harness({
      plan: [{ photoId: 'p1', ids: ['a'] }],
      results: { p1: { pending: 1, skipped: 0 } },
      terminal: ['p1'],
    });
    expect(await outcome).toEqual({ finished: true });
    expect(events.at(-1)).toBe('home:已保存选择；未通过校验的题暂未收录，请重试或补拍清楚的照片。');
    expect(events).toContain('finish');
  });

  it('skipped-result-is-success-with-its-notice', async () => {
    const { events, outcome } = harness({
      plan: [{ photoId: 'p1', ids: ['a'] }],
      results: { p1: { skipped: 1 } },
    });
    expect(await outcome).toEqual({ finished: true });
    expect(events).toEqual(['select:p1', 'clear:p1:a', 'finish', 'home:1 道未加入，请查看更新后的题目再试。']);
  });

  it('over-limit-photo-keeps-the-existing-prompt-and-submits-nothing', async () => {
    const { events, calls, notices, outcome } = harness({
      plan: [{ photoId: 'p1', ids: ['a'] }, { photoId: 'p2', ids: ['b', 'c', 'd'] }],
      selectLimit: 2,
    });
    expect(await outcome).toEqual({ finished: false });
    expect(calls).toEqual([]);
    expect(notices).toEqual(['一次最多加入 2 道，多出来的请分批加入。']);
    expect(events).toEqual(['notify:一次最多加入 2 道，多出来的请分批加入。']);
  });

  it('empty-plan-finishes-and-goes-home-without-a-select', async () => {
    const { events, calls, outcome } = harness({ plan: [] });
    expect(await outcome).toEqual({ finished: true });
    expect(calls).toEqual([]);
    expect(events).toEqual(['finish', 'home:']);
  });

  it('non-error-rejection-still-shows-a-reason-and-stays', async () => {
    const events: string[] = [];
    const outcome = await finishIntake({
      plan: [{ photoId: 'p1', ids: ['a'] }],
      selectLimit: 120,
      select: async () => { throw 'boom'; },
      clearPicks: () => { events.push('clear'); },
      notify: message => { events.push(`notify:${message}`); },
      finishBatch: () => { events.push('finish'); },
      goHome: () => { events.push('home'); },
    });
    expect(outcome).toEqual({ finished: false });
    expect(events).toEqual(['notify:没加进去']);
  });
});
