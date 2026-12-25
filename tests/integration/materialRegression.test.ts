import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Fragment } from '../../src/materials/contracts.js';
import { MODEL_CATALOG } from '../../src/evaluation/catalog.js';
import {
  fullMarksForMark, measureFragments, regressionMarkdown, resolveCaseFile, runRegressionCase, storedExpectation, summarizeRegression, totalCalls, validateRegressionManifest,
  type CaseResult, type RegressionCase,
} from '../../src/evaluation/materialRegression.js';

let dir: string;
const cleanup: (() => Promise<void>)[] = [];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-regression-')); vi.stubEnv('SEL_STUDENT_DATA_DIR', path.join(dir, 'store')); fs.mkdirSync(path.join(dir, 'store')); });
afterEach(async () => { vi.unstubAllEnvs(); for (const close of cleanup.splice(0).reverse()) await close(); fs.rmSync(dir, { recursive: true, force: true }); });

const fragment = (fields: Partial<Fragment>): Fragment => ({ assetId: 'a', revision: 1, sourceHash: 'h', fragmentId: crypto.randomUUID(), role: 'question', text: 't',
  box: { x: 0, y: 0, width: 1, height: 0.1 }, number: '1', subpart: null, page: 1, order: 0, requiresDiagram: false, check: 'passed', uncertainties: [], ...fields });

describe('regression page set manifest', () => {
  it('accepts the repository manifest and every generated page is in the repository', () => {
    const manifest = validateRegressionManifest(JSON.parse(fs.readFileSync('tests/ai-regression/manifest.json', 'utf8')));
    for (const item of manifest.cases.filter(c => c.source === 'generated')) {
      for (const file of item.files) expect(fs.existsSync(resolveCaseFile(file, { repoRoot: process.cwd(), localDir: '/nonexistent' }))).toBe(true);
    }
    expect(manifest.cases.filter(c => c.source === 'real').every(c => c.files.every(file => file.startsWith('local:')))).toBe(true);
  });

  it('allows replay of all 15 pages and rejects an oversized set before loading any files', () => {
    const files = Array.from({ length: 15 }, (_, i) => `page-${i + 1}.jpg`);
    const validate = (paths: string[]) => validateRegressionManifest({
      version: 1, cases: [{ id: 'full', title: 'Full paper', files: paths, mode: 'multi', source: 'generated' }],
    });
    expect(validate(files).cases[0]!.files).toEqual(files);
    expect(() => validate([...files, 'overflow.jpg'])).toThrow('1–15');
  });

  it('rejects a real photo by repository path, duplicate ids and a single page with two files', () => {
    const base = { id: 'x', title: 't', files: ['a.jpg'], mode: 'single', source: 'generated' };
    expect(() => validateRegressionManifest({ version: 1, cases: [{ ...base, source: 'real' }] })).toThrow('local:');
    expect(() => validateRegressionManifest({ version: 1, cases: [base, base] })).toThrow('重复');
    expect(() => validateRegressionManifest({ version: 1, cases: [{ ...base, files: ['a.jpg', 'b.jpg'] }] })).toThrow('单页');
  });
});

