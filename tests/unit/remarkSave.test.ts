import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemarkSaver, type RemarkStatus } from '../../client/src/lib/remarkSave.js';

/** 可控的保存接口：每次调用记下题目与原文，并暴露 resolve / reject 来模拟慢响应、断网与乱序。 */
interface Call { id: string; text: string; resolve: (text?: string) => void; reject: (error?: Error) => void }
function harness(debounceMs = 1000) {
  const calls: Call[] = [];
  const statuses: RemarkStatus[] = [];
  const saver = new RemarkSaver({
    debounceMs,
    save: (id, text) => new Promise<{ remark: { text: string } }>((resolve, reject) => {
      calls.push({
        id, text,
        resolve: (result = text) => resolve({ remark: { text: result } }),
        reject: (error = new Error('offline')) => reject(error),
      });
    }),
    onStatus: status => { statuses.push(status); },
  });
  return { saver, calls, statuses };
}
const last = (statuses: RemarkStatus[]): RemarkStatus => statuses[statuses.length - 1]!;
/** 只 flush 微任务（让串行链推进），不动停笔定时器。 */
const tick = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0); };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('RemarkSaver 串行保存与原地重试 (#302)', () => {
  it('停笔 1 秒才存；同题 refetch 不覆盖正在编辑的草稿', async () => {
    const { saver, calls, statuses } = harness();
    expect(saver.bind('item-a', '')).toBe(true);
    saver.edit('甲1');
    expect(last(statuses)).toBe('dirty');
    expect(saver.latestText).toBe('甲1');
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ id: 'item-a', text: '甲1' });
    expect(last(statuses)).toBe('saving');
    calls[0]!.resolve();
    await tick();
    expect(last(statuses)).toBe('saved');
    // 同题重新拉取 / 重渲染：不重置草稿。
    saver.edit('甲2');
    expect(saver.bind('item-a', '服务器旧值')).toBe(false);
    expect(saver.latestText).toBe('甲2');
  });

  it('失败后文字仍在，重试不用先改内容，成功后才标已保存', async () => {
    const { saver, calls, statuses } = harness();
    saver.bind('item-a', '');
    saver.edit('甲3');
    await vi.advanceTimersByTimeAsync(1000);
    calls[0]!.reject();
    await tick();
    expect(last(statuses)).toBe('failed');
    expect(saver.latestText).toBe('甲3');
    saver.flush(); // 原地重试，没有再编辑
    await tick();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ id: 'item-a', text: '甲3' });
    expect(last(statuses)).toBe('saving');
    calls[1]!.resolve();
    await tick();
    expect(last(statuses)).toBe('saved');
  });

  it('A 在途时输入 B：A 成功不能把 B 标为已保存', async () => {
    const { saver, calls, statuses } = harness();
    saver.bind('item-a', '');
    saver.edit('A');
    saver.flush();
    await tick();
    expect(calls).toHaveLength(1);
    expect(last(statuses)).toBe('saving');
    saver.edit('B'); // B 还在停笔等待
    expect(last(statuses)).toBe('dirty');
    calls[0]!.resolve(); // A 成功
    await tick();
    expect(last(statuses)).toBe('dirty'); // 不能标 B 已保存
    expect(saver.latestText).toBe('B');
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ id: 'item-a', text: 'B' });
    calls[1]!.resolve();
    await tick();
    expect(last(statuses)).toBe('saved');
  });

  it('A 在途时输入 B：A 失败不能显示 A 的重试（B 仍未保存）', async () => {
    const { saver, calls, statuses } = harness();
    saver.bind('item-a', '');
    saver.edit('A');
    saver.flush();
    await tick();
    saver.edit('B');
    calls[0]!.reject(); // A 失败
    await tick();
    expect(last(statuses)).toBe('dirty'); // 不是 failed
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls[1]).toMatchObject({ id: 'item-a', text: 'B' });
    calls[1]!.resolve();
    await tick();
    expect(last(statuses)).toBe('saved');
  });

  it('失败后失焦与点重试同时发生，只新增一次请求', async () => {
    const { saver, calls, statuses } = harness();
    saver.bind('item-a', '');
    saver.edit('丙');
    saver.flush();
    await tick();
    calls[0]!.reject();
    await tick();
    expect(last(statuses)).toBe('failed');
    saver.flush(); // 失焦
    saver.flush(); // 点重试（同一版本）
    await tick();
    expect(calls).toHaveLength(2); // 失败的那次 + 合并后的唯一一次重试
    expect(calls[1]).toMatchObject({ id: 'item-a', text: '丙' });
    calls[1]!.reject(); // 重试仍失败：合并保证不会再冒出第三次
    await tick();
    expect(calls).toHaveLength(2);
    expect(last(statuses)).toBe('failed');
  });

  it('同一版本在途时，失焦 / 重试合并进在途请求，不新增', async () => {
    const { saver, calls, statuses } = harness();
    saver.bind('item-a', '');
    saver.edit('丁');
    saver.flush();
    await tick(); // 丁在途
    saver.flush(); // 失焦
    saver.flush(); // 重试
    calls[0]!.reject(); // 在途失败：若失焦 / 重试各自排队，这里会再发
    await tick();
    expect(calls).toHaveLength(1);
    expect(last(statuses)).toBe('failed');
  });

  it('停笔定时器、失焦、重试对同一版本合并成一次发送', async () => {
    const { saver, calls } = harness();
    saver.bind('item-a', '');
    saver.edit('戊'); // 定时器待触发
    saver.flush(); // 失焦
    saver.flush(); // 重试
    await tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ id: 'item-a', text: '戊' });
    calls[0]!.reject();
    await tick();
    expect(calls).toHaveLength(1); // 失败后也没有额外排队请求
    await vi.advanceTimersByTimeAsync(1000);
    await tick();
    expect(calls).toHaveLength(1); // 定时器已被清，不再发
  });

  it('语音追加后仍能重试，提交的是含追加内容的最新原文', async () => {
    const { saver, calls, statuses } = harness();
    saver.bind('item-a', '原有笔记');
    saver.edit('原有笔记\n语音追加'); // appendSpoken 的产物
    saver.flush();
    await tick();
    calls[0]!.reject();
    await tick();
    expect(last(statuses)).toBe('failed');
    expect(saver.latestText).toBe('原有笔记\n语音追加');
    saver.flush(); // 重试
    await tick();
    expect(calls[1]).toMatchObject({ id: 'item-a', text: '原有笔记\n语音追加' });
    calls[1]!.resolve();
    await tick();
    expect(last(statuses)).toBe('saved');
  });

  it('失败后学生又改了字，重试取改后的最新原文', async () => {
    const { saver, calls } = harness();
    saver.bind('item-a', '');
    saver.edit('己');
    saver.flush();
    await tick();
    calls[0]!.reject();
    await tick();
    saver.edit('己改');
    saver.flush();
    await tick();
    expect(calls[1]).toMatchObject({ id: 'item-a', text: '己改' });
  });

  it('清空文本也会保存空串', async () => {
    const { saver, calls, statuses } = harness();
    saver.bind('item-a', '旧内容');
    saver.edit('');
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls[0]).toMatchObject({ id: 'item-a', text: '' });
    calls[0]!.resolve('');
    await tick();
    expect(last(statuses)).toBe('saved');
  });

  it('服务器规范化的原文记为已存；改回该内容不再发请求', async () => {
    const { saver, calls, statuses } = harness();
    saver.bind('item-a', '');
    saver.edit('庚');
    saver.flush();
    await tick();
    calls[0]!.resolve('庚·规范化');
    await tick();
    expect(last(statuses)).toBe('saved');
    saver.edit('庚·规范化');
    saver.flush();
    await tick();
    expect(calls).toHaveLength(1);
    expect(last(statuses)).toBe('saved');
  });
});

