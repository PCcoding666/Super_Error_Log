import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import type { ChatOptions, ChatTrace } from '../ai/chatClient.js';
import { canonicalQuestionNumber, normalizeSubpart } from '../materials/answerSheet.js';
import { fullMarksOf, markOutcome } from '../materials/learning.js';
import { MAX_SET_PAGES } from '../materials/setLimits.js';
import { createMaterialProvider, type ExtractedMaterial, type MaterialPageImage, type MaterialRequestExecutor } from '../materials/provider.js';
import type { CapturePageKind, Extraction, Fragment } from '../materials/contracts.js';
import { MODEL_CATALOG } from './catalog.js';

/**
 * A fixed set of pages run through the production material pipeline (locate → read → verify) with the real
 * model, so prompt, model and validator changes can be compared on the same input. It calls
 * createMaterialProvider directly: no server, browser, database or student account. Every call goes through
 * the normal ChatClient, so ai-usage.db / ai-raw.db land in the run's store directory and the run can be
 * replayed with `npm run ai:replay`.
 */
export interface RegressionCase {
  id: string;
  title: string;
  /** Repository paths, or `local:<name>` for photos kept only on this machine (resolved against --local-dir). */
  files: string[];
  mode: 'single' | 'multi';
  pageKinds?: Array<CapturePageKind | null>;
  /** generated: synthetic image, may live in the repository. real: a real photo, never committed. */
  source: 'generated' | 'real';
  /** Human-checked against the image. Printed numbers only; leave out what has not been checked. */
  expect?: { questions?: string[]; wrong?: string[]; right?: string[] };
  note?: string;
}
export interface RegressionManifest { version: 1; cases: RegressionCase[] }

export function validateRegressionManifest(value: unknown): RegressionManifest {
  const fail = (message: string): never => { throw new Error(`回归页集清单不合法：${message}`); };
  if (!value || typeof value !== 'object' || (value as { version?: unknown }).version !== 1) return fail('version 必须为 1');
  const cases = (value as { cases?: unknown }).cases;
  if (!Array.isArray(cases) || !cases.length) return fail('cases 不能为空');
  const ids = new Set<string>();
  const numbers = (list: unknown, name: string): string[] | undefined => {
    if (list === undefined) return undefined;
    if (!Array.isArray(list) || list.some(item => typeof item !== 'string' || !item.trim())) return fail(`${name} 必须是题号字符串列表`);
    return list as string[];
  };
  return { version: 1, cases: cases.map((raw, index) => {
    const c = raw as Record<string, unknown>;
    if (!c || typeof c !== 'object') return fail(`第 ${index + 1} 项不是对象`);
    if (typeof c.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(c.id) || ids.has(c.id)) return fail(`第 ${index + 1} 项 id 无效或重复`);
    ids.add(c.id);
    if (typeof c.title !== 'string' || !c.title.trim()) return fail(`${c.id} 缺少 title`);
    if (c.mode !== 'single' && c.mode !== 'multi') return fail(`${c.id} 的 mode 只能是 single 或 multi`);
    if (c.source !== 'generated' && c.source !== 'real') return fail(`${c.id} 的 source 只能是 generated 或 real`);
    if (!Array.isArray(c.files) || !c.files.length || c.files.length > MAX_SET_PAGES || c.files.some(file => typeof file !== 'string' || !file.trim())) return fail(`${c.id} 的 files 必须是 1–${MAX_SET_PAGES} 个路径`);
    if (c.mode === 'single' && c.files.length !== 1) return fail(`${c.id} 单页只能有一个文件`);
    if (c.source === 'real' && c.files.some(file => !(file as string).startsWith('local:'))) return fail(`${c.id} 是真实照片，只能用 local: 引用本机文件`);
    const kinds = c.pageKinds;
    if (kinds !== undefined && (!Array.isArray(kinds) || kinds.length !== c.files.length || kinds.some(kind => kind !== null && kind !== 'paper' && kind !== 'answer_sheet'))) return fail(`${c.id} 的 pageKinds 与 files 不对应`);
    const expect = c.expect as Record<string, unknown> | undefined;
    if (expect !== undefined && (typeof expect !== 'object' || expect === null)) return fail(`${c.id} 的 expect 必须是对象`);
    return {
      id: c.id, title: c.title, files: c.files as string[], mode: c.mode, source: c.source,
      ...(kinds ? { pageKinds: kinds as Array<CapturePageKind | null> } : {}),
      ...(expect ? { expect: { questions: numbers(expect.questions, 'expect.questions'), wrong: numbers(expect.wrong, 'expect.wrong'), right: numbers(expect.right, 'expect.right') } } : {}),
      ...(typeof c.note === 'string' ? { note: c.note } : {}),
    };
  }) };
}

