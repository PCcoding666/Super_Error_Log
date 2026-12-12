import { describe, expect, it } from 'vitest';
import {
  finishButtonLabel, finishIntake, finishPlanCount, intakeFinishPlan,
  type IntakeFinishBatch, type IntakeFinishPhoto, type IntakeSelectResult,
} from '../../client/src/lib/intakeFinish.js';

interface TestCandidate {
  id: string;
  submitted?: boolean;
  verdict?: 'wrong' | 'partial' | 'right' | 'confirm';
}

function testPhoto(id: string, candidates: TestCandidate[]): IntakeFinishPhoto {
  return { id, candidates };
}

function candidate(id: string, extra: Omit<TestCandidate, 'id'> = {}): TestCandidate {
  return { id, ...extra };
}

interface SelectCall {
  photoId: string;
  ids: string[];
}

interface FinishLog {
  events: string[];
  selections: SelectCall[];
  cleared: SelectCall[];
  notices: string[];
  home: (string | null)[];
  finishCount: number;
}

function createLog(): FinishLog {
  return { events: [], selections: [], cleared: [], notices: [], home: [], finishCount: 0 };
}

interface DepsOptions {
  selectLimit?: number;
  terminal?: readonly string[];
}

function depsFor(
  log: FinishLog,
  plan: readonly IntakeFinishBatch[],
  select: (photoId: string, ids: string[]) => Promise<IntakeSelectResult>,
  options: DepsOptions = {},
) {
  return {
    plan,
    selectLimit: options.selectLimit ?? 200,
    select,
    ...(options.terminal ? { isTerminal: (photoId: string) => options.terminal!.includes(photoId) } : {}),
    clearPicks: (photoId: string, ids: readonly string[]) => {
      log.cleared.push({ photoId, ids: [...ids] });
      log.events.push(`clear:${photoId}:${ids.join('+')}`);
    },
    notify: (message: string) => {
      log.notices.push(message);
      log.events.push(`notify:${message}`);
    },
    finishBatch: () => {
      log.finishCount += 1;
      log.events.push('finishBatch');
    },
    goHome: (notice: string | null) => {
      log.home.push(notice);
      log.events.push(`goHome:${notice ?? 'null'}`);
    },
  };
}

function resolvingSelect(
  log: FinishLog,
  results: Record<string, IntakeSelectResult | Error> = {},
) {
  return async (photoId: string, ids: string[]): Promise<IntakeSelectResult> => {
    log.events.push(`select:${photoId}`);
    log.selections.push({ photoId, ids: [...ids] });
    const result = results[photoId] ?? { skipped: 0 };
    if (result instanceof Error) throw result;
    return result;
  };
}

interface Pending<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function pending<T>(): Pending<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function settleMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

function gateFor(
  gates: Map<string, Pending<IntakeSelectResult>>,
  photoId: string,
): Pending<IntakeSelectResult> {
  const gate = gates.get(photoId);
  if (!gate) throw new Error(`select was never called for ${photoId}`);
  return gate;
}

describe('intake finish plan (requirement 1)', () => {
  it('keeps only missing-free, unsubmitted, addable ids of a photo the list offers', () => {
    const plan = intakeFinishPlan(
      {
        'photo-chem-lab1': [
          'q-kept-a', 'q-gone-b', 'q-saved-c', 'q-right-d', 'q-partial-e', 'q-confirm-f', 'q-unknown-g',
        ],
      },
      [testPhoto('photo-chem-lab1', [
        candidate('q-kept-a', { verdict: 'wrong' }),
        candidate('q-saved-c', { submitted: true, verdict: 'wrong' }),
        candidate('q-right-d', { verdict: 'right' }),
        candidate('q-partial-e', { verdict: 'partial' }),
        candidate('q-confirm-f', { verdict: 'confirm' }),
        candidate('q-unknown-g'),
      ])],
    );
    // #216: every verdict is addable, so the right pick stays in the plan too.
    expect(plan).toEqual([
      { photoId: 'photo-chem-lab1', ids: ['q-kept-a', 'q-right-d', 'q-partial-e', 'q-confirm-f', 'q-unknown-g'] },
    ]);
  });

  it('keeps every pick of a photo the list no longer shows', () => {
    const plan = intakeFinishPlan(
      {
        'photo-history-hidden': ['q-hidden-x', 'q-hidden-y'],
        'photo-history-shown': ['q-shown-z'],
      },
      [testPhoto('photo-history-shown', [candidate('q-shown-z', { verdict: 'wrong' })])],
    );
    expect(plan).toEqual([
      { photoId: 'photo-history-hidden', ids: ['q-hidden-x', 'q-hidden-y'] },
      { photoId: 'photo-history-shown', ids: ['q-shown-z'] },
    ]);
  });

  it('omits photos where nothing is left to submit', () => {
    const plan = intakeFinishPlan(
      {
        'photo-physics-empty': ['q-empty-a'],
        'photo-physics-mix': ['q-mix-b', 'q-mix-c'],
        'photo-physics-offlist': [],
      },
      [
        testPhoto('photo-physics-empty', [candidate('q-empty-a', { submitted: true })]),
        testPhoto('photo-physics-mix', [
          candidate('q-mix-b', { verdict: 'right' }),
          candidate('q-mix-c', { verdict: 'wrong' }),
        ]),
      ],
    );
    // #216: the right pick is addable now; only the fully-submitted photo drops out.
    expect(plan).toEqual([{ photoId: 'photo-physics-mix', ids: ['q-mix-b', 'q-mix-c'] }]);
  });
});

