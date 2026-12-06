import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import sharp from 'sharp';
import { SCHEMA_SQL } from '../../src/db/schema.js';
import { migrateMaterials } from '../../src/materials/schema.js';
import { MaterialStore } from '../../src/materials/store.js';
import { MaterialJobs } from '../../src/materials/jobs.js';
import { MaterialUploads } from '../../src/materials/uploads.js';
import { extractMaterial, registerMaterialExtraction } from '../../src/materials/extraction.js';
import { BackgroundVerify } from '../../src/materials/backgroundVerify.js';
import { createMaterialProvider, type MaterialProviderOptions } from '../../src/materials/provider.js';
import { latestFragments } from '../../src/materials/queries.js';
import { setQuestionIncluded } from '../../src/materials/learning.js';
import { ChatClient, type ChatOptions } from '../../src/ai/chatClient.js';
import { PreemptedError } from '../../src/studentHost/parentPermit.js';
import { FALLBACK_LEDGER_FILE, readFallbackToday } from '../../src/ai/fallbackBudget.js';
import { newId, now } from '../../src/db/connection.js';
import { MobileRecognitionService } from '../../src/mobile/service.js';
import { MobileRecognitionStore } from '../../src/mobile/store.js';
import type { Fragment } from '../../src/materials/contracts.js';

/**
 * Background verification lane (#215): scheduling, preemption, resume, supersede, failover attempt
 * counting and the region-failure isolation, all on synthetic HTTP fixtures (never a real model).
 */
const cleanups: (() => Promise<void>)[] = [];
const savedFast = process.env.SEL_INTAKE_FAST_MODE;
const savedVerify = process.env.SEL_INTAKE_BACKGROUND_VERIFY;
afterEach(async () => {
  if (savedFast === undefined) delete process.env.SEL_INTAKE_FAST_MODE; else process.env.SEL_INTAKE_FAST_MODE = savedFast;
  if (savedVerify === undefined) delete process.env.SEL_INTAKE_BACKGROUND_VERIFY; else process.env.SEL_INTAKE_BACKGROUND_VERIFY = savedVerify;
  vi.unstubAllEnvs(); vi.unstubAllGlobals();
  for (const close of cleanups.splice(0).reverse()) await close();
});
const flags = (fast: string | undefined, verify: string | undefined) => {
  if (fast === undefined) delete process.env.SEL_INTAKE_FAST_MODE; else process.env.SEL_INTAKE_FAST_MODE = fast;
  if (verify === undefined) delete process.env.SEL_INTAKE_BACKGROUND_VERIFY; else process.env.SEL_INTAKE_BACKGROUND_VERIFY = verify;
};

const image = () => sharp({ create: { width: 100, height: 100, channels: 3, background: '#fff' } }).jpeg().toBuffer();
const document = { title: 'Synthetic page', subject: '数学', date: null, printedCode: 'SYNTH', page: 1 };
const candidate = { key: 'q', role: 'question', box: { x: 0, y: 0, width: 1, height: 0.5 }, number: '4', subpart: null, page: 1, order: 0, requiresDiagram: false };
const candidate4 = { ...candidate, key: 'q4', number: '4' };
const candidate5 = { ...candidate, key: 'q5', number: '5', box: { x: 0, y: 0.5, width: 1, height: 0.5 }, order: 1 };
const regionKey = (c: typeof candidate) => createHash('sha256').update(JSON.stringify([c.role, c.box, c.number, c.subpart, c.page])).digest('hex').slice(0, 12);

