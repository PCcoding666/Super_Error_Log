import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import sharp from 'sharp';
import { SCHEMA_SQL } from '../../src/db/schema.js';
import { migrateMaterials } from '../../src/materials/schema.js';
import { MaterialStore } from '../../src/materials/store.js';
import { MaterialJobs } from '../../src/materials/jobs.js';
import { MaterialUploads } from '../../src/materials/uploads.js';
import { registerMaterialExtraction } from '../../src/materials/extraction.js';
import { includeQuestions, questionIntakeVerdict, setQuestionIncluded, syncMaterialLearning } from '../../src/materials/learning.js';
import { createMaterialProvider, LOCATE_JSON_SCHEMA, LOCATE_SET_JSON_SCHEMA, READ_JSON_SCHEMA, VERIFY_JSON_SCHEMA, type MaterialRequestExecutor, type MaterialSource } from '../../src/materials/provider.js';
import { FAST_JSON_SCHEMA } from '../../src/materials/fastExtract.js';
import { getDb, newId, now } from '../../src/db/connection.js';
import { ensureStudentProfile } from '../../src/services/studentService.js';
import { MobileRecognitionService } from '../../src/mobile/service.js';
import { MobileRecognitionStore } from '../../src/mobile/store.js';
import type { Fragment } from '../../src/materials/contracts.js';

const cleanups: (() => Promise<void>)[] = [];
const savedFlag = process.env.SEL_INTAKE_FAST_MODE;
afterEach(async () => {
  if (savedFlag === undefined) delete process.env.SEL_INTAKE_FAST_MODE; else process.env.SEL_INTAKE_FAST_MODE = savedFlag;
  for (const close of cleanups.splice(0).reverse()) await close();
});
const flag = (value: string | undefined) => { if (value === undefined) delete process.env.SEL_INTAKE_FAST_MODE; else process.env.SEL_INTAKE_FAST_MODE = value; };

const source: MaterialSource = { assetId: 'asset', revision: 1, sourceHash: 'original-upload-hash' };
const image = () => sharp({ create: { width: 100, height: 100, channels: 3, background: '#fff' } }).jpeg().toBuffer();
const document = { title: 'Synthetic page', subject: '数学', date: null, printedCode: 'SYNTH', page: 1 };
const candidate = { key: 'q', role: 'question', box: { x: 0, y: 0, width: 1, height: 0.5 }, number: '4', subpart: null, page: 1, order: 0, requiresDiagram: false };
const direct: MaterialRequestExecutor = async (_key, invoke) => invoke(new AbortController().signal);

