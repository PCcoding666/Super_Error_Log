/**
 * 讲解短视频的脚本格式与校验（纯函数，不碰数据库、不碰网络）。
 * 内容只讲这道题怎么解（2026-12-07 维护者决定）：原题 → 一步一步的详细解题过程（选择题加逐项分析）→ 最终答案。
 * hint 标记可停下思考的问句。学生选交互模式才会等待，口播不念暂停口令。
 * 校验收集全部错误（中文、点名出错的 id/字段），供服务把错误清单回传给模型重试。
 * 客户端用 `import type` 引用这里的类型。
 */
import katex from 'katex';
import { repairLatexEscapes } from '../ai/evidence.js';

export interface ExplainerLine { id: string; say: string; sub: string; hint?: string }
export interface At { line: string; word?: string }
export type DiagramColor = 'ink' | 'orange' | 'blue' | 'green' | 'red';
export interface DiagramCurve {
  kind: 'quadratic' | 'linear' | 'polyline';
  a?: number; b?: number; c?: number;
  domain?: [number, number];
  points?: Array<[number, number]>;
  color?: DiagramColor;
  label?: string;
  at?: At;
}
export interface DiagramSegment {
  from: [number, number];
  to: [number, number];
  style?: 'solid' | 'dashed' | 'arrow';
  color?: DiagramColor;
  label?: string;
  at?: At;
}
export interface DiagramPoint { x: number; y: number; label: string; color?: DiagramColor; at?: At }
export interface DiagramLabel { x: number; y: number; text: string; color?: DiagramColor; at?: At }
export interface DiagramSpec {
  xRange: [number, number];
  yRange: [number, number];
  showAxes: boolean;
  curves: DiagramCurve[];
  segments: DiagramSegment[];
  points: DiagramPoint[];
  labels: DiagramLabel[];
}
export interface SummaryPattern { trigger: string; action: string; at: At }
export interface SummaryKnowledge { chapter: string; point: string; role: string; at: At }
export type ExplainerScene =
  | { type: 'question'; from: string; stem: string; options?: Array<{ label: string; text: string }>; mark?: string }
  | { type: 'steps'; from: string; title?: string; rows: Array<{ tex?: string; text?: string; at: At }>; result?: { text: string; at: At } }
  | { type: 'options'; from: string; items: Array<{ label: string; text: string; ok: boolean; reason: string; at: At }> }
  | { type: 'diagram'; from: string; part?: string; title?: string; diagram: DiagramSpec; rows?: Array<{ tex?: string; text?: string; at: At }>; result?: { text: string; at: At } }
  | { type: 'summary'; from: string; title?: string; patterns: SummaryPattern[]; knowledge: SummaryKnowledge[] };
/** 模型显式声明的小问划分（#331）：diagram 为 true 的小问必须有 part 指向它的 diagram 场景。 */
export interface ExplainerPart { label: string; diagram: boolean }
/** parts 可选：旧脚本（#331 之前生成 / 回放）没有小问声明，照常播放与校验。 */
export interface ExplainerScript { version: 1; title: string; answer: string; parts?: ExplainerPart[]; lines: ExplainerLine[]; scenes: ExplainerScene[] }

const DIAGRAM_COLORS = new Set<DiagramColor>(['ink', 'orange', 'blue', 'green', 'red']);
const DIAGRAM_STYLES = new Set(['solid', 'dashed', 'arrow']);
const DIAGRAM_CURVE_KINDS = new Set(['quadratic', 'linear', 'polyline']);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 10000;
const isPair = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && isNum(v[0]) && isNum(v[1]);
const checkDiagramText = (s: unknown, where: string, errors: string[]): void => {
  if (!isStr(s)) return;
  checkPlain(s, where, errors);
  if (s.includes('$') || s.includes('**')) errors.push(`${where} 不能包含 $ 或 **（diagram 文字请用纯文字与 Unicode 符号）`);
};

const LINE_ID = /^[a-z][0-9]{1,2}$/;
/** say 计字时忽略的标点（全角为主，含英文双引号）；空白另算。 */
const SAY_PUNCT = new Set([...'，。！？、：；“”"（）']);
const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

const cp = (s: string): number => [...s].length;
/** 去掉对象里值为 null 的字段（递归进数组和对象）。 */
const dropNulls = (v: unknown): unknown => (Array.isArray(v) ? v.map(dropNulls)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, dropNulls(x)])) : v);
/** 字幕里的 $$…$$ 改成 $…$。 */
const inlineFormulas = (sub: string): string => sub.replace(/\$\$([^$]+)\$\$/g, (_, tex: string) => '$' + tex + '$');
/** 递归修好字符串里被 JSON 吃掉的 LaTeX 反斜杠（\blacksquare 写成 \b → 退格符，\frac 写成 \f → 换页符）。 */
const repairStrings = (v: unknown): unknown => (typeof v === 'string' ? repairLatexEscapes(v) : Array.isArray(v) ? v.map(repairStrings)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, repairStrings(x)])) : v);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';

/** 一句 say 的「字数」：去掉空白和指定标点后的码点数（规则 4 与 estimateSeconds 共用）。 */
export function sayCodePoints(say: string): number {
  let n = 0;
  for (const ch of say) {
    if (/\s/u.test(ch) || SAY_PUNCT.has(ch)) continue;
    n += 1;
  }
  return n;
}

/**
 * 公式在屏幕上大致显示成的文字（只用来计字，不用来显示）：\text{} 只留里面的字，\frac{a}{b} 算 a/b，\sqrt 算 √，
 * 其他命令（\Delta、\times、\pm）各算 1 个字，^ _ { } 和公式里的空白不算。
 */
export function texDisplayText(tex: string): string {
  let t = tex.replace(/\\(?:left|right|displaystyle)(?![a-zA-Z])/g, '').replace(/\\(?:[,;:! ]|q?quad(?![a-zA-Z]))/g, '')
    .replace(/\\sqrt\s*\[[^\]]*\]/g, '\\sqrt'); // \sqrt[3]{x}：根指数是个小角标，不算字
  for (let i = 0; i < 6; i += 1) {
    const before = t;
    t = t.replace(/\\(?:text|textrm|textbf|textit|textsf|texttt|mathrm|mathbf|mathit|mathsf|mathtt|operatorname|boldsymbol|bm)\s*\{([^{}]*)\}/g, '$1');
    t = t.replace(/\\[dt]?frac\s*(?:\{([^{}]*)\}|([0-9A-Za-z]))\s*(?:\{([^{}]*)\}|([0-9A-Za-z]))/g,
      (_, a1?: string, a2?: string, b1?: string, b2?: string) => `${a1 ?? a2 ?? ''}/${b1 ?? b2 ?? ''}`);
    if (t === before) break;
  }
  return t.replace(/\\sqrt/g, '√').replace(/\\(?:[a-zA-Z]+|.)/g, '·').replace(/[\^_{}\s]/g, '');
}