describe('finish plan count and button label (requirement 2)', () => {
  it('counts every planned id and labels 完成 only at zero', () => {
    const plan: IntakeFinishBatch[] = [
      { photoId: 'photo-bio-cell', ids: ['q-bio-1', 'q-bio-2', 'q-bio-3'] },
      { photoId: 'photo-bio-plant', ids: ['q-bio-4'] },
    ];
    expect(finishPlanCount(plan)).toBe(4);
    expect(finishButtonLabel(finishPlanCount(plan))).toBe('加入已选 4 道并完成');
    expect(finishButtonLabel(1)).toBe('加入已选 1 道并完成');
    expect(finishPlanCount([])).toBe(0);
    expect(finishButtonLabel(0)).toBe('完成');
  });
});

describe('finishIntake empty plan (requirement 3)', () => {
  it('finishes the batch and goes home once without selecting', async () => {
    const log = createLog();
    const outcome = await finishIntake(depsFor(log, [], async () => {
      throw new Error('select must not run for an empty plan');
    }));
    expect(outcome).toEqual({ finished: true });
    expect(log.selections).toEqual([]);
    expect(log.finishCount).toBe(1);
    expect(log.home).toEqual([null]);
    expect(log.events).toEqual(['finishBatch', 'goHome:null']);
  });
});

describe('finishIntake sequencing (requirement 4)', () => {
  it('selects one photo at a time in plan order and only finishes after the last resolves', async () => {
    const log = createLog();
    const gates = new Map<string, Pending<IntakeSelectResult>>();
    const plan: IntakeFinishBatch[] = [
      { photoId: 'photo-geo-triangle', ids: ['q-tri-1', 'q-tri-2'] },
      { photoId: 'photo-geo-circle', ids: ['q-cir-3'] },
      { photoId: 'photo-geo-square', ids: ['q-sqr-4'] },
    ];
    const select = (photoId: string, ids: string[]): Promise<IntakeSelectResult> => {
      log.events.push(`select:${photoId}`);
      log.selections.push({ photoId, ids: [...ids] });
      const gate = pending<IntakeSelectResult>();
      gates.set(photoId, gate);
      return gate.promise;
    };

    const outcome = finishIntake(depsFor(log, plan, select));
    await settleMicrotasks();
    expect(log.selections.map(call => call.photoId)).toEqual(['photo-geo-triangle']);
    expect(log.finishCount).toBe(0);
    expect(log.home).toEqual([]);

    gateFor(gates, 'photo-geo-triangle').resolve({ skipped: 0 });
    await settleMicrotasks();
    expect(log.selections.map(call => call.photoId)).toEqual(['photo-geo-triangle', 'photo-geo-circle']);
    expect(log.finishCount).toBe(0);
    expect(log.home).toEqual([]);

    gateFor(gates, 'photo-geo-circle').resolve({ skipped: 0 });
    await settleMicrotasks();
    expect(log.selections.map(call => call.photoId)).toEqual([
      'photo-geo-triangle', 'photo-geo-circle', 'photo-geo-square',
    ]);
    expect(log.finishCount).toBe(0);
    expect(log.home).toEqual([]);

    gateFor(gates, 'photo-geo-square').resolve({ skipped: 0 });
    expect(await outcome).toEqual({ finished: true });
    expect(log.selections).toEqual(plan.map(batch => ({ photoId: batch.photoId, ids: batch.ids })));
    expect(log.finishCount).toBe(1);
    expect(log.home).toEqual([null]);
    expect(log.events).toEqual([
      'select:photo-geo-triangle', 'clear:photo-geo-triangle:q-tri-1+q-tri-2',
      'select:photo-geo-circle', 'clear:photo-geo-circle:q-cir-3',
      'select:photo-geo-square', 'clear:photo-geo-square:q-sqr-4',
      'finishBatch', 'goHome:null',
    ]);
  });
});