/** One fast page with a single question whose values are all distinct from the legacy fixture's. */
function fastPage() {
  return {
    page: { subject: '数学', title: 'Synthetic fast page', printedPage: 1, printedCode: 'FAST-1' },
    questions: [{
      number: '4', continuesFromPrevious: false, box: { x: 0.02, y: 0.05, width: 0.9, height: 0.4 }, text: '计算 4×5',
      figures: [{ box: { x: 0.7, y: 0.1, width: 0.2, height: 0.2 } }],
      chapter: null, knowledgePoints: [],
      work: [{ subpart: null, kind: 'answer', text: '4×5=24', box: { x: 0.05, y: 0.3, width: 0.4, height: 0.1 } }],
      redMarks: [{ subpart: null, kind: 'cross', text: null, box: { x: 0.6, y: 0.3, width: 0.06, height: 0.06 } }],
      printedAnswer: '20',
    }],
    warnings: [],
  };
}
type Request = { model: string; messages: { role: string; content: string | { type: string; text?: string }[] }[]; max_tokens: number; response_format?: { type: string; json_schema?: { name: string; strict: boolean; schema: unknown } } };
/** The exact response_format the fast branch must send (#220). */
const fastResponseFormat = { type: 'json_schema', json_schema: { name: 'fast_page', strict: true, schema: FAST_JSON_SCHEMA } };
function context(body: Request): { operation: string; candidate?: { key: string } } {
  const content = body.messages.find(m => m.role === 'user')!.content as { type: string; text?: string }[];
  return JSON.parse(content.find(p => p.type === 'text')!.text!);
}
function send(res: http.ServerResponse, value: unknown) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }], usage: { prompt_tokens: 10, completion_tokens: 20 } })); }
function legacyResponse(body: Request) {
  const c = context(body);
  // source is omitted on purpose: the provider fills it from the bound source, so this works for any asset identity.
  if (c.operation === 'locate' || c.operation === 'locate-set') return { document, candidates: [candidate], warnings: [] };
  if (c.operation === 'read') return { candidateKey: c.candidate!.key, text: '计算 4×5', uncertainties: [] };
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

describe('fast intake call counts and progress', () => {
  it('a set page read on its own (no pages passed) stays on the legacy flow with the flag on', async () => {
    flag('1');
    const f = await local((body, res) => send(res, legacyResponse(body)));
    await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({
      assetId: 'asset', revision: 1, bytes: await image(), hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' },
    }, new AbortController().signal);
    expect(f.requests.map(body => context(body).operation)).toEqual(['locate', 'read', 'verify']);
    expect(f.requests.some(body => body.model === 'fast-model')).toBe(false);
  });

  it('a page the mapper boundary rejects (over 128 fragments) gets the fast:2 sample instead of failing for good', async () => {
    flag('1');
    const tooMany = fastPage();
    const marks = Array.from({ length: 70 }, (_, i) => ({ subpart: null, kind: 'tick', text: null, box: { x: 0.01 * (i % 50), y: 0.5, width: 0.01, height: 0.01 } }));
    tooMany.questions = [
      { ...tooMany.questions[0]!, number: '4', redMarks: marks },
      { ...tooMany.questions[0]!, number: '5', redMarks: marks },
    ];
    let calls = 0;
    const f = await local((_body, res) => { calls++; send(res, calls === 1 ? tooMany : fastPage()); });
    const keys: string[] = [];
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: async (key, invoke) => { keys.push(key); return direct(key, invoke); } });
    const result = await provider.extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(keys).toEqual(['material-v1:1:fast', 'material-v1:1:fast:2']);
    expect(result.fragments.filter(item => item.role === 'question').map(item => item.number)).toEqual(['4']);
  });

  it('flag on, single page, valid first response: exactly one model call, no read/verify, one located progress with final fragments', async () => {
    flag('1');
    const f = await local((body, res) => send(res, context(body).operation === 'fast' ? fastPage() : legacyResponse(body)));
    const keys: string[] = []; const snapshots: { phase: string; extraction: { fragments: Fragment[] } }[] = [];
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: async (key, invoke) => { keys.push(key); return direct(key, invoke); } });
    const result = await provider.extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {}, onProgress: p => { snapshots.push(structuredClone(p)); } }, new AbortController().signal);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]!.model).toBe('fast-model');
    expect(f.requests[0]!.max_tokens).toBe(12288);
    expect(context(f.requests[0]!).operation).toBe('fast');
    expect(keys).toEqual(['material-v1:1:fast']);
    expect(result.runs.map(r => r.stage)).toEqual(['material_fast']);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.phase).toBe('located');
    expect(snapshots[0]!.extraction.fragments).toEqual(result.fragments);
    expect(result.fragments.every(item => item.check === 'passed')).toBe(true);
    expect(result.fragments.find(item => item.role === 'teacher_mark')).toMatchObject({ text: '×', markKind: 'cross', number: '4' });
    expect(result.document).toEqual({ subject: '数学', title: 'Synthetic fast page', page: 1, printedCode: 'FAST-1', date: null });
  });

  it('the fast request body carries the strict json_schema format and the flow produces the same result (#220)', async () => {
    flag('1');
    const f = await local((body, res) => send(res, context(body).operation === 'fast' ? fastPage() : legacyResponse(body)));
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]!.response_format).toEqual(fastResponseFormat);
    expect(result.fragments.find(item => item.role === 'question')).toMatchObject({ number: '4', text: '计算 4×5', check: 'passed' });
    expect(result.fragments.find(item => item.role === 'teacher_mark')).toMatchObject({ text: '×', markKind: 'cross', number: '4' });
    expect(result.document).toEqual({ subject: '数学', title: 'Synthetic fast page', page: 1, printedCode: 'FAST-1', date: null });
  });

  it('the fast:2 structural retry carries the same json_schema format (#220)', async () => {
    flag('1');
    let calls = 0;
    const f = await local((_body, res) => { calls++; send(res, calls === 1 ? { questions: 'not-an-array' } : fastPage()); });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(f.requests).toHaveLength(2);
    for (const body of f.requests) expect(body.response_format).toEqual(fastResponseFormat);
    expect(result.fragments.find(item => item.role === 'question')).toMatchObject({ number: '4', text: '计算 4×5', check: 'passed' });
  });

  // #220 phase 2 widened the constraint to the legacy pipeline: each call now carries its own strict schema.
  it('legacy locate/read/verify requests carry their own json_schema with the flag off (#220)', async () => {
    flag('0');
    const f = await local((body, res) => send(res, legacyResponse(body)));
    await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(f.requests.map(body => context(body).operation)).toEqual(['locate', 'read', 'verify']);
    expect(f.requests[0]!.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'locate_page', strict: true, schema: LOCATE_JSON_SCHEMA } });
    expect(f.requests[1]!.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'read_fragment', strict: true, schema: READ_JSON_SCHEMA } });
    expect(f.requests[2]!.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'verify_fragment', strict: true, schema: VERIFY_JSON_SCHEMA } });
  });

  it('a multi-page set with the flag on carries the legacy json_schema on every request (#220)', async () => {
    flag('1');
    const f = await local((body, res) => {
      if (context(body).operation === 'locate-set') { send(res, { pages: [{ assetId: source.assetId, document, candidates: [candidate], warnings: [] }] }); return; }
      send(res, legacyResponse(body));
    });
    await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({
      assetId: source.assetId, revision: 1, bytes: await image(), hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2 },
      pages: [{ assetId: 'paper', pageIndex: 1, pageKind: 'paper', bytes: await image() }, { assetId: source.assetId, pageIndex: 2, pageKind: null, bytes: await image() }],
    }, new AbortController().signal);
    expect(f.requests.map(body => context(body).operation)).toEqual(['locate-set', 'read', 'verify']);
    expect(f.requests[0]!.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'locate_set', strict: true, schema: LOCATE_SET_JSON_SCHEMA } });
    expect(f.requests[1]!.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'read_fragment', strict: true, schema: READ_JSON_SCHEMA } });
    expect(f.requests[2]!.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'verify_fragment', strict: true, schema: VERIFY_JSON_SCHEMA } });
  });

  it('a page wrapped in a one-element array is accepted by the first call (#218)', async () => {
    flag('1');
    const f = await local((body, res) => { send(res, [fastPage()]); });
    const keys: string[] = [];
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: async (key, invoke) => { keys.push(key); return direct(key, invoke); } });
    const result = await provider.extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(f.requests).toHaveLength(1);
    expect(keys).toEqual(['material-v1:1:fast']);
    expect(result.fragments.find(item => item.role === 'question')).toMatchObject({ number: '4', text: '计算 4×5', check: 'passed' });
  });

  it('invalid first response then valid second: exactly two calls with keys fast and fast:2', async () => {
    flag('1');
    let calls = 0;
    const f = await local((body, res) => { calls++; send(res, calls === 1 ? { questions: 'not-an-array' } : fastPage()); });
    const keys: string[] = [];
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: async (key, invoke) => { keys.push(key); return direct(key, invoke); } });
    const result = await provider.extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(f.requests).toHaveLength(2);
    expect(keys).toEqual(['material-v1:1:fast', 'material-v1:1:fast:2']);
    expect(result.fragments.find(item => item.role === 'question')).toMatchObject({ number: '4', text: '计算 4×5', check: 'passed' });
  });

  it('two invalid responses: non-retryable failure, no progress, no third call', async () => {
    flag('1');
    const f = await local((_body, res) => send(res, { questions: 'not-an-array' }));
    const snapshots: unknown[] = []; const keys: string[] = [];
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: async (key, invoke) => { keys.push(key); return direct(key, invoke); } });
    await expect(provider.extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {}, onProgress: p => { snapshots.push(p); } }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'invalid_output', retryable: false });
    expect(f.requests).toHaveLength(2);
    expect(keys).toEqual(['material-v1:1:fast', 'material-v1:1:fast:2']);
    expect(snapshots).toEqual([]);
  });

  it('a transport failure keeps the job-level retry and does not use the fast:2 structural retry', async () => {
    flag('1');
    const f = await local((_body, res) => { res.statusCode = 503; res.end('{}'); });
    const keys: string[] = [];
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: async (key, invoke) => { keys.push(key); return direct(key, invoke); } });
    await expect(provider.extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect(keys).toEqual(['material-v1:1:fast']);
  });

  it('flag off: the legacy locate/read/verify flow runs and no material_fast call is made', async () => {
    flag('0');
    const f = await local((body, res) => send(res, legacyResponse(body)));
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(f.requests.map(body => context(body).operation)).toEqual(['locate', 'read', 'verify']);
    expect(f.requests.some(body => body.model === 'fast-model')).toBe(false);
    expect(result.fragments[0]).toMatchObject({ role: 'question', check: 'passed' });
    expect(result.fragments[0]!.markKind).toBeUndefined();
  });

  it('multi-page set with the flag on keeps the legacy set flow, no material_fast call', async () => {
    flag('1');
    const f = await local((body, res) => {
      if (context(body).operation === 'locate-set') { send(res, { pages: [{ assetId: source.assetId, document, candidates: [candidate], warnings: [] }] }); return; }
      send(res, legacyResponse(body));
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({
      assetId: source.assetId, revision: 1, bytes: await image(), hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2 },
      pages: [{ assetId: 'paper', pageIndex: 1, pageKind: 'paper', bytes: await image() }, { assetId: source.assetId, pageIndex: 2, pageKind: null, bytes: await image() }],
    }, new AbortController().signal);
    expect(f.requests.map(body => context(body).operation)).toEqual(['locate-set', 'read', 'verify']);
    expect(f.requests.some(body => body.model === 'fast-model')).toBe(false);
    expect(result.fragments[0]).toMatchObject({ role: 'question', number: '4' });
  });

  it('a stored legacy locate result keeps the legacy flow even when the flag is now on', async () => {
    flag('1');
    const f = await local((body, res) => send(res, legacyResponse(body)));
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct, hasStageResult: key => key === 'material-v1:1:locate' });
    await provider.extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(f.requests.map(body => context(body).operation)).toEqual(['locate', 'read', 'verify']);
    expect(f.requests.some(body => body.model === 'fast-model')).toBe(false);
  });

  it('mock mode with the flag on returns the deterministic synthetic fast page through validator and mapper', async () => {
    flag('1');
    const snapshots: { phase: string }[] = [];
    const result = await createMaterialProvider({ mode: 'mock' }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {}, onProgress: p => { snapshots.push({ phase: p.phase }); } }, new AbortController().signal);
    expect(result.warnings).toEqual(['synthetic_mock']);
    expect(result.fragments.filter(item => item.role === 'question').map(item => item.number)).toEqual(['1', '2']);
    expect(result.fragments.find(item => item.role === 'teacher_mark' && item.number === '1')).toMatchObject({ markKind: 'cross', text: '×' });
    expect(result.fragments.find(item => item.role === 'diagram' && item.number === '1')).toBeTruthy();
    expect(result.fragments.find(item => item.role === 'teacher_mark' && item.number === '2')).toMatchObject({ markKind: 'tick', text: '√' });
    expect(result.fragments.filter(item => item.role === 'diagram' && item.number === '2')).toEqual([]);
    expect(snapshots).toEqual([{ phase: 'located' }]);
  });

  it('mock mode with the flag off is byte-for-byte the legacy mock extraction', async () => {
    flag(undefined);
    const snapshots: unknown[] = [];
    const result = await createMaterialProvider({ mode: 'mock' }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {}, onProgress: p => { snapshots.push(p); } }, new AbortController().signal);
    const roles = ['question', 'student_work', 'reference_answer'];
    const expected = {
      assetId: 'asset', revision: 1,
      document: { title: 'Synthetic material', subject: '数学', date: null, printedCode: null, page: 1 },
      fragments: roles.map((r, i) => ({ assetId: 'asset', sourceHash: source.sourceHash, revision: 1, fragmentId: 'masked', role: r, text: ['Synthetic question: 1 + 1 = ?', 'Synthetic student work: 2', 'Synthetic reference answer: 2'][i], box: { x: 0, y: i / 3, width: 1, height: 1 / 3 }, number: '1', subpart: null, page: 1, order: i, requiresDiagram: false, check: 'passed', uncertainties: [] })),
      warnings: ['synthetic_mock'], runs: [],
    };
    const mask = (value: unknown) => JSON.parse(JSON.stringify(value, (key, v) => key === 'fragmentId' ? 'masked' : v));
    expect(mask(result)).toEqual(mask(expected));
    expect(snapshots).toEqual([]);
  });
});

