import { useEffect, useState } from 'react';

const DEV_MODE_KEY = 'sel_dev_mode';
const DEV_UNLOCKED_KEY = 'sel_dev_unlocked';
const CHANGE_EVENT = 'sel-dev-mode-change';

function readBool(key: string): boolean {
  try { return window.localStorage.getItem(key) === '1'; } catch { return false; }
}

function writeBool(key: string, value: boolean): void {
  try {
    if (value) window.localStorage.setItem(key, '1');
    else window.localStorage.removeItem(key);
  } catch { /* ignore storage errors */ }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function isDevModeEnabled(): boolean {
  return readBool(DEV_MODE_KEY);
}

export function setDevModeEnabled(on: boolean): void {
  writeBool(DEV_MODE_KEY, on);
}

export function isDevModeUnlocked(): boolean {
  return readBool(DEV_UNLOCKED_KEY);
}

export function unlockDevMode(): void {
  writeBool(DEV_UNLOCKED_KEY, true);
}

export function useDevMode(): [boolean, (on: boolean) => void] {
  const [enabled, setEnabled] = useState<boolean>(() => isDevModeEnabled());
  useEffect(() => {
    const sync = () => setEnabled(isDevModeEnabled());
    window.addEventListener(CHANGE_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(CHANGE_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  return [enabled, setDevModeEnabled];
}

export function useDevUnlocked(): [boolean, () => void] {
  const [unlocked, setUnlocked] = useState<boolean>(() => isDevModeUnlocked());
  useEffect(() => {
    const sync = () => setUnlocked(isDevModeUnlocked());
    window.addEventListener(CHANGE_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(CHANGE_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  return [unlocked, unlockDevMode];
}