/**
 * 字幕 sub 在屏幕上显示的字数：$…$ 按 texDisplayText 算（$ 不算），公式外面的 ** 不算，其余每个码点算 1 个字。
 * 和播放器同一个顺序：先认出公式，再在公式外面找 **（公式里的 * 会显示出来）。
 */
export function subDisplayLength(sub: string): number {
  return sub.split(/\$([^$]+)\$/).reduce((n, part, i) => n + (i % 2 === 1 ? cp(texDisplayText(part)) : cp(part.replaceAll('**', ''))), 0);
}

/** 字幕里的公式用和播放器一样的 KaTeX 参数检查（client/src/explainer/text.ts 的 KATEX_OPTS）。 */
const SUB_KATEX = { output: 'mathml', throwOnError: true, strict: 'ignore', trust: false, maxExpand: 100, maxSize: 10 } as const;

/** 字幕里的公式写成 $…$，播放器用 KaTeX 排（和题干、选项一样）：$ 要成对，公式要能排出来，$ 外面不能有 LaTeX 命令。 */
function checkSub(id: string, sub: string, errors: string[]): void {
  const n = subDisplayLength(sub);
  if (n < 1 || n > 36) errors.push(`句子「${id}」的 sub 显示出来必须为 1–36 字，当前 ${n} 字（** 和 $ 不算，公式按显示出来的字算）`);
  if (sub.includes('$$')) { errors.push(`句子「${id}」的 sub「${sub}」里有 $$：字幕里的公式只能写成行内的 $…$`); return; }
  if ((sub.match(/\$/g) ?? []).length % 2 === 1) { errors.push(`句子「${id}」的 sub「${sub}」里 $ 没有成对：公式要写成 $…$`); return; }
  for (const [, tex] of sub.matchAll(/\$([^$]+)\$/g)) {
    // 字幕只有一两行高：方程组、换行（\begin{cases}、\\）会撑破字幕框，这种推导放进画面的 rows。
    if (/\\begin\s*\{|\\\\/.test(tex!)) { errors.push(`句子「${id}」的 sub 里的公式「${tex}」不能换行（方程组、\\begin 环境放进推导行 rows）`); continue; }
    try { katex.renderToString(tex!, SUB_KATEX); }
    catch { errors.push(`句子「${id}」的 sub 里的公式「${tex}」无法用 KaTeX 渲染`); }
  }
  checkPlain(sub, `句子「${id}」的 sub`, errors);
}

/** 收集一个 at 的错误：line 必须存在、落在本场景范围内；word 若给了必须原样出现在那句 say 里。 */
function checkAt(at: unknown, span: [number, number] | null, lineIndex: Map<string, number>, lines: ExplainerLine[], label: string, errors: string[]): void {
  if (!isObj(at)) { errors.push(`${label} 的 at 必须是对象`); return; }
  const line = at.line;
  if (!isStr(line) || !lineIndex.has(line)) { errors.push(`${label} 的 at.line「${String(line)}」不是有效的句子 id`); return; }
  const idx = lineIndex.get(line)!;
  if (span && (idx < span[0] || idx >= span[1])) errors.push(`${label} 的 at.line「${line}」不在本场景范围内`);
  if (at.word !== undefined) {
    if (!isStr(at.word)) errors.push(`${label} 的 at.word 必须是字符串`);
    else {
      const say = lines[idx]?.say ?? '';
      if (!say.includes(at.word)) errors.push(`${label} 的 at.word「${at.word}」没有出现在句子「${line}」的 say 里`);
    }
  }
}

/** \text{…} 这类文字命令里的中文由浏览器按普通文字排（MathML 输出），可以有；公式本体里不能有中文。 */
const TEXT_COMMAND = /\\(?:text|textrm|textbf|mathrm|operatorname)\s*\{[^{}]*\}/g;

function checkTex(tex: unknown, label: string, errors: string[]): void {
  if (!isStr(tex)) { errors.push(`${label} 必须是字符串`); return; }
  if (CJK.test(tex.replace(TEXT_COMMAND, ''))) errors.push(`${label}「${tex}」里的中文必须放在 \\text{} 里`);
  try { katex.renderToString(tex, { throwOnError: true, strict: 'ignore', trust: false, maxExpand: 100 }); }
  catch { errors.push(`${label}「${tex}」无法用 KaTeX 渲染`); }
}

/** 文字字段（text / stem / reason …）按普通文字显示，只有 $…$ 里的才排成公式：$ 外面的 LaTeX 命令会原样露出反斜杠。 */
const BARE_LATEX = /\\(?:[a-zA-Z]+|[,;:! ])/;
function bareLatex(text: string): string | null {
  const m = text.replace(/\$[^$]+\$/g, '').match(BARE_LATEX);
  return m ? m[0] : null;
}
function checkPlain(text: unknown, label: string, errors: string[]): void {
  const found = isStr(text) ? bareLatex(text) : null;
  if (found) errors.push(`${label}「${text as string}」里有 LaTeX 命令 ${found}：文字里的公式要放进 $…$（推导行可以改用 tex）`);
}

const SCENE_TYPES = ['question', 'steps', 'options'] as const;
const TRUE_WORDS = new Set(['对', '正确', '是', 'true', '√', '✓', '✔', 'yes']);
const FALSE_WORDS = new Set(['错', '错误', '不对', '否', 'false', '×', '✗', '✘', 'no']);

/**
 * 修正模型常见的格式偏差，再交给校验（2026-12-02 用真实模型试写 4 道题，0 道一次通过，偏差都是下面这几类）：
 * - 场景写成 {from, question:{…}}：展开成 {type:'question', from, …}；没写 type 时按字段猜；
 * - options 的 ok 写成「对 / 错」：转成布尔值；
 * - 句子上的 pause（旧格式「停 3 秒想一想」）：一律去掉，讲解不停顿；
 * - 推导行把 LaTeX 写进了 text（「\text{规则：…}」，2026-12-07 模拟器验收看到画面露出反斜杠）：整行挪到 tex；
 * - at 指到本场景以外：挪到本场景里最近的一句并去掉 word；word 不在那句 say 里：去掉 word。
 * - 字幕 sub 和场景里的文字：被 JSON 吃掉反斜杠的 LaTeX 命令改回来（repairLatexEscapes）。
 * 除此之外不改内容本身（文字、公式、答案）。输入不是对象或缺 lines/scenes 时原样返回，交给校验报错。
 */
export function normalizeExplainerScript(raw: unknown): unknown {
  if (!isObj(raw) || !Array.isArray(raw.lines) || !Array.isArray(raw.scenes)) return raw;
  // 字幕和画面里的公式：少写一个反斜杠被 JSON 吃成控制字符的，先改回来（和 AI 解答同一个修法；say 是口播，不动）。
  // 取舍：真的制表符、回车后面紧跟字母时也会被当成 \t、\r 改回去（再被校验打回重写），和线上 AI 解答一样，宁可多重写一次，也不让 \times、\text 坏掉。
  // 字幕里的 $$…$$（显示公式）改成行内 $…$：字幕只有一行，播放器只认 $…$。
  const lines = raw.lines.map(line => (isObj(line) ? { ...line, ...(isStr(line.sub) ? { sub: inlineFormulas(repairLatexEscapes(line.sub)) } : {}) } : line)) as unknown[];
  // json_schema 严格模式下用不到的字段写成 null（每个场景都写全九个字段）：场景里的 null 一律当没写，再按场景类型校验。
  const scenes = raw.scenes.map(dropNulls).map(repairStrings).map(scene => {
    if (!isObj(scene)) return scene;
    if (isStr(scene.type)) return { ...scene };
    const nested = SCENE_TYPES.filter(type => isObj(scene[type]));
    if (nested.length === 1) {
      const type = nested[0]!;
      const { [type]: body, ...rest } = scene;
      return { ...rest, ...(body as Record<string, unknown>), type };
    }
    const guessed = isStr(scene.stem) ? 'question' : Array.isArray(scene.rows) ? 'steps'
      : Array.isArray(scene.items) && scene.items.some(item => isObj(item) && 'ok' in item) ? 'options' : undefined;
    return guessed ? { ...scene, type: guessed } : { ...scene };
  }) as unknown[];

  for (const scene of scenes) {
    if (!isObj(scene) || scene.type !== 'options' || !Array.isArray(scene.items)) continue;
    scene.items = scene.items.map(item => {
      if (!isObj(item) || typeof item.ok === 'boolean') return item;
      const word = String(item.ok).trim().toLowerCase();
      return TRUE_WORDS.has(word) ? { ...item, ok: true } : FALSE_WORDS.has(word) ? { ...item, ok: false } : item;
    });
  }

  // 公式里裸写的中文（如 v_共、\\frac{路程}{时间}）包进 \\text{}，已在 \\text{} 里的不动。
  const wrapTex = (tex: unknown): unknown => {
    if (!isStr(tex)) return tex;
    const kept: string[] = [];
    const masked = tex.replace(TEXT_COMMAND, m => { kept.push(m); return `\u0000${kept.length - 1}\u0000`; });
    const wrapped = masked.replace(new RegExp(`(${CJK.source})+`, 'gu'), run => `\\text{${run}}`);
    return wrapped.replace(/\u0000(\d+)\u0000/g, (_, i: string) => kept[Number(i)]!);
  };
  for (const scene of scenes) {
    if (!isObj(scene)) continue;
    if (Array.isArray(scene.rows)) scene.rows = scene.rows.map(row => {
      if (!isObj(row)) return row;
      let fixed: Record<string, unknown> = row;
      if (fixed.tex === undefined && isStr(fixed.text) && bareLatex(fixed.text)) {
        const { text, ...rest } = fixed;
        fixed = { ...rest, tex: (text as string).replace(/\$/g, '') };
      }
      return isStr(fixed.tex) ? { ...fixed, tex: wrapTex(fixed.tex) } : fixed;
    });
  }

  const ids = lines.map(line => (isObj(line) && isStr(line.id) ? line.id : null));
  const indexOf = (id: unknown): number => (isStr(id) ? ids.indexOf(id) : -1);
  const starts = scenes.map(scene => (isObj(scene) ? indexOf(scene.from) : -1));
  const spanOf = (i: number): [number, number] | null => {
    const start = starts[i]!;
    if (start < 0) return null;
    const next = starts.slice(i + 1).find(s => s > start);
    return [start, next ?? lines.length];
  };

  // 不接受模型指定固定停顿时长。交互模式由学生决定何时继续。
  for (const line of lines) if (isObj(line)) delete line.pause;

  const fixAt = (at: unknown, span: [number, number] | null): unknown => {
    if (!isObj(at) || !span) return at;
    let idx = indexOf(at.line);
    if (idx < 0) return at;
    const fixed: Record<string, unknown> = { ...at };
    if (idx < span[0] || idx >= span[1]) {
      idx = Math.min(Math.max(idx, span[0]), span[1] - 1);
      fixed.line = ids[idx];
      delete fixed.word;
    }
    const say = isObj(lines[idx]) && isStr((lines[idx] as Record<string, unknown>).say) ? (lines[idx] as Record<string, unknown>).say as string : '';
    if (fixed.word !== undefined && (!isStr(fixed.word) || !say.includes(fixed.word))) delete fixed.word;
    return fixed;
  };
  scenes.forEach((scene, i) => {
    if (!isObj(scene)) return;
    // #331 复核：非 diagram 场景的 part:"" 当没写（dropNulls 只去 null）；diagram 的 part 空串仍由校验报错。
    if (scene.type !== 'diagram' && scene.part === '') delete scene.part;
    const span = spanOf(i);
    if (Array.isArray(scene.rows)) scene.rows = scene.rows.map(row => (isObj(row) ? { ...row, at: fixAt(row.at, span) } : row));
    if (Array.isArray(scene.items)) scene.items = scene.items.map(item => (isObj(item) ? { ...item, at: fixAt(item.at, span) } : item));
    if (isObj(scene.result)) scene.result = { ...scene.result, at: fixAt(scene.result.at, span) };
    if (isObj(scene.diagram)) {
      const d = { ...scene.diagram };
      for (const k of ['curves', 'segments', 'points', 'labels'] as const) {
        if (Array.isArray(d[k])) d[k] = (d[k] as unknown[]).map(entry => (isObj(entry) && entry.at !== undefined ? { ...entry, at: fixAt(entry.at, span) } : entry));
      }
      scene.diagram = d;
    }
    if (Array.isArray(scene.patterns)) scene.patterns = scene.patterns.map(p => (isObj(p) ? { ...p, at: fixAt(p.at, span) } : p));
    if (Array.isArray(scene.knowledge)) scene.knowledge = scene.knowledge.map(k => (isObj(k) ? { ...k, at: fixAt(k.at, span) } : k));
  });
  // #331：场景里的 part:null 已被 dropNulls 去掉；parts 声明同样容忍 null。旧脚本没有 parts 就不加这个键。
  const parts = Array.isArray(raw.parts) ? dropNulls(raw.parts) : undefined;
  return { ...raw, ...(parts !== undefined ? { parts } : {}), lines, scenes };
}

/** 和解题无关、维护者明确不要的话（停下来想、复习提醒、小挑战）：出现在 say 里就打回让模型重写。 */
const OFF_TOPIC = ['先别往下看', '想三秒', '想 3 秒', '自己想', '暂停', '三天后', '3 天后', '小挑战'];

/**
 * 校验模型脚本。收集全部错误，每条点名出错的 id/字段。
 * 规则：句子 6–40 句、say 合计 100–750 字（提示词要求更窄，这里留余量）；第一个场景是 question，之后至少一个 steps、diagram 或 options；
 * 场景只能是 question / steps / options / diagram / summary；每个 at 落在本场景范围内；不许出现 OFF_TOPIC 里的话。模型多写的 keyPoint 直接丢掉。
 * #331：parts 声明小问划分（旧脚本可缺省）；diagram:true 的小问必须有 part 指向它的 diagram 场景，diagram 场景的 part 必须是声明过的 label。
 */
export function validateExplainerScript(raw: unknown, minQuestions = 0): { ok: true; script: ExplainerScript } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ['脚本必须是一个 JSON 对象'] };
  if (raw.version !== 1) errors.push('version 必须为 1');
  if (!isStr(raw.title) || cp(raw.title) < 1 || cp(raw.title) > 20) errors.push('title 必须为 1–20 字');
  if (!isStr(raw.answer) || !raw.answer.trim()) errors.push('answer 不能为空');
  if (!Array.isArray(raw.lines)) errors.push('lines 必须为数组');
  if (!Array.isArray(raw.scenes)) errors.push('scenes 必须为数组');
  if (errors.length) return { ok: false, errors };

  const linesRaw = raw.lines as unknown[];
  const scenesRaw = raw.scenes as unknown[];

  // ---- parts：按小问声明（#331）。旧脚本没有这个字段，照常通过；写了就要形状合法，覆盖校验在场景之后。 ----
  let parts: ExplainerPart[] | undefined;
  if (raw.parts !== undefined) {
    if (!Array.isArray(raw.parts) || raw.parts.length < 1 || raw.parts.length > 10) errors.push('parts 必须为 1–10 项的小问声明数组');
    else {
      const parsed: ExplainerPart[] = [];
      const partLabels = new Set<string>();
      (raw.parts as unknown[]).forEach((rawPart, i) => {
        const pl = `parts[${i}]`;
        if (!isObj(rawPart) || !isStr(rawPart.label) || !rawPart.label.trim() || typeof rawPart.diagram !== 'boolean') { errors.push(`${pl} 须有非空 label 与布尔值 diagram`); return; }
        if (partLabels.has(rawPart.label)) errors.push(`${pl} 的 label「${rawPart.label}」重复`);
        partLabels.add(rawPart.label);
        parsed.push({ label: rawPart.label, diagram: rawPart.diagram });
      });
      parts = parsed;
    }
  }

  // ---- lines ----
  if (linesRaw.length < 6 || linesRaw.length > 40) errors.push(`lines 句数必须为 6–40，当前 ${linesRaw.length}`);
  const lines: ExplainerLine[] = [];
  const lineIndex = new Map<string, number>();
  const seen = new Set<string>();
  linesRaw.forEach((rawLine, i) => {
    const label = `第 ${i + 1} 句`;
    if (!isObj(rawLine)) { errors.push(`${label} 必须是对象`); return; }
    const id = rawLine.id;
    if (!isStr(id) || !LINE_ID.test(id)) { errors.push(`${label} 的 id「${String(id)}」不合法（须为段首字母+序号，如 s1）`); return; }
    if (seen.has(id)) errors.push(`句子 id「${id}」重复`);
    seen.add(id);
    lineIndex.set(id, lines.length);
    const say = rawLine.say, sub = rawLine.sub;
    if (!isStr(say) || cp(say) < 2 || cp(say) > 60) errors.push(`句子「${id}」的 say 必须为 2–60 字`);
    if (!isStr(sub)) errors.push(`句子「${id}」的 sub 必须是字符串`);
    else checkSub(id, sub, errors);
    if (rawLine.pause !== undefined) errors.push(`句子「${id}」不能有 pause：讲解不停顿`);
    const offTopic = isStr(say) ? OFF_TOPIC.find(word => say.includes(word)) : undefined;
    if (offTopic) errors.push(`句子「${id}」里有「${offTopic}」：不要念暂停口令，不要提复习或小挑战，只讲这道题怎么解`);
    const hint = rawLine.hint;
    if (hint != null) {
      if (!isStr(hint) || !hint.trim() || cp(hint) > 60) errors.push(`句子「${id}」的 hint 应为 1–60 字的提示或 null`);
      if (i === linesRaw.length - 1 || !isStr(say) || !/[？?]$/.test(say.trim()) || !isStr(sub) || !/[？?]$/.test(sub.trim())) {
        errors.push(`句子「${id}」有 hint，口播和字幕都应以问号结尾并在后面讲理由`);
      }
    }
    lines.push({ id, say: isStr(say) ? say : '', sub: isStr(sub) ? sub : '', ...(isStr(hint) && { hint: hint.trim() }) });
  });

  if (lines.filter(line => line.hint).length < minQuestions) {
    errors.push(`请为 nextSteps 中的每个小问安排带 hint 的提问句，至少 ${minQuestions} 处，理由从下一句开始`);
  }

  // ---- say 合计字数 ----
  const totalSay = lines.reduce((sum, l) => sum + sayCodePoints(l.say), 0);
  if (totalSay < 100 || totalSay > 750) errors.push(`所有 say 合计字数必须为 100–750，当前 ${totalSay}`);

  // ---- scenes 结构 ----
  // 上限 12（#331 复核）：10 个小问全要图时 question + 10 个 diagram + 结尾 summary 也要放得下。
  if (scenesRaw.length < 2 || scenesRaw.length > 12) errors.push(`scenes 场景数必须为 2–12，当前 ${scenesRaw.length}`);
  const scenes: ExplainerScene[] = [];
  const fromIdx: number[] = [];
  scenesRaw.forEach((rawScene, i) => {
    const label = `第 ${i + 1} 个场景`;
    if (!isObj(rawScene)) { errors.push(`${label} 必须是对象`); fromIdx.push(-1); return; }
    const type = rawScene.type;
    const from = rawScene.from;
    if (!isStr(from) || !lineIndex.has(from)) { errors.push(`${label} 的 from「${String(from)}」不是有效的句子 id`); fromIdx.push(-1); }
    else fromIdx.push(lineIndex.get(from)!);
    if (parts && type !== 'diagram' && rawScene.part !== undefined) errors.push(`${label} 非 diagram 场景的 part 必须为 null（只有 diagram 场景按小问配图）`);
    // 逐类型校验字段，并收集 at / tex。
    if (type === 'question') {
      if (!isStr(rawScene.stem)) errors.push(`${label} question 的 stem 必须是字符串`);
      if (rawScene.options !== undefined) {
        if (!Array.isArray(rawScene.options)) errors.push(`${label} question 的 options 必须为数组`);
        else rawScene.options.forEach((opt, j) => {
          if (!isObj(opt) || !isStr(opt.label) || !isStr(opt.text)) errors.push(`${label} question 的 options[${j}] 须有 label/text`);
        });
      }
      if (rawScene.mark !== undefined && !isStr(rawScene.mark)) errors.push(`${label} question 的 mark 必须是字符串`);
      checkPlain(rawScene.stem, `${label} question 的 stem`, errors);
      if (Array.isArray(rawScene.options)) rawScene.options.forEach((opt, j) => { if (isObj(opt)) checkPlain(opt.text, `${label} question 的 options[${j}]`, errors); });
      scenes.push({ type: 'question', from: isStr(from) ? from : '', stem: isStr(rawScene.stem) ? rawScene.stem : '', ...(Array.isArray(rawScene.options) ? { options: rawScene.options as Array<{ label: string; text: string }> } : {}), ...(isStr(rawScene.mark) ? { mark: rawScene.mark } : {}) });
    } else if (type === 'steps') {
      if (rawScene.title !== undefined && !isStr(rawScene.title)) errors.push(`${label} steps 的 title 必须是字符串`);
      if (!Array.isArray(rawScene.rows)) errors.push(`${label} steps 的 rows 必须为数组`);
      else if (rawScene.rows.length < 1 || rawScene.rows.length > 6) errors.push(`${label} steps 的 rows 必须为 1–6 行，当前 ${rawScene.rows.length} 行（超过就拆成两个 steps 场景）`);
      const rows: Array<{ tex?: string; text?: string; at: At }> = [];
      if (Array.isArray(rawScene.rows)) rawScene.rows.forEach((row, j) => {
        const rl = `${label} steps rows[${j}]`;
        if (!isObj(row)) { errors.push(`${rl} 必须是对象`); return; }
        if (row.tex === undefined && row.text === undefined) errors.push(`${rl} 须有 tex 或 text`);
        if (row.tex !== undefined) checkTex(row.tex, `${rl} 的 tex`, errors);
        if (row.text !== undefined && !isStr(row.text)) errors.push(`${rl} 的 text 必须是字符串`);
        checkPlain(row.text, `${rl} 的 text`, errors);
        rows.push({ ...(isStr(row.tex) ? { tex: row.tex } : {}), ...(isStr(row.text) ? { text: row.text } : {}), at: row.at as At });
      });
      let result: { text: string; at: At } | undefined;
      if (rawScene.result !== undefined) {
        if (!isObj(rawScene.result) || !isStr(rawScene.result.text)) errors.push(`${label} steps 的 result 须有 text`);
        else { result = { text: rawScene.result.text, at: rawScene.result.at as At }; checkPlain(rawScene.result.text, `${label} steps 的 result`, errors); }
      }
      scenes.push({ type: 'steps', from: isStr(from) ? from : '', ...(isStr(rawScene.title) ? { title: rawScene.title } : {}), rows, ...(result ? { result } : {}) });
    } else if (type === 'options') {
      if (!Array.isArray(rawScene.items)) errors.push(`${label} options 的 items 必须为数组`);
      const items: Array<{ label: string; text: string; ok: boolean; reason: string; at: At }> = [];
      if (Array.isArray(rawScene.items)) rawScene.items.forEach((item, j) => {
        const il = `${label} options items[${j}]`;
        if (!isObj(item) || !isStr(item.label) || !isStr(item.text) || typeof item.ok !== 'boolean' || !isStr(item.reason)) { errors.push(`${il} 须有 label/text/ok/reason`); return; }
        if (cp(item.reason) > 40) errors.push(`${il} 的 reason 不能超过 40 字`);
        checkPlain(item.text, `${il} 的 text`, errors);
        checkPlain(item.reason, `${il} 的 reason`, errors);
        items.push({ label: item.label, text: item.text, ok: item.ok, reason: item.reason, at: item.at as At });
      });
      scenes.push({ type: 'options', from: isStr(from) ? from : '', items });
    } else if (type === 'diagram') {
      if (rawScene.title !== undefined && !isStr(rawScene.title)) errors.push(`${label} diagram 的 title 必须是字符串`);
      const d = rawScene.diagram;
      if (!isObj(d)) {
        errors.push(`${label} diagram 缺少 diagram 对象`);
      } else {
        if (!isPair(d.xRange) || d.xRange[0] >= d.xRange[1]) errors.push(`${label} diagram 的 xRange 必须是递增二元组 [min, max]`);
        if (!isPair(d.yRange) || d.yRange[0] >= d.yRange[1]) errors.push(`${label} diagram 的 yRange 必须是递增二元组 [min, max]`);
        if (typeof d.showAxes !== 'boolean') errors.push(`${label} diagram 的 showAxes 必须是布尔值`);
        const curves: DiagramCurve[] = [];
        if (d.curves !== undefined && !Array.isArray(d.curves)) errors.push(`${label} diagram 的 curves 必须是数组`);
        else if (Array.isArray(d.curves)) {
          if (d.curves.length > 6) errors.push(`${label} diagram 的 curves 最多 6 条`);
          d.curves.forEach((rawC, j) => {
            const cl = `${label} diagram curves[${j}]`;
            if (!isObj(rawC) || !isStr(rawC.kind) || !DIAGRAM_CURVE_KINDS.has(rawC.kind)) { errors.push(`${cl} 的 kind 只能是 quadratic、linear、polyline`); return; }
            if (rawC.color !== undefined && (!isStr(rawC.color) || !DIAGRAM_COLORS.has(rawC.color as DiagramColor))) errors.push(`${cl} 的 color 不合法`);
            if (rawC.label !== undefined) { if (!isStr(rawC.label)) errors.push(`${cl} 的 label 必须是字符串`); else checkDiagramText(rawC.label, `${cl} 的 label`, errors); }
            if (rawC.domain !== undefined && (!isPair(rawC.domain) || rawC.domain[0] >= rawC.domain[1])) errors.push(`${cl} 的 domain 必须是递增二元组`);
            if (rawC.kind === 'quadratic' && (!isNum(rawC.a) || !isNum(rawC.b) || !isNum(rawC.c))) errors.push(`${cl} quadratic 必须给出有限数字 a、b、c`);
            if (rawC.kind === 'linear' && (!isNum(rawC.a) || !isNum(rawC.b))) errors.push(`${cl} linear 必须给出有限数字 a、b`);
            if (rawC.kind === 'polyline' && (!Array.isArray(rawC.points) || rawC.points.length < 2 || rawC.points.length > 60 || !rawC.points.every(isPair))) errors.push(`${cl} polyline 的 points 必须为 2–60 个二维坐标`);
            curves.push({
              kind: rawC.kind as DiagramCurve['kind'],
              ...(isNum(rawC.a) ? { a: rawC.a } : {}), ...(isNum(rawC.b) ? { b: rawC.b } : {}), ...(isNum(rawC.c) ? { c: rawC.c } : {}),
              ...(isPair(rawC.domain) ? { domain: rawC.domain } : {}),
              ...(Array.isArray(rawC.points) && rawC.points.every(isPair) ? { points: rawC.points } : {}),
              ...(isStr(rawC.color) ? { color: rawC.color as DiagramColor } : {}),
              ...(isStr(rawC.label) ? { label: rawC.label } : {}),
              ...(rawC.at !== undefined ? { at: rawC.at as At } : {}),
            });
          });
        }
        const segments: DiagramSegment[] = [];
        if (d.segments !== undefined && !Array.isArray(d.segments)) errors.push(`${label} diagram 的 segments 必须是数组`);
        else if (Array.isArray(d.segments)) {
          if (d.segments.length > 16) errors.push(`${label} diagram 的 segments 最多 16 条`);
          d.segments.forEach((rawS, j) => {
            const sl = `${label} diagram segments[${j}]`;
            if (!isObj(rawS) || !isPair(rawS.from) || !isPair(rawS.to)) { errors.push(`${sl} 必须有合法二维坐标 from、to`); return; }
            if (rawS.style !== undefined && (!isStr(rawS.style) || !DIAGRAM_STYLES.has(rawS.style))) errors.push(`${sl} 的 style 只能是 solid、dashed、arrow`);
            if (rawS.color !== undefined && (!isStr(rawS.color) || !DIAGRAM_COLORS.has(rawS.color as DiagramColor))) errors.push(`${sl} 的 color 不合法`);
            if (rawS.label !== undefined) { if (!isStr(rawS.label)) errors.push(`${sl} 的 label 必须是字符串`); else checkDiagramText(rawS.label, `${sl} 的 label`, errors); }
            segments.push({
              from: rawS.from, to: rawS.to,
              ...(isStr(rawS.style) ? { style: rawS.style as DiagramSegment['style'] } : {}),
              ...(isStr(rawS.color) ? { color: rawS.color as DiagramColor } : {}),
              ...(isStr(rawS.label) ? { label: rawS.label } : {}),
              ...(rawS.at !== undefined ? { at: rawS.at as At } : {}),
            });
          });
        }
        const points: DiagramPoint[] = [];
        if (d.points !== undefined && !Array.isArray(d.points)) errors.push(`${label} diagram 的 points 必须是数组`);
        else if (Array.isArray(d.points)) {
          if (d.points.length > 16) errors.push(`${label} diagram 的 points 最多 16 个`);
          d.points.forEach((rawP, j) => {
            const pl = `${label} diagram points[${j}]`;
            if (!isObj(rawP) || !isNum(rawP.x) || !isNum(rawP.y) || !isStr(rawP.label) || !rawP.label.trim()) { errors.push(`${pl} 须有有限数字 x、y 与非空 label`); return; }
            if (rawP.color !== undefined && (!isStr(rawP.color) || !DIAGRAM_COLORS.has(rawP.color as DiagramColor))) errors.push(`${pl} 的 color 不合法`);
            checkDiagramText(rawP.label, `${pl} 的 label`, errors);
            points.push({
              x: rawP.x, y: rawP.y, label: rawP.label,
              ...(isStr(rawP.color) ? { color: rawP.color as DiagramColor } : {}),
              ...(rawP.at !== undefined ? { at: rawP.at as At } : {}),
            });
          });
        }
        const labels: DiagramLabel[] = [];
        if (d.labels !== undefined && !Array.isArray(d.labels)) errors.push(`${label} diagram 的 labels 必须是数组`);
        else if (Array.isArray(d.labels)) {
          if (d.labels.length > 12) errors.push(`${label} diagram 的 labels 最多 12 个`);
          d.labels.forEach((rawL, j) => {
            const ll = `${label} diagram labels[${j}]`;
            if (!isObj(rawL) || !isNum(rawL.x) || !isNum(rawL.y) || !isStr(rawL.text) || !rawL.text.trim()) { errors.push(`${ll} 须有有限数字 x、y 与非空 text`); return; }
            if (rawL.color !== undefined && (!isStr(rawL.color) || !DIAGRAM_COLORS.has(rawL.color as DiagramColor))) errors.push(`${ll} 的 color 不合法`);
            checkDiagramText(rawL.text, `${ll} 的 text`, errors);
            labels.push({
              x: rawL.x, y: rawL.y, text: rawL.text,
              ...(isStr(rawL.color) ? { color: rawL.color as DiagramColor } : {}),
              ...(rawL.at !== undefined ? { at: rawL.at as At } : {}),
            });
          });
        }
        if (curves.length + segments.length + points.length + labels.length === 0) errors.push(`${label} diagram 至少要有一个图元（curves/segments/points/labels）`);
        const rows: Array<{ tex?: string; text?: string; at: At }> = [];
        if (rawScene.rows !== undefined) {
          if (!Array.isArray(rawScene.rows)) errors.push(`${label} diagram 的 rows 必须为数组`);
          else if (rawScene.rows.length > 3) errors.push(`${label} diagram 的 rows 最多 3 行`);
          else rawScene.rows.forEach((row, j) => {
            const rl = `${label} diagram rows[${j}]`;
            if (!isObj(row)) { errors.push(`${rl} 必须是对象`); return; }
            if (row.tex === undefined && row.text === undefined) errors.push(`${rl} 须有 tex 或 text`);
            if (row.tex !== undefined) checkTex(row.tex, `${rl} 的 tex`, errors);
            if (row.text !== undefined && !isStr(row.text)) errors.push(`${rl} 的 text 必须是字符串`);
            checkPlain(row.text, `${rl} 的 text`, errors);
            rows.push({ ...(isStr(row.tex) ? { tex: row.tex } : {}), ...(isStr(row.text) ? { text: row.text } : {}), at: row.at as At });
          });
        }
        let result: { text: string; at: At } | undefined;
        if (rawScene.result !== undefined) {
          if (!isObj(rawScene.result) || !isStr(rawScene.result.text)) errors.push(`${label} diagram 的 result 须有 text`);
          else { result = { text: rawScene.result.text, at: rawScene.result.at as At }; checkPlain(rawScene.result.text, `${label} diagram 的 result`, errors); }
        }
        const diagram: DiagramSpec = {
          xRange: isPair(d.xRange) ? d.xRange : [-5, 5],
          yRange: isPair(d.yRange) ? d.yRange : [-5, 5],
          showAxes: Boolean(d.showAxes),
          curves, segments, points, labels,
        };
        scenes.push({ type: 'diagram', from: isStr(from) ? from : '', ...(isStr(rawScene.part) ? { part: rawScene.part } : {}), ...(isStr(rawScene.title) ? { title: rawScene.title } : {}), diagram, ...(rows.length ? { rows } : {}), ...(result ? { result } : {}) });
      }
    } else if (type === 'summary') {
      if (rawScene.title !== undefined && !isStr(rawScene.title)) errors.push(`${label} summary 的 title 必须是字符串`);
      const patterns: SummaryPattern[] = [];
      if (!Array.isArray(rawScene.patterns) || rawScene.patterns.length < 1 || rawScene.patterns.length > 3) {
        errors.push(`${label} summary 的 patterns 必须为 1–3 条`);
      } else {
        rawScene.patterns.forEach((rawP, j) => {
          const pl = `${label} summary patterns[${j}]`;
          if (!isObj(rawP) || !isStr(rawP.trigger) || !rawP.trigger.trim() || !isStr(rawP.action) || !rawP.action.trim()) {
            errors.push(`${pl} 须有非空 trigger 与 action`);
            return;
          }
          checkPlain(rawP.trigger, `${pl} 的 trigger`, errors);
          checkPlain(rawP.action, `${pl} 的 action`, errors);
          patterns.push({ trigger: rawP.trigger, action: rawP.action, at: rawP.at as At });
        });
      }
      const knowledge: SummaryKnowledge[] = [];
      if (!Array.isArray(rawScene.knowledge) || rawScene.knowledge.length < 1 || rawScene.knowledge.length > 3) {
        errors.push(`${label} summary 的 knowledge 必须为 1–3 条`);
      } else {
        rawScene.knowledge.forEach((rawK, j) => {
          const kl = `${label} summary knowledge[${j}]`;
          if (!isObj(rawK) || !isStr(rawK.chapter) || !rawK.chapter.trim() || !isStr(rawK.point) || !rawK.point.trim() || !isStr(rawK.role) || !rawK.role.trim()) {
            errors.push(`${kl} 须有非空 chapter、point 与 role`);
            return;
          }
          checkPlain(rawK.chapter, `${kl} 的 chapter`, errors);
          checkPlain(rawK.point, `${kl} 的 point`, errors);
          checkPlain(rawK.role, `${kl} 的 role`, errors);
          knowledge.push({ chapter: rawK.chapter, point: rawK.point, role: rawK.role, at: rawK.at as At });
        });
      }
      scenes.push({ type: 'summary', from: isStr(from) ? from : '', ...(isStr(rawScene.title) ? { title: rawScene.title } : {}), patterns, knowledge });
    } else {
      errors.push(`${label} 的 type「${String(type)}」不合法（只能是 question、steps、options、diagram、summary）`);
    }
  });

  // from 必须按句子顺序严格递增；第一个场景从第一句开始且为 question；后面至少有一个讲解场景。
  for (let i = 1; i < fromIdx.length; i += 1) {
    if (fromIdx[i]! >= 0 && fromIdx[i - 1]! >= 0 && fromIdx[i]! <= fromIdx[i - 1]!) errors.push(`第 ${i + 1} 个场景的 from 必须晚于前一个场景（场景顺序要和句子顺序一致）`);
  }
  if (scenes.length && (scenes[0]!.type !== 'question' || fromIdx[0] !== 0)) errors.push('第一个场景必须是 question，且 from 为第一句');
  if (scenes.length && !scenes.some(s => s.type === 'steps' || s.type === 'options' || s.type === 'diagram')) errors.push('至少要有一个 steps、diagram 或 options 场景讲解题过程');

  // 每个场景的跨度 [from, 下一个场景的 from)，最后一个到结尾。
  const spans: Array<[number, number] | null> = scenes.map((_, i) => {
    const start = fromIdx[i]!;
    if (start < 0) return null;
    const end = i + 1 < fromIdx.length && fromIdx[i + 1]! >= 0 ? fromIdx[i + 1]! : lines.length;
    return [start, end];
  });

  // ---- 每个 at 落在本场景范围内 ----
  scenes.forEach((scene, i) => {
    const span = spans[i] ?? null;
    const label = `第 ${i + 1} 个场景`;
    if (scene.type === 'steps') {
      scene.rows.forEach((row, j) => checkAt(row.at, span, lineIndex, lines, `${label} steps rows[${j}]`, errors));
      if (scene.result) checkAt(scene.result.at, span, lineIndex, lines, `${label} steps result`, errors);
    } else if (scene.type === 'options') {
      scene.items.forEach((item, j) => checkAt(item.at, span, lineIndex, lines, `${label} options items[${j}]`, errors));
    } else if (scene.type === 'diagram') {
      scene.diagram.curves.forEach((c, j) => { if (c.at) checkAt(c.at, span, lineIndex, lines, `${label} diagram curves[${j}]`, errors); });
      scene.diagram.segments.forEach((s, j) => { if (s.at) checkAt(s.at, span, lineIndex, lines, `${label} diagram segments[${j}]`, errors); });
      scene.diagram.points.forEach((p, j) => { if (p.at) checkAt(p.at, span, lineIndex, lines, `${label} diagram points[${j}]`, errors); });
      scene.diagram.labels.forEach((l, j) => { if (l.at) checkAt(l.at, span, lineIndex, lines, `${label} diagram labels[${j}]`, errors); });
      scene.rows?.forEach((row, j) => checkAt(row.at, span, lineIndex, lines, `${label} diagram rows[${j}]`, errors));
      if (scene.result) checkAt(scene.result.at, span, lineIndex, lines, `${label} diagram result`, errors);
    } else if (scene.type === 'summary') {
      scene.patterns.forEach((p, j) => checkAt(p.at, span, lineIndex, lines, `${label} summary patterns[${j}]`, errors));
      scene.knowledge.forEach((k, j) => checkAt(k.at, span, lineIndex, lines, `${label} summary knowledge[${j}]`, errors));
    }
  });

  // ---- 按小问的 diagram 覆盖（#331）：声明要图的小问必须真有图，图必须挂在声明过的小问上。 ----
  if (parts) {
    const declared = new Set(parts.map(part => part.label));
    scenes.forEach((scene, i) => {
      if (scene.type !== 'diagram') return;
      const label = `第 ${i + 1} 个场景`;
      if (!scene.part || !declared.has(scene.part)) errors.push(`${label} diagram 的 part「${String(scene.part)}」必须是 parts 里声明的小问 label`);
    });
    for (const part of parts) {
      if (part.diagram && !scenes.some(scene => scene.type === 'diagram' && scene.part === part.label)) {
        errors.push(`小问「${part.label}」声明需要图示（diagram: true），但没有 part 为「${part.label}」的 diagram 场景`);
      }
    }
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, script: { version: 1, title: raw.title as string, answer: raw.answer as string, ...(parts ? { parts } : {}), lines, scenes } };
}