describe('RemarkSaver 离页补发 (#302)', () => {
  it('尚未提交的草稿离页补发一次，并清掉停笔定时器', async () => {
    const { saver, calls } = harness();
    saver.bind('item-a', '');
    saver.edit('辛');
    saver.leave();
    await tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ id: 'item-a', text: '辛' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(1);
  });

  it('已明确失败的草稿离页补发一次', async () => {
    const { saver, calls } = harness();
    saver.bind('item-a', '');
    saver.edit('壬');
    saver.flush();
    await tick();
    calls[0]!.reject();
    await tick();
    saver.leave();
    await tick();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ id: 'item-a', text: '壬' });
  });

  it('在途请求离页不再补发', async () => {
    const { saver, calls, statuses } = harness();
    saver.bind('item-a', '');
    saver.edit('癸');
    saver.flush();
    await tick();
    saver.leave();
    await tick();
    expect(calls).toHaveLength(1);
    calls[0]!.resolve();
    await tick();
    expect(last(statuses)).toBe('saved');
  });

  it('已排队的草稿离页不再补发（串行发完即止）', async () => {
    const { saver, calls } = harness();
    saver.bind('item-a', '');
    saver.edit('子');
    saver.flush();
    await tick(); // 子在途
    saver.edit('丑');
    saver.flush();
    await tick(); // 丑排队
    expect(calls).toHaveLength(1);
    saver.leave();
    await tick();
    expect(calls).toHaveLength(1); // 不新增
    calls[0]!.resolve();
    await tick();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ id: 'item-a', text: '丑' });
    calls[1]!.resolve();
    await tick();
  });

  it('已保存的草稿离页不发请求', async () => {
    const { saver, calls } = harness();
    saver.bind('item-a', '种子');
    saver.leave();
    await tick();
    expect(calls).toHaveLength(0);
  });
});

