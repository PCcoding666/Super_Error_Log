import { normalizeSubpart } from './answerSheet.js';
import type { Fragment } from './contracts.js';

export type PaperPart = { key: string; fragmentIds: string[] };

const circled = (s: string) => String(s.charCodeAt(0) - 0x245f);
const order = new Intl.Collator('zh-CN', { numeric: true });

/** A figure name or choice letter is a label, never a child question. */
export function partPath(label: string | null, parent?: string): string | null {
  const s = normalizeSubpart(label);
  if (!s) return null;
  if (/^[①-⑳]$/u.test(s)) return parent ? parent + '.' + circled(s) : null;
  const path = s.replace(/^第(\d+)(?:小题|问)$/u, '$1')
    .replace(/[①-⑳]/gu, digit => '.' + circled(digit))
    .replace(/\)\(/gu, '.').replace(/^\((\d+(?:\.\d+)*)\)/u, '$1');
  return /^[1-9]\d?(?:\.[1-9]\d?){0,3}$/u.test(path) ? path : null;
}

export function isChoice(label: string | null): boolean {
  return /^[（(]?[A-HＡ-Ｈ][)）.．、]?$/u.test(label?.trim() ?? '');
}

// Exclude printed response instructions even when the locator assigned a
// plausible number. Such a line cannot establish the existence of a question.
export function isResponseGuide(text: string): boolean {
  const body = text.trim().replace(/^(?:第\s*[0-9０-９]+\s*题|[0-9０-９]+[.．、：:])\s*/u, '');
  return /^(?:答题卡|答题区域|答题区|作答区|填涂区|密封线|注意事项|此处不作答|请勿在)/u.test(body)
    || /^(?:请|须|考生|将|把|在|答案).{0,45}(?:答题卡|答题区域|答题区|作答区|规定区域|指定位置)/u.test(body)
    || /^(?:请|将|把|在).{0,25}(?:填涂|填写|写出|填入|写在).{0,16}(?:答案|选项|方框|横线|括号)[内上中里。.!！]*$/u.test(body);
}

export const startsWithPart = (f: Fragment): boolean =>
  /^\s*(?:[（(][1-9１-９][0-9０-９]?[）)]|[①-⑳])/u.test(f.text);

/**
 * A single box may contain several printed questions. Restrict text inference
 * to clause starts: coordinates, references to (1) in a sentence, and a row
 * of circled choice numbers are not structural evidence. Never read handwriting.
 */
export function paperParts(stems: readonly Fragment[]): { parts: PaperPart[]; uncertain: boolean; conflicts: Set<string> } {
  const entries = new Map<string, Set<string>>();
  // Retain the conflicting source, not just a question-wide warning. An
  // independent printed sibling may still be a valid response anchor.
  const conflicts = new Set<string>();
  let parent: string | undefined;
  let uncertain = false;
  function add(key: string, id: string): void {
    const path = key.split('.');
    parent = path[0];
    for (let i = 1; i <= path.length; i++) {
      const prefix = path.slice(0, i).join('.');
      if (!entries.has(prefix)) entries.set(prefix, new Set());
    }
    entries.get(key)!.add(id);
  }
  for (const f of stems) {
    if (isChoice(f.subpart)) continue;
    const label = normalizeSubpart(f.subpart);
    if (!label && !startsWithPart(f)) parent = undefined;
    const explicit = partPath(label, parent);
    if (explicit) add(explicit, f.fragmentId);
    else if (label) {
      // A compound label may span multiple printed subparts. Its leading
      // parent scopes circled lines only; never manufacture the listed leaves.
      const first = /^\(([1-9]\d?)\)/u.exec(label)?.[1];
      if (first) parent = first;
      uncertain = true;
    }
    // A heading can be immediately followed by the first marker in the
    // same box. Remove only a leading heading, never a decimal in the text.
    const body = f.text.replace(/[（）０-９]/gu, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/^\s*(?:第\s*\d{1,4}\s*题\s*[.．、：:]?|\d{1,4}[.．、：:](?!\d))\s*/u, '');
    // A parent and its first child may share a prefix, e.g. （1）①求周长.
    // Test the following content after both tokens so ①② stays a choice list.
    const markers = /(?:^|[\n。；！？：;!?])[ \t]*(?:\(([1-9]\d?)\)(?:[ \t]*([①-⑳]))?|([①-⑳]))(?=[ \t]*[^\s=+\-×÷,，)①-⑳])/gu;
    let options = false;
    for (const m of body.matchAll(markers)) {
      const circle = m[2] ?? m[3];
      if (m[1]) options = false;
      if (circle && /(?:说法|结论|选项|组合|判断|正确的|错误的|下列各项)[^。；\n]{0,24}$/u.test(body.slice(Math.max(0, m.index - 42), m.index))) options = true;
      if (options) continue;
      if (m[1]) {
        if (explicit && m.index === 0 && explicit.split('.')[0] !== m[1]) {
          uncertain = true;
          conflicts.add(f.fragmentId);
          continue;
        }
        add(m[1], f.fragmentId);
      }
      if (circle) {
        if (!parent) { uncertain = true; continue; }
        const child = parent + '.' + circled(circle);
        if (explicit?.includes('.') && explicit !== child && m.index === 0) {
          uncertain = true;
          conflicts.add(f.fragmentId);
        } else add(child, f.fragmentId);
      }
    }
  }
  const parts = [...entries].map(([key, ids]) => ({ key, fragmentIds: [...ids] }))
    .sort((a, b) => order.compare(a.key, b.key));
  for (const { key } of parts) {
    const n = Number(key.split('.').at(-1));
    if (n > 1 && !entries.has(key.replace(/\d+$/u, String(n - 1)))) uncertain = true;
  }
  return { parts, uncertain, conflicts };
}
