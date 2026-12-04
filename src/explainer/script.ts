/**
 * 讲解短视频的脚本格式与校验（纯函数，不碰数据库、不碰网络）。
 * 模型只写「主体」脚本；结尾「3 天后再做一遍」的三句和一个 ending 场景由系统 appendEnding 添加。
 * 校验收集全部错误（中文、点名出错的 id/字段），供服务把错误清单回传给模型重试。
 * 客户端日后用 `import type` 引用这里的类型。
 */
import katex from 'katex';

export interface ExplainerLine { id: string; say: string; sub: string; pause?: 3 }
export interface At { line: string; word?: string }
export type ExplainerScene =
  | { type: 'question'; from: string; stem: string; options?: Array<{ label: string; text: string }>; mark?: string }
  | { type: 'steps'; from: string; title?: string; rows: Array<{ tex?: string; text?: string; at: At }>; result?: { text: string; at: At } }
  | { type: 'options'; from: string; items: Array<{ label: string; text: string; ok: boolean; reason: string; at: At }> }
  | { type: 'traps'; from: string; items: Array<{ title: string; tex?: string; why: string; at: At }> }
  | { type: 'challenge'; from: string; question: string; answer: string; work?: string; at: At }
  | { type: 'ending'; from: string; prompt: string };
export interface ExplainerScript { version: 1; title: string; answer: string; keyPoint?: { text: string; at: At }; lines: ExplainerLine[]; scenes: ExplainerScene[] }

/** 系统结尾：模型绝不写这三句和这个场景，也不许用 e1/e2/e3 这几个 id。 */
export const ENDING_LINES: ExplainerLine[] = [
  { id: 'e1', say: '三天后，这道题还会回来找你。', sub: '**3 天后**，这道题还会回来找你' },
  { id: 'e2', say: '到时候不看视频，独立做对，才算真的会了。', sub: '到时候不看视频、独立做对，才算真的会了' },
  { id: 'e3', say: '现在，用你自己的话写一句：这道题，我当初卡在哪一步？', sub: '现在用自己的话写一句：这道题，我当初卡在哪一步？' },
];
export const ENDING_SCENE: ExplainerScene = { type: 'ending', from: 'e1', prompt: '这道题，我当初卡在哪一步？' };
const ENDING_PROMPT = '这道题，我当初卡在哪一步？';
const ENDING_IDS = new Set(['e1', 'e2', 'e3']);
const LINE_ID = /^[a-z][0-9]{1,2}$/;
/** say 计字时忽略的标点（全角为主，含英文双引号）；空白另算。 */
const SAY_PUNCT = new Set([...'，。！？、：；“”"（）']);
const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

const cp = (s: string): number => [...s].length;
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

/** sub 的字数：去掉 ** 标记后的码点数。 */
function subCodePoints(sub: string): number {
  return cp(sub.replaceAll('**', ''));
}

function isCanonicalEndingLine(line: unknown, expected: ExplainerLine): boolean {
  return isObj(line) && line.id === expected.id && line.say === expected.say && line.sub === expected.sub && line.pause === undefined;
}
function isCanonicalEndingScene(scene: unknown): boolean {
  return isObj(scene) && scene.type === 'ending' && scene.from === 'e1' && scene.prompt === ENDING_PROMPT;
}

