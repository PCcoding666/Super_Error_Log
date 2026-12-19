/**
 * 题干里只认一种 Markdown：GFM 管道表格（识别提示词要求模型这样写表格）。
 * 其余文字原样当纯文本——题号「10.」、负号「-x²」、「x_1」「2*3」、绝对值「|x-1|」这类在完整 Markdown 里会被吃掉或改样，
 * 所以这里不做完整解析，也不渲染任何 HTML。学生端页面（client/）和服务端摘要共用这一份。
 *
 * 判定从严：标准写法必须有「表头 + 分隔行」才算表格；表体每一行的格数要和表头一致，带外侧竖线的表头还要求表体行也以 | 开头和结尾。
 * 不符合的行结束表格、原样留作文字——宁可多显示一行竖线，也不吞掉题干里的句子。
 *
 * 模型有时漏写分隔行，只写「年入流量X | 40<X<80 | X>120」这样的几行（线上实测）。这种宽松写法也认，但更严：
 * 连续两行以上，每行用「空格|空格」隔成同样多的格，且至少 3 格（2 格太容易和「a | b」这类整除写法混淆）；
 * 第一行当表头。绝对值「|x-1|」竖线紧贴文字，不会被当成分隔；带空格的「求 | x | + | y | 的最小值。」靠排除小题行（(1)、①、1.）、
 * 以句号等结尾的行、只剩运算符的格来避开。
 */
export type Align = 'left' | 'center' | 'right' | null;

export type StemBlock =
  | { kind: 'text'; text: string }
  | { kind: 'table'; head: string[]; align: Align[]; rows: string[][] };

const DELIMITER_CELL = /^:?-+:?$/;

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
    if (char === '\\' && body[index + 1] === '|') { cell += '|'; index += 1; }
    else if (char === '|') { cells.push(cell.trim()); cell = ''; }
    else cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

function delimiterAlign(line: string): Align[] | null {
  if (!line.includes('|') || !line.includes('-')) return null;
  const cells = splitRow(line);
  if (!cells.every(cell => DELIMITER_CELL.test(cell))) return null;
  return cells.map(cell => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    return left && right ? 'center' : right ? 'right' : left ? 'left' : null;
  });
}

// 带空格的绝对值「求 | x | + | y | 的最小值。」拆开也是 5 格，所以宽松写法再排除小题行和只剩运算符的格。
const SUBQUESTION_START = /^(?:[(（][0-9一二三四五六七八九十ⅠⅡⅢⅣⅤ]+[)）]|[0-9]{1,2}[.、．](?!\d)|[①-⑳])/u;
const SENTENCE_END = /[。？！；?!;]$/u;
const OPERATOR_CELL = /^[+\-−–×÷*/=<>≤≥≠±·,，.。;；:：]+$/u;

// 「x | −2 | 0 | 1.5」有行标签和数值列，和「1 | 2 | 4」这样的整除链区分开。
const NUMERIC_CELL = /^[+−-]?\d+(?:\.\d+)?$/;
function isNumericTableHeader(cells: string[]): boolean {
  return !NUMERIC_CELL.test(cells[0]!) && cells.slice(1).every(cell => NUMERIC_CELL.test(cell));
}

/** 没有分隔行的竖线分隔行：「空格|空格」隔开、至少 3 个非空格；外侧的 | 可有可无。 */
function looseCells(line: string): string[] | null {
  let body = line.trim();
  if (body.startsWith('| ')) body = body.slice(2);
  if (body.endsWith(' |')) body = body.slice(0, -2);
  if (!/\s\|\s/.test(body) || SUBQUESTION_START.test(body) || SENTENCE_END.test(body)) return null;
  const cells = body.split(/\s+\|\s+/).map(cell => cell.trim());
  return cells.length >= 3 && cells.every(cell => cell && !OPERATOR_CELL.test(cell)) ? cells : null;
}