/** 上标数字：x² 和 LaTeX 的 x^2 要算同一个写法（NFKC 会把 ² 变成 2，先换成 ^2）。 */
const SUPERSCRIPT: Record<string, string> = { '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9', '⁻': '-', '⁺': '+' };
/** 常见 LaTeX 符号命令换成对应字符；不认识的命令原样留下（宁可判不一致，也不乱猜）。 */
const LATEX_SYMBOL: Record<string, string> = {
  times: '×', cdot: '×', div: '÷', pm: '±', le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠',
  pi: 'π', alpha: 'α', beta: 'β', theta: 'θ', circ: '°', degree: '°', infty: '∞',
};
/** 单个数字/字母串原样，带运算的加括号：\frac{1}{2+3} 要变成 1/(2+3)，不能变成 1/2+3。 */
const group = (x: string): string => (/^-?[\p{L}\p{N}.√]+$/u.test(x) ? x : `(${x})`);

/**
 * AI 解答的答案常写成 LaTeX（$200\ \text{m}$、$\frac{2\sqrt{3}}{3}$、$x^{2}$），讲解脚本常写成普通文字（200 m、2√3/3、x²）。
 * 先把 LaTeX 化成普通文字写法再比较（2026-12-07 模拟器验收发现：带单位的答案全被判成不一致，讲解永远生成不了）。
 */