/** 若脚本以「系统结尾」收尾，把它剥离出来，剩下的才是模型主体。返回 null 表示没有规范结尾。 */
function stripCanonicalEnding(lines: unknown[], scenes: unknown[]): { lines: unknown[]; scenes: unknown[] } | null {
  if (scenes.length < 1 || lines.length < 3) return null;
  const lastScene = scenes[scenes.length - 1];
  if (!isCanonicalEndingScene(lastScene)) return null;
  const tail = lines.slice(-3);
  if (!ENDING_LINES.every((expected, i) => isCanonicalEndingLine(tail[i], expected))) return null;
  return { lines: lines.slice(0, -3), scenes: scenes.slice(0, -1) };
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

const SCENE_TYPES = ['question', 'steps', 'options', 'traps', 'challenge'] as const;
const TRUE_WORDS = new Set(['对', '正确', '是', 'true', '√', '✓', '✔', 'yes']);
const FALSE_WORDS = new Set(['错', '错误', '不对', '否', 'false', '×', '✗', '✘', 'no']);

/**
 * 修正模型常见的格式偏差，再交给校验（2026-12-02 用真实模型试写 4 道题，0 道一次通过，偏差都是下面这几类）：
 * - 场景写成 {from, question:{…}}：展开成 {type:'question', from, …}；没写 type 时按字段猜；
 * - options 的 ok 写成「对 / 错」：转成布尔值；
 * - pause：不信模型，固定放在 question 场景最后一句和 challenge 场景第一句；
 * - at 指到本场景以外：挪到本场景里最近的一句并去掉 word；word 不在那句 say 里：去掉 word。
 * 不改内容本身（文字、公式、答案）。输入不是对象或缺 lines/scenes 时原样返回，交给校验报错。
 */
export function normalizeExplainerScript(raw: unknown): unknown {
  if (!isObj(raw) || !Array.isArray(raw.lines) || !Array.isArray(raw.scenes)) return raw;
  const lines = raw.lines.map(line => (isObj(line) ? { ...line } : line)) as unknown[];
  const scenes = raw.scenes.map(scene => {
    if (!isObj(scene)) return scene;
    if (isStr(scene.type)) return { ...scene };
    const nested = SCENE_TYPES.filter(type => isObj(scene[type]));
    if (nested.length === 1) {
      const type = nested[0]!;
      const { [type]: body, ...rest } = scene;
      return { ...rest, ...(body as Record<string, unknown>), type };
    }
    const guessed = isStr(scene.stem) ? 'question' : Array.isArray(scene.rows) ? 'steps'
      : isStr(scene.question) && isStr(scene.answer) ? 'challenge'
      : Array.isArray(scene.items) && scene.items.some(item => isObj(item) && 'ok' in item) ? 'options'
      : Array.isArray(scene.items) && scene.items.some(item => isObj(item) && 'why' in item) ? 'traps' : undefined;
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
    if (Array.isArray(scene.rows)) scene.rows = scene.rows.map(row => (isObj(row) && isStr(row.tex) ? { ...row, tex: wrapTex(row.tex) } : row));
    if (Array.isArray(scene.items)) scene.items = scene.items.map(item => (isObj(item) && isStr(item.tex) ? { ...item, tex: wrapTex(item.tex) } : item));
    if (isStr(scene.work)) scene.work = wrapTex(scene.work);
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

  // pause：清掉模型写的，固定放两处。
  for (const line of lines) if (isObj(line)) delete line.pause;
  const qi = scenes.findIndex(scene => isObj(scene) && scene.type === 'question');
  const ci = scenes.findIndex(scene => isObj(scene) && scene.type === 'challenge');
  const qSpan = qi >= 0 ? spanOf(qi) : null;
  const cSpan = ci >= 0 ? spanOf(ci) : null;
  if (qSpan && isObj(lines[qSpan[1] - 1])) (lines[qSpan[1] - 1] as Record<string, unknown>).pause = 3;
  if (cSpan && isObj(lines[cSpan[0]])) (lines[cSpan[0]] as Record<string, unknown>).pause = 3;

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
    const span = spanOf(i);
    if (Array.isArray(scene.rows)) scene.rows = scene.rows.map(row => (isObj(row) ? { ...row, at: fixAt(row.at, span) } : row));
    if (Array.isArray(scene.items)) scene.items = scene.items.map(item => (isObj(item) ? { ...item, at: fixAt(item.at, span) } : item));
    if (isObj(scene.result)) scene.result = { ...scene.result, at: fixAt(scene.result.at, span) };
    if (scene.type === 'challenge') {
      scene.at = fixAt(scene.at, span);
      // 揭晓答案要在提问（pause 那句）之后。
      if (span && isObj(scene.at) && indexOf(scene.at.line) <= span[0] && span[1] - span[0] >= 2) scene.at = { line: ids[span[0] + 1] };
    }
  });
  return { ...raw, lines, scenes };
}

/**
 * 校验模型脚本（或已追加系统结尾的完整脚本）。收集全部错误，每条点名出错的 id/字段。
 * 模型主体规则见任务说明 1–9；规范的系统结尾会被剥离后再校验主体。
 */
export function validateExplainerScript(raw: unknown): { ok: true; script: ExplainerScript } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ['脚本必须是一个 JSON 对象'] };
  if (raw.version !== 1) errors.push('version 必须为 1');
  if (!isStr(raw.title) || cp(raw.title) < 1 || cp(raw.title) > 20) errors.push('title 必须为 1–20 字');
  if (!isStr(raw.answer) || !raw.answer.trim()) errors.push('answer 不能为空');
  if (!Array.isArray(raw.lines)) errors.push('lines 必须为数组');
  if (!Array.isArray(raw.scenes)) errors.push('scenes 必须为数组');
  if (errors.length) return { ok: false, errors };

  const allLines = raw.lines as unknown[];
  const allScenes = raw.scenes as unknown[];
  // 规范的系统结尾剥离后校验主体；非规范的 ending / e1-e3 留给主体规则拒绝。
  const stripped = stripCanonicalEnding(allLines, allScenes);
  const linesRaw = stripped ? stripped.lines : allLines;
  const scenesRaw = stripped ? stripped.scenes : allScenes;

  // ---- 规则 2：lines ----
  if (linesRaw.length < 8 || linesRaw.length > 24) errors.push(`lines 句数必须为 8–24，当前 ${linesRaw.length}`);
  const lines: ExplainerLine[] = [];
  const lineIndex = new Map<string, number>();
  const seen = new Set<string>();
  linesRaw.forEach((rawLine, i) => {
    const label = `第 ${i + 1} 句`;
    if (!isObj(rawLine)) { errors.push(`${label} 必须是对象`); return; }
    const id = rawLine.id;
    if (!isStr(id) || !LINE_ID.test(id)) { errors.push(`${label} 的 id「${String(id)}」不合法（须为段首字母+序号，如 h1）`); return; }
    if (ENDING_IDS.has(id)) errors.push(`句子 id「${id}」是系统结尾专用，模型不能使用`);
    if (seen.has(id)) errors.push(`句子 id「${id}」重复`);
    seen.add(id);
    lineIndex.set(id, lines.length);
    const say = rawLine.say, sub = rawLine.sub;
    if (!isStr(say) || cp(say) < 2 || cp(say) > 60) errors.push(`句子「${id}」的 say 必须为 2–60 字`);
    if (!isStr(sub) || subCodePoints(sub) < 1 || subCodePoints(sub) > 36) errors.push(`句子「${id}」的 sub 必须为 1–36 字（不含 ** 标记）`);
    if (rawLine.pause !== undefined && rawLine.pause !== 3) errors.push(`句子「${id}」的 pause 只能省略或为 3`);
    lines.push({ id, say: isStr(say) ? say : '', sub: isStr(sub) ? sub : '', ...(rawLine.pause === 3 ? { pause: 3 as const } : {}) });
  });

  // ---- 规则 3：恰好两句 pause ----
  const pauseIdx = lines.map((l, i) => (l.pause === 3 ? i : -1)).filter(i => i >= 0);
  if (pauseIdx.length !== 2) errors.push(`必须恰好有 2 句 pause:3，当前 ${pauseIdx.length} 句`);

  // ---- 规则 4：say 合计字数 ----
  const totalSay = lines.reduce((sum, l) => sum + sayCodePoints(l.say), 0);
  if (totalSay < 150 || totalSay > 480) errors.push(`所有 say 合计字数必须为 150–480，当前 ${totalSay}`);

  // ---- 规则 5：scenes 结构 ----
  if (scenesRaw.length < 3 || scenesRaw.length > 7) errors.push(`scenes 场景数必须为 3–7，当前 ${scenesRaw.length}`);
  const scenes: ExplainerScene[] = [];
  const fromIdx: number[] = [];
  scenesRaw.forEach((rawScene, i) => {
    const label = `第 ${i + 1} 个场景`;
    if (!isObj(rawScene)) { errors.push(`${label} 必须是对象`); fromIdx.push(-1); return; }
    const type = rawScene.type;
    if (type === 'ending') errors.push(`${label} 模型不能写 ending 场景（由系统添加）`);
    const from = rawScene.from;
    if (!isStr(from) || !lineIndex.has(from)) { errors.push(`${label} 的 from「${String(from)}」不是有效的句子 id`); fromIdx.push(-1); }
    else fromIdx.push(lineIndex.get(from)!);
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
      scenes.push({ type: 'question', from: isStr(from) ? from : '', stem: isStr(rawScene.stem) ? rawScene.stem : '', ...(Array.isArray(rawScene.options) ? { options: rawScene.options as Array<{ label: string; text: string }> } : {}), ...(isStr(rawScene.mark) ? { mark: rawScene.mark } : {}) });
    } else if (type === 'steps') {
      if (rawScene.title !== undefined && !isStr(rawScene.title)) errors.push(`${label} steps 的 title 必须是字符串`);
      if (!Array.isArray(rawScene.rows)) errors.push(`${label} steps 的 rows 必须为数组`);
      const rows: Array<{ tex?: string; text?: string; at: At }> = [];
      if (Array.isArray(rawScene.rows)) rawScene.rows.forEach((row, j) => {
        const rl = `${label} steps rows[${j}]`;
        if (!isObj(row)) { errors.push(`${rl} 必须是对象`); return; }
        if (row.tex === undefined && row.text === undefined) errors.push(`${rl} 须有 tex 或 text`);
        if (row.tex !== undefined) checkTex(row.tex, `${rl} 的 tex`, errors);
        if (row.text !== undefined && !isStr(row.text)) errors.push(`${rl} 的 text 必须是字符串`);
        rows.push({ ...(isStr(row.tex) ? { tex: row.tex } : {}), ...(isStr(row.text) ? { text: row.text } : {}), at: row.at as At });
      });
      let result: { text: string; at: At } | undefined;
      if (rawScene.result !== undefined) {
        if (!isObj(rawScene.result) || !isStr(rawScene.result.text)) errors.push(`${label} steps 的 result 须有 text`);
        else result = { text: rawScene.result.text, at: rawScene.result.at as At };
      }
      scenes.push({ type: 'steps', from: isStr(from) ? from : '', ...(isStr(rawScene.title) ? { title: rawScene.title } : {}), rows, ...(result ? { result } : {}) });
    } else if (type === 'options') {
      if (!Array.isArray(rawScene.items)) errors.push(`${label} options 的 items 必须为数组`);
      const items: Array<{ label: string; text: string; ok: boolean; reason: string; at: At }> = [];
      if (Array.isArray(rawScene.items)) rawScene.items.forEach((item, j) => {
        const il = `${label} options items[${j}]`;
        if (!isObj(item) || !isStr(item.label) || !isStr(item.text) || typeof item.ok !== 'boolean' || !isStr(item.reason)) { errors.push(`${il} 须有 label/text/ok/reason`); return; }
        if (cp(item.reason) > 30) errors.push(`${il} 的 reason 不能超过 30 字`);
        items.push({ label: item.label, text: item.text, ok: item.ok, reason: item.reason, at: item.at as At });
      });
      scenes.push({ type: 'options', from: isStr(from) ? from : '', items });
    } else if (type === 'traps') {
      if (!Array.isArray(rawScene.items)) errors.push(`${label} traps 的 items 必须为数组`);
      const items: Array<{ title: string; tex?: string; why: string; at: At }> = [];
      if (Array.isArray(rawScene.items)) rawScene.items.forEach((item, j) => {
        const il = `${label} traps items[${j}]`;
        if (!isObj(item) || !isStr(item.title) || !isStr(item.why)) { errors.push(`${il} 须有 title/why`); return; }
        if (cp(item.why) > 40) errors.push(`${il} 的 why 不能超过 40 字`);
        if (item.tex !== undefined) checkTex(item.tex, `${il} 的 tex`, errors);
        items.push({ title: item.title, ...(isStr(item.tex) ? { tex: item.tex } : {}), why: item.why, at: item.at as At });
      });
      scenes.push({ type: 'traps', from: isStr(from) ? from : '', items });
    } else if (type === 'challenge') {
      if (!isStr(rawScene.question) || !isStr(rawScene.answer)) errors.push(`${label} challenge 须有 question/answer`);
      if (rawScene.work !== undefined) checkTex(rawScene.work, `${label} challenge 的 work`, errors);
      scenes.push({ type: 'challenge', from: isStr(from) ? from : '', question: isStr(rawScene.question) ? rawScene.question : '', answer: isStr(rawScene.answer) ? rawScene.answer : '', ...(isStr(rawScene.work) ? { work: rawScene.work } : {}), at: rawScene.at as At });
    } else if (type !== 'ending') {
      errors.push(`${label} 的 type「${String(type)}」不合法`);
    }
  });

  // from 必须按句子顺序严格递增；第一个场景从第一句开始且为 question；恰好一个 challenge 且为最后一个。
  for (let i = 1; i < fromIdx.length; i += 1) {
    if (fromIdx[i]! >= 0 && fromIdx[i - 1]! >= 0 && fromIdx[i]! <= fromIdx[i - 1]!) errors.push(`第 ${i + 1} 个场景的 from 必须晚于前一个场景（场景顺序要和句子顺序一致）`);
  }
  if (scenes.length && (scenes[0]!.type !== 'question' || fromIdx[0] !== 0)) errors.push('第一个场景必须是 question，且 from 为第一句');
  const challengeCount = scenes.filter(s => s.type === 'challenge').length;
  if (challengeCount !== 1) errors.push(`必须恰好有 1 个 challenge 场景，当前 ${challengeCount} 个`);
  if (scenes.length && scenes[scenes.length - 1]!.type !== 'challenge') errors.push('最后一个场景必须是 challenge');

  // 每个场景的跨度 [from, 下一个场景的 from)，最后一个到结尾。
  const spans: Array<[number, number] | null> = scenes.map((_, i) => {
    const start = fromIdx[i]!;
    if (start < 0) return null;
    const end = i + 1 < fromIdx.length && fromIdx[i + 1]! >= 0 ? fromIdx[i + 1]! : lines.length;
    return [start, end];
  });

  // ---- 规则 6：每个 at 落在本场景范围内 ----
  scenes.forEach((scene, i) => {
    const span = spans[i] ?? null;
    const label = `第 ${i + 1} 个场景`;
    if (scene.type === 'steps') {
      scene.rows.forEach((row, j) => checkAt(row.at, span, lineIndex, lines, `${label} steps rows[${j}]`, errors));
      if (scene.result) checkAt(scene.result.at, span, lineIndex, lines, `${label} steps result`, errors);
    } else if (scene.type === 'options') {
      scene.items.forEach((item, j) => checkAt(item.at, span, lineIndex, lines, `${label} options items[${j}]`, errors));
    } else if (scene.type === 'traps') {
      scene.items.forEach((item, j) => checkAt(item.at, span, lineIndex, lines, `${label} traps items[${j}]`, errors));
    } else if (scene.type === 'challenge') {
      checkAt(scene.at, span, lineIndex, lines, `${label} challenge`, errors);
    }
  });

  // ---- 规则 7：pause 位置 ----
  if (pauseIdx.length === 2 && scenes.length) {
    const qSpan = spans[0];
    const cSpan = spans[scenes.length - 1];
    if (qSpan && (pauseIdx[0]! < qSpan[0] || pauseIdx[0]! >= qSpan[1])) errors.push('第一句 pause 必须落在 question 场景范围内');
    const challenge = scenes[scenes.length - 1]!;
    if (challenge.type === 'challenge') {
      if (cSpan && (pauseIdx[1]! < cSpan[0] || pauseIdx[1]! >= cSpan[1])) errors.push('第二句 pause 必须落在 challenge 场景范围内');
      const atIdx = isObj(challenge.at) && isStr(challenge.at.line) ? lineIndex.get(challenge.at.line) : undefined;
      if (atIdx !== undefined && atIdx <= pauseIdx[1]!) errors.push('challenge 的 at.line 必须在第二句 pause 之后');
    }
  }

  // ---- keyPoint（可选）----
  if (raw.keyPoint !== undefined) {
    if (!isObj(raw.keyPoint) || !isStr(raw.keyPoint.text)) errors.push('keyPoint 须有 text');
    else {
      if (cp(raw.keyPoint.text) > 25) errors.push('keyPoint.text 不能超过 25 字');
      checkAt(raw.keyPoint.at, null, lineIndex, lines, 'keyPoint', errors);
    }
  }

  if (errors.length) return { ok: false, errors };
  const script: ExplainerScript = {
    version: 1, title: raw.title as string, answer: raw.answer as string,
    ...(isObj(raw.keyPoint) ? { keyPoint: { text: raw.keyPoint.text as string, at: raw.keyPoint.at as At } } : {}),
    lines, scenes: stripped ? [...scenes, ENDING_SCENE] : scenes,
  };
  // 完整脚本（带系统结尾）时把剥离的结尾补回，保持原样。
  if (stripped) script.lines = [...lines, ...ENDING_LINES];
  return { ok: true, script };
}