/** Single fast page, no student work: intake grading never adds extra model calls to these fixtures. */
function fastPage() {
  return {
    page: { subject: '数学', title: 'Synthetic fast page', printedPage: 1, printedCode: 'FAST-1' },
    questions: [{
      number: '4', continuesFromPrevious: false, box: { x: 0.02, y: 0.05, width: 0.9, height: 0.4 }, text: '快速题干 4×5',
      figures: [], chapter: null, knowledgePoints: [], work: [],
      redMarks: [{ subpart: null, kind: 'cross', text: null, box: { x: 0.6, y: 0.3, width: 0.06, height: 0.06 } }],
      printedAnswer: null,
    }],
    warnings: [],
  };
}
function twoQuestionFastPage() {
  const page = fastPage();
  page.questions.push({
    number: '5', continuesFromPrevious: false, box: { x: 0.02, y: 0.55, width: 0.9, height: 0.4 }, text: '快速题干 5×5',
    figures: [], chapter: null, knowledgePoints: [], work: [],
    redMarks: [{ subpart: null, kind: 'cross', text: null, box: { x: 0.6, y: 0.8, width: 0.06, height: 0.06 } }],
    printedAnswer: null,
  });
  return page;
}
type Request = { model: string; messages: { role: string; content: string | { type: string; text?: string }[] }[]; max_tokens: number };
function context(body: Request): { operation: string; candidate?: { key: string }; pages?: { assetId: string }[] } {
  const content = body.messages.find(m => m.role === 'user')!.content as { type: string; text?: string }[];
  return JSON.parse(content.find(p => p.type === 'text')!.text!);
}
function send(res: http.ServerResponse, value: unknown) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] })); }
function legacyResponse(body: Request) {
  const c = context(body);
  if (c.operation === 'locate' || c.operation === 'locate-set') return { document, candidates: [candidate], warnings: [] };
  if (c.operation === 'read') return { candidateKey: c.candidate!.key, text: '核对题干 4×5（全部条件）', uncertainties: [] };
  return { candidateKey: c.candidate!.key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] };
}
async function local(respond: (body: Request, res: http.ServerResponse) => void) {
  const requests: Request[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Request; requests.push(body); respond(body, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { requests, chat: { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, apiKey: 'synthetic', timeoutMs: 5000, bailianOnly: false, models: { material_extract: 'extract', material_fast: 'fast-model', material_verify: 'verify', material_answer: 'answer', material_grade: 'grade' } } };
}
async function jobsFixture(respond: (body: Request, res: http.ServerResponse) => void) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'material-bgverify-'));
  const db = new DatabaseSync(path.join(dir, 'app.db')); db.exec('PRAGMA foreign_keys=ON'); db.exec(SCHEMA_SQL); migrateMaterials(db);
  db.exec("INSERT INTO student_profile(id,nickname,created_at) VALUES ('student','Synthetic','2026-10-20')");
  const store = new MaterialStore(db, 'student'); store.createCapture(randomUUID());
  const scheduler = new MobileRecognitionService(await MobileRecognitionStore.open(dir), { inventory: async () => ({ candidates: [], warnings: [], capacityReached: false }), recognizeQuestion: async () => { throw new Error('unused'); } });
  const jobs = new MaterialJobs(store, scheduler, null); jobs.retryDelaysMs = [1, 2]; const uploads = new MaterialUploads(store, jobs, null);
  const f = await local(respond);
  cleanups.push(async () => { await scheduler.stop(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const bytes = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#fff' } }).png().toBuffer();
  const captureId = (db.prepare('SELECT id FROM material_capture WHERE owner_id=?').get('student') as { id: string }).id;
  return { dir, db, store, jobs, uploads, scheduler, chat: f.chat, requests: f.requests, input: { captureId, uploadId: randomUUID(), filename: 'synthetic.png', bytes, hints: {} } };
}
type Fixture = Awaited<ReturnType<typeof jobsFixture>>;
/** Register the production extract path with a test-controlled lane (same trigger code as production). */
function registerLane(f: Fixture, chatExtra: Partial<ChatOptions> = {}, mode: 'openai' | 'mock' = 'openai') {
  const options: MaterialProviderOptions = { mode, chat: mode === 'openai' ? { ...f.chat, ...chatExtra } : undefined };
  const bg = new BackgroundVerify(f.store, f.jobs, f.scheduler, options);
  bg.retryDelaysMs = [1, 2]; bg.preemptRetryDelayMs = 20; bg.gateRetryDelayMs = 10;
  f.jobs.register('extract', async (jobId, signal) => {
    const row = f.db.prepare(`SELECT j.asset_id, a.revision, a.hints_json FROM material_job j JOIN material_asset a ON a.owner_id=j.owner_id AND a.id=j.asset_id WHERE j.owner_id=? AND j.id=?`).get('student', jobId) as { asset_id: string; revision: number; hints_json: string };
    const source = f.uploads.source(row.asset_id);
    const provider = createMaterialProvider(options, { source: { assetId: row.asset_id, revision: row.revision, sourceHash: source.sourceHash }, request: (key, invoke) => f.jobs.request(jobId, key, invoke), hasStageResult: key => f.jobs.execution(jobId).stages[key]?.state === 'succeeded' });
    await extractMaterial(f.store, provider, jobId, signal, undefined, f.jobs, bg);
  });
  return bg;
}
const rows = (f: Fixture) => f.db.prepare('SELECT id,asset_id,revision,state,execution_json,error,summary_json FROM material_background_verify ORDER BY rowid').all() as { id: string; asset_id: string; revision: number; state: string; execution_json: string; error: string | null; summary_json: string | null }[];
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** Insert an asset backed by a real image file, without starting a job. */
async function seedAsset(f: Fixture, hints: Record<string, unknown> = {}, captureId?: string) {
  const bytes = await image();
  const hash = createHash('sha256').update(bytes).digest('hex');
  const filePath = path.join(f.dir, `seed-${randomUUID()}.jpg`);
  writeFileSync(filePath, bytes);
  const batch = newId('bat'); const asset = newId('ast');
  f.db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES (?,?,?)').run(batch, 'student', now());
  f.db.prepare('INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at) VALUES (?,?,?,?,?,?,?,?)').run(asset, batch, 'seed.jpg', 'image/jpeg', bytes.length, hash, filePath, now());
  const capture = captureId ?? f.store.createCapture(randomUUID()).id;
  f.db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id,hints_json) VALUES (?,?,?,?,?)').run(asset, 'student', capture, asset, JSON.stringify(hints));
  return { assetId: asset, hash };
}
const run = { stage: 'material_extract', model: 'm', durationMs: 1, promptTokens: null, completionTokens: null, maxTokens: 8192, thinking: false, promptVersion: 'material-v1.5' };

describe('flag and trigger', () => {
  it.each([undefined, '0', 'true', 'yes'])('verify flag %p with fast intake on: no rows, no scheduling', async verify => {
    flags('1', verify);
    const f = await jobsFixture((_body, res) => send(res, fastPage()));
    registerMaterialExtraction(f.store, f.jobs, f.uploads, { mode: 'openai', chat: f.chat });
    const saved = await f.uploads.save(f.input);
    await expect.poll(() => f.jobs.get(saved.job.id)?.state).toBe('succeeded');
    await sleep(30);
    expect(rows(f)).toEqual([]);
    expect(f.requests).toHaveLength(1); // only the fast call; the lane never ran
  });

  it('verify flag on but fast mode off: legacy extract enqueues nothing', async () => {
    flags('0', '1');
    const f = await jobsFixture((body, res) => send(res, legacyResponse(body)));
    registerMaterialExtraction(f.store, f.jobs, f.uploads, { mode: 'openai', chat: f.chat });
    const saved = await f.uploads.save(f.input);
    await expect.poll(() => f.jobs.get(saved.job.id)?.state).toBe('succeeded');
    await sleep(30);
    expect(rows(f)).toEqual([]);
  });

  it('a persisted single-page fast result enqueues exactly one row for (asset, revision)', async () => {
    flags('1', '1');
    const f = await jobsFixture((body, res) => send(res, context(body).operation === 'fast' ? fastPage() : legacyResponse(body)));
    registerLane(f);
    const saved = await f.uploads.save(f.input);
    await expect.poll(() => f.jobs.get(saved.job.id)?.state).toBe('succeeded');
    await expect.poll(() => rows(f).length).toBe(1);
    expect(rows(f)[0]).toMatchObject({ asset_id: saved.assetId, revision: 1 });
    await expect.poll(() => rows(f)[0]!.state).toBe('succeeded');
    // Re-enqueueing the same (asset, revision) is idempotent.
    const bg = new BackgroundVerify(f.store, f.jobs, f.scheduler, { mode: 'openai', chat: f.chat });
    bg.enqueue(saved.assetId, 1);
    expect(rows(f)).toHaveLength(1);
  });

  it('a multi-page set never enqueues, even with both flags on', async () => {
    flags('1', '1');
    const f = await jobsFixture((body, res) => {
      const c = context(body);
      if (c.operation === 'locate-set') { send(res, { pages: (c.pages ?? []).map(p => ({ assetId: p.assetId, document, candidates: [candidate], warnings: [] })) }); return; }
      send(res, legacyResponse(body));
    });
    registerLane(f);
    const capture = f.store.createCapture(randomUUID()).id;
    const a = await seedAsset(f, { captureMode: 'multi', pageIndex: 1, pageCount: 2, pageKind: 'paper' }, capture);
    const b = await seedAsset(f, { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' }, capture);
    const job = f.jobs.enqueue('extract', a.assetId, randomUUID(), a.hash, { input: { setRole: 'lead' } });
    await expect.poll(() => f.jobs.get(job.id)?.state).toBe('succeeded');
    expect(f.db.prepare('SELECT extraction_json FROM material_asset WHERE id=?').get(b.assetId)).toMatchObject({ extraction_json: expect.any(String) });
    await sleep(30);
    expect(rows(f)).toEqual([]);
  });
});

describe('end-to-end correction through the production wiring (mock mode)', () => {
  it('corrects only the matched stem, keeps everything student-visible otherwise unchanged', async () => {
    flags('1', '1');
    const f = await jobsFixture((_body, res) => send(res, {}));
    registerMaterialExtraction(f.store, f.jobs, f.uploads, { mode: 'mock' });
    const saved = await f.uploads.save(f.input);
    await expect.poll(() => f.jobs.get(saved.job.id)?.state).toBe('succeeded');
    await expect.poll(() => rows(f).length).toBe(1);
    // #216: nothing is filed automatically any more; the student picks question 1, so the lane also
    // exercises the filed-item path (excerpt refresh) next to an unfiled question 2.
    const first = f.store.listQuestions().find(q => q.number === '1')!;
    expect(setQuestionIncluded(f.store, first.id, true, first.revision).itemId).toBeTruthy();
    // The trigger fires while the extract job is still running; the gate defers, the watchdog resume drives it.
    await f.scheduler.resumeIncompleteJobs();
    await expect.poll(() => rows(f)[0]!.state, { timeout: 10000 }).toBe('succeeded');
    const summary = JSON.parse(rows(f)[0]!.summary_json!);
    expect(summary).toMatchObject({ questions: 2, corrected: 1, skipped: 1 });
    const questions = latestFragments(f.store, saved.assetId).filter(fr => fr.role === 'question');
    // Mock legacy verifies question 1 only; question 2 has no legacy match and keeps its fast text.
    expect(questions.find(q => q.number === '1')!.text).toBe('Synthetic question: 1 + 1 = ?');
    expect(questions.find(q => q.number === '2')!.text).toBe('Synthetic fast question: 2 + 2 = ?');
    const item = f.db.prepare('SELECT id,text_excerpt FROM error_item').all() as { id: string; text_excerpt: string }[];
    expect(item).toHaveLength(1);
    expect(item[0]!.text_excerpt).toBe('Synthetic question: 1 + 1 = ?');
    // Nothing student-visible was added: no correction rows, no new job kinds, summary has counts only.
    expect(f.db.prepare('SELECT count(*) n FROM correction').get()).toEqual({ n: 0 });
    const kinds = (f.db.prepare('SELECT DISTINCT kind FROM material_job').all() as { kind: string }[]).map(r => r.kind);
    expect(kinds.every(k => ['extract', 'answer', 'grade'].includes(k))).toBe(true);
    expect(JSON.stringify(summary)).not.toContain('Synthetic');
    expect(f.db.prepare("SELECT status FROM material_asset WHERE id=?").get(saved.assetId)).toEqual({ status: 'extracted' });
  });
});

describe('failover attempt counting (#215 defect 1)', () => {
  const TOKEN_PLAN = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
  const dashscope = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
  /** Synthetic fetch: Token Plan always fails; pay-as-you-go answers from the fixture. No real network. */
  function stubFailover(payg: (body: Request) => unknown, tpStatus = 401) {
    const calls: { host: 'tp' | 'payg'; operation: string; key?: string }[] = [];
    vi.stubEnv('SEL_TOKEN_PLAN_API_KEY', 'synthetic-plan');
    vi.stubGlobal('fetch', (url: string | URL, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? '{}') as Request;
      const c = body.messages ? context(body) : { operation: 'unknown' as string, candidate: undefined };
      const host = String(url).startsWith(TOKEN_PLAN) ? 'tp' : 'payg';
      calls.push({ host, operation: c.operation, ...(c.candidate ? { key: c.candidate.key } : {}) });
      if (host === 'tp') return Promise.resolve(new Response('{}', { status: tpStatus }));
      const value = payg(body);
      return Promise.resolve(value instanceof Response ? value : new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] })));
    });
    return calls;
  }
  const bailianChat = { baseUrl: dashscope, apiKey: 'synthetic-backup', timeoutMs: 5000, bailianOnly: true, models: { material_extract: 'extract', material_fast: 'fast-model', material_verify: 'verify', material_answer: 'answer', material_grade: 'grade' } };

  it('a failing background stage gets 3 real tries = 3 primary + 3 fallback requests, not 1.5', async () => {
    flags('1', '1');
    const f = await jobsFixture((_body, res) => send(res, {}));
    const calls = stubFailover(body => context(body).operation === 'fast' ? fastPage() : new Response('{}', { status: 503 }));
    const bg = new BackgroundVerify(f.store, f.jobs, f.scheduler, { mode: 'openai', chat: bailianChat });
    bg.retryDelaysMs = [1, 2]; bg.gateRetryDelayMs = 10;
    f.jobs.register('extract', async (jobId, signal) => {
      const row = f.db.prepare(`SELECT j.asset_id, a.revision FROM material_job j JOIN material_asset a ON a.owner_id=j.owner_id AND a.id=j.asset_id WHERE j.owner_id=? AND j.id=?`).get('student', jobId) as { asset_id: string; revision: number };
      const source = f.uploads.source(row.asset_id);
      const provider = createMaterialProvider({ mode: 'openai', chat: bailianChat }, { source: { assetId: row.asset_id, revision: row.revision, sourceHash: source.sourceHash }, request: (key, invoke) => f.jobs.request(jobId, key, invoke), hasStageResult: key => f.jobs.execution(jobId).stages[key]?.state === 'succeeded' });
      await extractMaterial(f.store, provider, jobId, signal, undefined, f.jobs, bg);
    });
    const saved = await f.uploads.save(f.input);
    await expect.poll(() => f.jobs.get(saved.job.id)?.state).toBe('succeeded');
    await expect.poll(() => rows(f).length).toBe(1);
    await expect.poll(() => rows(f)[0]!.state, { timeout: 10000 }).toBe('failed');
    const locate = calls.filter(c => c.operation === 'locate');
    expect(locate).toEqual([
      { host: 'tp', operation: 'locate' }, { host: 'payg', operation: 'locate' },
      { host: 'tp', operation: 'locate' }, { host: 'payg', operation: 'locate' },
      { host: 'tp', operation: 'locate' }, { host: 'payg', operation: 'locate' },
    ]);
    const execution = JSON.parse(rows(f)[0]!.execution_json);
    expect(execution.stages['material-v1:1:locate']).toMatchObject({ attempts: 3, state: 'failed' });
    expect(JSON.parse(rows(f)[0]!.error!)).toMatchObject({ code: 'provider_unavailable' });
  });

  it('a region whose fallback keeps returning invalid verify output spends 3 primary + 3 fallback requests, then only that region fails', async () => {
    flags('1', '1');
    const f = await jobsFixture((_body, res) => send(res, {}));
    const calls = stubFailover(body => {
      const c = context(body);
      if (c.operation === 'fast') return twoQuestionFastPage();
      if (c.operation === 'locate') return { document, candidates: [candidate4, candidate5], warnings: [] };
      if (c.operation === 'read') return { candidateKey: c.candidate!.key, text: c.candidate!.key === 'q4' ? '核对题干四（全部条件）' : '核对题干五', uncertainties: [] };
      if (c.candidate!.key === 'q5') return {}; // invalid verify output, retryable, forever
      return { candidateKey: c.candidate!.key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] };
    });
    const bg = new BackgroundVerify(f.store, f.jobs, f.scheduler, { mode: 'openai', chat: bailianChat });
    bg.retryDelaysMs = [1, 2]; bg.gateRetryDelayMs = 10;
    f.jobs.register('extract', async (jobId, signal) => {
      const row = f.db.prepare(`SELECT j.asset_id, a.revision FROM material_job j JOIN material_asset a ON a.owner_id=j.owner_id AND a.id=j.asset_id WHERE j.owner_id=? AND j.id=?`).get('student', jobId) as { asset_id: string; revision: number };
      const source = f.uploads.source(row.asset_id);
      const provider = createMaterialProvider({ mode: 'openai', chat: bailianChat }, { source: { assetId: row.asset_id, revision: row.revision, sourceHash: source.sourceHash }, request: (key, invoke) => f.jobs.request(jobId, key, invoke), hasStageResult: key => f.jobs.execution(jobId).stages[key]?.state === 'succeeded' });
      await extractMaterial(f.store, provider, jobId, signal, undefined, f.jobs, bg);
    });
    const saved = await f.uploads.save(f.input);
    await expect.poll(() => f.jobs.get(saved.job.id)?.state).toBe('succeeded');
    await expect.poll(() => rows(f)[0]?.state, { timeout: 15000 }).toBe('succeeded');
    // The failing region's verify made exactly 6 requests: 3 primary (401) + 3 fallback (invalid).
    const verify5 = calls.filter(c => c.operation === 'verify' && c.key === 'q5');
    expect(verify5).toEqual([
      { host: 'tp', operation: 'verify', key: 'q5' }, { host: 'payg', operation: 'verify', key: 'q5' },
      { host: 'tp', operation: 'verify', key: 'q5' }, { host: 'payg', operation: 'verify', key: 'q5' },
      { host: 'tp', operation: 'verify', key: 'q5' }, { host: 'payg', operation: 'verify', key: 'q5' },
    ]);
    const summary = JSON.parse(rows(f)[0]!.summary_json!);
    expect(summary).toMatchObject({ questions: 2, corrected: 1, skipped: 1, regionsFailed: 1 });
    const stems = latestFragments(f.store, saved.assetId).filter(fr => fr.role === 'question');
    expect(stems.find(s => s.number === '4')!.text).toBe('核对题干四（全部条件）');
    expect(stems.find(s => s.number === '5')!.text).toBe('快速题干 5×5');
  });

  it('a successful failover consumes exactly one attempt per stage', async () => {
    flags('1', '1');
    const f = await jobsFixture((_body, res) => send(res, {}));
    const calls = stubFailover(body => context(body).operation === 'fast' ? fastPage() : legacyResponse(body));
    const bg = new BackgroundVerify(f.store, f.jobs, f.scheduler, { mode: 'openai', chat: bailianChat });
    bg.retryDelaysMs = [1, 2]; bg.gateRetryDelayMs = 10;
    f.jobs.register('extract', async (jobId, signal) => {
      const row = f.db.prepare(`SELECT j.asset_id, a.revision FROM material_job j JOIN material_asset a ON a.owner_id=j.owner_id AND a.id=j.asset_id WHERE j.owner_id=? AND j.id=?`).get('student', jobId) as { asset_id: string; revision: number };
      const source = f.uploads.source(row.asset_id);
      const provider = createMaterialProvider({ mode: 'openai', chat: bailianChat }, { source: { assetId: row.asset_id, revision: row.revision, sourceHash: source.sourceHash }, request: (key, invoke) => f.jobs.request(jobId, key, invoke), hasStageResult: key => f.jobs.execution(jobId).stages[key]?.state === 'succeeded' });
      await extractMaterial(f.store, provider, jobId, signal, undefined, f.jobs, bg);
    });
    const saved = await f.uploads.save(f.input);
    await expect.poll(() => f.jobs.get(saved.job.id)?.state).toBe('succeeded');
    await expect.poll(() => rows(f)[0]?.state, { timeout: 10000 }).toBe('succeeded');
    const execution = JSON.parse(rows(f)[0]!.execution_json);
    for (const key of ['material-v1:1:locate', 'material-v1:1:read:q:' + regionKey(candidate), 'material-v1:1:verify:q:' + regionKey(candidate)]) {
      expect(execution.stages[key]).toMatchObject({ attempts: 1, state: 'succeeded' });
    }
    expect(calls.filter(c => c.operation === 'locate')).toEqual([{ host: 'tp', operation: 'locate' }, { host: 'payg', operation: 'locate' }]);
    // The stem was corrected through the verified legacy text.
    const stems = latestFragments(f.store, saved.assetId).filter(fr => fr.role === 'question');
    expect(stems[0]!.text).toBe('核对题干 4×5（全部条件）');
  });
});

