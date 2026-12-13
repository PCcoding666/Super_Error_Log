/**
 * #304：录入页移出「已加入」的题之后，原地给出撤销。与 #290 的详情交接（stageRemoval / takeRemoval）
 * 分开：这里登记的是从录入页移出的一批操作，每题独立 6 秒截止，录入页和首页共享同一份待撤销集合，
 * 只有当前可见页显示提示；恢复复用 restoreRemoved + api.restore。
 *
 * 只在服务器确认移出了目标题（removed.includes(id)）后登记。操作编号、题目 ID 和截止时间只活在
 * 当前学生这次应用的内存里：不写任何浏览器存储，刷新即空；退出登录 / 换账号是整页跳转，内存随之
 * 清空，上一位学生的撤销不会带给下一位。服务端恢复同样按当前学生校验归属，跨学生 / 跨题无法误恢复。
 */

import { supersedeRestore } from './detailRemoval.js';

/** 每题从成功时刻起的可撤销时长。轮询、切页、重新进入都不续时。 */
export const INTAKE_UNDO_TTL_MS = 6000;

export interface IntakeRemovalEntry {
  op: number;
  itemId: string;
  expiresAt: number;
  retry?: true;
}

const entries = new Map<string, IntakeRemovalEntry>();
const inFlight = new Map<string, IntakeRemovalEntry>();
let sequence = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeIntakeRemoval(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// 数据变化与撤销提示分开通知。领取、到期和重试只影响提示，不触发列表请求。
type IntakeChange = 'removed' | 'restored';
const changeListeners = new Set<(change: IntakeChange) => void>();

export function subscribeIntakeChange(listener: (change: IntakeChange) => void): () => void {
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
}

export function notifyIntakeChange(change: IntakeChange): void {
  for (const listener of changeListeners) listener(change);
}

/** 仅在确认移出目标题后登记一次，返回操作编号。同一题再次移出会换成新的操作和截止时间。 */
export function stageIntakeRemoval(itemId: string, now: number): number {
  supersedeRestore(itemId);
  inFlight.delete(itemId);
  const op = ++sequence;
  entries.set(itemId, { op, itemId, expiresAt: now + INTAKE_UNDO_TTL_MS });
  emit();
  notifyIntakeChange('removed');
  return op;
}

/** 读取仍有效的操作（按登记先后）；顺带清掉已到期的——每题独立到期，数量随之减少。 */
export function intakeRemovalSnapshot(now: number): IntakeRemovalEntry[] {
  let pruned = false;
  for (const [id, entry] of entries) {
    if (entry.expiresAt <= now) { entries.delete(id); pruned = true; }
  }
  if (pruned) emit();
  return [...entries.values()].sort((a, b) => a.op - b.op);
}

/** 一次撤销只取点击这一刻仍有效的 ID，取走即移出待撤销集合；后到的成功另计，过期 / 已处理的不重播。 */
export function takeIntakeRemoval(now: number, displayed?: readonly IntakeRemovalEntry[]): string[] {
  const visible = displayed && new Set(displayed.map(entry => entry.op));
  const valid = intakeRemovalSnapshot(now).filter(entry => !visible || visible.has(entry.op));
  if (!valid.length) return [];
  for (const entry of valid) {
    entries.delete(entry.itemId);
    inFlight.set(entry.itemId, entry);
  }
  emit();
  return valid.map(entry => entry.itemId);
}

/** 成功项不再重播。只为仍属于这次移出的失败项重试一次，不覆盖同题的新操作。 */
export function finishIntakeRemoval(claimed: readonly IntakeRemovalEntry[], failed: readonly string[], now: number): string[] {
  const retried: string[] = [];
  for (const { itemId, op, retry } of claimed) {
    if (inFlight.get(itemId)?.op !== op) continue;
    inFlight.delete(itemId);
    if (retry || !failed.includes(itemId)) continue;
    entries.set(itemId, { itemId, op: ++sequence, retry: true, expiresAt: now + INTAKE_UNDO_TTL_MS });
    retried.push(itemId);
  }
  if (retried.length) emit();
  return retried;
}

/** 清空待撤销集合（账号边界等整页跳转天然会重置模块；此函数供显式清理与测试）。 */
export function clearIntakeRemovals(): void {
  entries.clear();
  inFlight.clear();
  emit();
}