/** 追加固有的系统结尾（三句 + 一个 ending 场景）。模型绝不写这些；已带规范结尾时幂等返回。 */
export function appendEnding(script: ExplainerScript): ExplainerScript {
  const lastScene = script.scenes[script.scenes.length - 1];
  const tail = script.lines.slice(-3);
  if (lastScene && isCanonicalEndingScene(lastScene) && ENDING_LINES.every((e, i) => isCanonicalEndingLine(tail[i], e))) return script;
  return { ...script, lines: [...script.lines, ...ENDING_LINES], scenes: [...script.scenes, ENDING_SCENE] };
}

/**
 * AI 解答的「拿不准」字段算不算有内容（2026-12-02 维护者决定）：去掉首尾空白后为空、或者正好是「无」，
 * 视为没有不确定项，照常生成讲解；其他非空内容一律不生成（例如解答自己说答案可能是另一个选项）。
 */
export function hasInsightUncertainty(uncertain: string | null | undefined): boolean {
  if (typeof uncertain !== 'string') return false;
  const value = uncertain.trim();
  return value !== '' && value !== '无';
}

/**
 * 答案归一化：NFKC、小写，各种减号统一成「-」，再去掉空白和其他标点/符号。
 * 运算符号和括号会改变意思，必须保留：- + × ÷ * ^ ( ) [ ] { } . ± √ / = < > ≤ ≥ ≠（独立补测试、独立审查和 Codex 审查发现旧版把
 * -1 和 1、1.5 和 15、a<2 和 a≤2、1/2+3 和 1/(2+3)、23 和 2^3 判成一致）。
 */