describe('region failure isolation (#215 defect 2)', () => {
  it('one region exhausting its verify budget fails only that region; the lane still corrects the rest', async () => {
    flags('1', '1');
    const f = await jobsFixture((body, res) => {
      const c = context(body);
      if (c.operation === 'fast') { send(res, twoQuestionFastPage()); return; }
      if (c.operation === 'locate') { send(res, { document, candidates: [candidate4, candidate5], warnings: [] }); return; }
      if (c.operation === 'read') { send(res, { candidateKey: c.candidate!.key, text: c.candidate!.key === 'q4' ? '核对题干四（全部条件）' : '核对题干五', uncertainties: [] }); return; }
      if (c.candidate!.key === 'q5') { send(res, {}); return; } // invalid verify output, retryable, forever
      send(res, { candidateKey: c.candidate!.key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] });
    });
    registerLane(f);
    const saved = await f.uploads.save(f.input);
    await expect.poll(() => f.jobs.get(saved.job.id)?.state).toBe('succeeded');
    await expect.poll(() => rows(f)[0]?.state, { timeout: 15000 }).toBe('succeeded');
    const summary = JSON.parse(rows(f)[0]!.summary_json!);
    expect(summary).toMatchObject({ questions: 2, corrected: 1, skipped: 1, regionsFailed: 1 });
    const stems = latestFragments(f.store, saved.assetId).filter(fr => fr.role === 'question');
    expect(stems.find(s => s.number === '4')!.text).toBe('核对题干四（全部条件）');
    expect(stems.find(s => s.number === '5')!.text).toBe('快速题干 5×5');
    // q5's verify really used its whole budget: 3 attempts, then the region was dropped.
    const execution = JSON.parse(rows(f)[0]!.execution_json);
    const verify5 = Object.entries(execution.stages).find(([key]) => key.startsWith('material-v1:1:verify:q5:'))!;
    expect(verify5[1]).toMatchObject({ attempts: 3, state: 'failed' });
  });

  it('a checkpointed budget exhaustion (crash mid-attempt) is a region failure, not a page failure — foreground too', async () => {
    flags('0', '1'); // legacy foreground flow: the same classify path must keep the page alive
    const f = await jobsFixture((body, res) => send(res, legacyResponse(body)));
    registerLane(f);
    const { assetId, hash } = await seedAsset(f);
    const verifyKey = `material-v1:1:verify:q:${regionKey(candidate)}`;
    // A crash left the verify stage at attempts=3 with no recorded error: the next requestStage throws
    // retry_budget_exhausted. Before #215 that escaped classify and failed the whole page.
    const execution = { stages: {
      'material-v1:1:locate': { round: 1, attempts: 1, state: 'succeeded', result: { value: { document, candidates: [{ ...candidate, fragmentId: newId('mfr') }], warnings: [] }, run } },
      ['material-v1:1:read:q:' + regionKey(candidate)]: { round: 1, attempts: 1, state: 'succeeded', result: { value: { candidateKey: 'q', text: '核对题干 4×5（全部条件）', uncertainties: [] }, run } },
      [verifyKey]: { round: 1, attempts: 3, state: 'running' },
    }, retryRequestIds: [] };
    const job = f.jobs.enqueue('extract', assetId, randomUUID(), hash, { input: { execution } });
    await expect.poll(() => f.jobs.get(job.id)?.state).toBe('succeeded');
    expect(f.db.prepare('SELECT status FROM material_asset WHERE id=?').get(assetId)).toEqual({ status: 'partial' });
    const fragments = (f.db.prepare("SELECT content_json FROM material_fragment WHERE owner_id='student'").all() as { content_json: string }[]).map(r => JSON.parse(r.content_json) as Fragment);
    expect(fragments[0]).toMatchObject({ role: 'question', check: 'failed' });
    expect(f.db.prepare('SELECT error FROM material_job WHERE id=?').get(job.id)).toEqual({ error: null });
  });
});