export function resolveCaseFile(file: string, roots: { repoRoot: string; localDir: string }): string {
  return file.startsWith('local:') ? path.join(roots.localDir, file.slice('local:'.length)) : path.resolve(roots.repoRoot, file);
}

/** What the browser uploads: orientation applied, metadata dropped, longest edge 4096, JPEG (client/src/lib/uploader.ts). */
export async function asUploaded(bytes: Buffer): Promise<Buffer> {
  return sharp(bytes, { limitInputPixels: 40_000_000 }).rotate().resize({ width: 4096, height: 4096, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 92 }).toBuffer();
}

export interface RegionSummary { role: Fragment['role']; number: string | null; subpart: string | null; page: number | null; check: Fragment['check']; height: number; outcome?: ReturnType<typeof markOutcome> }
export interface CallRecord { usageId: string | null; stage: string; model: string; durationMs: number | null; inputTokens: number | null; outputTokens: number | null; error: string | null }
export interface StageTotals { calls: number; failed: number; modelMs: number; inputTokens: number; outputTokens: number }
export interface CaseResult {
  id: string; title: string; source: RegressionCase['source']; mode: RegressionCase['mode']; pages: number;
  status: 'ok' | 'partial' | 'failed' | 'skipped'; error: { code: string; message: string } | null; skippedReason?: string;
  wallMs: number;
  calls: { total: number; failed: number; parseRejected: number; parseCodes: Record<string, number>; byStage: Record<string, StageTotals> };
  tokens: { input: number; output: number }; modelMs: number; estimatedCny: number | null;
  fragments: { total: number; byRole: Record<string, number>; questions: Record<Fragment['check'], number>; teacherMarks: { total: number; passed: number } };
  questionBoxHeight: { median: number; min: number; max: number } | null;
  numbers: string[];
  /** Every region without its text, so metrics can be recomputed later (`--rescore`) without calling the model again. */
  regions: RegionSummary[];
  expect: null | {
    questions?: { expected: string[]; missing: string[] };
    wrong?: { expected: string[]; decided: string[]; seen: string[] };
    right?: { expected: string[]; decided: string[]; seen: string[] };
  };
  warnings: string[];
}

function emptyChecks(): Record<Fragment['check'], number> { return { passed: 0, low: 0, failed: 0, unchecked: 0 }; }
function median(values: number[]): number { const sorted = values.slice().sort((a, b) => a - b); const mid = sorted.length >> 1; return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2; }
const round = (value: number, places = 4): number => Math.round(value * 10 ** places) / 10 ** places;

/** Fragments of every page of a result (a set result lists each page under `set`). */
export function allFragments(result: ExtractedMaterial | Extraction): Fragment[] {
  const pages = 'set' in result && Array.isArray(result.set) && result.set.length ? result.set : [result];
  return pages.flatMap(page => page.fragments);
}

/**
 * The model writes the same printed number as "1" on one run and "1." on another (baseline 2026-11-29). Expectations
 * compare on this key; `numbers` in the result keeps what the model wrote, so format drift stays visible.
 */
export function numberKey(value: string): string { return canonicalQuestionNumber(value) ?? ''; }

/** Printed full marks for one mark, from verified question fragments of the whole set (paper + answer sheet) (#389).
 * Matches production precedence: paper stems win over answer-sheet headers regardless of page order, and
 * answer-sheet headers act as fallback when the paper stem prints no score. When explicit pageKinds are not
 * supplied, stems on a different asset than the mark (and longer stems first) are preferred before same-asset
 * headers. Only check==='passed' fragments with empty uncertainties contribute; a subpart mark reads only its
 * own normalized subpart, never a parent total; an unnumbered mark gets null. */
