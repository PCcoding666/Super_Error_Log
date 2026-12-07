import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import sharp from 'sharp';
import {
  createMaterialProvider, LOCATE_JSON_SCHEMA, LOCATE_SET_JSON_SCHEMA, READ_JSON_SCHEMA, VERIFY_JSON_SCHEMA,
  type MaterialRequestExecutor, type MaterialSource,
} from '../../src/materials/provider.js';
import { FAST_JSON_SCHEMA } from '../../src/materials/fastExtract.js';

/**
 * #220 phase 2: a full legacy run (single page and multi-page set) against a synthetic loopback endpoint —
 * no real model is called (SEL_AI_MODE=mock). Every locate/read/verify request must carry its own strict
 * json_schema, the extraction must stay exactly what the unconstrained flow produced, and fast intake
 * must keep its phase-1 format. The endpoint answers with the canonical schema shapes.
 */
const cleanups: (() => Promise<void>)[] = [];
const savedFlag = process.env.SEL_INTAKE_FAST_MODE;
afterEach(async () => {
  vi.restoreAllMocks();
  if (savedFlag === undefined) delete process.env.SEL_INTAKE_FAST_MODE; else process.env.SEL_INTAKE_FAST_MODE = savedFlag;
  for (const close of cleanups.splice(0).reverse()) await close();
});
const flag = (value: string | undefined) => { if (value === undefined) delete process.env.SEL_INTAKE_FAST_MODE; else process.env.SEL_INTAKE_FAST_MODE = value; };

const source: MaterialSource = { assetId: 'asset', revision: 1, sourceHash: 'original-upload-hash' };
const image = () => sharp({ create: { width: 100, height: 100, channels: 3, background: '#fff' } }).jpeg().toBuffer();
const document = { title: 'Synthetic legacy page', subject: '数学', date: null, printedCode: 'LEGACY-1', page: 1 };
const candidate = (key: string, role: string, order = 0) => ({ key, role, box: { x: 0, y: order / 10, width: 1, height: 0.1 }, number: '1' as string | null, subpart: null as string | null, page: 1 as number | null, order, requiresDiagram: false });
const direct: MaterialRequestExecutor = async (_key, invoke) => invoke(new AbortController().signal);

