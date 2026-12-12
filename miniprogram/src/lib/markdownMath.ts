export type StemAlign = 'left' | 'center' | 'right' | null;

export type StemBlock =
  | { kind: 'text'; text: string }
  | { kind: 'table'; head: string[]; align: StemAlign[]; rows: string[][] };

const DELIMITER_CELL = /^:?-+:?$/;
const SUBQUESTION_START = /^(?:[(（][0-9一二三四五六七八九十ⅠⅡⅢⅣⅤ]+[)）]|[0-9]{1,2}[.、．](?!\d)|[①-⑳])/u;
const SENTENCE_END = /[。？！；?!;]$/u;
const OPERATOR_CELL = /^[+\-−–×÷*/=<>≤≥≠±·,，.。;；:：]+$/u;

function outerPipes(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length > 1 && trimmed.startsWith('|') && trimmed.endsWith('|') && !trimmed.endsWith('\\|');
}

function splitRow(line: string): string[] {
  let body = line.trim();
  if (body.startsWith('|')) body = body.slice(1);
  if (body.endsWith('|') && !body.endsWith('\\|')) body = body.slice(0, -1);
  const cells: string[] = [];
  let cell = '';
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (char === '\\' && body[index + 1] === '|') {
      cell += '|';
      index += 1;
    } else if (char === '|') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += char;
    }
  }
  cells.push(cell.trim());
  return cells;
}

function delimiterAlign(line: string): StemAlign[] | null {
  if (!line.includes('|') || !line.includes('-')) return null;
  const cells = splitRow(line);
  if (!cells.every(cell => DELIMITER_CELL.test(cell))) return null;
  return cells.map(cell => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    return left && right ? 'center' : right ? 'right' : left ? 'left' : null;
  });
}

function looseCells(line: string): string[] | null {
  let body = line.trim();
  if (body.startsWith('| ')) body = body.slice(2);
  if (body.endsWith(' |')) body = body.slice(0, -2);
  if (!/\s\|\s/.test(body) || SUBQUESTION_START.test(body) || SENTENCE_END.test(body)) return null;
  const cells = body.split(/\s+\|\s+/).map(cell => cell.trim());
  return cells.length >= 3 && cells.every(cell => cell && !OPERATOR_CELL.test(cell)) ? cells : null;
}

/** 题干渲染块：只认 GFM 管道表格，其余纯文本原样保留换行（对齐 src/text/stemBlocks.ts）。 */
export function parseStemBlocks(text: string): StemBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: StemBlock[] = [];
  let pending: string[] = [];
  const flush = (): void => {
    const joined = pending.join('\n').replace(/^\n+|\n+$/g, '');
    if (joined.trim()) blocks.push({ kind: 'text', text: joined });
    pending = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const align = line.includes('|') && index + 1 < lines.length ? delimiterAlign(lines[index + 1]!) : null;
    const head = align ? splitRow(line) : null;
    if (!align || !head || head.length !== align.length) {
      const first = looseCells(line);
      const second = first && index + 1 < lines.length ? looseCells(lines[index + 1]!) : null;
      if (!first || !second || second.length !== first.length) {
        pending.push(line);
        continue;
      }
      flush();
      const rows: string[][] = [second];
      index += 2;
      for (let cells = looseCells(lines[index] ?? ''); cells?.length === first.length; cells = looseCells(lines[index] ?? '')) {
        rows.push(cells);
        index += 1;
      }
      index -= 1;
      blocks.push({ kind: 'table', head: first, align: first.map(() => null), rows });
      continue;
    }
    flush();
    const piped = outerPipes(line);
    const rows: string[][] = [];
    index += 2;
    while (index < lines.length) {
      const row = lines[index]!;
      if (!row.includes('|') || (piped && !outerPipes(row))) break;
      const cells = splitRow(row);
      if (cells.length !== head.length) break;
      rows.push(cells);
      index += 1;
    }
    index -= 1;
    blocks.push({ kind: 'table', head, align, rows });
  }
  flush();
  return blocks.length ? blocks : [{ kind: 'text', text }];
}

const SUPERSCRIPTS: Record<string, string> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', 'n': 'ⁿ', 'i': 'ⁱ',
};

const SUBSCRIPTS: Record<string, string> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
  '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎',
};