export function fullMarksForMark(
  fragments: readonly Fragment[],
  mark: Fragment,
  pageKinds?: ReadonlyMap<string, CapturePageKind | null>,
): number | null {
  if (mark.number === null) return null;
  const number = canonicalQuestionNumber(mark.number);
  if (number === null) return null;
  const subpart = normalizeSubpart(mark.subpart);
  const stems = fragments.filter(f => f.role === 'question' && f.check === 'passed' && !f.uncertainties.length
    && canonicalQuestionNumber(f.number) === number && normalizeSubpart(f.subpart) === subpart && f.text.trim());
  if (!stems.length) return null;
  const of = (items: readonly Fragment[]): number | null => fullMarksOf(items.map(f => f.text).join('\n'));
  if (pageKinds && pageKinds.size > 0) {
    const paper = stems.filter(f => pageKinds.get(f.assetId) === 'paper');
    const other = stems.filter(f => {
      const kind = pageKinds.get(f.assetId) ?? null;
      return kind !== 'paper' && kind !== 'answer_sheet';
    });
    const sheet = stems.filter(f => pageKinds.get(f.assetId) === 'answer_sheet');
    return of(paper) ?? of(other) ?? of(sheet);
  }
  const ordered = [...stems].sort((a, b) =>
    Number(b.assetId !== mark.assetId) - Number(a.assetId !== mark.assetId)
    || b.text.trim().length - a.text.trim().length,
  );
  return of(ordered);
}

/** Expectation for one verdict: a passed teacher mark with that number decides it; a mark of any check was at least seen. */
function verdictHits(fragments: Fragment[], expected: string[], want: 'wrong' | 'right', pageKinds?: ReadonlyMap<string, CapturePageKind | null>): { expected: string[]; decided: string[]; seen: string[] } {
  const matches = (fragment: Fragment) => {
    const outcome = markOutcome(fragment.text, fullMarksForMark(fragments, fragment, pageKinds));
    return want === 'right' ? outcome === 'right' : outcome === 'wrong' || outcome === 'partial';
  };
  const marks = fragments.filter(fragment => fragment.role === 'teacher_mark' && fragment.number !== null && matches(fragment));
  return {
    expected,
    decided: expected.filter(number => marks.some(mark => numberKey(mark.number!) === numberKey(number) && mark.check === 'passed')),
    seen: expected.filter(number => marks.some(mark => numberKey(mark.number!) === numberKey(number))),
  };
}

export function summarizeRegions(fragments: Fragment[], pageKinds?: ReadonlyMap<string, CapturePageKind | null>): RegionSummary[] {
  return fragments.map(f => ({ role: f.role, number: f.number, subpart: f.subpart, page: f.page, check: f.check, height: round(f.box.height),
    ...(f.role === 'teacher_mark' ? { outcome: markOutcome(f.text, fullMarksForMark(fragments, f, pageKinds)) } : {}) }));
}

/** Rebuilds the fragment metrics from stored regions (texts are not kept; a mark's outcome stands in for its text). */
export function regionsAsFragments(regions: RegionSummary[]): Fragment[] {
  const text = (outcome: RegionSummary['outcome']) => outcome === 'wrong' ? '×' : outcome === 'right' ? '✓' : outcome === 'partial' ? '-1分' : '';
  return regions.map((r, index) => ({ assetId: 'stored', revision: 1, sourceHash: 'stored', fragmentId: `r${index}`, role: r.role, text: text(r.outcome),
    box: { x: 0, y: 0, width: 1, height: r.height }, number: r.number, subpart: r.subpart, page: r.page, order: index, requiresDiagram: false, check: r.check, uncertainties: [] }));
}