describe('regression metrics', () => {
  it('measures question box heights and which expected marks were decided or only seen', () => {
    const measured = measureFragments([
      fragment({ number: '1', box: { x: 0, y: 0, width: 1, height: 0.02 } }),
      fragment({ number: '2', box: { x: 0, y: 0.1, width: 1, height: 0.06 }, check: 'low' }),
      fragment({ number: '3', box: { x: 0, y: 0.2, width: 1, height: 0.04 } }),
      fragment({ role: 'teacher_mark', number: '1', text: '×', check: 'passed' }),
      fragment({ role: 'teacher_mark', number: '3', text: '✗', check: 'failed' }),
      fragment({ role: 'teacher_mark', number: '2', text: '✓', check: 'passed' }),
    ], { questions: ['1', '2', '3', '4'], wrong: ['1', '3'], right: ['2'] });
    expect(measured.questionBoxHeight).toEqual({ median: 0.04, min: 0.02, max: 0.06 });
    expect(measured.fragments.questions).toEqual({ passed: 2, low: 1, failed: 0, unchecked: 0 });
    expect(measured.fragments.teacherMarks).toEqual({ total: 3, passed: 2 });
    expect(measured.expect).toEqual({
      questions: { expected: ['1', '2', '3', '4'], missing: ['4'] },
      wrong: { expected: ['1', '3'], decided: ['1'], seen: ['1', '3'] },
      right: { expected: ['2'], decided: ['2'], seen: ['2'] },
    });
  });

  it('matches expected numbers whether the model writes "1" or "1."', () => {
    const measured = measureFragments([
      fragment({ number: '1.' }), fragment({ role: 'teacher_mark', number: '1.', text: '×', check: 'passed' }),
    ], { questions: ['1'], wrong: ['1'] });
    expect(measured.numbers).toEqual(['1.']);
    expect(measured.expect).toMatchObject({ questions: { missing: [] }, wrong: { decided: ['1'], seen: ['1'] } });
  });

  it('#389: decides a prime earned score from the paired sheet header, and never a subpart mark from the parent total', () => {
    const fragments = [
      fragment({ assetId: 'paper', number: '24', text: '24. 合成抛物线题干，无印刷分值。', page: 1 }),
      fragment({ assetId: 'sheet', number: '24', text: '24.（14分）', page: 2 }),
      fragment({ assetId: 'sheet', role: 'teacher_mark', number: '24', text: "8'", page: 2 }),
      fragment({ assetId: 'paper', number: '16', text: '16.（9分）合成大题共用题干。', page: 1 }),
      fragment({ assetId: 'sheet', role: 'teacher_mark', number: '16', subpart: '(2)', text: "3'", page: 2 }),
      fragment({ assetId: 'sheet', number: '16', subpart: '(1)', text: '16.(1)（4分）', page: 2 }),
      fragment({ assetId: 'sheet', role: 'teacher_mark', number: '16', subpart: '(1)', text: "2'", page: 2 }),
    ];
    const measured = measureFragments(fragments, { wrong: ['24'] });
    expect(measured.expect).toMatchObject({ wrong: { expected: ['24'], decided: ['24'], seen: ['24'] } });
    const outcomeOf = (number: string, subpart: string | null) =>
      measured.regions.find(r => r.role === 'teacher_mark' && r.number === number && r.subpart === subpart)!.outcome;
    expect(outcomeOf('24', null)).toBe('partial');
    // Full credit on a 3-point subpart stays undecided: the parent's 9分 total is never borrowed.
    expect(outcomeOf('16', '(2)')).toBeNull();
    // The sibling subpart's own printed 4分 does decide 2' as partial.
    expect(outcomeOf('16', '(1)')).toBe('partial');
    // The helper itself: same-number/same-subpart question fragments only, role_mismatch excluded, no inferred numbers.
    expect(fullMarksForMark(fragments, fragments[2]!)).toBe(14);
    expect(fullMarksForMark(fragments, fragments[4]!)).toBeNull();
    expect(fullMarksForMark(fragments, fragments[6]!)).toBe(4);
    expect(fullMarksForMark(fragments, fragment({ role: 'teacher_mark', number: null, text: "8'" }))).toBeNull();
    const rejected = fragments.map(f => f.fragmentId === fragments[1]!.fragmentId ? { ...f, uncertainties: ['role_mismatch'] } : f);
    expect(fullMarksForMark(rejected, fragments[2]!)).toBeNull();
    const uncertain = fragments.map(f => f.fragmentId === fragments[1]!.fragmentId ? { ...f, check: 'low' as const, uncertainties: ['blurry'] } : f);
    expect(fullMarksForMark(uncertain, fragments[2]!)).toBeNull();
    // Codex P2 regression: when sheet precedes paper and totals differ, paper score wins over sheet header (with or without explicit pageKinds).
    const sheetFirst = [
      fragment({ assetId: 'sheet', number: '19', text: '19.（10分）', page: 1 }),
      fragment({ assetId: 'sheet', role: 'teacher_mark', number: '19', text: "8'", page: 1 }),
      fragment({ assetId: 'paper', number: '19', text: '19.（8分）合成以原卷分值为准的题干。', page: 2 }),
    ];
    const kinds = new Map<string, 'paper' | 'answer_sheet' | null>([['sheet', 'answer_sheet'], ['paper', 'paper']]);
    expect(fullMarksForMark(sheetFirst, sheetFirst[1]!, kinds)).toBe(8);
    expect(fullMarksForMark(sheetFirst, sheetFirst[1]!)).toBe(8);
    expect(measureFragments(sheetFirst, { wrong: ['19'] }, kinds).expect?.wrong?.decided).toEqual([]);
    expect(measureFragments(sheetFirst, { wrong: ['19'] }).regions.find(r => r.role === 'teacher_mark')!.outcome).toBeNull();
  });

  it('gives back the expectation lists a stored result was scored against', () => {
    const wanted = { questions: ['1', '2'], wrong: ['1'], right: ['2'] };
    expect(storedExpectation(measureFragments([fragment({ number: '1' })], wanted).expect)).toEqual(wanted);
    expect(storedExpectation(measureFragments([fragment({ number: '1' })]).expect)).toBeUndefined();
  });

  it('prices qwen4-max calls from the catalog instead of leaving them unpriced (#376)', () => {
    expect(MODEL_CATALOG['qwen4-max']).toBeDefined();
    // Verified DashScope Beijing pay-as-you-go rate noted in Issue #376.
    expect(MODEL_CATALOG['qwen4-max'].rates.beijing).toEqual({ inputCnyPerMillion: 10, outputCnyPerMillion: 30 });
    const totals = totalCalls([{ usageId: null, stage: 'material_extract', model: 'qwen4-max', durationMs: 100, inputTokens: 1_000_000, outputTokens: 500_000, error: null }]);
    // 1M input × 10 + 0.5M output × 30 = 10 + 15 = 25 CNY.
    expect(totals.estimatedCny).toBe(25);
  });

  it('prints before → after for changed cells when given a previous run', () => {
    const result = (fields: Partial<CaseResult>): CaseResult => ({ id: 'p', title: 't', source: 'generated', mode: 'single', pages: 1, status: 'ok', error: null, wallMs: 60_000,
      calls: { total: 7, failed: 0, parseRejected: 0, parseCodes: {}, byStage: {} }, tokens: { input: 100, output: 10 }, modelMs: 1, estimatedCny: 0.001,
      ...measureFragments([fragment({ box: { x: 0, y: 0, width: 1, height: 0.02 } })]), warnings: [], ...fields });
    const meta = { startedAt: '2026-11-29T00:00:00.000Z', finishedAt: '2026-11-29T00:01:00.000Z', manifest: 'm.json', models: { material_extract: 'x' } };
    const before = summarizeRegression([result({})], meta);
    const after = summarizeRegression([result({ calls: { total: 5, failed: 0, parseRejected: 1, parseCodes: { invalid_output: 1 }, byStage: {} } })], meta);
    const markdown = regressionMarkdown(after, before);
    expect(markdown).toContain('| p | 完成 | 1 | 7 → 5 | 0 | 0 → 1 |');
    expect(markdown).toContain('输出被拒 invalid_output×1');
  });
});