describe('scheduling, preemption and resume', () => {
  it('never starts while an extract job is queued/running; runs once the gate opens', async () => {
    flags('1', '1');
    const f = await jobsFixture((body, res) => send(res, context(body).operation === 'fast' ? fastPage() : legacyResponse(body)));
    // No extract handler yet: the uploaded job stays queued and must block the lane.
    const saved = await f.uploads.save(f.input);
    const bg = new BackgroundVerify(f.store, f.jobs, f.scheduler, { mode: 'openai', chat: f.chat });
    bg.gateRetryDelayMs = 10; bg.retryDelaysMs = [1, 2];
    bg.enqueue(saved.assetId, 1);
    await sleep(40);
    expect(rows(f)[0]!.state).toBe('queued');
    expect(f.requests).toHaveLength(0);
    registerLane(f);
    await f.jobs.resume();
    await expect.poll(() => f.jobs.get(saved.job.id)?.state).toBe('succeeded');
    await expect.poll(() => rows(f)[0]!.state, { timeout: 10000 }).toBe('succeeded');
  });

  it('at most one verification runs at a time per student worker', async () => {
    flags('1', '1');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = await jobsFixture(async (body, res) => {
      if (context(body).operation === 'verify') await gate;
      send(res, context(body).operation === 'fast' ? fastPage() : legacyResponse(body));
    });
    const bg = registerLane(f);
    const first = await f.uploads.save(f.input);
    const second = await f.uploads.save({ ...f.input, uploadId: randomUUID(), bytes: await sharp({ create: { width: 120, height: 120, channels: 3, background: '#eee' } }).png().toBuffer() });
    await expect.poll(() => f.jobs.get(first.job.id)?.state).toBe('succeeded');
    await expect.poll(() => f.jobs.get(second.job.id)?.state).toBe('succeeded');
    await expect.poll(() => rows(f).length).toBe(2);
    // The first row reaches verify and holds there; the second must stay queued.
    await expect.poll(() => rows(f).filter(r => r.state === 'running').length).toBe(1);
    let maxRunning = 1;
    for (let i = 0; i < 20; i++) {
      // Periodic watchdog resumes must not start a second concurrent verification.
      await bg.resume();
      maxRunning = Math.max(maxRunning, rows(f).filter(r => r.state === 'running').length);
      await sleep(5);
    }
    expect(maxRunning).toBe(1);
    release();
    await expect.poll(() => rows(f).every(r => r.state === 'succeeded'), { timeout: 15000 }).toBe(true);
  });

  it('preemption returns the row to queued without consuming an attempt, then completes later', async () => {
    flags('1', '1');
    let preempt = true; let extractJobId: string | null = null;
    const f = await jobsFixture((body, res) => send(res, context(body).operation === 'fast' ? fastPage() : legacyResponse(body)));
    // Arm only after the fast extract succeeded, so the preemption hits the lane's locate, not the fast call.
    const bg = registerLane(f, { beforeRequest: async () => { if (preempt && extractJobId && f.jobs.get(extractJobId)?.state === 'succeeded') { preempt = false; throw new PreemptedError(); } } });
    expect(new BackgroundVerify(f.store, f.jobs, f.scheduler, { mode: 'openai', chat: f.chat }).preemptRetryDelayMs).toBeGreaterThanOrEqual(30_000); // production default
    bg.preemptRetryDelayMs = 500;
    const saved = await f.uploads.save(f.input); extractJobId = saved.job.id;
    await expect.poll(() => f.jobs.get(saved.job.id)?.state).toBe('succeeded');
    // The first locate call yields its permit before any HTTP request: row back to queued, attempts rolled back.
    // Wait for the post-preemption queued state (the locate checkpoint exists), not the initial queued state.
    await expect.poll(() => {
      const r = rows(f)[0];
      return r?.state === 'queued' && JSON.parse(r.execution_json).stages['material-v1:1:locate'] !== undefined;
    }).toBe(true);
    expect(JSON.parse(rows(f)[0]!.execution_json).stages['material-v1:1:locate']).toMatchObject({ attempts: 0, state: 'running' });
    expect(f.requests.filter(r => context(r).operation === 'locate')).toHaveLength(0);
    await expect.poll(() => rows(f)[0]!.state, { timeout: 10000 }).toBe('succeeded');
    expect(JSON.parse(rows(f)[0]!.execution_json).stages['material-v1:1:locate']).toMatchObject({ attempts: 1, state: 'succeeded' });
    expect(f.requests.filter(r => context(r).operation === 'locate')).toHaveLength(1);
  });

  it('resume takes a crashed running row back to queued and replays its succeeded checkpoint', async () => {
    flags('1', '1');
    const f = await jobsFixture((body, res) => send(res, legacyResponse(body)));
    const { assetId, hash } = await seedAsset(f);
    // The lane merges against the persisted fast result; give the asset one (no reconciled question yet).
    const fastFragment = { assetId, fragmentId: newId('mfr'), revision: 1, box: candidate.box, sourceHash: hash, role: 'question', text: '快速题干', number: '4', subpart: null, page: 1, order: 0, requiresDiagram: false, check: 'passed', uncertainties: [] };
    f.db.prepare('UPDATE material_asset SET extraction_json=? WHERE id=?').run(JSON.stringify({ assetId, revision: 1, document, fragments: [fastFragment], warnings: [], runs: [] }), assetId);
    const execution = { stages: { 'material-v1:1:locate': { round: 1, attempts: 1, state: 'succeeded', result: { value: { document, candidates: [{ ...candidate, fragmentId: newId('mfr') }], warnings: [] }, run } } }, retryRequestIds: [] };
    f.db.prepare(`INSERT INTO material_background_verify(id,owner_id,asset_id,revision,state,execution_json) VALUES (?,?,?,1,'running',?)`).run(newId('mbv'), 'student', assetId, JSON.stringify(execution));
    // A fresh instance stands in for the next worker start.
    const bg = new BackgroundVerify(f.store, f.jobs, f.scheduler, { mode: 'openai', chat: f.chat });
    bg.retryDelaysMs = [1, 2];
    await bg.resume();
    await expect.poll(() => rows(f)[0]!.state, { timeout: 10000 }).toBe('succeeded');
    expect(f.requests.map(r => context(r).operation)).toEqual(['read', 'verify']); // locate replayed, not called again
    expect(JSON.parse(rows(f)[0]!.summary_json!)).toMatchObject({ questions: 1, corrected: 0, skipped: 1 });
  });

  it('resume does not reset the row this process is actively running', async () => {
    flags('1', '1');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = await jobsFixture(async (body, res) => {
      if (context(body).operation === 'verify') await gate;
      send(res, context(body).operation === 'fast' ? fastPage() : legacyResponse(body));
    });
    const bg = registerLane(f);
    const saved = await f.uploads.save(f.input);
    await expect.poll(() => f.jobs.get(saved.job.id)?.state).toBe('succeeded');
    await expect.poll(() => rows(f)[0]?.state).toBe('running');
    await bg.resume(); // the periodic watchdog must not disturb the active row
    expect(rows(f)[0]!.state).toBe('running');
    release();
    await expect.poll(() => rows(f)[0]!.state, { timeout: 10000 }).toBe('succeeded');
  });

  it('a newer revision supersedes older pending rows; a stale revision row never calls the model', async () => {
    flags('1', '1');
    const f = await jobsFixture((body, res) => send(res, legacyResponse(body)));
    const { assetId } = await seedAsset(f);
    const bg = new BackgroundVerify(f.store, f.jobs, f.scheduler, { mode: 'openai', chat: f.chat });
    bg.gateRetryDelayMs = 10;
    // Gate closed by a queued extract job so the first row stays pending.
    const job = f.jobs.enqueue('extract', assetId, randomUUID(), 'hash', {});
    bg.enqueue(assetId, 1);
    expect(rows(f)[0]!.state).toBe('queued');
    bg.enqueue(assetId, 2);
    expect(rows(f).map(r => ({ revision: r.revision, state: r.state }))).toEqual([{ revision: 1, state: 'superseded' }, { revision: 2, state: 'queued' }]);
    // The asset is still revision 1: the revision-2 row must supersede at run time without any model call.
    f.db.prepare("UPDATE material_job SET state='failed' WHERE id=?").run(job.id);
    await bg.resume();
    await expect.poll(() => rows(f).find(r => r.revision === 2)!.state).toBe('superseded');
    expect(f.requests).toHaveLength(0);
  });
});

