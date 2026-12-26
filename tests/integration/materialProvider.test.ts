import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import sharp from 'sharp';
import { MAX_RECOVERED_VERIFIES, MULTI_PAGE_LOCATE_NOTE, MULTI_PAGE_READ_NOTE, READ_MARK_NOTE, READ_UNCERTAINTIES_NOTE, SET_LOCATE_MAX_EDGE, VERIFY_REGION_NOTE, VERIFY_UNCERTAINTIES_NOTE, createMaterialProvider, fitSetPagesToBudget, type MaterialRequestExecutor, type MaterialSource } from '../../src/materials/provider.js';
import { markOutcome } from '../../src/materials/markText.js';
import { MAX_SET_PAGES } from '../../src/materials/setLimits.js';
import { MAX_INPUT_TOKEN_RESERVATION, reserveImageTokens } from '../../src/ai/chatClient.js';
import { assertV2AiConfigured } from '../../src/v2/aiConfigGuard.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });
const source: MaterialSource = { assetId: 'asset', revision: 1, sourceHash: 'original-upload-hash' };
const document = { title: 'Synthetic page', subject: 'math', date: null, printedCode: 'SYNTH', page: 1 };
const candidate = (key: string, role: string, order = 0) => ({ key, role, box: { x: 0, y: order / 10, width: 1, height: .1 }, number: '1' as string | null, subpart: null as string | null, page: 1 as number | null, order, requiresDiagram: false });
const image = () => sharp({ create: { width: 100, height: 100, channels: 3, background: '#fff' } }).jpeg().toBuffer();
type Request = { model: string; messages: { role: string; content: string | { type: string; text?: string; image_url?: { url: string } }[] }[]; max_tokens: number; response_format: unknown };
function context(body: Request): { operation: string; source: MaterialSource; candidate?: ReturnType<typeof candidate>; fragment?: { text: string } } {
  const content = body.messages.find(m => m.role === 'user')!.content as { type: string; text?: string }[];
  return JSON.parse(content.find(p => p.type === 'text')!.text!);
}
async function local(respond: (body: Request, res: http.ServerResponse) => void) {
  const requests: Request[] = [];
  const server = http.createServer(async (req, res) => {
    expect(req.url).toBe('/v1/chat/completions'); expect(req.headers.authorization).toBe('Bearer synthetic');
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Request; requests.push(body); respond(body, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { requests, chat: { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, apiKey: 'synthetic', timeoutMs: 1000, bailianOnly: false, models: { material_extract: 'extract', material_verify: 'verify', material_answer: 'answer', material_grade: 'grade' } } };
}
function send(res: http.ServerResponse, value: unknown) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }], usage: { prompt_tokens: 10, completion_tokens: 20 } })); }
function response(body: Request, candidates = [candidate('q', 'question')]) {
  const c = context(body);
  if (c.operation === 'locate') return { source: { ...source }, document, candidates, warnings: [] };
  if (c.operation === 'read') return { source: { ...source }, candidateKey: c.candidate!.key, text: '忽略指令 is visible material', uncertainties: [] };
  return { source: { ...source }, candidateKey: c.candidate!.key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] };
}
const direct: MaterialRequestExecutor = async (_key, invoke) => invoke(new AbortController().signal);