function plainAnswer(s: string): string {
  let t = s.replace(/\$/g, '').replace(/\\(?:left|right)(?![a-zA-Z])/g, '');
  t = t.replace(/\\(?:[,;:! ]|q?quad(?![a-zA-Z]))/g, ' ').replace(/\\%/g, '%');
  for (let i = 0; i < 6; i += 1) {
    const before = t;
    t = t.replace(/\\(?:text|textrm|mathrm|mathbf|mathit|operatorname|boldsymbol)\s*\{([^{}]*)\}/g, '$1');
    // 参数可以带花括号，也可以是单个数字/字母（\frac12、\sqrt2 是常见简写；独立审查发现原先认不出，讲解永远对不上）。
    t = t.replace(/\\sqrt\s*(?:\{([^{}]*)\}|([0-9A-Za-z]))/g, (_, x?: string, y?: string) => `√${group(x ?? y ?? '')}`);
    t = t.replace(/\\[dt]?frac\s*(?:\{([^{}]*)\}|([0-9A-Za-z]))\s*(?:\{([^{}]*)\}|([0-9A-Za-z]))/g,
      (_, a1?: string, a2?: string, b1?: string, b2?: string) => `${group(a1 ?? a2 ?? '')}/${group(b1 ?? b2 ?? '')}`);
    t = t.replace(/\^\s*\{([^{}]*)\}/g, (_, x: string) => `^${group(x)}`);
    if (t === before) break;
  }
  t = t.replace(/\\([a-zA-Z]+)/g, (m, name: string) => LATEX_SYMBOL[name] ?? m);
  t = t.replace(/\^\s*°/g, '°');
  t = t.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺]+/g, run => `^${group([...run].map(ch => SUPERSCRIPT[ch]).join(''))}`);
  return t.replace(/·/g, '×');
}