describe('RemarkSaver 换题与乱序隔离 (#302)', () => {
  it('换题时旧题未提交草稿补发一次，新题重置为服务器原文', async () => {
    const { saver, calls, statuses } = harness();
    saver.bind('item-a', '');
    saver.edit('甲旧');
    expect(saver.bind('item-b', '乙种子')).toBe(true);
    await tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ id: 'item-a', text: '甲旧' });
    expect(saver.latestText).toBe('乙种子');
    expect(last(statuses)).toBe('idle');
    calls[0]!.resolve(); // 旧题响应回来
    await tick();
    expect(last(statuses)).toBe('idle'); // 不能影响新题
    saver.edit('乙新');
    saver.flush();
    await tick();
    expect(calls[1]).toMatchObject({ id: 'item-b', text: '乙新' });
    calls[1]!.resolve();
    await tick();
    expect(last(statuses)).toBe('saved');
  });

  it('旧题在途响应不能把新题草稿标为已保存', async () => {
    const { saver, calls, statuses } = harness();
    saver.bind('item-a', '');
    saver.edit('A');
    saver.flush();
    await tick(); // A 在途（item-a）
    saver.bind('item-b', '乙种子');
    saver.edit('B');
    calls[0]!.resolve(); // item-a 的响应
    await tick();
    expect(last(statuses)).toBe('dirty'); // B 未被标已保存
    expect(saver.latestText).toBe('B');
    saver.flush();
    await tick();
    expect(calls[1]).toMatchObject({ id: 'item-b', text: 'B' });
    calls[1]!.resolve();
    await tick();
    expect(last(statuses)).toBe('saved');
  });

  it('换题时已排队的旧题尝试只发一次，新题保存排在其后', async () => {
    const { saver, calls } = harness();
    saver.bind('item-a', '');
    saver.edit('A');
    saver.flush();
    await tick(); // A 在途
    saver.edit('A2');
    saver.flush();
    await tick(); // A2 排队
    saver.bind('item-b', '乙0');
    await tick();
    expect(calls).toHaveLength(1); // A 仍在途
    calls[0]!.resolve();
    await tick();
    expect(calls[1]).toMatchObject({ id: 'item-a', text: 'A2' }); // 旧题排队尝试只发一次
    calls[1]!.resolve();
    await tick();
    saver.edit('乙1');
    saver.flush();
    await tick();
    expect(calls[2]).toMatchObject({ id: 'item-b', text: '乙1' });
    calls[2]!.resolve();
    await tick();
  });

  it.each(['resolve', 'reject'] as const)('在途写入后改回原文，旧请求 %s 也必须让服务器回到原文', async outcome => {
    const { saver, calls, statuses } = harness();
    saver.bind('item-a', '原文');
    saver.edit('暂时改动');
    saver.flush();
    await tick();
    saver.edit('原文');
    saver.flush();
    expect(last(statuses)).not.toBe('saved');
    calls[0]![outcome]();
    await tick();
    expect(calls.map(c => c.text)).toEqual(['暂时改动', '原文']);
    calls[1]!.resolve();
    await tick();
    expect(last(statuses)).toBe('saved');
  });

  it('离开并立即换题仍只补发一次，先完成旧题再写新题', async () => {
    const { saver, calls } = harness();
    saver.bind('item-a', '');
    saver.edit('第一稿');
    saver.flush();
    await tick();
    saver.edit('最后一稿');
    saver.leave();
    saver.bind('item-b', '');
    saver.edit('仅写乙题');
    saver.flush();
    for (let i = 0; i < 3; i++) {
      calls[i]!.resolve();
      await tick();
    }
    expect(calls.map(c => [c.id, c.text])).toEqual([
      ['item-a', '第一稿'], ['item-a', '最后一稿'], ['item-b', '仅写乙题'],
    ]);
  });

  it('快速切回同一题时，旧请求不能让后一次编辑漏存，也不能替没编辑的学生回写', async () => {
    for (const editAgain of [true, false]) {
      const { saver, calls, statuses } = harness();
      saver.bind('item-a', '原文');
      saver.edit('上一会话');
      saver.flush();
      await tick();
      saver.bind('item-b', '');
      saver.bind('item-a', '原文');
      if (editAgain) {
        saver.edit('临时文字');
        saver.edit('原文');
        saver.flush();
      }
      saver.leave();
      calls[0]!.resolve();
      await tick();
      expect(calls.map(call => call.text)).toEqual(editAgain ? ['上一会话', '原文'] : ['上一会话']);
      if (editAgain) {
        expect(last(statuses)).toBe('saving');
        calls[1]!.resolve();
        await tick();
        expect(last(statuses)).toBe('saved');
      }
    }
  });
});