/** Jobs-level fixture: real SQLite, durable checkpoints, uploads and the registered extract handler. */
async function jobsFixture(respond: (body: Request, res: http.ServerResponse) => void) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'material-fast-'));
  const db = new DatabaseSync(path.join(dir, 'app.db')); db.exec('PRAGMA foreign_keys=ON'); db.exec(SCHEMA_SQL); migrateMaterials(db);
  db.exec("INSERT INTO student_profile(id,nickname,created_at) VALUES ('student','Synthetic','2026-10-20')");
  const store = new MaterialStore(db, 'student'); store.createCapture(randomUUID());
  const scheduler = new MobileRecognitionService(await MobileRecognitionStore.open(dir), { inventory: async () => ({ candidates: [], warnings: [], capacityReached: false }), recognizeQuestion: async () => { throw new Error('unused'); } });
  const jobs = new MaterialJobs(store, scheduler, null); jobs.retryDelaysMs = [1, 2]; const uploads = new MaterialUploads(store, jobs, null);
  const f = await local(respond);
  cleanups.push(async () => { await scheduler.stop(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const bytes = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#fff' } }).png().toBuffer();
  const captureId = (db.prepare('SELECT id FROM material_capture WHERE owner_id=?').get('student') as { id: string }).id;
  return { dir, db, store, jobs, uploads, chat: f.chat, requests: f.requests, input: { captureId, uploadId: randomUUID(), filename: 'synthetic.png', bytes, hints: {} } };
}
const register = (f: Awaited<ReturnType<typeof jobsFixture>>) => registerMaterialExtraction(f.store, f.jobs, f.uploads, { mode: 'openai', chat: f.chat });

describe('fast intake persistence and learning', () => {
  it('two invalid fast responses fail the job with nothing published or persisted', async () => {
    flag('1');
    const f = await jobsFixture((_body, res) => send(res, { questions: 'not-an-array' }));
    register(f);
    const saved = await f.uploads.save(f.input);
    await expect.poll(() => f.jobs.get(saved.job.id)?.state).toBe('failed');
    expect(f.requests).toHaveLength(2);
    const job = f.db.prepare('SELECT error,input_json FROM material_job WHERE id=?').get(saved.job.id) as { error: string; input_json: string };
    expect(JSON.parse(job.error)).toMatchObject({ code: 'invalid_output', retryable: false });
    expect(JSON.parse(job.input_json).intakeProgress).toBeUndefined();
    expect(f.db.prepare('SELECT count(*) n FROM material_fragment').get()).toMatchObject({ n: 0 });
    expect(f.db.prepare('SELECT extraction_json,status FROM material_asset WHERE id=?').get(saved.assetId)).toEqual({ extraction_json: null, status: 'saved' });
  });

  it('explicit picks file cross and written-correction questions with chapter and knowledge tags; tick and continuation stay out until picked', async () => {
    flag('1');
    const page = {
      page: { subject: '数学', title: 'Synthetic fast exam', printedPage: 1, printedCode: null },
      questions: [
        { number: '3', continuesFromPrevious: false, box: { x: 0.02, y: 0.05, width: 0.9, height: 0.18 }, text: '计算 3×4（本题 6 分）',
          figures: [], chapter: '第二十五章 一元二次方程', knowledgePoints: ['判别式', '一元二次方程的概念'],
          work: [{ subpart: null, kind: 'answer', text: '3×4=14', box: { x: 0.05, y: 0.15, width: 0.4, height: 0.06 } }],
          redMarks: [{ subpart: null, kind: 'cross', text: null, box: { x: 0.6, y: 0.15, width: 0.06, height: 0.06 } }], printedAnswer: null },
        { number: '5', continuesFromPrevious: false, box: { x: 0.02, y: 0.3, width: 0.9, height: 0.18 }, text: '计算 5×5',
          figures: [], chapter: null, knowledgePoints: [],
          work: [{ subpart: null, kind: 'answer', text: '5×5=25', box: { x: 0.05, y: 0.4, width: 0.4, height: 0.06 } }],
          redMarks: [{ subpart: null, kind: 'tick', text: null, box: { x: 0.6, y: 0.4, width: 0.06, height: 0.06 } }], printedAnswer: null },
        { number: '7', continuesFromPrevious: true, box: { x: 0.02, y: 0.55, width: 0.9, height: 0.18 }, text: '续题 7：求 x',
          figures: [], chapter: null, knowledgePoints: [],
          work: [{ subpart: null, kind: 'answer', text: 'x=3', box: { x: 0.05, y: 0.65, width: 0.4, height: 0.06 } }],
          redMarks: [{ subpart: null, kind: 'cross', text: null, box: { x: 0.6, y: 0.65, width: 0.06, height: 0.06 } }], printedAnswer: null },
        { number: '9', continuesFromPrevious: false, box: { x: 0.02, y: 0.8, width: 0.9, height: 0.15 }, text: '化简 9a',
          figures: [], chapter: '订正章节', knowledgePoints: ['整式'],
          work: [{ subpart: null, kind: 'answer', text: '9a=a9', box: { x: 0.05, y: 0.87, width: 0.4, height: 0.05 } }],
          redMarks: [{ subpart: null, kind: 'writing', text: '漏了负号', box: { x: 0.6, y: 0.87, width: 0.1, height: 0.05 } }], printedAnswer: null },
      ],
      warnings: [],
    };
    const f = await jobsFixture((body, res) => send(res, context(body).operation === 'fast' ? page : legacyResponse(body)));
    register(f);
    const saved = await f.uploads.save(f.input);
    await expect.poll(() => f.jobs.get(saved.job.id)?.state).toBe('succeeded');
    expect(f.requests).toHaveLength(1);
    const questions = f.store.listQuestions();
    const byNumber = (n: string) => questions.find(q => q.number === n)!;
    // #216: fast extraction no longer files anything by itself; all four questions wait for a pick.
    for (const n of ['3', '5', '7', '9']) expect(byNumber(n).itemId, n).toBeNull();
    expect(includeQuestions(f.store, ['3', '9'].map(n => ({ questionId: byNumber(n).id, revision: byNumber(n).revision })))).toEqual({ included: 2, skipped: 0 });
    const item3 = f.store.getQuestion(byNumber('3').id)!.itemId!;
    const item9 = f.store.getQuestion(byNumber('9').id)!.itemId!;
    expect(item3).toBeTruthy();
    expect(item9).toBeTruthy();
    expect(f.store.getQuestion(byNumber('5').id)!.itemId).toBeNull();
    expect(f.store.getQuestion(byNumber('7').id)!.itemId).toBeNull();
    // Only the textbook catalog counts: a section outside the chapter and a made-up chapter are dropped.
    expect(f.db.prepare('SELECT chapter,knowledge_tags FROM error_item WHERE id=?').get(item3)).toEqual({ chapter: '第二十五章 一元二次方程', knowledge_tags: '["一元二次方程的概念"]' });
    expect(f.db.prepare('SELECT chapter,knowledge_tags FROM error_item WHERE id=?').get(item9)).toEqual({ chapter: null, knowledge_tags: '[]' });
    // The red-pen mark kind survived persistence on the teacher_mark fragment.
    const mark = f.db.prepare("SELECT content_json FROM material_fragment WHERE owner_id='student'").all() as { content_json: string }[];
    const cross = mark.map(row => JSON.parse(row.content_json) as Fragment).find(item => item.role === 'teacher_mark' && item.number === '3')!;
    expect(cross.markKind).toBe('cross');
    const stem3 = mark.map(row => JSON.parse(row.content_json) as Fragment).find(item => item.role === 'question' && item.number === '3')!;
    expect(stem3.chapter).toBe('第二十五章 一元二次方程');
    expect(stem3.knowledgePoints).toEqual(['一元二次方程的概念']);
  });

  it('a stored legacy locate checkpoint continues the legacy flow when the flag turns on mid-job', async () => {
    flag('1');
    const f = await jobsFixture((body, res) => send(res, legacyResponse(body)));
    register(f);
    const { assetId, hash } = await seedAsset(f);
    const run = { stage: 'material_extract', model: 'm', durationMs: 1, promptTokens: null, completionTokens: null, maxTokens: 8192, thinking: false, promptVersion: 'material-v1.5' };
    // A real locate checkpoint stores inventory()-normalized candidates, which carry a fragmentId.
    const locatedCandidate = { ...candidate, fragmentId: newId('mfr') };
    const execution = { stages: { 'material-v1:1:locate': { round: 1, attempts: 1, state: 'succeeded', result: { value: { document, candidates: [locatedCandidate], warnings: [] }, run } } }, retryRequestIds: [] };
    const job = f.jobs.enqueue('extract', assetId, randomUUID(), hash, { input: { execution } });
    await expect.poll(() => f.jobs.get(job.id)?.state).toBe('succeeded');
    expect(f.requests.map(body => context(body).operation)).toEqual(['read', 'verify']);
    expect(f.requests.some(body => body.model === 'fast-model')).toBe(false);
  });

  it('a stored fast checkpoint with the flag off simply runs the legacy flow from the start', async () => {
    flag(undefined);
    const f = await jobsFixture((body, res) => send(res, legacyResponse(body)));
    register(f);
    const { assetId, hash } = await seedAsset(f);
    const run = { stage: 'material_fast', model: 'fast-model', durationMs: 1, promptTokens: null, completionTokens: null, maxTokens: 12288, thinking: false, promptVersion: 'material-v1.5' };
    const execution = { stages: { 'material-v1:1:fast': { round: 1, attempts: 1, state: 'succeeded', result: { value: fastPage(), run } } }, retryRequestIds: [] };
    const job = f.jobs.enqueue('extract', assetId, randomUUID(), hash, { input: { execution } });
    await expect.poll(() => f.jobs.get(job.id)?.state).toBe('succeeded');
    expect(f.requests.map(body => context(body).operation)).toEqual(['locate', 'read', 'verify']);
    expect(f.requests.some(body => body.model === 'fast-model')).toBe(false);
  });
});

/** Insert an asset backed by a real image file, without starting a job. */
async function seedAsset(f: Awaited<ReturnType<typeof jobsFixture>>) {
  const bytes = await image();
  const hash = createHash('sha256').update(bytes).digest('hex');
  const filePath = path.join(f.dir, `seed-${randomUUID()}.jpg`);
  writeFileSync(filePath, bytes);
  const batch = newId('bat'); const asset = newId('ast');
  f.db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES (?,?,?)').run(batch, 'student', now());
  f.db.prepare('INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at) VALUES (?,?,?,?,?,?,?,?)').run(asset, batch, 'seed.jpg', 'image/jpeg', bytes.length, hash, filePath, now());
  const capture = f.store.createCapture(randomUUID()).id;
  f.db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id) VALUES (?,?,?,?)').run(asset, 'student', capture, asset);
  return { assetId: asset, hash };
}

/** Learning-level fixture on the shared test database, like materialLearning.test.ts. */
function learningFixture() {
  const db = getDb(); const owner = ensureStudentProfile().id; const store = new MaterialStore(db, owner);
  const batch = newId('bat'); const asset = newId('ast');
  db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES (?,?,?)').run(batch, owner, now());
  db.prepare('INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at) VALUES (?,?,?,?,?,?,?,?)').run(asset, batch, 'synthetic.jpg', 'image/jpeg', 1, 'hash', '/synthetic.jpg', now());
  const capture = store.createCapture(randomUUID());
  db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id) VALUES (?,?,?,?)').run(asset, owner, capture.id, asset);
  const question = store.createQuestion({ number: '1', subject: '数学' }).id;
  const add = (role: Fragment['role'], text: string, extra: Partial<Fragment> = {}) => {
    const fragment: Fragment = { assetId: asset, fragmentId: newId('mfr'), revision: 1, box: { x: 0, y: 0, width: 1, height: 1 }, sourceHash: 'hash', role, text, number: '1', subpart: null, page: null, order: 0, requiresDiagram: false, check: 'passed', uncertainties: [], ...extra };
    store.putFragment(fragment); store.linkFragment(fragment.fragmentId, 1, { questionId: question, attemptId: null });
    return fragment;
  };
  return { db, store, question, asset, add, owner };
}