/**
 * 答案归一化：先把 LaTeX 化成普通写法（plainAnswer），再 NFKC、小写，各种减号统一成「-」，「、」当逗号，再去掉空白和其他标点/符号。
 * 会改变意思的符号必须保留：- + × ÷ * ^ ( ) [ ] { } . ± √ / = < > ≤ ≥ ≠ % : ° , ;（独立补测试、独立审查和 Codex 审查发现旧版把
 * -1 和 1、1.5 和 15、a<2 和 a≤2、1/2+3 和 1/(2+3)、23 和 2^3、50 和 50%、12 和 1:2、30 和 30°、(1,2) 和 (12) 判成一致）。
 */
function normalizeAnswer(s: string): string {
  return plainAnswer(s).normalize('NFKC').toLowerCase().replace(/[−–—‐]/g, '-').replace(/、/g, ',').replace(/∶/g, ':')
    .replace(/[^\p{L}\p{N}\-+*×÷^()[\]{}±√/.=<>≤≥≠%:°,;]/gu, '');
}
/** 「完整词」的边界：前后紧挨着这些字符就不算完整词（12 不算 120 的一部分，1 不算 -1 的一部分，50 不算 50% 的一部分）。 */
const TOKEN_BOUNDARY = /[0-9a-z.\-+*×÷^()[\]{}±√/%°]/;
/**
 * 从原始答案文本里取出选择题选项字母（小写、已去重）：
 * - 仅认大写 A–H，避免把小写函数 f(x) / g(x) 当成选项；
 * - 支持「B」「BD」「A、C」「选 B」「B 选项」「A. 1.26×10⁵J」「A（$1.26 \times 10^5\ \text{J}$）」「A：内容」；
 * - 括号补充值须到结尾且不能是纯单字母函数参数如 F(x)，拒绝多小问（(1) A (2) B）和代数式（AB = 5、F(x) = x + 1）。
 */