describe('background fallback budget separation (#215)', () => {
  const TOKEN_PLAN = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
  const dashscope = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
  it('hitting the background cap fails the row with a clear code; the foreground budget is untouched', async () => {
    flags('1', '1');
    const ledger = mkdtempSync(path.join(os.tmpdir(), 'bgverify-ledger-'));
    cleanups.push(async () => rmSync(ledger, { recursive: true, force: true }));
    vi.stubEnv('SEL_AI_FALLBACK_LEDGER_DIR', ledger);
    vi.stubEnv('SEL_AI_FALLBACK_BACKGROUND_DAILY_CALLS', '1');
    vi.stubEnv('SEL_TOKEN_PLAN_API_KEY', 'synthetic-plan');
    vi.stubGlobal('fetch', (url: string | URL, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? '{}') as Request;
      if (String(url).startsWith(TOKEN_PLAN)) return Promise.resolve(new Response(JSON.stringify({ error: { code: 'Throttling.AllocationQuota' } }), { status: 429 }));
      const user = body.messages?.find(m => m.role === 'user');
      const value = typeof user?.content === 'string' ? { ok: true } : context(body).operation === 'fast' ? fastPage() : legacyResponse(body);
      return Promise.resolve(new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] })));
    });
    const f = await jobsFixture((_body, res) => send(res, {}));
    const chat = { baseUrl: dashscope, apiKey: 'synthetic-backup', timeoutMs: 5000, bailianOnly: true, models: { material_extract: 'extract', material_fast: 'fast-model', material_verify: 'verify', material_answer: 'answer', material_grade: 'grade' } };
    const bg = new BackgroundVerify(f.store, f.jobs, f.scheduler, { mode: 'openai', chat });
    bg.retryDelaysMs = [1, 2]; bg.gateRetryDelayMs = 10;
    f.jobs.register('extract', async (jobId, signal) => {
      const row = f.db.prepare(`SELECT j.asset_id, a.revision FROM material_job j JOIN material_asset a ON a.owner_id=j.owner_id AND a.id=j.asset_id WHERE j.owner_id=? AND j.id=?`).get('student', jobId) as { asset_id: string; revision: number };
      const source = f.uploads.source(row.asset_id);
      const provider = createMaterialProvider({ mode: 'openai', chat }, { source: { assetId: row.asset_id, revision: row.revision, sourceHash: source.sourceHash }, request: (key, invoke) => f.jobs.request(jobId, key, invoke), hasStageResult: key => f.jobs.execution(jobId).stages[key]?.state === 'succeeded' });
      await extractMaterial(f.store, provider, jobId, signal, undefined, f.jobs, bg);
    });
    const saved = await f.uploads.save(f.input);
    await expect.poll(() => f.jobs.get(saved.job.id)?.state).toBe('succeeded');
    // locate spends the only background fallback call; read's failover is blocked and fails the row.
    await expect.poll(() => rows(f)[0]?.state, { timeout: 10000 }).toBe('failed');
    expect(JSON.parse(rows(f)[0]!.error!)).toMatchObject({ code: 'background_fallback_budget', retryable: false });
    // The ledger tags background rows; the foreground tally (what admin/health reads) is unaffected.
    const db = new DatabaseSync(path.join(ledger, FALLBACK_LEDGER_FILE), { readOnly: true });
    try {
      expect(db.prepare("SELECT operation,status FROM ai_fallback WHERE operation LIKE '%@background' ORDER BY rowid").all())
        .toEqual([{ operation: 'material_extract@background', status: 'succeeded' }, { operation: 'material_extract@background', status: 'blocked' }]);
    } finally { db.close(); }
    expect(readFallbackToday(ledger)).toMatchObject({ calls: 1, blocked: 0 }); // the fast extract's foreground failover only
    // A foreground call still fails over normally under its own (default 200) cap.
    const result = await new ChatClient({ baseUrl: dashscope, apiKey: 'synthetic-backup', timeoutMs: 5000, bailianOnly: true, models: { followup: 'qwen-fake' } }).call('followup', [{ role: 'user', content: 'synthetic' }]);
    expect(result.value).toEqual({ ok: true });
  });
});