describe('fast chapter writes only on INSERT', () => {
  it('writes chapter and knowledge tags on INSERT and never rewrites chapter on a later sync', () => {
    const { db, store, question, add } = learningFixture();
    const stem = add('question', '求 1+1', { chapter: '  第一章 有理数  ', knowledgePoints: ['正数和负数'] });
    // #216: the cross no longer files by itself; an explicit pick INSERTs the item here.
    add('teacher_mark', '×');
    setQuestionIncluded(store, question, true, store.getQuestion(question)!.revision);
    const item = store.getQuestion(question)!.itemId!;
    expect(item).toBeTruthy();
    expect(db.prepare('SELECT chapter,knowledge_tags FROM error_item WHERE id=?').get(item)).toEqual({ chapter: '第一章 有理数', knowledge_tags: '["正数和负数"]' });
    // A later revision of the same stem fragment carries a different chapter; the item keeps its first one.
    store.putFragment({ ...stem, revision: stem.revision + 1, chapter: '第二章 有理数的运算' });
    store.linkFragment(stem.fragmentId, stem.revision + 1, { questionId: question, attemptId: null });
    syncMaterialLearning(store);
    expect(store.getQuestion(question)!.stem.find(fragment => fragment.fragmentId === stem.fragmentId)!.chapter).toBe('第二章 有理数的运算');
    expect(db.prepare('SELECT chapter FROM error_item WHERE id=?').get(item)).toEqual({ chapter: '第一章 有理数' });
  });

  it('keeps fast knowledge tags through every later sync', () => {
    const { db, store, question, add } = learningFixture();
    add('question', '求 3+3', { chapter: null, knowledgePoints: ['点甲', '点乙'] });
    add('teacher_mark', '×');
    // #216: explicit inclusion, not the cross, creates the item.
    setQuestionIncluded(store, question, true, store.getQuestion(question)!.revision);
    const item = store.getQuestion(question)!.itemId!;
    expect(item).toBeTruthy();
    // A later sync takes the UPDATE branch. Before the fix it wrote the empty q.tags and wiped the points.
    syncMaterialLearning(store);
    syncMaterialLearning(store);
    expect(db.prepare('SELECT knowledge_tags FROM error_item WHERE id=?').get(item)).toEqual({ knowledge_tags: '["点甲","点乙"]' });
  });

  it('writes only a textbook chapter: a made-up or senior-high chapter stays empty', () => {
    for (const [grade, chapter] of [['高中', '  高中章节：导数  '], ['初中', '不在目录里的章节'], ['初中', '水的净化']] as const) {
      const { db, store, question, add, owner } = learningFixture();
      db.prepare('UPDATE student_profile SET grade=? WHERE id=?').run(grade, owner);
      add('question', `求 ${chapter}`, { chapter, knowledgePoints: [] });
      add('teacher_mark', '×');
      syncMaterialLearning(store);
      // #216: explicit inclusion creates the item; the chapter rules are unchanged.
      setQuestionIncluded(store, question, true, store.getQuestion(question)!.revision);
      const item = store.getQuestion(question)!.itemId!;
      expect(item).toBeTruthy();
      expect(db.prepare('SELECT chapter FROM error_item WHERE id=?').get(item)).toEqual({ chapter: null });
    }
  });

  it('resolves a chapter name without its 第…章 prefix to the full textbook title', () => {
    const { db, store, question, add } = learningFixture();
    add('question', '解方程', { chapter: '一元二次方程', knowledgePoints: [] });
    add('teacher_mark', '×');
    // #216: explicit inclusion creates the item.
    setQuestionIncluded(store, question, true, store.getQuestion(question)!.revision);
    const item = store.getQuestion(question)!.itemId!;
    expect(db.prepare('SELECT chapter FROM error_item WHERE id=?').get(item)).toEqual({ chapter: '第二十五章 一元二次方程' });
  });

  it('a red-pen written correction reads as wrong and preselected; only an explicit pick files it', () => {
    const { store, question, add } = learningFixture();
    add('question', '求 3+3');
    add('student_work', '3+3=7');
    add('teacher_mark', '漏了进位', { markKind: 'writing' });
    syncMaterialLearning(store);
    // #216: the written correction suggests wrong but no longer files by itself.
    expect(store.getQuestion(question)!.itemId).toBeNull();
    expect(questionIntakeVerdict(store, store.getQuestion(question)!)).toEqual({ verdict: 'wrong', preselected: true });
    setQuestionIncluded(store, question, true, store.getQuestion(question)!.revision);
    expect(store.getQuestion(question)!.itemId).toBeTruthy();
  });

  it('written praise does not file the question', () => {
    const { store, question, add } = learningFixture();
    add('question', '求 4+4');
    add('student_work', '4+4=8');
    add('teacher_mark', '很好', { markKind: 'writing' });
    syncMaterialLearning(store);
    expect(store.getQuestion(question)!.itemId).toBeNull();
  });
});