const LATEX_SYMBOLS: Record<string, string> = {
  times: '×', div: '÷', cdot: '·', pm: '±', mp: '∓', ast: '∗', star: '⋆',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈', equiv: '≡', sim: '∼', cong: '≅',
  propto: '∝', infty: '∞', partial: '∂', nabla: '∇',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ',
  tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  triangle: '△', bigtriangleup: '△', angle: '∠', measuredangle: '∡', perp: '⊥', parallel: '∥',
  degree: '°', circ: '°',
  in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇',
  cup: '∪', cap: '∩', emptyset: '∅', varnothing: '∅',
  forall: '∀', exists: '∃', neg: '¬', land: '∧', lor: '∨',
  rightarrow: '→', to: '→', leftarrow: '←', leftrightarrow: '↔',
  Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', iff: '⇔', implies: '⇒',
  because: '∵', therefore: '∴', sum: '∑', prod: '∏', int: '∫',
  ldots: '…', cdots: '⋯', vdots: '⋮',
  sin: 'sin', cos: 'cos', tan: 'tan', cot: 'cot', sec: 'sec', csc: 'csc',
  log: 'log', ln: 'ln', lg: 'lg', lim: 'lim', max: 'max', min: 'min',
};

function readBraceArg(src: string, pos: number): { value: string; next: number } | null {
  let i = pos;
  while (i < src.length && src[i] === ' ') i += 1;
  if (i >= src.length) return null;
  if (src[i] !== '{') {
    if (src[i] === '\\') {
      const cmdMatch = /^\\[A-Za-z]+/.exec(src.slice(i));
      if (cmdMatch) return { value: cmdMatch[0], next: i + cmdMatch[0].length };
    }
    return { value: src[i]!, next: i + 1 };
  }
  let depth = 0;
  const start = i + 1;
  while (i < src.length) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return { value: src.slice(start, i), next: i + 1 };
    }
    i += 1;
  }
  return { value: src.slice(start), next: src.length };
}

function toUnicodeScript(text: string, table: Record<string, string>): string | null {
  if (!text) return null;
  let out = '';
  for (const ch of text) {
    const mapped = table[ch];
    if (!mapped) return null;
    out += mapped;
  }
  return out;
}

const NON_MULTIPLICATIVE_NEXT_CMDS = new Set([
  'right', 'end', 'quad', 'qquad',
  'times', 'div', 'cdot', 'pm', 'mp',
  'leq', 'le', 'geq', 'ge', 'neq', 'ne', 'approx', 'equiv', 'sim', 'cong',
  'in', 'notin', 'subset', 'subseteq', 'cup', 'cap',
  'rightarrow', 'to', 'Rightarrow', 'Leftrightarrow', 'iff',
  'because', 'therefore', 'perp', 'parallel',
]);

function hasRightMultiplicativeOrScriptNeighbor(afterFrac: string): boolean {
  const s = afterFrac.trimStart();
  if (!s) return false;
  const first = s[0]!;
  if (first === '^' || first === '_') return true;
  if (/[)\]}|+\-−*/=<>:,;，；：、。?!？！]/.test(first)) return false;
  if (first === '\\') {
    if (s[1] === ',' || s[1] === ';' || s[1] === '!' || s[1] === '}') return false;
    const m = /^\\([A-Za-z]+)/.exec(s);
    if (!m) return false;
    return !NON_MULTIPLICATIVE_NEXT_CMDS.has(m[1]!);
  }
  return true;
}