function normalizeAnswer(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/[−–—‐]/g, '-').replace(/[^\p{L}\p{N}\-+*×÷^()[\]{}±√/.=<>≤≥≠]/gu, '');
}
/** 「完整词」的边界：前后紧挨着这些字符就不算完整词（12 不算 120 的一部分，1 不算 -1 的一部分）。 */
const TOKEN_BOUNDARY = /[0-9a-z.\-+*×÷^()[\]{}±√/]/;
/** 选项写法：「B」「BD」「选 B」「B 选项」「A．果糖……」都取出选项字母；其他写法返回 null。 */
function optionLetters(normalized: string, allowTail: boolean): string | null {
  const m = normalized.match(allowTail ? /^([a-h]{1,4})(?:\.|$)/ : /^(?:选)?([a-h]{1,4})(?:选项|项)?$/);
  return m ? m[1]! : null;
}

/**
 * 脚本答案是否与 AI 解答答案一致。
 * 归一化后相等即一致；解答答案是选项（「B」「BD」「A．选项内容」）时按字母集合比较；
 * 否则只有当解答答案把脚本答案作为「完整词」包含（前后字符都不在 TOKEN_BOUNDARY 里）才一致。
 */
export function answersMatch(scriptAnswer: string, insightAnswer: string): boolean {
  const a = normalizeAnswer(scriptAnswer);
  const b = normalizeAnswer(insightAnswer);
  if (a === b) return !!a;
  if (!a) return false;
  const insightOption = optionLetters(b, true);
  if (insightOption) {
    const scriptOption = optionLetters(a, false) ?? optionLetters(a, true);
    if (!scriptOption) return false;
    const sa = new Set([...scriptOption]), sb = new Set([...insightOption]);
    return sa.size === sb.size && [...sa].every(ch => sb.has(ch));
  }
  let idx = b.indexOf(a);
  while (idx !== -1) {
    const before = idx > 0 ? b[idx - 1]! : '';
    const after = idx + a.length < b.length ? b[idx + a.length]! : '';
    if (!TOKEN_BOUNDARY.test(before) && !TOKEN_BOUNDARY.test(after)) return true;
    idx = b.indexOf(a, idx + 1);
  }
  return false;
}

/** 估算时长（秒）：say 字数 / 4.4 + 句数 × 0.2 + 2 × 3.55 + 2.9。4.4 字/秒是 2026-12-02 实测的 CosyVoice longanyang、语速 1.15（C-68：401 字配音 91 秒）。 */
export function estimateSeconds(script: ExplainerScript): number {
  const say = script.lines.reduce((sum, l) => sum + sayCodePoints(l.say), 0);
  return say / 4.4 + script.lines.length * 0.2 + 2 * 3.55 + 2.9;
}