describe('regression run against a stand-in model', () => {
  async function stubModel(verifyFailures: number): Promise<string> {
    let misses = 0;
    const server = http.createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as { messages: { role: string; content: { type: string; text?: string }[] }[] };
      const p = JSON.parse(body.messages.find(m => m.role === 'user')!.content.find(c => c.type === 'text')!.text!) as { operation: string; source: unknown; candidate?: { key: string } };
      const value = p.operation === 'locate'
        ? { document: { title: null, subject: '化学', date: null, printedCode: null, page: 1 }, candidates: [
          { key: 'q1', role: 'question', box: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 }, number: '1', subpart: null, page: 1, order: 0, requiresDiagram: false },
          { key: 'm1', role: 'teacher_mark', box: { x: 0.8, y: 0.1, width: 0.1, height: 0.05 }, number: '1', subpart: null, page: 1, order: 1, requiresDiagram: false }] }
        : p.operation === 'read' ? { candidateKey: p.candidate!.key, text: p.candidate!.key === 'm1' ? '×' : '下列物质中属于纯净物的是' }
          : misses++ < verifyFailures ? { check: 'perhaps' } : { candidateKey: p.candidate!.key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }], usage: { prompt_tokens: 1000, completion_tokens: 50 } }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  }
  async function page(): Promise<string> {
    const file = path.join(dir, 'page.jpg');
    fs.writeFileSync(file, await sharp({ create: { width: 300, height: 400, channels: 3, background: '#fff' } }).jpeg().toBuffer());
    return file;
  }
  const testCase = (file: string): RegressionCase => ({ id: 'synthetic', title: 'synthetic', files: [file], mode: 'single', source: 'generated', expect: { questions: ['1'], wrong: ['1'] } });

  it('runs the production provider, retries a rejected verify and counts calls, rejections and expectations', async () => {
    const baseUrl = await stubModel(1);
    const result = await runRegressionCase(testCase(await page()), {
      chat: { baseUrl, apiKey: 'k', timeoutMs: 5000, bailianOnly: false, models: { material_extract: 'qwen3.8-27b', material_verify: 'qwen3.8-27b', material_answer: 'a', material_grade: 'g' } },
      mode: 'openai', roots: { repoRoot: dir, localDir: dir }, storeDir: path.join(dir, 'store'), budget: { max: 50, used: 0 }, signal: new AbortController().signal, retryDelaysMs: [1, 1],
    });
    expect(result).toMatchObject({ status: 'ok', error: null, numbers: ['1'],
      calls: { total: 6, failed: 0, parseRejected: 1, parseCodes: { invalid_output: 1 } },
      fragments: { teacherMarks: { total: 1, passed: 1 } },
      expect: { questions: { missing: [] }, wrong: { decided: ['1'], seen: ['1'] } } });
    expect(result.calls.byStage).toMatchObject({ material_extract: { calls: 3 }, material_verify: { calls: 3 } });
    expect(result.tokens).toEqual({ input: 6000, output: 300 });
    // qwen3.8-27b Beijing pay-as-you-go: 3 / 12 CNY per million tokens.
    expect(result.estimatedCny).toBeCloseTo((6000 * 3 + 300 * 12) / 1_000_000, 6);
    expect(fs.existsSync(path.join(dir, 'store', 'ai-raw.db'))).toBe(true);
  });

  it('fails only the page whose photo cannot be decoded', async () => {
    const file = path.join(dir, 'broken.jpg');
    fs.writeFileSync(file, 'not an image');
    const chat = { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', timeoutMs: 1000, bailianOnly: false, models: { material_extract: 'm', material_verify: 'm', material_answer: 'a', material_grade: 'g' } };
    const budget = { max: 10, used: 0 };
    const result = await runRegressionCase(testCase(file), { chat, mode: 'openai', roots: { repoRoot: dir, localDir: dir }, storeDir: path.join(dir, 'store'), budget, signal: new AbortController().signal, retryDelaysMs: [1, 1] });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'invalid_image' }, calls: { total: 0 } });
    expect(budget.used).toBe(0);
  });

  it('stops at the call budget and skips a page that is not on this machine', async () => {
    const baseUrl = await stubModel(0);
    const chat = { baseUrl, apiKey: 'k', timeoutMs: 5000, bailianOnly: false, models: { material_extract: 'm', material_verify: 'm', material_answer: 'a', material_grade: 'g' } };
    const options = { chat, mode: 'openai' as const, roots: { repoRoot: dir, localDir: dir }, storeDir: path.join(dir, 'store'), budget: { max: 1, used: 0 }, signal: new AbortController().signal, retryDelaysMs: [1, 1] };
    const stopped = await runRegressionCase(testCase(await page()), options);
    expect(stopped.calls.total).toBe(1);
    expect(stopped.status).not.toBe('ok');
    const skipped = await runRegressionCase({ ...testCase('local:absent.jpg'), source: 'real' }, options);
    expect(skipped).toMatchObject({ status: 'skipped', skippedReason: '本机没有：absent.jpg' });
  });
});