type Request = { model: string; messages: { role: string; content: string | { type: string; text?: string }[] }[]; max_tokens: number; response_format?: { type: string; json_schema?: { name: string; strict: boolean; schema: unknown } } };
function context(body: Request): { operation: string; source: MaterialSource; candidate?: { key: string }; schema?: Record<string, unknown> } {
  const content = body.messages.find(m => m.role === 'user')!.content as { type: string; text?: string }[];
  return JSON.parse(content.find(p => p.type === 'text')!.text!);
}
function send(res: http.ServerResponse, value: unknown) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }], usage: { prompt_tokens: 10, completion_tokens: 20 } })); }
async function local(respond: (body: Request, res: http.ServerResponse) => void) {
  const requests: Request[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Request; requests.push(body); respond(body, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { requests, chat: { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, apiKey: 'synthetic', timeoutMs: 5000, bailianOnly: false, models: { material_extract: 'extract', material_verify: 'verify', material_fast: 'fast-model', material_answer: 'answer', material_grade: 'grade' } } };
}
/** The exact per-call format each legacy operation must send. */
const formatFor: Record<string, { type: string; json_schema: { name: string; strict: boolean; schema: unknown } }> = {
  locate: { type: 'json_schema', json_schema: { name: 'locate_page', strict: true, schema: LOCATE_JSON_SCHEMA } },
  'locate-set': { type: 'json_schema', json_schema: { name: 'locate_set', strict: true, schema: LOCATE_SET_JSON_SCHEMA } },
  read: { type: 'json_schema', json_schema: { name: 'read_fragment', strict: true, schema: READ_JSON_SCHEMA } },
  verify: { type: 'json_schema', json_schema: { name: 'verify_fragment', strict: true, schema: VERIFY_JSON_SCHEMA } },
};
/** Canonical schema-shaped answers: no source echo, plain roles, every field present. */
function legacyResponse(body: Request) {
  const c = context(body);
  if (c.operation === 'locate') return { document, candidates: [candidate('q-a', 'question', 0), candidate('w-b', 'student_work', 1)], warnings: [] };
  if (c.operation === 'locate-set') return { pages: [{ assetId: c.source.assetId, document, candidates: [candidate(`q-${c.source.assetId}`, 'question', 0)], warnings: [] }] };
  if (c.operation === 'read') return { candidateKey: c.candidate!.key, text: `Synthetic text for ${c.candidate!.key}`, uncertainties: [] };
  return { candidateKey: c.candidate!.key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [], regions: [] };
}

describe('legacy calls carry their own strict json_schema (#220)', () => {
  it('a full single-page run: per-call name/schema/key, descriptive payload kept, extraction unchanged', async () => {
    flag(undefined);
    const f = await local((body, res) => send(res, legacyResponse(body)));
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    // Per-call assertions with values unique to each call: a uniform or swapped format fails here.
    const expected: Array<[string, string | undefined]> = [['locate', undefined], ['read', 'q-a'], ['verify', 'q-a'], ['read', 'w-b'], ['verify', 'w-b']];
    expect(f.requests).toHaveLength(expected.length);
    f.requests.forEach((body, i) => {
      const [operation, key] = expected[i]!;
      const c = context(body);
      expect(c.operation, `request ${i} operation`).toBe(operation);
      expect(body.response_format, `request ${i} format`).toEqual(formatFor[operation]);
      if (key !== undefined) expect(c.candidate!.key, `request ${i} candidate`).toBe(key);
      // The descriptive schema stays in the user payload; the model still reads it.
      expect(c.schema, `request ${i} descriptive schema`).toBeTruthy();
    });
    expect(context(f.requests[0]!).schema).toMatchObject({ document: expect.anything(), candidates: expect.anything(), warnings: expect.anything() });
    expect(context(f.requests[1]!).schema).toMatchObject({ candidateKey: 'q-a', text: expect.any(String) });
    expect(context(f.requests[2]!).schema).toMatchObject({ candidateKey: 'q-a', check: 'passed|low|failed', coverage: 'complete|incomplete|uncertain|null', regions: expect.any(Array) });
    // The extraction is exactly what the unconstrained flow produced for these answers.
    expect(result.document).toEqual(document);
    expect(result.warnings).toEqual([]);
    expect(result.fragments.map(fr => [fr.role, fr.text, fr.check, fr.number, fr.order])).toEqual([
      ['question', 'Synthetic text for q-a', 'passed', '1', 0],
      ['student_work', 'Synthetic text for w-b', 'passed', '1', 1],
    ]);
    expect(result.runs.map(r => r.stage)).toEqual(['material_extract', 'material_extract', 'material_verify', 'material_extract', 'material_verify']);
  });

  it('a full multi-page set run: locate-set carries locate_set, reads/verifies carry theirs, both pages extracted', async () => {
    flag(undefined);
    const f = await local((body, res) => send(res, legacyResponse(body)));
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({
      assetId: source.assetId, revision: 1, bytes: await image(), hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' },
      pages: [
        { assetId: 'paper', pageIndex: 1, pageKind: 'paper', bytes: await image(), revision: 1, sourceHash: 'paper-hash' },
        { assetId: source.assetId, pageIndex: 2, pageKind: 'answer_sheet', bytes: await image() },
      ],
    }, new AbortController().signal);
    const expected: Array<[string, string | undefined]> = [
      ['locate-set', undefined], ['locate-set', undefined],
      ['read', 'q-paper'], ['verify', 'q-paper'], ['read', 'q-asset'], ['verify', 'q-asset'],
    ];
    expect(f.requests).toHaveLength(expected.length);
    f.requests.forEach((body, i) => {
      const [operation, key] = expected[i]!;
      const c = context(body);
      expect(c.operation, `request ${i} operation`).toBe(operation);
      expect(body.response_format, `request ${i} format`).toEqual(formatFor[operation]);
      if (key !== undefined) expect(c.candidate!.key, `request ${i} candidate`).toBe(key);
    });
    expect(result.set?.map(page => [page.assetId, page.fragments.map(fr => [fr.role, fr.text, fr.check])])).toEqual([
      ['paper', [['question', 'Synthetic text for q-paper', 'passed']]],
      [source.assetId, [['question', 'Synthetic text for q-asset', 'passed']]],
    ]);
  });

  it('the recovered-mark verify call (the second verify site) carries verify_fragment too', async () => {
    flag(undefined);
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate') { send(res, { document, candidates: [{ ...candidate('q1', 'question', 0), box: { x: 0.02, y: 0.10, width: 0.80, height: 0.05 } }], warnings: [] }); return; }
      if (c.operation === 'verify' && c.candidate!.key === 'q1') {
        // A cross seen in passing, without a check of its own: it earns a recovered verify call.
        send(res, [
          { candidateKey: 'q1', check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] },
          { role: 'teacher_mark', text: '×', box: { x: 0.85, y: 0.10, width: 0.08, height: 0.06 } },
        ]);
        return;
      }
      send(res, legacyResponse(body));
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(f.requests.map(body => context(body).operation)).toEqual(['locate', 'read', 'verify', 'verify']);
    expect(context(f.requests[3]!).candidate!.key).toBe('recovered_1');
    f.requests.forEach((body, i) => expect(body.response_format, `request ${i} format`).toEqual(formatFor[context(body).operation]));
    expect(result.fragments.find(fr => fr.role === 'teacher_mark')).toMatchObject({ text: '×', number: '1', check: 'passed' });
  });

  it('a mark reported in the schema-shaped regions list is recovered, verified and kept (#162 under #220)', async () => {
    flag(undefined);
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate') { send(res, { document, candidates: [{ ...candidate('q1', 'question', 0), box: { x: 0.02, y: 0.10, width: 0.80, height: 0.05 } }], warnings: [] }); return; }
      if (c.operation === 'verify' && c.candidate!.key === 'q1') {
        // The only shape the strict schema allows: one object, with the cross it saw in passing under regions.
        send(res, {
          candidateKey: 'q1', check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [],
          regions: [{ candidateKey: null, role: 'teacher_mark', box: { x: 0.85, y: 0.10, width: 0.08, height: 0.06 }, text: '×', number: null, subpart: null, check: null, uncertainties: [] }],
        });
        return;
      }
      send(res, legacyResponse(body));
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(f.requests.map(body => context(body).operation)).toEqual(['locate', 'read', 'verify', 'verify']);
    expect(context(f.requests[3]!).candidate!.key).toBe('recovered_1');
    expect(result.fragments.find(fr => fr.role === 'teacher_mark')).toMatchObject({ text: '×', number: '1', check: 'passed' });
  });

  it('fast intake is unchanged: one call with the phase-1 fast_page format', async () => {
    flag('1');
    const fastPage = {
      page: { subject: '数学', title: 'Synthetic fast page', printedPage: 1, printedCode: null },
      questions: [{ number: '1', continuesFromPrevious: false, box: { x: 0, y: 0, width: 1, height: 0.4 }, text: 'Synthetic fast question', figures: [], chapter: null, knowledgePoints: [], work: [], redMarks: [], printedAnswer: null }],
      warnings: [],
    };
    const f = await local((body, res) => send(res, context(body).operation === 'fast' ? fastPage : legacyResponse(body)));
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]!.model).toBe('fast-model');
    expect(f.requests[0]!.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'fast_page', strict: true, schema: FAST_JSON_SCHEMA } });
    expect(result.fragments.map(fr => [fr.role, fr.check])).toEqual([['question', 'passed']]);
  });

  it('pure mock mode still returns the deterministic legacy extraction without any HTTP call', async () => {
    flag(undefined);
    const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    const result = await createMaterialProvider({ mode: 'mock' }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(fetcher).not.toHaveBeenCalled();
    expect(result.fragments.map(fr => fr.role)).toEqual(['question', 'student_work', 'reference_answer']);
    expect(result.warnings).toEqual(['synthetic_mock']);
    expect(result.fragments.every(fr => fr.check === 'passed')).toBe(true);
  });
});
