/**
 * #290：详情页发起的移出，把「撤销」一次性交接给返回后仍可见的那一页。
 * 只有服务器确认移出了目标题（removed.includes(id)）才登记操作；操作编号、目标题和返回目的地
 * 写在当前学生所在应用的内存里，由目标页进入并可见时一次性取走并清除。数据重载、前进后退、
 * 刷新和再次进入都不会重播；退出登录 / 换账号是整页跳转，内存随之清空。
 * 这里不读浏览器 history.length 之类来判断来源：来源由列表 / 录入页在可见时如实登记。
 */

/** 一次详情移出的交接：操作编号、目标题、返回目的地（含筛选查询）。 */
export interface RemovalHandoff {
  op: number;
  itemId: string;
  returnTo: string;
}

const listeners = new Set<() => void>();

export function subscribeRemoval(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

let pending: RemovalHandoff | null = null;
let sequence = 0;
let origin: string | null = null;

/** 列表 / 录入页可见时登记可信的站内来源（路径 + 查询）。直链进入时没有登记，来源为 null。 */
export function rememberDetailOrigin(path: string): void {
  origin = path;
}

/** 详情页据此决定返回哪里；null 表示直链或没有可用站内上一页。 */
export function detailOrigin(): string | null {
  return origin;
}

/** 仅在确认移出目标题后登记一次撤销操作，返回操作编号。 */
export function stageRemoval(itemId: string, returnTo: string): number {
  supersedeRestore(itemId);
  const op = ++sequence;
  pending = { op, itemId, returnTo };
  for (const listener of listeners) listener();
  return op;
}

/** 目标页进入并可见时取走交接：只认返回目的地这一页，取走即清除，绝不重播。 */
export function takeRemoval(pathname: string): RemovalHandoff | null {
  if (!pending) return null;
  const target = pending.returnTo.split('?')[0]!.split('#')[0]!;
  if (target !== pathname) return null;
  const handoff = pending;
  pending = null;
  return handoff;
}

/** 清空交接与来源（账号切换等整页跳转天然会重置模块；此函数供显式清理与测试）。 */
export function clearRemoval(): void {
  pending = null;
  origin = null;
  restoring.clear();
}

const restoring = new Map<string, symbol>();

/** 只在服务器确认了同题的新移出后调用。上一轮的回执可能还在路上，不能挡住新的撤销。 */
export function supersedeRestore(itemId: string): void {
  restoring.delete(itemId);
}

/**
 * 复用首页的恢复与失败重试：逐题 restore，失败的题再给一次「撤销」入口。
 * 同一次移出只接受一次在途恢复。按批次核对归属，晚到的旧请求不能解锁新操作或提示重试。
 */
export async function restoreRemoved(
  ids: readonly string[],
  restore: (id: string) => Promise<unknown>,
  notify: (message: string, undo?: string[]) => void,
  reload: () => Promise<unknown>,
): Promise<void> {
  // Skip duplicate requests for the same target, but do not block a different undo.
  const targets = [...new Set(ids)].filter(id => !restoring.has(id));
  if (!targets.length) return;
  const batch = Symbol();
  for (const id of targets) restoring.set(id, batch);
  const errors = new Set<string>();
  const failed: string[] = [];
  try {
    for (const id of targets) {
      if (restoring.get(id) !== batch) continue;
      try { await restore(id); } catch { errors.add(id); }
    }
  } finally {
    // The retry button must already work while the list refresh is pending.
    for (const id of targets) {
      if (restoring.get(id) !== batch) continue;
      restoring.delete(id);
      if (errors.has(id)) failed.push(id);
    }
  }
  if (failed.length) notify(`${failed.length} 道题没能恢复，可以再试一次。`, failed);
  await reload();
}