function hasLeftMultiplicativeNeighbor(beforeOut: string): boolean {
  const s = beforeOut.trimEnd();
  if (!s) return false;
  return !/[([{|+\-−±∓×÷*/·=≠≈≡~≅<>≤≥∈∉⊂⊆∪∩→⇒⇔∵∴⊥∥:,;，；：、]$/.test(s);
}

function isSingleOuterParens(text: string): boolean {
  if (!text.startsWith('(') || !text.endsWith(')')) return false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0 && i < text.length - 1) return false;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function needsNumeratorGrouping(numText: string): boolean {
  if (!numText || isSingleOuterParens(numText)) return false;
  // Ignore leading unary minus on an otherwise atomic numerator (e.g. -1/2), but wrap binary sums/products.
  const rest = numText.replace(/^[-−+]\s*/, '');
  return /[+\-−±∓×÷/*·=<>≤≥≠≈ ]/.test(rest);
}

function isAtomicDenominator(denText: string): boolean {
  if (!denText) return true;
  if (isSingleOuterParens(denText)) return true;
  // Unsigned integer or decimal (e.g. 2, 10, 3.14)
  if (/^\d+(?:\.\d+)?$/.test(denText)) return true;
  // Single variable or Greek/math symbol with optional Unicode sub/superscripts (e.g. x, a₁, x², π)
  if (/^[A-Za-z\u0370-\u03ffπ∞][₀-₉ₐ-ₜ⁰-⁹⁺⁻⁼⁽⁾ⁿⁱ']*$/u.test(denText)) return true;
  // Single radical whose radicand is a single char or outer-parenthesized (e.g. √2, √(x+1), ³√(a+b))
  const rad = /^[⁰-⁹]*√(.+)$/u.exec(denText);
  if (rad) {
    const inner = rad[1]!;
    return inner.length === 1 || isSingleOuterParens(inner);
  }
  return false;
}

/** 安全地把 LaTeX 公式转换成可读的 Unicode 数学排版（零 HTML 注入）。 */
export function latexToReadable(tex: string): string {
  const input = (tex ?? '').trim();
  if (!input) return '';
  if (/\\(?:href|url|includegraphics|html\w*|def|gdef|newcommand|renewcommand)\b/.test(input)) {
    return input;
  }
  let out = '';
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\') {
      if (input[i + 1] === ',' || input[i + 1] === ';' || input[i + 1] === '!') {
        out += ' ';
        i += 2;
        continue;
      }
      if (input[i + 1] === '{' || input[i + 1] === '}' || input[i + 1] === '%') {
        out += input[i + 1];
        i += 2;
        continue;
      }
      const cmdMatch = /^\\([A-Za-z]+)/.exec(input.slice(i));
      if (!cmdMatch) {
        out += ch;
        i += 1;
        continue;
      }
      const cmd = cmdMatch[1]!;
      let nextPos = i + 1 + cmd.length;
      if (cmd === 'left' || cmd === 'right' || cmd === 'displaystyle' || cmd === 'limits') {
        i = nextPos;
        continue;
      }
      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
        const num = readBraceArg(input, nextPos);
        const den = num ? readBraceArg(input, num.next) : null;
        if (num && den) {
          const n = latexToReadable(num.value).trim();
          const d = latexToReadable(den.value).trim();
          const wrapN = needsNumeratorGrouping(n) ? `(${n})` : n;
          const wrapD = isAtomicDenominator(d) ? d : `(${d})`;
          const flat = `${wrapN}/${wrapD}`;
          const rightNeighbor = hasRightMultiplicativeOrScriptNeighbor(input.slice(den.next));
          const wholeMatch = /(\d+)$/.exec(out);
          if (wholeMatch && /^\d+$/.test(n) && /^\d+$/.test(d)) {
            const prefix = out.slice(0, wholeMatch.index);
            const mixed = `${wholeMatch[1]} ${flat}`;
            out = prefix + (rightNeighbor ? `(${mixed})` : mixed);
          } else {
            const leftNeighbor = hasLeftMultiplicativeNeighbor(out);
            out += leftNeighbor || rightNeighbor ? `(${flat})` : flat;
          }
          i = den.next;
          continue;
        }
      }
      if (cmd === 'sqrt') {
        if (input[nextPos] === '[') {
          const closeIdx = input.indexOf(']', nextPos);
          if (closeIdx > nextPos) {
            const rootDeg = latexToReadable(input.slice(nextPos + 1, closeIdx));
            const arg = readBraceArg(input, closeIdx + 1);
            if (arg) {
              out += `${toUnicodeScript(rootDeg, SUPERSCRIPTS) ?? rootDeg}√(${latexToReadable(arg.value)})`;
              i = arg.next;
              continue;
            }
          }
        }
        const arg = readBraceArg(input, nextPos);
        if (arg) {
          const inner = latexToReadable(arg.value);
          out += inner.length === 1 ? `√${inner}` : `√(${inner})`;
          i = arg.next;
          continue;
        }
      }
      if (cmd === 'text' || cmd === 'mathrm' || cmd === 'mathbf' || cmd === 'textbf' || cmd === 'boldsymbol') {
        const arg = readBraceArg(input, nextPos);
        if (arg) {
          out += latexToReadable(arg.value);
          i = arg.next;
          continue;
        }
      }
      if (
        cmd === 'overline' || cmd === 'bar' ||
        cmd === 'vec' || cmd === 'overrightarrow' ||
        cmd === 'hat' || cmd === 'widehat' ||
        cmd === 'tilde' || cmd === 'widetilde' ||
        cmd === 'dot'
      ) {
        const arg = readBraceArg(input, nextPos);
        if (arg) {
          const inner = latexToReadable(arg.value).trim();
          const singleAtom = /^[A-Za-z0-9\u0370-\u03ff]$/u.test(inner);
          if ((cmd === 'overline' || cmd === 'bar') && /^[A-Za-z0-9\u0370-\u03ff]+$/u.test(inner)) {
            out += [...inner].map(c => `${c}\u0305`).join('');
          } else if ((cmd === 'vec' || cmd === 'overrightarrow') && singleAtom) {
            out += `${inner}\u20d7`;
          } else if ((cmd === 'hat' || cmd === 'widehat') && singleAtom) {
            out += `${inner}\u0302`;
          } else if ((cmd === 'tilde' || cmd === 'widetilde') && singleAtom) {
            out += `${inner}\u0303`;
          } else if (cmd === 'dot' && singleAtom) {
            out += `${inner}\u0307`;
          } else {
            out += `\\${cmd}{${inner}}`;
          }
          i = arg.next;
          continue;
        }
      }
      if (cmd === 'begin' || cmd === 'end') {
        const arg = readBraceArg(input, nextPos);
        if (arg) {
          i = arg.next;
          continue;
        }
      }
      if (cmd in LATEX_SYMBOLS) {
        out += LATEX_SYMBOLS[cmd];
        i = nextPos;
        continue;
      }
      out += cmd;
      i = nextPos;
      continue;
    }
    if (ch === '^' || ch === '_') {
      const isSup = ch === '^';
      const arg = readBraceArg(input, i + 1);
      if (arg) {
        const rendered = latexToReadable(arg.value);
        if (isSup && (rendered === '°' || arg.value.trim() === '\\circ')) {
          out += '°';
        } else {
          const mapped = toUnicodeScript(rendered, isSup ? SUPERSCRIPTS : SUBSCRIPTS);
          if (mapped) {
            out += mapped;
          } else {
            out += isSup
              ? `^(${rendered})`
              : (rendered.length <= 1 ? `_${rendered}` : `_(${rendered})`);
          }
        }
        i = arg.next;
        continue;
      }
    }
    if (ch === '{' || ch === '}') {
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/\s+/g, ' ').trim();
}

export type InlineSpan =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'math'; text: string; display: boolean };

export type MarkdownBlock =
  | { kind: 'heading'; level: number; spans: InlineSpan[] }
  | { kind: 'paragraph'; spans: InlineSpan[] }
  | { kind: 'list_item'; bullet: string; spans: InlineSpan[] }
  | { kind: 'blockquote'; spans: InlineSpan[] }
  | { kind: 'code'; text: string }
  | { kind: 'table'; head: InlineSpan[][]; rows: InlineSpan[][][] }
  | { kind: 'math_block'; text: string };

/** 行内安全解析：支持 $$...$$、$...$、**加粗**、`代码`，忽略 HTML 标签、链接只留文字。 */
export function parseInlineSpans(raw: string): InlineSpan[] {
  const text = (raw ?? '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1');
  const spans: InlineSpan[] = [];
  let pos = 0;
  const pushText = (chunk: string): void => {
    if (!chunk) return;
    const prev = spans[spans.length - 1];
    if (prev && prev.kind === 'text') prev.text += chunk;
    else spans.push({ kind: 'text', text: chunk });
  };
  while (pos < text.length) {
    if (text.startsWith('$$', pos)) {
      const end = text.indexOf('$$', pos + 2);
      if (end > pos + 2) {
        spans.push({ kind: 'math', text: latexToReadable(text.slice(pos + 2, end)), display: true });
        pos = end + 2;
        continue;
      }
    }
    if (text[pos] === '$') {
      const end = text.indexOf('$', pos + 1);
      if (end > pos + 1 && !text.slice(pos + 1, end).includes('\n')) {
        spans.push({ kind: 'math', text: latexToReadable(text.slice(pos + 1, end)), display: false });
        pos = end + 1;
        continue;
      }
    }
    if (text.startsWith('**', pos)) {
      const end = text.indexOf('**', pos + 2);
      if (end > pos + 2) {
        spans.push({ kind: 'bold', text: formatInlinePlain(text.slice(pos + 2, end)) });
        pos = end + 2;
        continue;
      }
    }
    if (text[pos] === '`') {
      const end = text.indexOf('`', pos + 1);
      if (end > pos + 1) {
        spans.push({ kind: 'code', text: text.slice(pos + 1, end) });
        pos = end + 1;
        continue;
      }
    }
    pushText(text[pos]!);
    pos += 1;
  }
  return spans.length ? spans : [{ kind: 'text', text }];
}

/** 将含公式/加粗的短文本直接格式化成可读纯文本（用于胶囊答案、字幕或摘要）。 */
export function formatInlinePlain(raw: string): string {
  return parseInlineSpans(raw).map(span => span.text).join('');
}

export function parseMarkdownBlocks(md: string): MarkdownBlock[] {
  const lines = (md ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i += 1; continue; }

    // Fenced code block
    if (/^\s*```/.test(line)) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: 'code', text: codeLines.join('\n') });
      continue;
    }

    // Display math block $$ ... $$
    if (/^\s*\$\$/.test(line)) {
      if (/^\s*\$\$(.+)\$\$\s*$/.test(line)) {
        const inner = /^\s*\$\$(.+)\$\$\s*$/.exec(line)![1]!;
        blocks.push({ kind: 'math_block', text: latexToReadable(inner) });
        i += 1;
        continue;
      }
      const mathLines: string[] = [line.replace(/^\s*\$\$/, '')];
      i += 1;
      while (i < lines.length && !/\$\$\s*$/.test(lines[i]!)) {
        mathLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) {
        mathLines.push(lines[i]!.replace(/\$\$\s*$/, ''));
        i += 1;
      }
      blocks.push({ kind: 'math_block', text: latexToReadable(mathLines.join(' ')) });
      continue;
    }

    // GFM table
    if (line.includes('|') && i + 1 < lines.length && delimiterAlign(lines[i + 1]!)) {
      const head = splitRow(line);
      const rows: InlineSpan[][][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.includes('|')) {
        const cells = splitRow(lines[i]!);
        if (cells.length !== head.length) break;
        rows.push(cells.map(cell => parseInlineSpans(cell)));
        i += 1;
      }
      blocks.push({ kind: 'table', head: head.map(cell => parseInlineSpans(cell)), rows });
      continue;
    }

    // Heading (including empty `# ` markers)
    const heading = /^\s*(#{1,6})(?:\s+(.*))?$/.exec(line);
    if (heading && (heading[2] !== undefined || /^\s*#{1,6}\s*$/.test(line))) {
      const title = (heading[2] ?? '').trim();
      if (title) {
        blocks.push({ kind: 'heading', level: heading[1]!.length, spans: parseInlineSpans(title) });
      }
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i += 1;
      }
      const quoteText = quoteLines.join(' ').trim();
      if (quoteText) {
        blocks.push({ kind: 'blockquote', spans: parseInlineSpans(quoteText) });
      }
      continue;
    }

    // List item (including empty `- ` or `1. ` markers)
    const listMatch = /^\s*([-*+]|\d+[.)])(?:\s+(.*))?$/.exec(line);
    if (listMatch && (listMatch[2] !== undefined || /^\s*(?:[-*+]|\d+[.)])\s*$/.test(line))) {
      const itemBody = (listMatch[2] ?? '').trim();
      if (itemBody) {
        const bullet = /^\d/.test(listMatch[1]!) ? listMatch[1]! : '•';
        blocks.push({ kind: 'list_item', bullet, spans: parseInlineSpans(itemBody) });
      }
      i += 1;
      continue;
    }

    // Paragraph (always consume at least the current line so `i` strictly advances)
    const paraLines: string[] = [line.trim()];
    i += 1;
    while (
      i < lines.length
      && lines[i]!.trim()
      && !/^\s*(?:```|\$\$|#{1,6}(?:\s|$)|>\s?|(?:[-*+]|\d+[.)])(?:\s|$))/.test(lines[i]!)
      && !(lines[i]!.includes('|') && i + 1 < lines.length && delimiterAlign(lines[i + 1]!))
    ) {
      paraLines.push(lines[i]!.trim());
      i += 1;
    }
    blocks.push({ kind: 'paragraph', spans: parseInlineSpans(paraLines.join('\n')) });
  }
  return blocks;
}
