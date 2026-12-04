/**
 * 讲解脚本是不可信的模型输出：任何脚本字符串都不进 innerHTML。
 * 文字一律 textContent / createTextNode；**加粗** 拆出来的 <b> 用 DOM API 建。
 * 唯一允许注入的 HTML 是 KaTeX 的输出（output: mathml、trust: false，拒 \href 等外链命令）；渲染不了就退回原文。
 */
import katex from 'katex';

const KATEX_OPTS = { output: 'mathml', throwOnError: false, trust: false, strict: 'ignore', maxExpand: 100, maxSize: 10 } as const;

/** 公式 → KaTeX MathML HTML；渲染失败返回 null（调用方退回原文）。 */
export function formulaHTML(tex: string, display = false): string | null {
  try { return katex.renderToString(tex, { ...KATEX_OPTS, displayMode: display }); }
  catch { return null; }
}

/** 把公式放进元素；渲染不了就原样显示公式文字。 */
export function appendFormula(el: HTMLElement, tex: string, display = false): void {
  const html = formulaHTML(tex, display);
  if (html === null) { el.appendChild(document.createTextNode(tex)); return; }
  const span = document.createElement('span');
  span.className = 'xp-katex';
  span.innerHTML = html; // 只有 KaTeX 的输出
  el.appendChild(span);
}

/** 正文：$…$ 里是公式，其余全是文字（含 < > & 等，原样显示）。 */
export function appendRichText(el: HTMLElement, text: string): void {
  const parts = text.split(/\$([^$]+)\$/g);
  parts.forEach((part, i) => {
    if (i % 2 === 1) appendFormula(el, part);
    else if (part) el.appendChild(document.createTextNode(part));
  });
}

/** **加粗**：奇数段包进 <b>（DOM API 建，不拼 HTML）。 */
export function appendBold(el: HTMLElement, text: string): void {
  text.split('**').forEach((part, i) => {
    if (!part) return;
    if (i % 2 === 1) { const b = document.createElement('b'); b.textContent = part; el.appendChild(b); }
    else el.appendChild(document.createTextNode(part));
  });
}

/**
 * 字幕：只在标点处换行（与原型 capHTML 一致）——按标点切成不可断的小段 <i class="nw">，
 * **加粗** 跨段保持状态，包进 <b>。全部用 DOM API。
 */
export function appendCaption(el: HTMLElement, sub: string): void {
  const chunks = sub.match(/[^，：；。！？→、]+[，：；。！？→、]*|[，：；。！？→、]+/g) || [sub];
  let bold = false;
  for (const chunk of chunks) {
    const i = document.createElement('i');
    i.className = 'nw';
    chunk.split('**').forEach((part, j) => {
      if (j > 0) bold = !bold;
      if (!part) return;
      if (bold) { const b = document.createElement('b'); b.textContent = part; i.appendChild(b); }
      else i.appendChild(document.createTextNode(part));
    });
    el.appendChild(i);
  }
}
