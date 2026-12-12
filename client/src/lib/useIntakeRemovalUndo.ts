import { useIonViewDidEnter, useIonViewWillLeave } from '@ionic/react';
import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { api } from './api';
import { restoreRemoved } from './detailRemoval';
import { intakeRemovalSnapshot, stageIntakeRemoval, subscribeIntakeRemoval, takeIntakeRemoval, type IntakeRemovalEntry } from './intakeRemoval';

/**
 * #304：录入页移出的就地撤销，录入页（/new）和首页（/）共用。只有当前可见页显示提示；
 * 截止时间在登记时定死，切页、轮询、重新进入都只按剩余时间显示，不续时。
 * 与 #290 的底部 Toast 互不替换：那份交接仍由 useRemovalTarget 承接。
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
  useIonViewDidEnter(() => { visible.current = true; refresh.current(); });
  useIonViewWillLeave(() => { visible.current = false; refresh.current(); });
  const undo = (): void => {
    // 只恢复点击这一刻提示中仍有效的 ID；取走即清空，连点不会重复发请求。
    const ids = takeIntakeRemoval(Date.now());
    if (!ids.length) return;
    void restoreRemoved(ids, api.restore, (message, failed) => {
      // 部分失败：只对失败项给一次新的 6 秒重试入口（仍是这页内提示），成功的不重播。
      if (failed?.length) {
        const now = Date.now();
        for (const id of failed) stageIntakeRemoval(id, now);
      }
      notify(message);
    }, reload);
  };
  return { count: entries.length, undo };
}