/** 候选详情里的行内公式保持原文。先保护公式里的竖线，再让 splitRow 处理转义和空单元格。 */
function protectMathPipes(line: string): string {
  return line.replace(/\$(?!\s)[^$]*[^\s$]\$(?!\d)/g, formula => formula.replace(/\|/g, '\\|'));
}

function candidateCells(line: string, mode: 'header' | 'data' | 'numeric' = 'header'): string[] | null {
  if (!line.includes('|')) return null;
  const row = protectMathPipes(line.trim());
  const bounded = outerPipes(row);
  if (!bounded && (row.startsWith('|') || row.endsWith('|'))) return null;
  const body = (bounded ? row.slice(1, -1) : row).trim();
  // 分隔符两侧只能有空白或另一根竖线（空单元格）。避免把「求 |x| 的值」拆成三格。
  const plain = body.replace(/\\\|/g, 'x');
  if (!plain.includes('|') || /[^\s|]\||\|[^\s|]/.test(plain) || SUBQUESTION_START.test(body) || SENTENCE_END.test(body)) return null;
  const cells = splitRow(row);
  if (cells.length < 3 || cells.some(cell => OPERATOR_CELL.test(cell))) return null;
  // 无外框时保留普通文字列，但不把整除链、绝对值的上下文或半截算式当作数据。
  if (!bounded) {
    if (/[=<>≤≥+\-−]$/.test(cells[0]!) || cells.some(cell => /^(?:的|[=<>≤≥])/.test(cell))) return null;
    if (mode === 'header' && cells.every(cell => /^\d+$/.test(cell))) return null;
    // 数值表头下的 m、a+b 可以是数据。保留首列标签，只检查后面的格子，
    // 避免把「若 | t | + 1 = 4」「求 | x | 最小值」等正文并入表格。
    const values = cells.slice(1);
    const symbolicData = mode === 'numeric' && values.every(cell => !/[=<>≤≥\p{Script=Han}]|^[×÷*]|^[+−-]\s/u.test(cell));
    if (mode !== 'header' && !symbolicData && values.some(cell => /^[a-z]$|[=<>≤≥×÷*]|\S\s*[+\-−]/i.test(cell))) return null;
  }
  return cells;
}

export function stemBlocks(text: string, options?: { looseBlanks?: boolean }): StemBlock[] {
  const candidate = options?.looseBlanks === true;
  const parseRow = candidate ? (line: string) => splitRow(protectMathPipes(line)) : splitRow;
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
    const head = align ? parseRow(line) : null;
    if (!align || !head || head.length !== align.length) {
      const first = candidate ? candidateCells(line) : looseCells(line);
      if (!first?.some(Boolean)) { pending.push(line); continue; }
      const piped = outerPipes(line);
      const numericHeader = candidate && !piped && isNumericTableHeader(first);
      const nextRow = (row: string) => {
        if (!candidate) return looseCells(row);
        return outerPipes(row) === piped ? candidateCells(row, numericHeader ? 'numeric' : 'data') : null;
      };
      const second = nextRow(lines[index + 1] ?? '');
      if (!second || second.length !== first.length) { pending.push(line); continue; }
      flush();
      const rows: string[][] = [second];
      index += 2;
      for (let cells = nextRow(lines[index] ?? ''); cells?.length === first.length; cells = nextRow(lines[index] ?? '')) {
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
      const cells = parseRow(row);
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

/** 去掉表格（表头、分隔行、表体），只留文字：列表摘要要的是一句话，表格读不成句子。没有表格时原样返回。 */
export function withoutTableRows(text: string): string {
  const blocks = stemBlocks(text);
  return blocks.some(block => block.kind === 'table')
    ? blocks.flatMap(block => block.kind === 'text' ? [block.text] : []).join('\n')
    : text;
}

/** 存进 error_item.text_excerpt 的摘要：先去表格再截断，免得 80 字正好把表格从中间切开。 */
export function questionExcerpt(text: string, max = 80): string {
  return withoutTableRows(text).slice(0, max);
}