export function measureFragments(fragments: Fragment[], expect?: RegressionCase['expect'], pageKinds?: ReadonlyMap<string, CapturePageKind | null>): Pick<CaseResult, 'fragments' | 'questionBoxHeight' | 'numbers' | 'expect' | 'regions'> {
  const byRole: Record<string, number> = {};
  const questions = emptyChecks();
  let marks = 0, marksPassed = 0;
  for (const fragment of fragments) {
    byRole[fragment.role] = (byRole[fragment.role] ?? 0) + 1;
    if (fragment.role === 'question') questions[fragment.check]++;
    if (fragment.role === 'teacher_mark') { marks++; if (fragment.check === 'passed') marksPassed++; }
  }
  const heights = fragments.filter(fragment => fragment.role === 'question').map(fragment => fragment.box.height);
  const numbers = [...new Set(fragments.filter(fragment => fragment.role === 'question' && fragment.number !== null).map(fragment => fragment.number!))];
  return {
    fragments: { total: fragments.length, byRole, questions, teacherMarks: { total: marks, passed: marksPassed } },
    questionBoxHeight: heights.length ? { median: round(median(heights)), min: round(Math.min(...heights)), max: round(Math.max(...heights)) } : null,
    numbers,
    regions: summarizeRegions(fragments, pageKinds),
    expect: expect ? {
      ...(expect.questions ? { questions: { expected: expect.questions, missing: expect.questions.filter(number => !numbers.some(found => numberKey(found) === numberKey(number))) } } : {}),
      ...(expect.wrong ? { wrong: verdictHits(fragments, expect.wrong, 'wrong', pageKinds) } : {}),
      ...(expect.right ? { right: verdictHits(fragments, expect.right, 'right', pageKinds) } : {}),
    } : null,
  };
}

export function totalCalls(calls: CallRecord[]): Pick<CaseResult, 'tokens' | 'modelMs' | 'estimatedCny'> & { byStage: Record<string, StageTotals>; failed: number } {
  const byStage: Record<string, StageTotals> = {};
  let input = 0, output = 0, modelMs = 0, failed = 0, cny = 0, priced = true;
  for (const call of calls) {
    const stage = byStage[call.stage] ??= { calls: 0, failed: 0, modelMs: 0, inputTokens: 0, outputTokens: 0 };
    stage.calls++; stage.modelMs += call.durationMs ?? 0; stage.inputTokens += call.inputTokens ?? 0; stage.outputTokens += call.outputTokens ?? 0;
    if (call.error) { stage.failed++; failed++; }
    input += call.inputTokens ?? 0; output += call.outputTokens ?? 0; modelMs += call.durationMs ?? 0;
    const rates = (MODEL_CATALOG as Record<string, { rates: { beijing: { inputCnyPerMillion: number; outputCnyPerMillion: number } } }>)[call.model]?.rates.beijing;
    if (rates) cny += ((call.inputTokens ?? 0) * rates.inputCnyPerMillion + (call.outputTokens ?? 0) * rates.outputCnyPerMillion) / 1_000_000;
    else if (call.inputTokens || call.outputTokens) priced = false;
  }
  return { byStage, failed, tokens: { input, output }, modelMs, estimatedCny: priced ? round(cny, 4) : null };
}

/** Parse verdicts the validators recorded for these calls (ai-usage.db in the run's store directory). */
export function parseOutcomes(storeDir: string, usageIds: string[]): { rejected: number; codes: Record<string, number> } {
  const filename = path.join(storeDir, 'ai-usage.db');
  if (!usageIds.length || !fs.existsSync(filename)) return { rejected: 0, codes: {} };
  const db = new DatabaseSync(filename, { readOnly: true, timeout: 5000 });
  try {
    const columns = new Set((db.prepare('PRAGMA table_info(ai_usage)').all() as Array<{ name: string }>).map(row => row.name));
    if (!columns.has('parse_status')) return { rejected: 0, codes: {} };
    const codes: Record<string, number> = {}; let rejected = 0;
    for (let start = 0; start < usageIds.length; start += 500) {
      const chunk = usageIds.slice(start, start + 500);
      const rows = db.prepare(`SELECT COALESCE(parse_code, 'unknown') AS code, COUNT(*) AS count FROM ai_usage WHERE parse_status = 'rejected' AND id IN (${chunk.map(() => '?').join(',')}) GROUP BY code`).all(...chunk) as Array<{ code: string; count: number }>;
      for (const row of rows) { codes[row.code] = (codes[row.code] ?? 0) + row.count; rejected += row.count; }
    }
    return { rejected, codes };
  } finally { db.close(); }
}

export class CallBudgetExceeded extends Error { constructor() { super('回归运行超出 --max-calls 上限，已停止发起新调用'); this.name = 'CallBudgetExceeded'; } }

