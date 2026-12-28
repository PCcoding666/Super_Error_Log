import { createHash } from 'node:crypto';
export const hash = (x) =>
  createHash('sha256')
    .update(typeof x === 'string' || Buffer.isBuffer(x) ? x : JSON.stringify(x))
    .digest('hex');
export const uniq = (xs) => [...new Set(xs)];
export class BenchmarkError extends Error {}
export function check(ok, why) {
  if (!ok) throw new BenchmarkError(why);
}
export const cleanN = (value) => {
  let s = String(value ?? '')
    .normalize('NFKC')
    .replace(/[.。、:\s]+$/gu, '')
    .replace(/^第\s*(\d+)\s*题$/u, '$1')
    .trim();
  return /^[1-9]\d{0,3}$/.test(s) ? Number(s) : null;
};
export function cleanPart(value) {
  let s = String(value ?? '')
    .replace(/[①-⑳]/gu, (c) => '.' + (c.codePointAt(0) - 9311))
    .normalize('NFKC')
    .trim();
  if (!s) return '';
  if (!/^[\d()、.:\s\-第小问]+$/u.test(s)) return '?';
  return (
    s
      .match(/\d+/g)
      ?.map((x) => String(Number(x)))
      .join('.') || '?'
  );
}
export function box(b) {
  return [b.x, b.y, b.x + b.width, b.y + b.height].map((x) => Math.round(x * 100000) / 100);
}
export function validBox(b) {
  return (
    Array.isArray(b) &&
    b.length === 4 &&
    b.every((x) => Number.isFinite(x) && x >= 0 && x <= 1000) &&
    b[0] < b[2] &&
    b[1] < b[3]
  );
}