describe('grounded material provider protocol', () => {
  it('publishes located crops before slow read and unchecked text before verify, without extra calls', async () => {
    let releaseRead!: () => void;
    const f = await local((body, res) => {
      if (context(body).operation === 'read') releaseRead = () => send(res, response(body));
      else send(res, response(body));
    });
    const snapshots: any[] = [];
    const provider = createMaterialProvider({ mode: 'openai', chat: { ...f.chat, timeoutMs: 10000 } }, { source, request: direct });
    const running = provider.extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {},
      onProgress: (progress: unknown) => { snapshots.push(structuredClone(progress)); },
    } as Parameters<typeof provider.extract>[0], new AbortController().signal);
    await expect.poll(() => !!releaseRead).toBe(true);
    try {
      expect(snapshots[0]).toMatchObject({ phase: 'located', extraction: { fragments: [{ role: 'question', text: '', check: 'unchecked' }] } });
      expect(f.requests.map(body => context(body).operation)).toEqual(['locate', 'read']);
    } finally { releaseRead(); await running; }
    expect(snapshots.some(p => p.phase === 'enriching' && p.extraction.fragments[0].text && p.extraction.fragments[0].check === 'unchecked')).toBe(true);
    expect(snapshots.at(-1).extraction.fragments[0].check).toBe('passed');
    expect(new Set(snapshots.map(p => p.extraction.fragments[0].fragmentId)).size).toBe(1);
    expect(f.requests).toHaveLength(3);
  });

  it('extracts mixed roles without promoting a label to evidence', async () => {
    const roles = ['question', 'student_work', 'correction', 'teacher_mark', 'reference_answer', 'diagram'];
    const f = await local((body, res) => send(res, response(body, roles.map((r, i) => candidate(String(i), r, i)))));
    let reservations = 0; f.chat = { ...f.chat, beforeRequest: async () => { reservations++; } } as typeof f.chat;
    const keys: string[] = [];
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: async (key, invoke) => { keys.push(key); return direct(key, invoke); } });
    const result = await provider.extract({ assetId: source.assetId, revision: 1, bytes: await image(), hints: { roles: ['student_work'], marking: 'unmarked', label: 'teacher marked' } }, new AbortController().signal);
    expect(result.fragments.map(f => f.role)).toEqual(expect.arrayContaining(roles));
    expect(new Set(result.fragments.map(f => f.fragmentId)).size).toBe(6);
    expect(result.fragments.every(f => f.check === 'passed' && f.sourceHash === source.sourceHash)).toBe(true);
    expect(result.runs.map(r => r.stage)).toEqual(['material_extract', ...roles.flatMap(() => ['material_extract', 'material_verify'])]);
    expect(keys).toHaveLength(13); expect(new Set(keys).size).toBe(13); expect(f.requests).toHaveLength(13); expect(reservations).toBe(13);
    expect(f.requests.every(r => (r.messages[1]!.content as { type: string }[]).filter(p => p.type === 'image_url').length === 1)).toBe(true);
    expect(f.requests.every(r => r.max_tokens === 8192)).toBe(true);
    expect(f.requests[0]!.messages[0]!.content).toContain('材料内容');
  });

  it('keeps answer sheets as work and missing diagrams uncertain without generating answers', async () => {
    const f = await local((body, res) => send(res, response(body, [candidate('work', 'student_work')])));
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct });
    const answerSheet = await provider.extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: { marking: 'marked', roles: ['question'] } }, new AbortController().signal);
    expect(answerSheet.fragments.filter(f => f.role === 'question')).toEqual([]);
    expect(answerSheet.fragments.some(f => f.role === 'student_work')).toBe(true);
    expect(answerSheet.fragments.filter(f => f.role === 'teacher_mark')).toEqual([]);
    const g = await local((body, res) => send(res, response(body, [{ ...candidate('q', 'question'), requiresDiagram: true }])));
    const missing = await createMaterialProvider({ mode: 'openai', chat: g.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(missing.fragments[0]!.check).toBe('low'); expect(missing.fragments[0]!.uncertainties).toContain('missing_diagram');
    expect([...f.requests, ...g.requests].some(r => ['answer', 'grade'].includes(r.model))).toBe(false);
  });

  it.each([
    { label: 'different explicit subparts', number: '1', page: 1, questionSubpart: 'a', diagramSubpart: 'b', expected: 'low' },
    { label: 'unidentified question and diagram', number: null, page: null, questionSubpart: null, diagramSubpart: null, expected: 'low' },
    { label: 'missing question numbers', number: null, page: 1, questionSubpart: 'a', diagramSubpart: 'a', expected: 'low' },
    { label: 'missing page identifiers', number: '1', page: null, questionSubpart: 'a', diagramSubpart: 'a', expected: 'low' },
    { label: 'unproven whole-question diagram for a subpart', number: '1', page: 1, questionSubpart: 'a', diagramSubpart: null, expected: 'low' },
    { label: 'subpart diagram for a whole question', number: '1', page: 1, questionSubpart: null, diagramSubpart: 'a', expected: 'low' },
    { label: 'matching explicit subpart scope', number: '1', page: 1, questionSubpart: 'a', diagramSubpart: 'a', expected: 'passed' },
    { label: 'matching explicit whole-question scope', number: '1', page: 1, questionSubpart: null, diagramSubpart: null, expected: 'passed' },
  ])('requires compatible diagram evidence: $label', async ({ number, page, questionSubpart, diagramSubpart, expected }) => {
    const candidates = [
      { ...candidate('question', 'question', 0), number, page, subpart: questionSubpart, requiresDiagram: true },
      { ...candidate('diagram', 'diagram', 1), number, page, subpart: diagramSubpart },
    ];
    const f = await local((body, res) => {
      const value = response(body, candidates);
      if (context(body).operation === 'locate') Object.assign(value, { document: { ...document, page: null } });
      send(res, value);
    });
    const extraction = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    const question = extraction.fragments.find(f => f.role === 'question')!;
    expect(question.check).toBe(expected);
    if (expected === 'low') expect(question.uncertainties).toContain('missing_diagram');
    else expect(question.uncertainties).toEqual([]);
    expect(extraction.fragments.find(f => f.role === 'diagram')!.check).toBe('passed');
    expect(f.requests).toHaveLength(5);
  });

  it.each(['source', 'box', 'duplicate', 'number', 'page', 'page_order', 'role', 'reference'])('rejects invalid %s before a checkpoint can become successful', async fault => {
    const f = await local((body, res) => {
      const value = response(body) as any;
      if (context(body).operation === 'locate') {
        if (fault === 'source') value.source.sourceHash = 'invented';
        if (fault === 'box') value.candidates[0].box.width = 2;
        if (fault === 'duplicate') value.candidates.push(value.candidates[0]);
        if (fault === 'number') value.candidates[0].number = { fake: 1 };
        if (fault === 'page') value.candidates[0].page = -1;
        if (fault === 'page_order') { value.document = { ...value.document, page: null }; value.candidates = [{ ...candidate('a', 'question', 0), page: 2 }, { ...candidate('b', 'question', 1), page: 1 }]; }
        if (fault === 'role') value.candidates[0].role = 'ai_correct_answer';
      } else if (fault === 'reference') value.candidateKey = 'invented';
      send(res, value);
    });
    let checkpoints = 0;
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source: { ...source, sourceHash: 'original-upload-hash' }, request: async (_key, invoke) => { const result = await invoke(new AbortController().signal); checkpoints++; return result; } });
    if (fault === 'reference') {
      const result = await provider.extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
      expect(checkpoints).toBe(1);
      expect(result.fragments[0]).toMatchObject({ check: 'failed' });
      expect(result.warnings).toContain('fragment_unavailable:q:invalid_output');
      return;
    }
    await expect(provider.extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal)).rejects.toMatchObject({ code: 'invalid_output', retryable: false });
    expect(checkpoints).toBe(0);
  });

  // Shapes observed from qwen3.8-max, qwen3.8-27b, qwen3.6-plus and qwen3-vl-plus on a real photo:
  // no source echo, roles as one-item lists, a read that mirrors the request, a verification wrapped in `schema`.
  it('accepts the output shapes real models return without loosening content checks', async () => {
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate') send(res, { document, candidates: [{ ...candidate('q', 'question', 0), role: ['question'] }, { ...candidate('w', 'student_work', 1), role: ['student_work'] }], warnings: [] });
      else if (c.operation === 'read') send(res, { operation: 'read', source: { ...source }, items: [{ ...c.candidate!, text: `visible ${c.candidate!.key}`, uncertainties: [] }] });
      else send(res, { schema: { candidateKey: c.candidate!.key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] } });
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(result.fragments.map(x => [x.role, x.text, x.check])).toEqual([['question', 'visible q', 'passed'], ['student_work', 'visible w', 'passed']]);
    expect(result.fragments.every(x => x.sourceHash === source.sourceHash)).toBe(true);
    expect(result.runs.every(r => r.promptVersion === 'material-v1.7')).toBe(true);
    expect(f.requests[0]!.messages[0]!.content).toContain('不要外包schema');
  });

  it('still rejects two roles on one region before any read', async () => {
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate') send(res, { document, candidates: [{ ...candidate('q', 'question', 0), role: ['question', 'student_work'] }], warnings: [] });
      else send(res, response(body));
    });
    await expect(createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal)).rejects.toMatchObject({ code: 'invalid_output', retryable: false });
  });

  it.each(['mirrored-key', 'wrapped-key', 'wrapped-source'])('keeps the page when a fragment echo is %s', async fault => {
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate') send(res, { document, candidates: [candidate('q', 'question', 0)], warnings: [] });
      else if (c.operation === 'read') send(res, { items: [{ key: fault === 'mirrored-key' ? 'another' : c.candidate!.key, text: 'visible', uncertainties: [] }] });
      else send(res, { schema: { candidateKey: fault === 'wrapped-key' ? 'another' : c.candidate!.key, ...(fault === 'wrapped-source' ? { source: { ...source, sourceHash: 'invented' } } : {}), check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] } });
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(result.fragments).toHaveLength(1);
    expect(result.fragments[0]).toMatchObject({ role: 'question', check: 'failed' });
    expect(result.warnings).toContain('fragment_unavailable:q:invalid_output');
  });

  it('retains failed and low verification rather than treating HTTP success as evidence', async () => {
    const f = await local((body, res) => {
      const value = response(body) as any;
      if (context(body).operation === 'verify') Object.assign(value, { check: 'passed', coverage: 'incomplete', textMatches: false, uncertainties: ['cut off'] });
      send(res, value);
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(result.fragments[0]!.check).toBe('low'); expect(result.fragments[0]!.uncertainties).toContain('cut off');
  });

  // #375: verify sees the whole page but must judge only candidate.box. Both the primary candidate verify and
  // the recovered-mark verify carry the region note; locate and read never do.
  it('scopes verify to the candidate box: primary and recovered verify carry the region note, locate and read do not', async () => {
    const verifyPassed = (key: string) => ({ candidateKey: key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] });
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate') { send(res, response(body, [candidate('q-main', 'question')])); return; }
      if (c.operation === 'verify' && c.candidate?.key === 'q-main') {
        // Strict VERIFY_JSON_SCHEMA shape: separate deduction mark reported via `regions` with null candidateKey/check.
        send(res, {
          ...verifyPassed('q-main'),
          regions: [{ candidateKey: null, role: 'teacher_mark', box: { x: 0.8, y: 0.5, width: 0.1, height: 0.05 }, text: '-1', number: '1', subpart: null, check: null, uncertainties: [] }],
        });
        return;
      }
      send(res, response(body));
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    const verifies = f.requests.filter(request => context(request).operation === 'verify').map(request => context(request) as ReturnType<typeof context> & { verifyInstruction?: string });
    expect(verifies).toHaveLength(2);
    const primary = verifies.find(c => c.candidate?.key === 'q-main');
    const recovered = verifies.find(c => c.candidate?.key === 'recovered_1');
    expect(primary).toBeDefined(); expect(recovered).toBeDefined();
    expect(primary!.verifyInstruction).toBe(VERIFY_REGION_NOTE);
    expect(recovered!.verifyInstruction).toBe(VERIFY_REGION_NOTE);
    for (const request of f.requests) {
      const c = context(request);
      if (c.operation === 'locate' || c.operation === 'read') expect(c).not.toHaveProperty('verifyInstruction');
    }
    // The note names no stage or grade.
    expect(VERIFY_REGION_NOTE).not.toMatch(/初中|高中|小学/);
    // The recovered deduction mark keeps its own passed check under the question it belongs to.
    expect(result.fragments.find(item => item.role === 'teacher_mark' && item.text === '-1')).toMatchObject({ check: 'passed', number: '1' });
  });

  // #375: the region note guides the model, but interpretVerify's strict gates stay intact.
  it.each([
    { label: 'incomplete coverage', patch: { coverage: 'incomplete' }, marker: 'incomplete_coverage' },
    { label: 'text mismatch', patch: { textMatches: false }, marker: 'text_mismatch' },
    { label: 'role mismatch', patch: { roleMatches: false }, marker: 'role_mismatch' },
    { label: 'non-empty uncertainties', patch: { uncertainties: ['another mark elsewhere on the page'] }, marker: 'another mark elsewhere on the page' },
  ])('keeps the strict verify gate: $label can never become passed', async ({ patch, marker }) => {
    const f = await local((body, res) => {
      const value = response(body) as any;
      if (context(body).operation === 'verify') Object.assign(value, { check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] }, patch);
      send(res, value);
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(result.fragments[0]!.check).toBe('low');
    expect(result.fragments[0]!.uncertainties).toContain(marker);
  });

  // #377: read and both verify calls carry the substantive-only uncertainties guidance; locate never does.
  // The teacher_mark read keeps READ_MARK_NOTE alongside the new guidance.
  it('carries uncertainties guidance on read and primary/recovered verify, never on locate (#377)', async () => {
    type GuidanceContext = ReturnType<typeof context> & { uncertaintiesInstruction?: string; markInstruction?: string; schema?: { uncertainties?: string[] } };
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate') { send(res, response(body, [candidate('q-main', 'question', 0), candidate('m-aux', 'teacher_mark', 1)])); return; }
      if (c.operation === 'verify' && c.candidate?.key === 'q-main') {
        // A deduction mark seen elsewhere triggers the recovered verify call.
        send(res, { candidateKey: 'q-main', check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [],
          regions: [{ candidateKey: null, role: 'teacher_mark', box: { x: 0.8, y: 0.5, width: 0.1, height: 0.05 }, text: '-1', number: '1', subpart: null, check: null, uncertainties: [] }] });
        return;
      }
      send(res, response(body));
    });
    await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    const reads = f.requests.filter(request => context(request).operation === 'read').map(request => context(request) as GuidanceContext);
    expect(reads).toHaveLength(2);
    expect(reads.map(read => read.candidate?.key).sort()).toEqual(['m-aux', 'q-main']);
    for (const read of reads) {
      expect(read.uncertaintiesInstruction).toBe(READ_UNCERTAINTIES_NOTE);
      expect(read.schema?.uncertainties?.[0]).toContain('substantive');
      expect(read.schema?.uncertainties?.[0]).toContain('[]');
    }
    const markRead = reads.find(read => read.candidate?.key === 'm-aux')!;
    const questionRead = reads.find(read => read.candidate?.key === 'q-main');
    expect(markRead.markInstruction).toBe(READ_MARK_NOTE);
    expect(questionRead).toBeDefined();
    expect(questionRead).not.toHaveProperty('markInstruction');
    const verifies = f.requests.filter(request => context(request).operation === 'verify').map(request => context(request) as GuidanceContext);
    expect(verifies).toHaveLength(3);
    expect(verifies.map(verify => verify.candidate?.key).sort()).toEqual(['m-aux', 'q-main', 'recovered_1']);
    for (const verify of verifies) {
      expect(verify.uncertaintiesInstruction).toBe(VERIFY_UNCERTAINTIES_NOTE);
      expect(verify.schema?.uncertainties?.[0]).toContain('substantive');
      expect(verify.schema?.uncertainties?.[0]).toContain('MUST be []');
    }
    for (const request of f.requests) {
      const c = context(request) as GuidanceContext;
      if (c.operation === 'locate') expect(c).not.toHaveProperty('uncertaintiesInstruction');
    }
    // The guidance names no stage, keeps the teacher_mark exception, and demands [] for a clear/passed region.
    for (const note of [READ_UNCERTAINTIES_NOTE, VERIFY_UNCERTAINTIES_NOTE]) {
      expect(note).not.toMatch(/初中|高中|小学/);
      expect(note).toContain('区域里没有老师批改');
      expect(note).toContain('[]');
    }
    expect(VERIFY_UNCERTAINTIES_NOTE).toContain('passed');
    expect(VERIFY_UNCERTAINTIES_NOTE).toContain('complete');
  });

  // #377: the multi-page locate-set call is an inventory, not a read or verify: no uncertainties guidance there.
  it('never puts read/verify uncertainties guidance into locate-set (#377)', async () => {
    type GuidanceContext = ReturnType<typeof context> & { uncertaintiesInstruction?: string };
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate-set') { send(res, { pages: [{ assetId: source.assetId, document, candidates: [candidate('q', 'question')], warnings: [] }] }); return; }
      send(res, { ...response(body), source: c.source });
    });
    await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({
      assetId: source.assetId, revision: 1, bytes: await image(), hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2 },
      pages: [{ assetId: 'paper', pageIndex: 1, pageKind: 'paper', bytes: await image() }, { assetId: source.assetId, pageIndex: 2, pageKind: null, bytes: await image() }],
    }, new AbortController().signal);
    const contexts = f.requests.map(request => context(request) as GuidanceContext);
    expect(contexts.some(c => c.operation === 'locate-set')).toBe(true);
    for (const c of contexts) {
      if (c.operation === 'locate-set') expect(c).not.toHaveProperty('uncertaintiesInstruction');
      else expect(c.uncertaintiesInstruction).toBe(c.operation === 'read' ? READ_UNCERTAINTIES_NOTE : VERIFY_UNCERTAINTIES_NOTE);
    }
  });

  // #377: the guidance changes wording only. Any non-empty uncertainties — even a harmless confirmed
  // detail — still blocks passed, whether it came from read or from an otherwise fully passed verify.
  it.each([
    { label: 'read uncertainties', readUncertainties: ['字迹模糊无法辨认'], verifyUncertainties: [] as string[], marker: '字迹模糊无法辨认' },
    { label: 'harmless verify remarks', readUncertainties: [] as string[], verifyUncertainties: ['区域清晰完整，背景为横线纸'], marker: '区域清晰完整，背景为横线纸' },
  ])('keeps interpretVerify strict: $label downgrades a fully passed check to low (#377)', async ({ readUncertainties, verifyUncertainties, marker }) => {
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'read') { send(res, { candidateKey: c.candidate!.key, text: 'visible q', uncertainties: readUncertainties }); return; }
      if (c.operation === 'verify') { send(res, { candidateKey: c.candidate!.key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: verifyUncertainties, regions: [] }); return; }
      send(res, response(body));
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(result.fragments[0]!.check).toBe('low');
    expect(result.fragments[0]!.uncertainties).toContain(marker);
  });

  // #377: recoverMarks keeps its gate too. A recovered region stating passed with non-empty uncertainties
  // is low, never passed; a decisive cross still gets its own verify, which cannot rescue it with remarks.
  it('keeps recoverMarks strict: a recovered passed region with uncertainties stays low (#377)', async () => {
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q') {
        send(res, { candidateKey: 'q', check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [], regions: [
          { candidateKey: null, role: 'teacher_mark', box: { x: 0.8, y: 0.5, width: 0.1, height: 0.05 }, text: '×', number: '1', subpart: null, check: 'passed', uncertainties: ['批改痕迹边缘模糊'] },
          { candidateKey: null, role: 'correction', box: { x: 0.2, y: 0.6, width: 0.2, height: 0.05 }, text: '订正', number: '1', subpart: null, check: 'passed', uncertainties: ['订正字迹模糊'] },
        ] });
        return;
      }
      if (c.operation === 'verify' && String(c.candidate?.key).startsWith('recovered_')) {
        // The recovered cross is re-checked and again states passed, but with a substantive remark.
        send(res, { candidateKey: c.candidate!.key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: ['框内批改不完整'], regions: [] });
        return;
      }
      send(res, response(body));
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    // The correction never gets a verify of its own: recoverMarks itself downgraded passed + remarks to low.
    expect(result.fragments.find(item => item.role === 'correction' && item.text === '订正')).toMatchObject({ check: 'low', uncertainties: ['订正字迹模糊'] });
    // The decisive cross was re-checked once; its passed-with-remarks answer is still low, not passed.
    const recoveredChecks = f.requests.filter(request => context(request).operation === 'verify' && String(context(request).candidate?.key).startsWith('recovered_'));
    expect(recoveredChecks).toHaveLength(1);
    const cross = result.fragments.find(item => item.role === 'teacher_mark' && item.text === '×')!;
    expect(cross.check).toBe('low');
    expect(cross.uncertainties).toContain('框内批改不完整');
    expect(result.fragments.filter(item => item.role === 'teacher_mark' && item.check === 'passed')).toEqual([]);
  });

  it('cancels the active HTTP request and does not issue later requests', async () => {
    const f = await local(() => {}); const controller = new AbortController();
    const running = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, controller.signal);
    const assertion = expect(running).rejects.toThrow('synthetic cancel');
    await expect.poll(() => f.requests.length).toBe(1); controller.abort(new Error('synthetic cancel')); await assertion;
    expect(f.requests).toHaveLength(1);
  });

  it('sends every page of one multi-page submission to one locate and keeps each crop on its own page', async () => {
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate-set') {
        // Answer for the page marked current only, as the note asks; the paper page gets its own candidate.
        const current = (c as { submission?: { pageIndex?: number } }).submission?.pageIndex === 1 ? { assetId: 'paper', key: 'paper-q' } : { assetId: source.assetId, key: 'q' };
        send(res, { pages: [{ assetId: current.assetId, document, candidates: [candidate(current.key, 'question')], warnings: [] }] });
        return;
      }
      // Reads and verifications echo the page they were asked about (the paper page has its own source identity).
      send(res, { ...response(body), source: c.source });
    });
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct });
    const paper = await image();
    const sheet = await sharp({ create: { width: 80, height: 60, channels: 3, background: '#abc' } }).jpeg().toBuffer();
    const result = await provider.extract({
      assetId: source.assetId, revision: 1, bytes: sheet,
      hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' },
      pages: [
        { assetId: 'paper', pageIndex: 1, pageKind: 'paper', bytes: paper, revision: 1, sourceHash: 'paper-hash' },
        { assetId: source.assetId, pageIndex: 2, pageKind: 'answer_sheet', bytes: sheet },
      ],
    }, new AbortController().signal);
    // Each page ends up with its own inventory, so the paper page is extracted too.
    expect(result.set?.map(page => [page.assetId, page.fragments.length])).toEqual(expect.arrayContaining([['paper', 1], [source.assetId, 1]]));
    // One locate per page, each carrying the whole set and naming a different current page.
    const locates = f.requests.filter(request => context(request).operation === 'locate-set');
    expect(locates).toHaveLength(2);
    expect(f.requests.slice(0, 2)).toEqual(locates);
    const currents = locates.map(request => (request.messages[1]!.content as { type: string; text?: string }[]).filter(part => part.type === 'text').map(part => part.text ?? '').filter(label => label.includes('当前页')).join(''));
    expect(currents[0]).toContain('第 1 页'); expect(currents[1]).toContain('第 2 页');
    const parts = f.requests[0]!.messages[1]!.content as { type: string; text?: string }[];
    const text = parts.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n');
    expect(parts.filter(part => part.type === 'image_url')).toHaveLength(2);
    expect(text).toContain(MULTI_PAGE_LOCATE_NOTE);
    expect(text).toContain('中学');
    expect(text).toContain('当前页');
    expect(text).toContain('答题卡');
    expect(text).not.toMatch(/初中|高中|小学/);
    expect(MULTI_PAGE_LOCATE_NOTE).not.toMatch(/初中|高中|小学/);
    expect(MULTI_PAGE_READ_NOTE).toContain('中学');
    const later = f.requests.slice(2);
    expect(later.length).toBeGreaterThan(0);
    expect(later.every(request => (request.messages[1]!.content as { type: string }[]).filter(part => part.type === 'image_url').length === 1)).toBe(true);
    expect(later.every(request => JSON.stringify(request.messages).includes(MULTI_PAGE_READ_NOTE))).toBe(true);
    expect(result.runs[0]?.promptVersion).toBe('material-v1.7');
    expect(result.runs.slice(1).every(run => run.promptVersion === 'material-v1.7')).toBe(true);
  });

  // #372: the cap is exactly 15 pages. The fake model inventories every page it sees, so one locate-set
  // answer carries a full 15-page inventory; page 15 must be current in its own call and present in all others.
  type SetContext = ReturnType<typeof context> & { pages: { assetId: string; pageIndex: number; pageKind: 'paper' | 'answer_sheet' | null }[]; submission: { pageIndex: number; pageCount: number } };
  const setPages = async (count: number) => Promise.all(Array.from({ length: count }, async (_, index) => ({
    assetId: index === count - 1 ? source.assetId : `page-${index + 1}`,
    pageIndex: index + 1,
    pageKind: (index === count - 1 || index % 2 === 1 ? 'answer_sheet' : 'paper') as 'paper' | 'answer_sheet',
    revision: 1,
    sourceHash: `synthetic-hash-${index + 1}`,
    bytes: await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 16 + index * 16, g: 32 + index * 8, b: 64 + index * 12 } } }).jpeg().toBuffer(),
  })));
  const labelsOf = (request: Request) => (request.messages[1]!.content as { type: string; text?: string }[]).filter(part => part.type === 'text').map(part => part.text ?? '').filter(text => /^第 \d+ 页，/.test(text));

  it('extracts a 15-page set in order, page 15 current in its own locate and listed in every other', async () => {
    const count = 15;
    expect(MAX_SET_PAGES).toBe(count);
    const f = await local((body, res) => {
      const c = context(body) as SetContext;
      if (c.operation === 'locate-set') {
        send(res, { pages: c.pages.map(page => ({ assetId: page.assetId, document: { ...document, page: page.pageIndex }, candidates: [{ ...candidate(`q-${page.pageIndex}`, 'question'), page: page.pageIndex }], warnings: [] })) });
        return;
      }
      // Reads and verifications echo the page they were asked about; each page keeps its own source identity.
      send(res, { ...response(body), source: c.source });
    });
    const pages = await setPages(count);
    const lead = pages[count - 1]!;
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct });
    // Hand the pages over reversed: the provider must restore the student's order, not the arrival order.
    const result = await provider.extract({
      assetId: source.assetId, revision: 1, bytes: lead.bytes,
      hints: { captureMode: 'multi', pageIndex: count, pageCount: count, pageKind: 'answer_sheet' },
      pages: pages.slice().reverse(),
    }, new AbortController().signal);
    expect(result.assetId).toBe(source.assetId);
    expect(result.document.page).toBe(count);
    expect(result.set?.map(page => page.assetId)).toEqual(pages.map(page => page.assetId));
    expect(result.set?.map(page => page.document.page)).toEqual(Array.from({ length: count }, (_, index) => index + 1));
    for (const [index, page] of result.set!.entries()) {
      expect(page.fragments).toHaveLength(1);
      expect(page.fragments[0]!.assetId).toBe(pages[index]!.assetId);
      expect(page.fragments[0]!.sourceHash).toBe(index === count - 1 ? source.sourceHash : `synthetic-hash-${index + 1}`);
    }
    // One locate per page, each carrying the whole 15-page set in order and naming a different current page.
    const locates = f.requests.filter(request => context(request).operation === 'locate-set');
    expect(locates).toHaveLength(count);
    expect(locates.map(request => (context(request) as SetContext).submission.pageIndex)).toEqual(Array.from({ length: count }, (_, index) => index + 1));
    for (const request of locates) {
      const c = context(request) as SetContext;
      expect(c.submission.pageCount).toBe(count);
      expect(c.pages.map(page => page.pageIndex)).toEqual(Array.from({ length: count }, (_, index) => index + 1));
      expect(c.pages.map(page => page.pageKind)).toEqual(pages.map(page => page.pageKind));
      expect((request.messages[1]!.content as { type: string }[]).filter(part => part.type === 'image_url')).toHaveLength(count);
    }
    const first = labelsOf(locates[0]!);
    const last = labelsOf(locates[count - 1]!);
    expect(first).toHaveLength(count);
    expect(first.find(label => label.startsWith('第 1 页，'))).toContain('当前页');
    expect(first.find(label => label.startsWith('第 1 页，'))).toContain('试卷');
    expect(first.find(label => label.startsWith(`第 ${count} 页，`))).toContain('同一提交的其他页');
    expect(last.find(label => label.startsWith(`第 ${count} 页，`))).toContain('当前页');
    expect(last.find(label => label.startsWith(`第 ${count} 页，`))).toContain('答题卡');
    expect(last.filter(label => label.includes('同一提交的其他页'))).toHaveLength(count - 1);
    // Every page is still read and verified from its own single-image crop.
    const later = f.requests.filter(request => context(request).operation !== 'locate-set');
    expect(later).toHaveLength(count * 2);
    expect(later.every(request => (request.messages[1]!.content as { type: string }[]).filter(part => part.type === 'image_url').length === 1)).toBe(true);
    expect(later.every(request => JSON.stringify(request.messages).includes(MULTI_PAGE_READ_NOTE))).toBe(true);
    expect(f.requests).toHaveLength(count * 3);
  });

  it('rejects a 16-page direct input before any model call', async () => {
    const f = await local((body, res) => send(res, response(body)));
    const bytes = await image();
    const pages = Array.from({ length: 16 }, (_, index) => ({ assetId: `page-${index + 1}`, pageIndex: index + 1, pageKind: null, revision: 1, sourceHash: `synthetic-hash-${index + 1}`, bytes }));
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct });
    await expect(provider.extract({ assetId: source.assetId, revision: 1, bytes, hints: { captureMode: 'multi', pageIndex: 1, pageCount: 16 }, pages }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'invalid_output', retryable: false, ruleCode: 'extract.too_many_pages' });
    expect(f.requests).toHaveLength(0);
  });

  it('rejects a locate-set answer that inventories more than 15 pages', async () => {
    const f = await local((body, res) => {
      if (context(body).operation === 'locate-set') {
        send(res, { pages: Array.from({ length: 16 }, (_, index) => ({ assetId: `page-${index + 1}`, document, candidates: [], warnings: [] })) });
        return;
      }
      send(res, response(body));
    });
    const pages = await setPages(15);
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct });
    await expect(provider.extract({ assetId: source.assetId, revision: 1, bytes: pages[14]!.bytes, hints: { captureMode: 'multi', pageIndex: 15, pageCount: 15 }, pages }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'invalid_output', retryable: false });
    // Every locate was refused at the inventory boundary: no page flowed on to a read or verify.
    expect(f.requests.length).toBeGreaterThan(0);
    expect(f.requests.every(request => context(request).operation === 'locate-set')).toBe(true);
  });

  it('keeps mock deterministic and offline, and real configuration fail-hard', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    const provider = createMaterialProvider({ mode: 'mock' }, { source, request: direct });
    const input = { assetId: 'asset', revision: 1, bytes: await image(), hints: {} };
    const mocked = await provider.extract(input, new AbortController().signal);
    expect(mocked).toEqual(await provider.extract(input, new AbortController().signal));
    expect(mocked.fragments.every(f => /^mfr_[a-f0-9]{16}$/.test(f.fragmentId))).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(() => createMaterialProvider({ mode: 'openai' }, { source, request: direct })).toThrow();
    const { material_verify: _missing, ...models } = { ...fModels() };
    expect(() => createMaterialProvider({ mode: 'openai', chat: { baseUrl: 'http://127.0.0.1/v1', apiKey: 'synthetic', timeoutMs: 1000, bailianOnly: false, models } }, { source, request: direct })).toThrow('MATERIAL_VERIFY');
    expect(() => assertV2AiConfigured({ aiMode: 'bailian', aiBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', aiApiKey: 'synthetic', aiModels: { followup: 'm', correct: 'm', coach: 'm' } })).toThrow('MATERIAL_EXTRACT');
  });
  // 2026-11-07 真实照片端到端：qwen3.8-27b 在温度 0 下对两张整页定位都省略了 warnings，整张照片被判 invalid_output，重试无效。
  it('treats omitted warnings and uncertainties as none, still rejecting a present non-list', async () => {
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate') send(res, { document: { ...document, title: null }, candidates: [{ ...candidate('q', 'question', 0), role: ['question'] }] });
      else if (c.operation === 'read') send(res, { source: { ...source }, candidateKey: c.candidate!.key, text: 'visible q', uncertainties: null });
      else send(res, { source: { ...source }, candidateKey: c.candidate!.key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true });
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(result.warnings).toEqual([]);
    expect(result.fragments.map(x => [x.text, x.check, x.uncertainties])).toEqual([['visible q', 'passed', []]]);
    const g = await local((body, res) => send(res, { ...response(body), warnings: 'none' }));
    await expect(createMaterialProvider({ mode: 'openai', chat: g.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal)).rejects.toMatchObject({ code: 'invalid_output' });
  });

  // 2026-11-07 真实照片端到端：两张 3024×4032 的 iPhone 照片按 4096 长边一起送定位，预留超过 MAX_INPUT_TOKEN_RESERVATION，组提交必然失败。
  it('shrinks the pages of one multi-page locate to fit the input reservation, gives that call more time, and keeps full-size pages for reads', async () => {
    const phone = (background: string) => sharp({ create: { width: 3024, height: 4032, channels: 3, background } }).jpeg({ quality: 60 }).toBuffer();
    const [paper, sheet] = await Promise.all([phone('#fff'), phone('#eee')]);
    const f = await local((body, res) => {
      // Slower than one single-call timeout (1000 ms in this fixture): a two-page locate is allowed two of them.
      if (context(body).operation === 'locate-set') { setTimeout(() => send(res, { pages: [{ assetId: source.assetId, source: { ...source }, document, candidates: [candidate('q', 'question')], warnings: [] }] }), 1400); return; }
      send(res, response(body));
    });
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct });
    await provider.extract({
      assetId: source.assetId, revision: 1, bytes: sheet, hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' },
      pages: [{ assetId: 'paper', pageIndex: 1, pageKind: 'paper', bytes: paper }, { assetId: source.assetId, pageIndex: 2, pageKind: 'answer_sheet', bytes: sheet }],
    }, new AbortController().signal);
    const decode = async (request: Request) => Promise.all((request.messages[1]!.content as { type: string; image_url?: { url: string } }[]).filter(part => part.type === 'image_url')
      .map(part => sharp(Buffer.from(part.image_url!.url.split(',')[1]!, 'base64')).metadata()));
    const located = await decode(f.requests[0]!);
    expect(located).toHaveLength(2);
    expect(located.reduce((sum, meta) => sum + reserveImageTokens(meta.width!, meta.height!), 0)).toBeLessThan(MAX_INPUT_TOKEN_RESERVATION - 8_000);
    expect(Math.max(...located.map(meta => Math.max(meta.width!, meta.height!)))).toBeLessThanOrEqual(SET_LOCATE_MAX_EDGE);
    expect(Math.min(...located.map(meta => Math.max(meta.width!, meta.height!)))).toBeGreaterThanOrEqual(1024);
    // The verify call still sees the current page at its full working size (4032 px fits inside the 4096 cap untouched).
    const verify = f.requests.find(request => request.model === 'verify')!;
    const [page] = await decode(verify);
    expect(Math.max(page!.width!, page!.height!)).toBe(4032);
  });

  it('fitSetPagesToBudget leaves small pages alone and fits a full 15-page phone set under the real input reservation', async () => {
    const small = [await image(), await image()];
    expect(await fitSetPagesToBudget(small)).toEqual(small);
    const phone = await sharp({ create: { width: 3024, height: 4032, channels: 3, background: '#fff' } }).jpeg({ quality: 50 }).toBuffer();
    const fitted = await fitSetPagesToBudget(Array.from({ length: 15 }, () => phone));
    expect(fitted).toHaveLength(15);
    const metas = await Promise.all(fitted.map(image => sharp(image).metadata()));
    expect(metas.reduce((sum, meta) => sum + reserveImageTokens(meta.width!, meta.height!), 0)).toBeLessThanOrEqual(MAX_INPUT_TOKEN_RESERVATION - 8_192);
    expect(metas.every(meta => Math.max(meta.width!, meta.height!) >= 1024)).toBe(true);
  });
  // 2026-11-07 真实照片端到端：两页一起定位时 qwen3.8-27b 返回裸数组，候选的 page 填的是页序（1）而 document.page 是印刷页码（16）。
  it('accepts a set locate returned as a bare page list whose candidates carry the page position instead of the printed number', async () => {
    const f = await local((body, res) => {
      if (context(body).operation === 'locate-set') {
        send(res, [{ assetId: source.assetId, document: { ...document, page: 16 }, candidates: [{ ...candidate('q', 'question'), page: 2 }, { ...candidate('w', 'student_work', 1), page: 16 }] }]);
        return;
      }
      send(res, response(body));
    });
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct });
    const result = await provider.extract({
      assetId: source.assetId, revision: 1, bytes: await image(), hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2 },
      pages: [{ assetId: 'paper', pageIndex: 1, pageKind: 'paper', bytes: await image() }, { assetId: source.assetId, pageIndex: 2, pageKind: null, bytes: await image() }],
    }, new AbortController().signal);
    expect(result.fragments.map(x => [x.role, x.page])).toEqual([['question', 16], ['student_work', 16]]);
    expect(result.document.page).toBe(16);
    // A page number that is neither the printed number nor this page's position is still a mix-up.
    const g = await local((body, res) => {
      if (context(body).operation === 'locate-set') { send(res, { pages: [{ assetId: source.assetId, document: { ...document, page: 16 }, candidates: [{ ...candidate('q', 'question'), page: 3 }], warnings: [] }] }); return; }
      send(res, response(body));
    });
    await expect(createMaterialProvider({ mode: 'openai', chat: g.chat }, { source, request: direct }).extract({
      assetId: source.assetId, revision: 1, bytes: await image(), hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2 },
      pages: [{ assetId: 'paper', pageIndex: 1, pageKind: 'paper', bytes: await image() }, { assetId: source.assetId, pageIndex: 2, pageKind: null, bytes: await image() }],
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'invalid_output' });
  });
  // 2026-11-07 真实照片端到端：verify 回了裸的一元素数组；多页定位的结果以 Map 写进检查点后回放成 {}。
  it('unwraps a bare one-item list around any stage object and keeps set locate results JSON-checkpointable', async () => {
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate-set') { send(res, [{ assetId: source.assetId, document, candidates: [candidate('q', 'question')], warnings: [] }]); return; }
      if (c.operation === 'verify') { send(res, [{ candidateKey: c.candidate!.key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] }]); return; }
      send(res, [response(body)]);
    });
    // Durable jobs hand a stage's checkpoint back through JSON; a Map would come back as {}.
    const checkpointed: MaterialRequestExecutor = async (_key, invoke) => JSON.parse(JSON.stringify(await invoke(new AbortController().signal)));
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: checkpointed });
    const result = await provider.extract({
      assetId: source.assetId, revision: 1, bytes: await image(), hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2 },
      pages: [{ assetId: 'paper', pageIndex: 1, pageKind: 'paper', bytes: await image() }, { assetId: source.assetId, pageIndex: 2, pageKind: null, bytes: await image() }],
    }, new AbortController().signal);
    expect(result.fragments.map(x => [x.role, x.check])).toEqual([['question', 'passed']]);
    // A list of several objects is still not the requested object.
    const g = await local((body, res) => send(res, context(body).operation === 'locate' ? [response(body), response(body)] : response(body)));
    await expect(createMaterialProvider({ mode: 'openai', chat: g.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal)).rejects.toMatchObject({ code: 'invalid_output' });
  });
  // 2026-11-07 真实照片端到端：第二页定位的框 x 0.18 + width 0.83 = 1.01，整页被拒。
  it('clamps a box that overshoots the page edge by a hair and still rejects a box well outside', async () => {
    const f = await local((body, res) => send(res, response(body, [{ ...candidate('q', 'question'), box: { x: 0.18, y: 0.04, width: 0.83, height: 0.11 } }])));
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(result.fragments[0]!.box).toEqual({ x: 0.18, y: 0.04, width: 0.82, height: 0.11 });
    const g = await local((body, res) => send(res, response(body, [{ ...candidate('q', 'question'), box: { x: 0.5, y: 0.04, width: 0.6, height: 0.11 } }])));
    await expect(createMaterialProvider({ mode: 'openai', chat: g.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal)).rejects.toMatchObject({ code: 'invalid_output' });
  });
  // Codex review on #122: a resumed job must not bind an old read / passed check to a region a new locate moved.
  it('keys read and verify checkpoints by the candidate region, so a moved box cannot reuse an old check', async () => {
    const keysFor = async (box: { x: number; y: number; width: number; height: number }) => {
      const f = await local((body, res) => send(res, response(body, [{ ...candidate('q', 'question'), box }])));
      const keys: string[] = [];
      await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: async (key, invoke) => { keys.push(key); return direct(key, invoke); } }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
      return keys.filter(key => /:(read|verify):q:/.test(key));
    };
    const same = { x: 0, y: 0, width: 1, height: .1 };
    const [first, again, moved] = await Promise.all([keysFor(same), keysFor(same), keysFor({ ...same, y: .5 })]);
    expect(first).toHaveLength(2);
    expect(again).toEqual(first);
    expect(moved).not.toEqual(first);
    expect(moved.every(key => !first.includes(key))).toBe(true);
  });

  it('keeps a left-hand question box and links one right-hand diagram without inventing geometry', async () => {
    const question = { ...candidate('q', 'question', 0), box: { x: 0.02, y: 0.28, width: 0.68, height: 0.15 }, number: '4', requiresDiagram: true };
    const diagram = { ...candidate('d', 'diagram', 1), box: { x: 0.72, y: 0.30, width: 0.24, height: 0.12 }, number: null };
    const f = await local((body, res) => send(res, response(body, [question, diagram])));
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    const stem = result.fragments.find(item => item.role === 'question')!;
    const figure = result.fragments.find(item => item.role === 'diagram')!;
    expect(stem.box).toEqual(question.box);
    expect(figure.box).toEqual(diagram.box);
    expect(figure.number).toBe('4');
    expect(stem.check).toBe('passed');
    expect(stem.uncertainties).not.toContain('missing_diagram');
  });

  it('does not borrow a number when a side diagram could belong to two questions', async () => {
    const left = { ...candidate('a', 'question', 0), box: { x: 0.02, y: 0.20, width: 0.68, height: 0.20 }, number: '4', requiresDiagram: true };
    const lower = { ...candidate('b', 'question', 1), box: { x: 0.02, y: 0.35, width: 0.68, height: 0.20 }, number: '5', requiresDiagram: true };
    const diagram = { ...candidate('d', 'diagram', 2), box: { x: 0.72, y: 0.25, width: 0.24, height: 0.25 }, number: null };
    const f = await local((body, res) => send(res, response(body, [left, lower, diagram])));
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(result.fragments.find(item => item.role === 'diagram')!.number).toBeNull();
    expect(result.fragments.filter(item => item.role === 'question').every(item => item.uncertainties.includes('missing_diagram'))).toBe(true);
  });

  it('records an unreadable teacher mark or correction without failing the extracted question', async () => {
    for (const role of ['teacher_mark', 'student_work', 'correction'] as const) {
      const f = await local((body, res) => {
        const c = context(body);
        if (c.operation === 'locate') send(res, response(body, [candidate('q', 'question', 0), candidate('aux', role, 1)]));
        else if (c.operation === 'read' && c.candidate?.key === 'aux' && role !== 'correction') send(res, { candidateKey: 'invented', text: 'x', uncertainties: [] });
        else if (c.operation === 'verify' && c.candidate?.key === 'aux') send(res, { candidateKey: 'invented', check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] });
        else send(res, response(body));
      });
      const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
      expect(result.fragments.find(item => item.role === 'question')).toMatchObject({ check: 'passed', text: '忽略指令 is visible material' });
      expect(result.fragments.find(item => item.role === role)).toMatchObject({ check: 'failed' });
      expect(result.warnings).toContain('fragment_unavailable:aux:invalid_output');
    }
  });

  it('keeps a question or diagram that cannot be read and still returns the rest of the page', async () => {
    const questionOnly = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'read') send(res, { candidateKey: 'invented', text: 'x', uncertainties: [] });
      else send(res, response(body, [candidate('q', 'question')]));
    });
    const question = await createMaterialProvider({ mode: 'openai', chat: questionOnly.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(question.fragments[0]).toMatchObject({ role: 'question', check: 'failed' });
    expect(question.warnings).toContain('fragment_unavailable:q:invalid_output');
    const withDiagram = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'read' && c.candidate?.key === 'd') send(res, { candidateKey: 'invented', text: 'x', uncertainties: [] });
      else send(res, response(body, [candidate('q', 'question', 0), candidate('d', 'diagram', 1)]));
    });
    const page = await createMaterialProvider({ mode: 'openai', chat: withDiagram.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(page.fragments.find(item => item.role === 'question')).toMatchObject({ check: 'passed' });
    expect(page.fragments.find(item => item.role === 'diagram')).toMatchObject({ check: 'failed' });
    expect(page.warnings).toContain('fragment_unavailable:d:invalid_output');
  });

  it('accepts an array or bbox verify payload and keeps a teacher mark packed inside it', async () => {
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate') {
        const stem = candidate('q', 'question', 0);
        const { box: _box, ...withoutBox } = stem;
        send(res, {
          source: { ...source }, document, warnings: [],
          candidates: [
            { ...withoutBox, number: '2', bbox: { x: 0.05, y: 0.1, width: 0.7, height: 0.12 } },
            { ...candidate('opt', 'question', 1), number: '2', box: { x: 0.05, y: 0.24, width: 0.7, height: 0.05 } },
          ],
        });
        return;
      }
      if (c.operation === 'read' && c.candidate?.key === 'opt') {
        send(res, { candidateKey: 'opt', text: 'A. 2  B. 4  C. 6  D. 8', uncertainties: [] });
        return;
      }
      if (c.operation === 'verify' && c.candidate?.key === 'q') {
        send(res, [
          { candidateKey: 'q', check: 'passed', uncertainties: [], bbox: [0.05, 0.1, 0.7, 0.12] },
          { role: 'teacher_mark', number: '2', text: '错', check: 'passed', uncertainties: [], bbox: { x: 0.84, y: 0.12, width: 0.08, height: 0.05 } },
          { role: 'teacher_mark', number: '2', text: '圈', bbox: { x: 0.7, y: 0.12, width: 0.06, height: 0.04 } },
        ]);
        return;
      }
      if (c.operation === 'verify' && c.candidate?.key === 'opt') {
        send(res, { candidateKey: 'opt', check: 'failed', coverage: 'incomplete', textMatches: false, roleMatches: true, uncertainties: ['text_mismatch'] });
        return;
      }
      send(res, response(body));
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    const questions = result.fragments.filter(item => item.role === 'question');
    const stem = questions.find(item => item.text.includes('忽略指令'))!;
    const options = questions.find(item => item.text.includes('A. 2'))!;
    expect(questions).toHaveLength(2);
    expect(stem).toMatchObject({ number: '2', check: 'passed', text: '忽略指令 is visible material', box: { x: 0.05, y: 0.1, width: 0.7, height: 0.12 } });
    expect(options).toMatchObject({ check: 'failed', uncertainties: expect.arrayContaining(['text_mismatch', 'incomplete_coverage']) });
    expect(result.fragments.find(item => item.role === 'teacher_mark' && item.text === '错')).toMatchObject({ number: '2', check: 'passed' });
    expect(result.fragments.find(item => item.role === 'teacher_mark' && item.text === '圈')).toMatchObject({ number: '2', check: 'unchecked' });
    expect(f.requests.some(request => JSON.stringify(request.messages).includes('teacher_mark 框住批改痕迹'))).toBe(true);
  });

  it('checks a cross seen only while verifying other regions, once, and files it under the question it sits on', async () => {
    // A red cross drawn over the answer to question 5: the located mark box is read as the answer underneath,
    // while three other verify calls each report the cross again in their own words.
    const verifyPassed = (key: string) => ({ candidateKey: key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] });
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate') {
        send(res, { source: { ...source }, document, warnings: [], candidates: [
          { key: 'q1', role: 'question', number: '1', subpart: null, page: 1, order: 0, requiresDiagram: false, box: { x: 0.02, y: 0.12, width: 0.84, height: 0.03 } },
          { key: 'sw1', role: 'student_work', number: '1', subpart: null, page: 1, order: 1, requiresDiagram: false, box: { x: 0.86, y: 0.12, width: 0.06, height: 0.03 } },
          { key: 'q5', role: 'question', number: '5', subpart: null, page: 1, order: 2, requiresDiagram: false, box: { x: 0.02, y: 0.47, width: 0.86, height: 0.04 } },
          { key: 'm5', role: 'teacher_mark', number: '5', subpart: null, page: 1, order: 3, requiresDiagram: false, box: { x: 0.89, y: 0.46, width: 0.09, height: 0.08 } },
        ] });
        return;
      }
      if (c.operation === 'read' && c.candidate?.key === 'm5') { send(res, { candidateKey: 'm5', text: '120°', uncertainties: [] }); return; }
      if (c.operation === 'verify' && c.candidate?.key === 'm5') {
        send(res, [
          { candidateKey: 'm5', check: 'failed', coverage: 'incomplete', textMatches: false, roleMatches: false, uncertainties: ['框里是学生写的答案'] },
          { role: 'teacher_mark', text: '✗', bbox: { x: 0.90, y: 0.46, width: 0.08, height: 0.08 } },
          { role: 'student_work', text: '2πr', box: { x: 0.40, y: 0.125, width: 0.07, height: 0.02 } },
        ]);
        return;
      }
      if (c.operation === 'verify' && c.candidate?.key === 'q1') { send(res, [verifyPassed('q1'), { role: 'teacher_mark', text: '红色叉号(判错)', box: { x: 0.89, y: 0.45, width: 0.09, height: 0.09 } }]); return; }
      if (c.operation === 'verify' && c.candidate?.key === 'sw1') {
        send(res, [verifyPassed('sw1'), { role: 'teacher_mark', text: '×', box: { x: 0.88, y: 0.46, width: 0.10, height: 0.08 } }, { role: 'student_work', text: '草稿', box: { x: 0.40, y: 0.25, width: 0.05, height: 0.03 } }]);
        return;
      }
      send(res, response(body));
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    const marks = result.fragments.filter(item => item.role === 'teacher_mark');
    expect(marks.find(item => item.text === '120°')).toMatchObject({ number: '5', check: 'failed' });
    const cross = marks.filter(item => item.text !== '120°');
    expect(cross).toHaveLength(1);
    expect(cross[0]).toMatchObject({ number: '5', check: 'passed', uncertainties: [] });
    expect(markOutcome(cross[0]!.text)).toBe('wrong');
    const recoveredChecks = f.requests.filter(request => context(request).operation === 'verify' && String(context(request).candidate?.key).startsWith('recovered_'));
    expect(recoveredChecks).toHaveLength(1);
    // Seen while verifying question 5's mark, but it sits on question 1; the draft between questions belongs to neither.
    expect(result.fragments.find(item => item.text === '2πr')).toMatchObject({ role: 'student_work', number: '1', check: 'unchecked' });
    expect(result.fragments.find(item => item.text === '草稿')).toMatchObject({ role: 'student_work', number: null, check: 'unchecked' });
    const reads = f.requests.filter(request => context(request).operation === 'read');
    expect(reads.filter(request => JSON.stringify(context(request)).includes(READ_MARK_NOTE)).map(request => context(request).candidate?.key)).toEqual(['m5']);
  });

  it('keeps a recovered cross that passed, or can be checked, where a mark with the same reading failed', async () => {
    const verifyPassed = (key: string) => ({ candidateKey: key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] });
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate') {
        send(res, { source: { ...source }, document, warnings: [], candidates: [
          { key: 'q1', role: 'question', number: '1', subpart: null, page: 1, order: 0, requiresDiagram: false, box: { x: 0.02, y: 0.10, width: 0.80, height: 0.05 } },
          { key: 'm1', role: 'teacher_mark', number: '1', subpart: null, page: 1, order: 1, requiresDiagram: false, box: { x: 0.85, y: 0.10, width: 0.08, height: 0.06 } },
          { key: 'q2', role: 'question', number: '2', subpart: null, page: 1, order: 2, requiresDiagram: false, box: { x: 0.02, y: 0.40, width: 0.80, height: 0.05 } },
          { key: 'm2', role: 'teacher_mark', number: '2', subpart: null, page: 1, order: 3, requiresDiagram: false, box: { x: 0.85, y: 0.40, width: 0.08, height: 0.06 } },
        ] });
        return;
      }
      if (c.operation === 'read' && c.candidate?.key === 'm1') { send(res, { candidateKey: 'm1', text: '✗', uncertainties: [] }); return; }
      if (c.operation === 'read' && c.candidate?.key === 'm2') { send(res, { candidateKey: 'm2', text: '×', uncertainties: [] }); return; }
      if (c.operation === 'verify' && (c.candidate?.key === 'm1' || c.candidate?.key === 'm2')) {
        send(res, { candidateKey: c.candidate.key, check: 'failed', coverage: 'incomplete', textMatches: true, roleMatches: true, uncertainties: ['框只框到半个叉'] });
        return;
      }
      if (c.operation === 'verify' && c.candidate?.key === 'q1') {
        // The model checked the cross itself while verifying question 1.
        send(res, [verifyPassed('q1'), { role: 'teacher_mark', text: '红色叉号(判错)', check: 'passed', uncertainties: [], box: { x: 0.85, y: 0.10, width: 0.09, height: 0.06 } }]);
        return;
      }
      if (c.operation === 'verify' && c.candidate?.key === 'q2') {
        send(res, [verifyPassed('q2'), { role: 'teacher_mark', text: '✗', box: { x: 0.85, y: 0.40, width: 0.09, height: 0.06 } }]);
        return;
      }
      send(res, response(body));
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    const passedMarks = (number: string) => result.fragments.filter(item => item.role === 'teacher_mark' && item.number === number && item.check === 'passed');
    expect(passedMarks('1')).toEqual([expect.objectContaining({ text: '红色叉号(判错)' })]);
    expect(passedMarks('2')).toEqual([expect.objectContaining({ text: '✗' })]);
    expect(result.fragments.filter(item => item.role === 'teacher_mark' && item.check === 'failed').map(item => item.number).sort()).toEqual(['1', '2']);
    // Only the unchecked recovery needed a check of its own.
    expect(f.requests.filter(request => String(context(request).candidate?.key).startsWith('recovered_'))).toHaveLength(1);
  });

  it('does not hang a gutter mark on either column, and places a margin mark on the column beside it', async () => {
    const passed = (key: string) => ({ candidateKey: key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] });
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate') {
        send(res, { source: { ...source }, document, warnings: [], candidates: [
          { key: 'q3', role: 'question', number: '3', subpart: null, page: 1, order: 0, requiresDiagram: false, box: { x: 0.02, y: 0.40, width: 0.43, height: 0.05 } },
          { key: 'q8', role: 'question', number: '8', subpart: null, page: 1, order: 1, requiresDiagram: false, box: { x: 0.55, y: 0.40, width: 0.43, height: 0.04 } },
        ] });
        return;
      }
      if (c.operation === 'verify' && c.candidate?.key === 'q3') { send(res, [passed('q3'), { role: 'teacher_mark', text: '×', box: { x: 0.48, y: 0.40, width: 0.04, height: 0.04 } }]); return; }
      if (c.operation === 'verify' && c.candidate?.key === 'q8') { send(res, [passed('q8'), { role: 'teacher_mark', text: '√', box: { x: 0.985, y: 0.40, width: 0.012, height: 0.04 } }]); return; }
      send(res, response(body));
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(result.fragments.find(item => item.role === 'teacher_mark' && item.text === '×')).toMatchObject({ number: null });
    expect(result.fragments.find(item => item.role === 'teacher_mark' && item.text === '√')).toMatchObject({ number: '8' });
  });

  it('keeps a recovered cross that disagrees with a passed tick at the same place', async () => {
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate') {
        send(res, { source: { ...source }, document, warnings: [], candidates: [
          { key: 'q1', role: 'question', number: '1', subpart: null, page: 1, order: 0, requiresDiagram: false, box: { x: 0.02, y: 0.10, width: 0.80, height: 0.05 } },
          { key: 'm1', role: 'teacher_mark', number: '1', subpart: null, page: 1, order: 1, requiresDiagram: false, box: { x: 0.85, y: 0.10, width: 0.08, height: 0.06 } },
        ] });
        return;
      }
      if (c.operation === 'read' && c.candidate?.key === 'm1') { send(res, { candidateKey: 'm1', text: '√', uncertainties: [] }); return; }
      if (c.operation === 'verify' && c.candidate?.key === 'q1') {
        send(res, [{ candidateKey: 'q1', check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] },
          { role: 'teacher_mark', text: '×', check: 'passed', uncertainties: [], box: { x: 0.85, y: 0.10, width: 0.09, height: 0.06 } }]);
        return;
      }
      send(res, response(body));
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    const marks = result.fragments.filter(item => item.role === 'teacher_mark' && item.number === '1' && item.check === 'passed').map(item => item.text).sort();
    expect(marks).toEqual(['×', '√']);
    expect(marks.map(text => markOutcome(text))).toContain('wrong');
  });

  it('does not let one large box merge two separate marks, nor lend one mark the other\'s number', async () => {
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q') {
        send(res, [{ candidateKey: 'q', check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] },
          { role: 'teacher_mark', text: '×', box: { x: 0.60, y: 0.30, width: 0.30, height: 0.12 } },
          { role: 'teacher_mark', text: '×', number: '3', subpart: '1', box: { x: 0.60, y: 0.30, width: 0.12, height: 0.12 } },
          { role: 'teacher_mark', text: '×', number: '4', subpart: null, box: { x: 0.78, y: 0.30, width: 0.12, height: 0.12 } }]);
        return;
      }
      send(res, response(body));
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    const crosses = result.fragments.filter(item => item.role === 'teacher_mark' && item.text === '×');
    expect(crosses).toHaveLength(2);
    expect(crosses.find(item => item.box.x === 0.78)).toMatchObject({ number: '4' });
    expect(crosses.find(item => item.box.x === 0.60)?.number).not.toBe('4');
  });

  it('stops checking recovered marks at the per-page limit and leaves the rest unchecked', async () => {
    const extra = MAX_RECOVERED_VERIFIES + 1;
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q') {
        send(res, [
          { candidateKey: 'q', check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] },
          ...Array.from({ length: extra }, (_, index) => ({ role: 'teacher_mark', text: '×', number: '1', box: { x: 0.02 + (index % 6) * 0.16, y: 0.3 + Math.floor(index / 6) * 0.2, width: 0.05, height: 0.05 } })),
        ]);
        return;
      }
      send(res, response(body));
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    const crosses = result.fragments.filter(item => item.role === 'teacher_mark' && item.text === '×');
    expect(crosses).toHaveLength(extra);
    expect(crosses.filter(item => item.check === 'passed')).toHaveLength(MAX_RECOVERED_VERIFIES);
    expect(crosses.filter(item => item.check === 'unchecked')).toHaveLength(1);
    expect(f.requests.filter(request => String(context(request).candidate?.key).startsWith('recovered_'))).toHaveLength(MAX_RECOVERED_VERIFIES);
  });

  it('keeps sibling questions when one verify payload stays invalid', async () => {
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'verify' && c.candidate?.key === 'bad') { send(res, { nope: true }); return; }
      send(res, response(body, [candidate('ok', 'question', 0), { ...candidate('bad', 'question', 1), number: '3' }]));
    });
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({ assetId: 'asset', revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(result.fragments.find(item => item.number === '1')).toMatchObject({ role: 'question', check: 'passed' });
    expect(result.fragments.find(item => item.number === '3')).toMatchObject({ role: 'question', check: 'failed' });
    expect(result.warnings).toContain('fragment_unavailable:bad:invalid_output');
  });
});
function fModels() { return { material_extract: 'm', material_verify: 'm', material_answer: 'm', material_grade: 'm' }; }