export interface RunOptions {
  chat: Omit<ChatOptions, 'signal' | 'trace' | 'beforeRequest'>;
  mode: 'openai' | 'bailian';
  roots: { repoRoot: string; localDir: string };
  storeDir: string;
  budget: { max: number; used: number };
  signal: AbortSignal;
  /** Delays between the three attempts a stage gets, as in MaterialJobs. Tests shorten them. */
  retryDelaysMs?: number[];
}

/** The expectation lists a stored result was scored against, so `--rescore` keeps them for a case the manifest no longer lists. */
export function storedExpectation(measured: CaseResult['expect']): RegressionCase['expect'] {
  if (!measured) return undefined;
  return {
    ...(measured.questions ? { questions: measured.questions.expected } : {}),
    ...(measured.wrong ? { wrong: measured.wrong.expected } : {}),
    ...(measured.right ? { right: measured.right.expected } : {}),
  };
}

/** One case through the real provider, with the job layer's retry budget: three attempts per stage for retryable errors. */
export async function runRegressionCase(c: RegressionCase, options: RunOptions): Promise<CaseResult> {
  const started = Date.now();
  const base = { id: c.id, title: c.title, source: c.source, mode: c.mode, pages: c.files.length };
  const files = c.files.map(file => resolveCaseFile(file, options.roots));
  const missing = files.filter(file => !fs.existsSync(file));
  const blank = { error: null, wallMs: 0, calls: { total: 0, failed: 0, parseRejected: 0, parseCodes: {}, byStage: {} }, tokens: { input: 0, output: 0 }, modelMs: 0, estimatedCny: null,
    fragments: { total: 0, byRole: {}, questions: emptyChecks(), teacherMarks: { total: 0, passed: 0 } }, questionBoxHeight: null, numbers: [], regions: [], expect: null, warnings: [] };
  if (missing.length) return { ...base, ...blank, status: 'skipped', skippedReason: `本机没有：${missing.map(file => path.basename(file)).join('、')}` };

  // A photo that cannot be decoded fails this page only; the rest of the run and its summary still happen.
  let pages: { assetId: string; revision: number; sourceHash: string; pageIndex: number; pageKind: CapturePageKind | null; bytes: Buffer }[];
  try {
    pages = await Promise.all(files.map(async (file, index) => {
      const bytes = await asUploaded(fs.readFileSync(file));
      return { assetId: `${c.id}-p${index + 1}`, revision: 1, sourceHash: crypto.createHash('sha256').update(bytes).digest('hex'), pageIndex: index + 1, pageKind: c.pageKinds?.[index] ?? null, bytes };
    }));
  } catch (error) {
    return { ...base, ...blank, wallMs: Date.now() - started, status: 'failed', error: { code: 'invalid_image', message: `照片读不了：${error instanceof Error ? error.message : String(error)}` } };
  }
  const lead = pages[0]!;
  const calls: CallRecord[] = [];
  const trace = (t: ChatTrace) => {
    calls.push({ usageId: t.usageId ?? null, stage: t.stage, model: t.model, durationMs: t.durationMs ?? null, inputTokens: t.usage.prompt_tokens, outputTokens: t.usage.completion_tokens, error: t.error?.kind ?? null });
  };
  const beforeRequest = async () => { if (++options.budget.used > options.budget.max) throw new CallBudgetExceeded(); };
  const delays = options.retryDelaysMs ?? [2_000, 8_000];
  const request: MaterialRequestExecutor = async (_key, invoke) => {
    for (let attempt = 1; ; attempt++) {
      try { return await invoke(options.signal); }
      catch (error) {
        if ((error as { retryable?: unknown } | null)?.retryable !== true || attempt >= 3 || options.signal.aborted) throw error;
        await new Promise(resolve => setTimeout(resolve, delays[attempt - 1] ?? 8_000));
      }
    }
  };
  const provider = createMaterialProvider({ mode: options.mode, chat: { ...options.chat, trace, beforeRequest } }, { source: { assetId: lead.assetId, revision: 1, sourceHash: lead.sourceHash }, request });
  const multi = c.mode === 'multi' && pages.length > 1;
  const hints = multi ? { captureMode: 'multi' as const, pageIndex: 1, pageCount: pages.length, ...(lead.pageKind ? { pageKind: lead.pageKind } : {}) } : { captureMode: 'single' as const };
  const setPages: MaterialPageImage[] | undefined = multi ? pages.map(page => ({ assetId: page.assetId, revision: page.revision, sourceHash: page.sourceHash, pageIndex: page.pageIndex, pageKind: page.pageKind, bytes: page.bytes })) : undefined;

  let result: ExtractedMaterial | Extraction | null = null;
  let status: CaseResult['status'] = 'ok';
  let error: CaseResult['error'] = null;
  try {
    result = await provider.extract({ assetId: lead.assetId, revision: 1, bytes: lead.bytes, hints, ...(setPages ? { pages: setPages } : {}) }, options.signal);
  } catch (caught) {
    const value = caught as { code?: unknown; message?: unknown; extraction?: Extraction } | null;
    if (value?.extraction) { result = value.extraction; status = 'partial'; }
    else status = 'failed';
    error = { code: typeof value?.code === 'string' ? value.code : caught instanceof CallBudgetExceeded ? 'budget' : 'internal', message: typeof value?.message === 'string' ? value.message.slice(0, 300) : String(caught).slice(0, 300) };
  }
  const totals = totalCalls(calls);
  const parse = parseOutcomes(options.storeDir, calls.flatMap(call => call.usageId ? [call.usageId] : []));
  const fragments = result ? allFragments(result) : [];
  const resultPages = result ? ('set' in result && Array.isArray(result.set) && result.set.length ? result.set : [result]) : [];
  const warnings = resultPages.flatMap(page => page.warnings);
  // #374: a submitted page the extraction dropped (its locate failed and no other page's locate named it)
  // must surface in the report, never a silent ok.
  if (multi && result && setPages) {
    const present = new Set(resultPages.map(page => page.assetId));
    const dropped = setPages.filter(page => !present.has(page.assetId));
    for (const page of dropped) warnings.push(`set_page_missing:${page.pageIndex}`);
    if (dropped.length && status === 'ok') status = 'partial';
  }
  const pageKinds = new Map<string, CapturePageKind | null>(pages.map(page => [page.assetId, page.pageKind]));
  return {
    ...base, status, error, wallMs: Date.now() - started,
    calls: { total: calls.length, failed: totals.failed, parseRejected: parse.rejected, parseCodes: parse.codes, byStage: totals.byStage },
    tokens: totals.tokens, modelMs: totals.modelMs, estimatedCny: totals.estimatedCny,
    ...measureFragments(fragments, c.expect, pageKinds),
    // Warning codes only: fragment_unavailable:<key>:<code> keeps the model's candidate key, never text.
    warnings: [...new Set(warnings.map(warning => warning.slice(0, 120)))],
  };
}