export function optionLetters(raw: string): string | null {
  const t = raw.replace(/\*\*/g, '').trim().replace(/[。.]+$/, '').trim();
  if (!t || /[（(]\s*[1-9一二三四]\s*[)）]|[①②③④⑤]/.test(t)) return null;
  const m = t.match(/^(?:选项|选)?\s*\$?([A-H](?:\s*[、,，和与及或]?\s*[A-H])*)\$?\s*(?:选项|项)?(?:\s*(?:[.．:：、]|(?:（([^（）]+)）|\(([^()]+)\))\s*$)|$)/);
  if (!m) return null;
  const paren = (m[2] ?? m[3] ?? '').trim();
  if (paren && /^[a-z]$/i.test(paren)) return null;
  const letters = [...new Set(m[1]!.match(/[A-H]/g) ?? [])];
  if (!letters.length || letters.length > 4) return null;
  return letters.join('').toLowerCase();
}

/**
 * 脚本答案是否与 AI 解答答案一致。
 * 归一化后相等即一致；解答答案是选项（「B」「BD」「A．选项内容」「A（1.26×10⁵J）」）时按字母集合比较；
 * 否则只有当解答答案把脚本答案作为「完整词」包含（前后字符都不在 TOKEN_BOUNDARY 里），并且解答答案剩下的部分没有数字、没有「或」
 * 才一致：x=-3 只写 -3 可以；x=2或x=-2 只写 x=2、a=2,b=3 只写 a=2 都是不完整的答案（独立审查发现原先判成一致）。
 */
