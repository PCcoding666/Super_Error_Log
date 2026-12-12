import { useIonViewDidEnter, useIonViewWillLeave } from '@ionic/react';
import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { rememberDetailOrigin, subscribeRemoval, takeRemoval } from './detailRemoval';

/** A late discard can finish after the student has already returned to this view. */
export function useRemovalTarget(
  path: '/' | '/new',
  show: (message: string, undo: string[]) => void,
  reload: () => Promise<void>,
): void {
  const location = useLocation();
  const visible = useRef(false);
  const consume = useRef(() => {});
  consume.current = () => {
    if (!visible.current || location.pathname !== path) return;
    const handoff = takeRemoval(path);
    if (!handoff) return;
    show('已移除 1 道', [handoff.itemId]);
    void reload();
  };
  useEffect(() => {
    if (location.pathname === path) rememberDetailOrigin(path + location.search);
  }, [location.pathname, location.search, path]);
  useEffect(() => subscribeRemoval(() => consume.current()), []);
  useIonViewDidEnter(() => { visible.current = true; consume.current(); });
  useIonViewWillLeave(() => { visible.current = false; });
}