export interface RegressionSummary {
  version: 1; startedAt: string; finishedAt: string; manifest: string; models: Record<string, string>;
  totals: { cases: number; ok: number; partial: number; failed: number; skipped: number; calls: number; parseRejected: number; inputTokens: number; outputTokens: number; estimatedCny: number | null; wallMs: number };
  cases: CaseResult[];
}

export function summarizeRegression(cases: CaseResult[], meta: Pick<RegressionSummary, 'startedAt' | 'finishedAt' | 'manifest' | 'models'>): RegressionSummary {
  const priced = cases.every(item => item.estimatedCny !== null || item.status === 'skipped');
  return { version: 1, ...meta, cases, totals: {
    cases: cases.length,
    ok: cases.filter(item => item.status === 'ok').length, partial: cases.filter(item => item.status === 'partial').length,
    failed: cases.filter(item => item.status === 'failed').length, skipped: cases.filter(item => item.status === 'skipped').length,
    calls: cases.reduce((sum, item) => sum + item.calls.total, 0), parseRejected: cases.reduce((sum, item) => sum + item.calls.parseRejected, 0),
    inputTokens: cases.reduce((sum, item) => sum + item.tokens.input, 0), outputTokens: cases.reduce((sum, item) => sum + item.tokens.output, 0),
    estimatedCny: priced ? round(cases.reduce((sum, item) => sum + (item.estimatedCny ?? 0), 0), 4) : null,
    wallMs: Date.parse(meta.finishedAt) - Date.parse(meta.startedAt),
  } };
}