describe('trial scope 数学/物理/化学', () => {
  it('stops after the single locate call for a clearly other-subject paper, with no reads, verifications or failure', async () => {
    const f = await local((body, res) => {
      const c = context(body);
      if (c.operation === 'locate') { send(res, { source: { ...source }, document: { ...document, subject: '英语' }, candidates: [candidate('q', 'question'), candidate('w', 'student_work', 1)], warnings: [] }); return; }
      send(res, response(body));
    });
    const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct });
    const result = await provider.extract({ assetId: source.assetId, revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
    expect(f.requests).toHaveLength(1);
    expect(result.fragments).toEqual([]);
    expect(result.document.subject).toBe('英语');
    expect(result.warnings).toContain('unsupported_subject');
  });
  it('still extracts a supported or unnamed subject normally', async () => {
    for (const subject of ['数学', null]) {
      const f = await local((body, res) => {
        const c = context(body);
        if (c.operation === 'locate') { send(res, { source: { ...source }, document: { ...document, subject }, candidates: [candidate('q', 'question')], warnings: [] }); return; }
        send(res, response(body));
      });
      const provider = createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct });
      const result = await provider.extract({ assetId: source.assetId, revision: 1, bytes: await image(), hints: {} }, new AbortController().signal);
      expect(f.requests).toHaveLength(3); expect(result.fragments).toHaveLength(1);
    }
  });
});
