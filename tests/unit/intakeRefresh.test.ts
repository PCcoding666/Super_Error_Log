/**
 * #393 — 录入页定时刷新调度（intakeRefresh）。
 * 这里用一个忠实复刻 useLoad「generation 丢弃过期结果」+ 页面加载包装（loadStarted/loadEnded）的
 * 合成 harness 来驱动控制器，验证：慢读不叠加、随后一份不同的值能落地；串行上传占线时让路、
 * 回执后补一份新读且不重复；backoff 间隙不饿死早已传完的照片；换筛选旧结果不覆盖新筛选；
 * 后台不刷新、回前台补一份；卸载后绝不再读。全部用合成数据与假时钟，无网络、无真实模型。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIntakeRefresh, type IntakeRefresh } from '../../client/src/lib/intakeRefresh.js';

interface Pending { resolve: (value: string) => void; label: string }

function harness(opts: { intervalMs?: number } = {}) {
  let hidden = false;
  let label = 'A';
  let generation = 0;
  let data: string | null = null;
  const applied: string[] = [];
  const pending: Pending[] = [];
  let refresh!: IntakeRefresh;

  // 页面加载包装：先报 loadStarted，结束后报 loadEnded（与 IntakePage 的 useLoad 回调一致）。
  const load = (): Promise<string> => {
    refresh.loadStarted();
    const promise = new Promise<string>(resolve => { pending.push({ resolve, label }); });
    return promise.finally(() => { refresh.loadEnded(); });
  };
  // useLoad.reload：generation 递增，只有最新一份才落地。
  const reload = async (): Promise<void> => {
    const ticket = ++generation;
    const next = await load();
    if (ticket === generation) { data = next; applied.push(next); }
  };
  refresh = createIntakeRefresh({ reload: () => reload(), intervalMs: opts.intervalMs ?? 3000, hidden: () => hidden });

  const flush = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0); await Promise.resolve(); await Promise.resolve(); };
  const settle = async (value: string): Promise<void> => { pending.shift()!.resolve(value); await flush(); };
  const settleIndex = async (index: number, value: string): Promise<void> => { const [item] = pending.splice(index, 1); item!.resolve(value); await flush(); };
  return {
    refresh, pending, reload, flush, settle, settleIndex,
    setLabel: (next: string) => { label = next; },
    setHidden: (next: boolean) => { hidden = next; },
    get data() { return data; },
    get applied() { return applied; },
  };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('intake refresh scheduling', () => {
  it('a slow read never overlaps the next tick, and a later distinct value still lands', async () => {
    const h = harness();
    h.refresh.update({ busy: true, sending: false });
    void h.reload(); // 首屏读
    expect(h.pending).toHaveLength(1);
    // 慢读约 8 秒：3/6/9 秒的 tick 都因在途而让路，绝不叠出第二份。
    await vi.advanceTimersByTimeAsync(9000);
    expect(h.pending).toHaveLength(1);
    await h.settle('first');
    expect(h.data).toBe('first');
    // 完成后下一个 tick 再读，一份不同的值照常落地（busy 能被清掉）。
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.pending).toHaveLength(1);
    await h.settle('second');
    expect(h.data).toBe('second');
    expect(h.applied).toEqual(['first', 'second']);
  });

  it('serial uploading (even one page) defers timed reads; the settle flushes exactly one fresh read', async () => {
    const h = harness();
    h.refresh.update({ busy: true, sending: true });
    await vi.advanceTimersByTimeAsync(9000);
    expect(h.pending).toHaveLength(0); // 上传占线，定时刷新让路
    h.refresh.uploadSettled();
    h.refresh.uploadSettled(); // 多张回执只记一份待新读
    expect(h.pending).toHaveLength(0);
    h.refresh.update({ busy: true, sending: false }); // 串行阶段结束
    expect(h.pending).toHaveLength(1); // 立即补一份，而不是两份
    await h.settle('listed');
    await vi.advanceTimersByTimeAsync(3000); // 之后恢复 3 秒节奏
    expect(h.pending).toHaveLength(1);
    await h.settle('listed-again');
  });

  it('a settle while idle reads immediately', async () => {
    const h = harness();
    h.refresh.update({ busy: true, sending: false });
    h.refresh.uploadSettled();
    expect(h.pending).toHaveLength(1);
    await h.settle('fresh');
    expect(h.data).toBe('fresh');
  });

  it('a settle during an in-flight read coalesces to one follow-up and never overlaps', async () => {
    const h = harness();
    h.refresh.update({ busy: true, sending: false });
    void h.reload();
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.pending).toHaveLength(1);
    h.refresh.uploadSettled();
    h.refresh.uploadSettled();
    expect(h.pending).toHaveLength(1); // 在途时不叠加
    await h.settle('stale-list');
    await vi.advanceTimersByTimeAsync(3000); // 下一个 tick 补一份
    expect(h.pending).toHaveLength(1);
    await h.settle('fresh-list');
    expect(h.applied).toEqual(['stale-list', 'fresh-list']);
  });

  it('backoff gaps keep refreshing long-settled photos across retries (no starvation)', async () => {
    const h = harness();
    h.refresh.update({ busy: true, sending: true }); // uploading
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.pending).toHaveLength(0);
    h.refresh.update({ busy: true, sending: false }); // backoff：不占线
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.pending).toHaveLength(1);
    await h.settle('settled-visible');
    h.refresh.update({ busy: true, sending: true }); // 重试又在传
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.pending).toHaveLength(0);
    h.refresh.update({ busy: true, sending: false }); // 又退避
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.pending).toHaveLength(1);
    await h.settle('settled-visible-again');
  });

  it('busy=false stops polling, and repeated busy transitions do not stack timers', async () => {
    const h = harness();
    h.refresh.update({ busy: true, sending: false });
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.pending).toHaveLength(1);
    await h.settle('done');
    h.refresh.update({ busy: false, sending: false });
    await vi.advanceTimersByTimeAsync(9000);
    expect(h.pending).toHaveLength(0);
    h.refresh.update({ busy: true, sending: false });
    h.refresh.update({ busy: true, sending: false }); // 抖动不叠表
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.pending).toHaveLength(1);
    await h.settle('done-again');
  });

  it('a filter switch discards the earlier pending result and later ticks use the new filter', async () => {
    const h = harness();
    h.refresh.update({ busy: true, sending: false });
    h.setLabel('A');
    void h.reload(); // 旧筛选的慢读
    h.setLabel('B');
    void h.reload(); // 换筛选：useLoad 重新发起
    expect(h.pending).toHaveLength(2);
    await h.settleIndex(1, 'B-result'); // 新筛选先回
    expect(h.data).toBe('B-result');
    await h.settleIndex(0, 'A-result'); // 旧筛选迟到，绝不能覆盖
    expect(h.data).toBe('B-result');
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.pending).toHaveLength(1);
    expect(h.pending[0]!.label).toBe('B'); // 定时刷新用的是当前筛选
    await h.settle('B-later');
    expect(h.data).toBe('B-later');
  });

  it('dispose stops every future timed read and drops a pending settle', async () => {
    const h = harness();
    h.refresh.update({ busy: true, sending: true });
    h.refresh.uploadSettled(); // 待新读被上传占线挡住
    h.refresh.dispose();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.pending).toHaveLength(0);
  });

  it('a load completing after dispose does not trigger a follow-up read', async () => {
    const h = harness();
    h.refresh.update({ busy: true, sending: false });
    void h.reload();
    h.refresh.uploadSettled(); // 待新读被在途读挡住
    h.refresh.dispose();
    await h.settle('late'); // 卸载后这份读才回来
    await vi.advanceTimersByTimeAsync(9000);
    expect(h.pending).toHaveLength(0);
  });

  it('hidden pages skip timed reads; returning to the foreground reads once when idle', async () => {
    const h = harness();
    h.setHidden(true);
    h.refresh.update({ busy: true, sending: false });
    await vi.advanceTimersByTimeAsync(9000);
    expect(h.pending).toHaveLength(0);
    h.setHidden(false);
    h.refresh.foreground();
    expect(h.pending).toHaveLength(1);
    await h.settle('back');
    // 在途时回前台不叠加。
    void h.reload();
    h.refresh.foreground();
    expect(h.pending).toHaveLength(1);
    await h.settle('back-again');
  });

  it('an explicit in-flight reload blocks timed ticks until it completes', async () => {
    const h = harness();
    h.refresh.update({ busy: true, sending: false });
    void h.reload(); // 学生动作触发的显式 reload
    await vi.advanceTimersByTimeAsync(6000);
    expect(h.pending).toHaveLength(1);
    await h.settle('explicit');
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.pending).toHaveLength(1);
    await h.settle('timed');
  });
});