describe('multi-page regression surfaces a dropped page (#374)', () => {
  /** Answers locate-set per current page (submission.pageIndex); read/verify always succeed. */
  async function stubSetModel(locateSetAnswer: (pageIndex: number) => unknown): Promise<string> {
    const server = http.createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as { messages: { role: string; content: { type: string; text?: string }[] }[] };
      const p = JSON.parse(body.messages.find(m => m.role === 'user')!.content.find(c => c.type === 'text')!.text!) as { operation: string; submission?: { pageIndex?: number }; candidate?: { key: string } };
      const value = p.operation === 'locate-set' ? locateSetAnswer(p.submission?.pageIndex ?? 0)
        : p.operation === 'read' ? { candidateKey: p.candidate!.key, text: '合成题干' }
          : { candidateKey: p.candidate!.key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  }
  async function pageFile(name: string): Promise<string> {
    const file = path.join(dir, name);
    fs.writeFileSync(file, await sharp({ create: { width: 300, height: 400, channels: 3, background: '#fff' } }).jpeg().toBuffer());
    return file;
  }
  const setInventory = (assetId: string, printedPage: number, number: string) => ({
    assetId,
    document: { title: null, subject: null, date: null, printedCode: null, page: printedPage },
    candidates: [{ key: `q-${assetId}`, role: 'question', box: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 }, number, subpart: null, page: printedPage, order: 0, requiresDiagram: false }],
    warnings: [],
  });
  const runOptions = (baseUrl: string) => ({
    chat: { baseUrl, apiKey: 'k', timeoutMs: 5000, bailianOnly: false, models: { material_extract: 'm', material_verify: 'm', material_answer: 'a', material_grade: 'g' } },
    mode: 'openai' as const, roots: { repoRoot: dir, localDir: dir }, storeDir: path.join(dir, 'store'), budget: { max: 50, used: 0 }, signal: new AbortController().signal, retryDelaysMs: [1, 1],
  });
  const twoPageCase = (id: string, files: string[]): RegressionCase => ({ id, title: 'synthetic two-page set', files, mode: 'multi', source: 'generated', pageKinds: ['paper', 'answer_sheet'] });

  it('downgrades to partial and warns set_page_missing when a failed locate drops a page', async () => {
    // Page 1's locate succeeds with its own number; page 2's locate returns an invalid structure, so the
    // provider skips page 2 and result.set carries page 1 only.
    const baseUrl = await stubSetModel(pageIndex => pageIndex === 1
      ? { pages: [setInventory('setdrop-p1', 1, '11')] }
      : { pages: [{ ...setInventory('setdrop-p2', 2, '12'), candidates: 'not-a-list' }] });
    const result = await runRegressionCase(twoPageCase('setdrop', [await pageFile('setdrop-1.jpg'), await pageFile('setdrop-2.jpg')]), runOptions(baseUrl));
    expect(result.status).toBe('partial');
    expect(result.warnings).toContain('set_page_missing:2');
    expect(result.warnings).not.toContain('set_page_missing:1');
    expect(result.numbers).toEqual(['11']);
    const summary = summarizeRegression([result], { startedAt: '2026-12-20T00:00:00.000Z', finishedAt: '2026-12-20T00:00:05.000Z', manifest: 'm.json', models: { material_extract: 'm' } });
    expect(summary.totals.partial).toBe(1);
    const md = regressionMarkdown(summary);
    expect(md).toContain('部分完成');
    expect(md).toContain('set_page_missing:2');
  });

  it('does not warn set_page_missing when a sibling page locate recovers the failed page', async () => {
    // Page 1's own locate fails, but page 2's locate returns inventories for both pages.
    const baseUrl = await stubSetModel(pageIndex => pageIndex === 1
      ? { pages: [{ ...setInventory('setrec-p1', 1, '31'), candidates: 'not-a-list' }] }
      : { pages: [setInventory('setrec-p1', 1, '31'), setInventory('setrec-p2', 2, '32')] });
    const result = await runRegressionCase(twoPageCase('setrec', [await pageFile('setrec-1.jpg'), await pageFile('setrec-2.jpg')]), runOptions(baseUrl));
    expect(result.status).toBe('ok');
    expect(result.warnings.some(warning => warning.startsWith('set_page_missing'))).toBe(false);
    expect(result.numbers).toEqual(['31', '32']);
  });

  it('accepts the wrapped [{pages:[…]}] locate-set shape and keeps both pages and their numbers', async () => {
    const wrapped = [{ pages: [setInventory('setwrap-p1', 1, '21'), setInventory('setwrap-p2', 2, '22')] }];
    const baseUrl = await stubSetModel(() => wrapped);
    const result = await runRegressionCase(twoPageCase('setwrap', [await pageFile('setwrap-1.jpg'), await pageFile('setwrap-2.jpg')]), runOptions(baseUrl));
    expect(result.status).toBe('ok');
    expect(result.warnings.some(warning => warning.startsWith('set_page_missing'))).toBe(false);
    expect(result.numbers).toEqual(['21', '22']);
  });
});