const STATUS: Record<CaseResult['status'], string> = { ok: '完成', partial: '部分完成', failed: '失败', skipped: '跳过' };
const ratio = (hit: number, total: number) => `${hit}/${total}`;
const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;

function caseRow(item: CaseResult): string[] {
  const q = item.fragments.questions; const qTotal = q.passed + q.low + q.failed + q.unchecked;
  const e = item.expect;
  return [
    item.id, STATUS[item.status] + (item.error ? `（${item.error.code}）` : item.skippedReason ? `（${item.skippedReason}）` : ''), String(item.pages),
    String(item.calls.total), String(item.calls.failed), String(item.calls.parseRejected), seconds(item.wallMs),
    `${item.tokens.input.toLocaleString('en-US')} / ${item.tokens.output.toLocaleString('en-US')}`,
    item.questionBoxHeight ? item.questionBoxHeight.median.toFixed(3) : '—',
    qTotal ? ratio(q.passed, qTotal) : '—',
    ratio(item.fragments.teacherMarks.passed, item.fragments.teacherMarks.total),
    e?.questions ? ratio(e.questions.expected.length - e.questions.missing.length, e.questions.expected.length) : '—',
    e?.wrong ? `${ratio(e.wrong.decided.length, e.wrong.expected.length)}（看到 ${e.wrong.seen.length}）` : '—',
    e?.right ? `${ratio(e.right.decided.length, e.right.expected.length)}（看到 ${e.right.seen.length}）` : '—',
  ];
}

/** A readable table; with a previous summary, the same metrics side by side as before → after. */
export function regressionMarkdown(summary: RegressionSummary, previous?: RegressionSummary): string {
  const head = ['页', '状态', '页数', '调用', '调用失败', '输出被拒', '用时', '输入 / 输出 tokens', '题目框高中位数', '题干校验通过', '批改痕迹通过', '期望题号找到', '期望错题判出', '期望对题判出'];
  const lines = [`# 材料抽取回归 ${summary.startedAt}`, '', `清单：\`${summary.manifest}\` · 模型：${Object.entries(summary.models).map(([stage, model]) => `${stage}=${model}`).join('，')}`, '',
    `合计：${summary.totals.cases} 页（完成 ${summary.totals.ok}，部分 ${summary.totals.partial}，失败 ${summary.totals.failed}，跳过 ${summary.totals.skipped}）· 调用 ${summary.totals.calls} 次 · 输出被拒 ${summary.totals.parseRejected} 次 · tokens ${summary.totals.inputTokens.toLocaleString('en-US')} / ${summary.totals.outputTokens.toLocaleString('en-US')} · 按北京按量价估算 ${summary.totals.estimatedCny === null ? '—' : `¥${summary.totals.estimatedCny}`} · 总用时 ${seconds(summary.totals.wallMs)}`, '',
    `| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`];
  for (const item of summary.cases) {
    const row = caseRow(item);
    const before = previous?.cases.find(old => old.id === item.id);
    if (before) {
      const old = caseRow(before);
      lines.push(`| ${row.map((cell, index) => index === 0 || cell === old[index] ? cell : `${old[index]} → ${cell}`).join(' | ')} |`);
    } else lines.push(`| ${row.join(' | ')} |`);
  }
  lines.push('', '指标说明：题目框高是 question 片段框高占整页高度的比例（11-07 真实教材页约 0.02，题干被切成半行）。「判出」= 该题号有校验通过、且判为错（或对）的批改痕迹；「看到」= 有这样的批改痕迹但不一定通过校验。期望只写在人工核对过的生成图上，真实照片只看无须标注的指标。');
  const notes = summary.cases.filter(item => item.warnings.length || item.calls.parseRejected);
  if (notes.length) {
    lines.push('', '## 每页的提示和被拒原因');
    for (const item of notes) lines.push(`- **${item.id}**：${[...(item.calls.parseRejected ? [`输出被拒 ${Object.entries(item.calls.parseCodes).map(([code, count]) => `${code}×${count}`).join('，')}`] : []), ...item.warnings].join('；')}`);
  }
  return `${lines.join('\n')}\n`;
}