describe('finishIntake failure (requirement 5)', () => {
  it('stops on the first rejected select and clears only earlier photos', async () => {
    const log = createLog();
    const plan: IntakeFinishBatch[] = [
      { photoId: 'photo-eng-essay', ids: ['q-essay-1', 'q-essay-2'] },
      { photoId: 'photo-eng-grammar', ids: ['q-grammar-3'] },
      { photoId: 'photo-eng-vocab', ids: ['q-vocab-4'] },
    ];
    const outcome = await finishIntake(depsFor(
      log,
      plan,
      resolvingSelect(log, { 'photo-eng-grammar': new Error('网络不稳，这道没加进去。') }),
    ));
    expect(outcome).toEqual({ finished: false });
    expect(log.selections.map(call => call.photoId)).toEqual(['photo-eng-essay', 'photo-eng-grammar']);
    expect(log.cleared).toEqual([
      { photoId: 'photo-eng-essay', ids: ['q-essay-1', 'q-essay-2'] },
    ]);
    expect(log.notices).toEqual(['网络不稳，这道没加进去。']);
    expect(log.finishCount).toBe(0);
    expect(log.home).toEqual([]);
    expect(log.events).toEqual([
      'select:photo-eng-essay', 'clear:photo-eng-essay:q-essay-1+q-essay-2',
      'select:photo-eng-grammar', 'notify:网络不稳，这道没加进去。',
    ]);
  });
});

describe('finishIntake over-limit (requirement 6)', () => {
  it('submits nothing and shows the limit prompt when any photo exceeds selectLimit', async () => {
    const log = createLog();
    const plan: IntakeFinishBatch[] = [
      { photoId: 'photo-math-frac', ids: ['q-frac-1'] },
      { photoId: 'photo-math-deci', ids: ['q-deci-2', 'q-deci-3', 'q-deci-4'] },
    ];
    const outcome = await finishIntake(depsFor(log, plan, resolvingSelect(log), { selectLimit: 2 }));
    expect(outcome).toEqual({ finished: false });
    expect(log.selections).toEqual([]);
    expect(log.cleared).toEqual([]);
    expect(log.notices).toEqual(['一次最多加入 2 道，多出来的请分批加入。']);
    expect(log.finishCount).toBe(0);
    expect(log.home).toEqual([]);
    expect(log.events).toEqual(['notify:一次最多加入 2 道，多出来的请分批加入。']);
  });
});

describe('finishIntake select results (requirement 7)', () => {
  it('treats a pending result as success and carries the non-terminal notice home', async () => {
    const log = createLog();
    const plan: IntakeFinishBatch[] = [{ photoId: 'photo-geog-plate', ids: ['q-plate-7', 'q-plate-8'] }];
    const outcome = await finishIntake(depsFor(
      log,
      plan,
      resolvingSelect(log, { 'photo-geog-plate': { pending: 2, skipped: 0 } }),
    ));
    expect(outcome).toEqual({ finished: true });
    expect(log.finishCount).toBe(1);
    expect(log.cleared).toEqual([{ photoId: 'photo-geog-plate', ids: ['q-plate-7', 'q-plate-8'] }]);
    expect(log.home).toEqual(['已保存 2 道选择，校验通过后会加入错题本。']);
  });

  it('uses the terminal recovery copy for a pending result on a finished photo', async () => {
    const log = createLog();
    const plan: IntakeFinishBatch[] = [{ photoId: 'photo-geog-climate', ids: ['q-climate-9'] }];
    const outcome = await finishIntake(depsFor(
      log,
      plan,
      resolvingSelect(log, { 'photo-geog-climate': { pending: 1, skipped: 0 } }),
      { terminal: ['photo-geog-climate'] },
    ));
    expect(outcome).toEqual({ finished: true });
    expect(log.finishCount).toBe(1);
    expect(log.home).toEqual(['已保存选择；未通过校验的题暂未收录，请重试或补拍清楚的照片。']);
  });

  it('treats a skipped result as success with its notice', async () => {
    const log = createLog();
    const plan: IntakeFinishBatch[] = [{ photoId: 'photo-geog-river', ids: ['q-river-10'] }];
    const outcome = await finishIntake(depsFor(
      log,
      plan,
      resolvingSelect(log, { 'photo-geog-river': { skipped: 2 } }),
    ));
    expect(outcome).toEqual({ finished: true });
    expect(log.finishCount).toBe(1);
    expect(log.home).toEqual(['2 道未加入，请查看更新后的题目再试。']);
  });

  it('goes home without a notice when the result has neither pending nor skipped', async () => {
    const log = createLog();
    const plan: IntakeFinishBatch[] = [{ photoId: 'photo-geog-soil', ids: ['q-soil-11'] }];
    const outcome = await finishIntake(depsFor(
      log,
      plan,
      resolvingSelect(log, { 'photo-geog-soil': { pending: 0, skipped: 0 } }),
    ));
    expect(outcome).toEqual({ finished: true });
    expect(log.finishCount).toBe(1);
    expect(log.home).toEqual([null]);
  });
});