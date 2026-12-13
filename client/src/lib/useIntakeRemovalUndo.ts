import { useIonViewDidEnter, useIonViewWillLeave } from '@ionic/react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { api } from './api';
import { restoreRemoved } from './detailRemoval';
import { intakeRemovalSnapshot, finishIntakeRemoval, subscribeIntakeRemoval, subscribeIntakeChange, notifyIntakeChange, takeIntakeRemoval, type IntakeRemovalEntry } from './intakeRemoval';

/**
 * #304：录入页移出的就地撤销，录入页（/new）和首页（/）共用。只有当前可见页显示提示；
 * 截止时间在登记时定死，切页、轮询、重新进入都只按剩余时间显示，不续时。
 * 与 #290 的底部 Toast 互不替换：那份交接仍由 useRemovalTarget 承接。
 * 恢复批次完成后向所有已挂载的首页 / 录入页视图广播重载（各自用最新查询）：
 * 点撤销后立刻点「完成」时，正在进入的首页也不会停留在恢复前的旧数据上。
 */
export function useIntakeRemovalUndo(
  path: '/' | '/new',
  notify: (message: string) => void,
  reload: () => Promise<unknown>,
): { count: number; undo: () => void } {
  const location = useLocation();
  const visible = useRef(false);
  const [entries, setEntries] = useState<readonly IntakeRemovalEntry[]>([]);
  const timer = useRef<number | null>(null);
  const refresh = useRef(() => {});
  refresh.current = () => {
    if (timer.current !== null) { window.clearTimeout(timer.current); timer.current = null; }
    if (!visible.current || location.pathname !== path) {
      setEntries(current => current.length ? [] : current);
      return;
    }
    const next = intakeRemovalSnapshot(Date.now());
    // 快照清理到期项时，订阅回调也可能已经排了计时器。
    if (timer.current !== null) window.clearTimeout(timer.current);
    setEntries(next);
    if (next.length) {
      // 最近一次到期时重读：数量随之减少，全部到期后提示消失。
      const earliest = Math.min(...next.map(entry => entry.expiresAt));
      timer.current = window.setTimeout(() => refresh.current(), Math.max(0, earliest - Date.now()) + 20);
    }
  };
  useEffect(() => {
    const stop = subscribeIntakeRemoval(() => refresh.current());
    return () => { stop(); if (timer.current !== null) window.clearTimeout(timer.current); };
  }, []);
  // 在切页动画开始时就接收通知，用当前视图最新的筛选条件重载。
  // 移出后录入页本身已有一次重载；已离开的首页会在下次进入时重载。
  useLayoutEffect(() => subscribeIntakeChange(change => {
    if (change === 'restored' || (path === '/' && location.pathname === '/')) void reload();
  }), [location.pathname, path, reload]);
  useIonViewDidEnter(() => { visible.current = true; refresh.current(); });
  useIonViewWillLeave(() => { visible.current = false; refresh.current(); });
  const undo = (): void => {
    // 只恢复点击这一刻提示中仍有效的 ID；取走即清空，连点不会重复发请求。
    if (!visible.current || location.pathname !== path) return;
    const ids = takeIntakeRemoval(Date.now(), entries);
    if (!ids.length) return;
    const claimed = entries.filter(entry => ids.includes(entry.itemId));
    void restoreRemoved(ids, api.restore, (message, failed = []) => {
      const retried = finishIntakeRemoval(claimed, failed, Date.now());
      if (failed.length === retried.length) notify(message);
      else if (!retried.length) notify(`${failed.length} 道题仍未恢复，原图仍然保留。`);
      else notify(`${failed.length} 道题仍未恢复，其中 ${retried.length} 道可以再试一次。`);
    }, async () => { notifyIntakeChange('restored'); }).finally(() => finishIntakeRemoval(claimed, [], Date.now()));
  };
  return { count: entries.length, undo };
}
