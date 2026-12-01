import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

/** Never print the raw environment. */
export function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readEnviron(pid: number): Record<string, string> | null {
  try {
    if (process.platform === 'darwin') {
      const script = fileURLToPath(new URL('./darwin-environ.py', import.meta.url));
      return JSON.parse(execFileSync('/usr/bin/python3', [script, String(pid)], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }));
    }
    const raw = readFileSync(`/proc/${pid}/environ`);
    const out: Record<string, string> = {};
    for (const entry of raw.toString('utf8').split('\0')) {
      if (!entry) continue;
      const eq = entry.indexOf('=');
      if (eq <= 0) continue;
      out[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return out;
  } catch {
    return null;
  }
}

export function commandLine(pid: number): string | null {
  try {
    if (process.platform === 'darwin') {
      return execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim();
    }
    return readFileSync(`/proc/${pid}/cmdline`).toString('utf8').replace(/\0/g, ' ').trim();
  } catch {
    return null;
  }
}