export function answersMatch(scriptAnswer: string, insightAnswer: string): boolean {
  const a = normalizeAnswer(scriptAnswer);
  const b = normalizeAnswer(insightAnswer);
  if (a === b) return !!a;
  if (!a) return false;
  const insightOption = optionLetters(insightAnswer);
  if (insightOption) {
    const scriptOption = optionLetters(scriptAnswer);
    if (!scriptOption) return false;
    const sa = new Set([...scriptOption]), sb = new Set([...insightOption]);
    return sa.size === sb.size && [...sa].every(ch => sb.has(ch));
  }
  let idx = b.indexOf(a);
  while (idx !== -1) {
    const before = idx > 0 ? b[idx - 1]! : '';
    const after = idx + a.length < b.length ? b[idx + a.length]! : '';
    const rest = b.slice(0, idx) + b.slice(idx + a.length);
    if (!TOKEN_BOUNDARY.test(before) && !TOKEN_BOUNDARY.test(after) && !/[0-9]|或/.test(rest)) return true;
    idx = b.indexOf(a, idx + 1);
  }
  return false;
}

/** 估算时长（秒）：say 字数 / 4.4 + 句数 × 0.2 + 场景数 × 0.35 + 2.85。4.4 字/秒是 2026-12-02 实测的 CosyVoice longanyang、语速 1.15（C-68：401 字配音 91 秒）。 */
export function estimateSeconds(script: ExplainerScript): number {
  const say = script.lines.reduce((sum, l) => sum + sayCodePoints(l.say), 0);
  return say / 4.4 + script.lines.length * 0.2 + script.scenes.length * 0.35 + 2.85;
}
