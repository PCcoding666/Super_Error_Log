import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {
  DEFAULT_MATERIAL_REGION_CONCURRENCY,
  createMaterialProvider,
  materialRegionConcurrency,
  type ExtractedMaterial,
  type MaterialExtractionProgress,
  type MaterialRequestExecutor,
  type MaterialSource,
} from '../../src/materials/provider.js';
import { SCHEMA_SQL } from '../../src/db/schema.js';
import { migrateMaterials } from '../../src/materials/schema.js';
import { MaterialStore } from '../../src/materials/store.js';
import { MaterialJobs } from '../../src/materials/jobs.js';
import { MobileRecognitionService } from '../../src/mobile/service.js';
import { MobileRecognitionStore } from '../../src/mobile/store.js';
import { AdmissionController } from '../../src/mobile/admission.js';

const teardown: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const close of teardown.splice(0).reverse()) await close();
});

const source: MaterialSource = { assetId: 'asset-regression', revision: 1, sourceHash: 'source-hash-1' };
const pageDocument = { title: 'Regression page', subject: '数学', date: null, printedCode: 'SYNTH-184', page: 1 };

type ChatPart = { type: string; text?: string; image_url?: { url: string } };
type ChatBody = { model: string; messages: { role: string; content: string | ChatPart[] }[]; max_tokens: number; response_format: unknown };
type Payload = { operation: string; source: MaterialSource; candidate?: { key: string }; fragment?: { text: string } };
type Candidate = { key: string; role: string; box: { x: number; y: number; width: number; height: number }; number: string | null; subpart: string | null; page: number | null; order: number; requiresDiagram: boolean };
type Chat = { baseUrl: string; apiKey: string; timeoutMs: number; bailianOnly: boolean; models: Record<string, string> };

function payload(body: ChatBody): Payload {
  const user = body.messages.find(message => message.role === 'user')!;
  const text = (user.content as ChatPart[]).find(part => part.type === 'text' && typeof part.text === 'string')!;
  return JSON.parse(text.text!) as Payload;
}

function send(res: http.ServerResponse, value: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }], usage: { prompt_tokens: 7, completion_tokens: 11 } }));
}

function fail(res: http.ServerResponse, status: number): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ error: 'synthetic upstream failure' }));
}

function candidate(key: string, role: string, order: number, overrides: Partial<Candidate> = {}): Candidate {
  return { key, role, box: { x: 0, y: order * 0.1, width: 1, height: 0.09 }, number: '1', subpart: null, page: 1, order, requiresDiagram: false, ...overrides };
}

/** Non-overlapping question bands, each with its own printed number. */
function questionRegions(count: number): Candidate[] {
  return Array.from({ length: count }, (_, index) => candidate(`q${index}`, 'question', index, {
    number: String(index + 1),
    box: { x: 0, y: index * (0.9 / count), width: 1, height: 0.9 / count - 0.005 },
  }));
}

const pageImage = () => sharp({ create: { width: 120, height: 120, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();

type Stub = { requests: ChatBody[]; chat: Chat; maxActive: () => number };
async function startStub(respond: (body: ChatBody, res: http.ServerResponse) => void, options: { track?: boolean } = {}): Promise<Stub> {
  const requests: ChatBody[] = [];
  let active = 0;
  let maxActive = 0;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as ChatBody;
    requests.push(body);
    if (options.track) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      res.on('finish', () => { active -= 1; });
    }
    respond(body, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  teardown.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const port = (server.address() as { port: number }).port;
  return {
    requests,
    maxActive: () => maxActive,
    chat: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'synthetic-key', timeoutMs: 15_000, bailianOnly: false,
      models: { material_extract: 'extract-model', material_verify: 'verify-model', material_answer: 'answer-model', material_grade: 'grade-model' } },
  };
}

function modelReply(body: ChatBody, candidates: Candidate[]): unknown {
  const request = payload(body);
  if (request.operation === 'locate') return { source: { ...source }, document: pageDocument, candidates, warnings: [] };
  if (request.operation === 'read') return { source: { ...source }, candidateKey: request.candidate!.key, text: `visible:${request.candidate!.key}`, uncertainties: [] };
  return { source: { ...source }, candidateKey: request.candidate!.key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] };
}

function describeRequest(body: ChatBody): string {
  const request = payload(body);
  return request.operation === 'locate' ? 'locate' : `${request.operation}:${request.candidate!.key}`;
}

const direct: MaterialRequestExecutor = async (_key, invoke) => invoke(new AbortController().signal);
const withoutIds = (fragments: ExtractedMaterial['fragments']) => fragments.map(({ fragmentId: _fragmentId, ...rest }) => rest);

async function extract(chat: Chat, options: { cap?: string; signal?: AbortSignal; onProgress?: (progress: MaterialExtractionProgress) => void | Promise<void>; request?: MaterialRequestExecutor } = {}): Promise<ExtractedMaterial> {
  if (options.cap !== undefined) vi.stubEnv('SEL_MATERIAL_REGION_CONCURRENCY', options.cap);
  const provider = createMaterialProvider({ mode: 'openai', chat }, { source, request: options.request ?? direct });
  return provider.extract({
    assetId: source.assetId,
    revision: source.revision,
    bytes: await pageImage(),
    hints: {},
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
  } as Parameters<typeof provider.extract>[0], options.signal ?? new AbortController().signal);
}

describe('parallel region processing (#184)', () => {
  it('falls back to 4 for every invalid SEL_MATERIAL_REGION_CONCURRENCY and accepts 1 and the 1-8 range', () => {
    expect(DEFAULT_MATERIAL_REGION_CONCURRENCY).toBe(4);
    expect(materialRegionConcurrency({} as NodeJS.ProcessEnv)).toBe(4);
    for (const invalid of ['0', '9', '-1', '2.5', 'abc', '']) {
      expect(materialRegionConcurrency({ SEL_MATERIAL_REGION_CONCURRENCY: invalid } as NodeJS.ProcessEnv), `value ${JSON.stringify(invalid)}`).toBe(4);
    }
    for (const [raw, expected] of [['1', 1], ['2', 2], ['8', 8], [' 3 ', 3]] as const) {
      expect(materialRegionConcurrency({ SEL_MATERIAL_REGION_CONCURRENCY: raw } as NodeJS.ProcessEnv), `value ${JSON.stringify(raw)}`).toBe(expected);
    }
  });

  it('at cap 1 sends exactly read, verify, read, verify in region order', async () => {
    const candidates = questionRegions(3);
    const stub = await startStub((body, res) => {
      const request = payload(body);
      setTimeout(() => send(res, modelReply(body, candidates)), request.operation === 'locate' ? 0 : 5);
    }, { track: true });
    const result = await extract(stub.chat, { cap: '1' });
    expect(stub.requests.map(describeRequest)).toEqual(['locate', 'read:q0', 'verify:q0', 'read:q1', 'verify:q1', 'read:q2', 'verify:q2']);
    expect(stub.maxActive()).toBe(1);
    expect(result.fragments.map(fragment => [fragment.number, fragment.check])).toEqual([['1', 'passed'], ['2', 'passed'], ['3', 'passed']]);
  });

  it('matches the serial result at caps 2, 4 and 8 while regions answer out of order', async () => {
    const candidates = [
      candidate('q0', 'question', 0, { number: '1' }),
      candidate('q1', 'question', 1, { number: '2' }),
      candidate('bad', 'question', 2, { number: '3' }),
      candidate('q3', 'question', 3, { number: '4' }),
    ];
    // Deliberately the reverse of the candidate order, so completion order cannot drive the result.
    const delayFor: Record<string, number> = { q0: 200, q1: 20, bad: 130, q3: 70 };
    const runAt = async (cap: string) => {
      const completedReads: string[] = [];
      const stub = await startStub((body, res) => {
        const request = payload(body);
        if (request.operation === 'locate') { send(res, modelReply(body, candidates)); return; }
        const key = request.candidate!.key;
        const response = request.operation === 'read'
          ? { source: { ...source }, candidateKey: key === 'bad' ? 'invented' : key, text: `visible:${key}`, uncertainties: [] }
          : modelReply(body, candidates);
        setTimeout(() => { if (request.operation === 'read') completedReads.push(key); send(res, response); }, delayFor[key] ?? 5);
      });
      const result = await extract(stub.chat, { cap });
      return { result, completedReads };
    };
    const serial = await runAt('1');
    expect(serial.completedReads).toEqual(['q0', 'q1', 'bad', 'q3']);
    expect(serial.result.warnings).toEqual(['fragment_unavailable:bad:invalid_output']);
    expect(serial.result.runs.map(run => run.stage)).toEqual([
      'material_extract',
      'material_extract', 'material_verify',
      'material_extract', 'material_verify',
      'material_extract', 'material_verify',
    ]);
    for (const cap of ['2', '4', '8']) {
      const { result, completedReads } = await runAt(cap);
      expect(completedReads[0], `cap ${cap} completion order`).toBeDefined();
      expect(completedReads[0], `cap ${cap} must really answer out of order`).not.toBe('q0');
      expect(withoutIds(result.fragments), `cap ${cap} fragments`).toEqual(withoutIds(serial.result.fragments));
      expect(result.fragments.map(fragment => [fragment.number, fragment.text, fragment.check]), `cap ${cap} fields`).toEqual([
        ['1', 'visible:q0', 'passed'],
        ['2', 'visible:q1', 'passed'],
        ['3', '', 'failed'],
        ['4', 'visible:q3', 'passed'],
      ]);
      expect(result.warnings, `cap ${cap} warnings`).toEqual(serial.result.warnings);
      expect(result.runs.map(run => [run.stage, run.promptVersion]), `cap ${cap} runs`).toEqual(serial.result.runs.map(run => [run.stage, run.promptVersion]));
    }
  });

  it('merges recovered marks in region order, so the earlier region wins a conflicting reading', async () => {
    const candidates = [
      candidate('q0', 'question', 0, { number: '1', box: { x: 0, y: 0.05, width: 1, height: 0.25 } }),
      candidate('q1', 'question', 1, { number: '2', box: { x: 0, y: 0.55, width: 1, height: 0.25 } }),
    ];
    const firstMark = { x: 0.4, y: 0.35, width: 0.12, height: 0.1 };
    const overlappingMark = { x: 0.41, y: 0.36, width: 0.12, height: 0.1 };
    const verifyOrder: string[] = [];
    const stub = await startStub((body, res) => {
      const request = payload(body);
      if (request.operation === 'locate') { send(res, modelReply(body, candidates)); return; }
      const key = request.candidate!.key;
      if (request.operation === 'read') { send(res, modelReply(body, candidates)); return; }
      const passed = { source: { ...source }, candidateKey: key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] };
      // q1 answers first; q0 answers much later with the other reading of the same mark.
      const value = [passed, { role: 'teacher_mark', number: '1', text: key === 'q0' ? '○' : '半对', check: 'unchecked', uncertainties: [], box: key === 'q0' ? firstMark : overlappingMark }];
      setTimeout(() => { verifyOrder.push(key); send(res, value); }, key === 'q0' ? 250 : 20);
    });
    const result = await extract(stub.chat, { cap: '4' });
    expect(verifyOrder).toEqual(['q1', 'q0']);
    const marks = result.fragments.filter(fragment => fragment.role === 'teacher_mark');
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ text: '○', number: '1', check: 'unchecked' });
    expect(marks[0]!.uncertainties).toContain('conflicting_mark_reads');
    expect(result.fragments.filter(fragment => fragment.role === 'question').map(fragment => fragment.check)).toEqual(['passed', 'passed']);
    // The tie is left unchecked rather than sent for a fresh recovered check.
    expect(stub.requests.filter(body => payload(body).candidate?.key.startsWith('recovered_'))).toHaveLength(0);
  });

  it('never has more model calls in flight than the configured cap', async () => {
    const candidates = questionRegions(9);
    const runAt = async (cap: string) => {
      const stub = await startStub((body, res) => {
        const request = payload(body);
        setTimeout(() => send(res, modelReply(body, candidates)), request.operation === 'locate' ? 0 : 70);
      }, { track: true });
      const result = await extract(stub.chat, { cap });
      expect(result.fragments.every(fragment => fragment.check === 'passed')).toBe(true);
      return stub.maxActive();
    };
    expect(await runAt('1')).toBe(1);
    for (const cap of ['2', '3', '5']) {
      const observed = await runAt(cap);
      expect(observed, `cap ${cap} upper bound`).toBeLessThanOrEqual(Number(cap));
      expect(observed, `cap ${cap} really overlaps`).toBeGreaterThanOrEqual(2);
    }
  });

  it('keeps every other region when one read returns a bad echo and one verify fails at HTTP 500', async () => {
    const candidates = questionRegions(5);
    const failureOrder: string[] = [];
    const stub = await startStub((body, res) => {
      const request = payload(body);
      if (request.operation === 'locate') { send(res, modelReply(body, candidates)); return; }
      const key = request.candidate!.key;
      if (request.operation === 'read' && key === 'q3') {
        setTimeout(() => { failureOrder.push('q3'); send(res, { source: { ...source }, candidateKey: 'invented', text: 'echoed the wrong key', uncertainties: [] }); }, 300);
        return;
      }
      if (request.operation === 'verify' && key === 'q1') {
        setTimeout(() => { failureOrder.push('q1'); fail(res, 500); }, 15);
        return;
      }
      const delay = request.operation === 'read' ? 20 + Number(key.slice(1)) * 5 : 25;
      setTimeout(() => send(res, modelReply(body, candidates)), delay);
    });
    const result = await extract(stub.chat, { cap: '4' });
    // The transport failure happens first; the warnings still follow region order.
    expect(failureOrder).toEqual(['q1', 'q3']);
    expect(result.fragments.map(fragment => [fragment.number, fragment.check])).toEqual([
      ['1', 'passed'], ['2', 'failed'], ['3', 'passed'], ['4', 'failed'], ['5', 'passed'],
    ]);
    expect(result.warnings).toEqual([
      'fragment_unavailable:q1:provider_unavailable',
      'fragment_unavailable:q3:invalid_output',
    ]);
    const calls = stub.requests.map(describeRequest);
    expect(calls).toContain('read:q1');
    expect(calls).toContain('verify:q1');
    expect(calls).not.toContain('verify:q3');
    expect(stub.requests).toHaveLength(10);
  });

  it('stops starting new regions and rejects when the signal aborts mid-page', async () => {
    const candidates = questionRegions(4);
    const stub = await startStub((body, res) => {
      const request = payload(body);
      if (request.operation === 'locate') { send(res, modelReply(body, candidates)); return; }
      const key = request.candidate!.key;
      if (request.operation === 'read' && (key === 'q0' || key === 'q1')) return; // held open until the abort
      setTimeout(() => send(res, modelReply(body, candidates)), 10);
    });
    const controller = new AbortController();
    const running = extract(stub.chat, { cap: '2', signal: controller.signal });
    const rejected = expect(running).rejects.toThrow('regression cancel');
    await expect.poll(() => stub.requests.filter(body => payload(body).operation === 'read').length).toBe(2);
    controller.abort(new Error('regression cancel'));
    await rejected;
    const calls = stub.requests.map(describeRequest);
    expect(calls[0]).toBe('locate');
    expect(calls.slice(1).sort()).toEqual(['read:q0', 'read:q1']);
    expect(calls).toHaveLength(3);
  });

  it('delivers progress snapshots one at a time in publish order and ends on the final fragments', async () => {
    const candidates = questionRegions(4);
    const stub = await startStub((body, res) => {
      const request = payload(body);
      if (request.operation === 'locate') { send(res, modelReply(body, candidates)); return; }
      const key = request.candidate!.key;
      const delay = request.operation === 'read'
        ? ({ q0: 90, q1: 20, q2: 60, q3: 120 } as Record<string, number>)[key] ?? 30
        : ({ q0: 20, q1: 90, q2: 30, q3: 10 } as Record<string, number>)[key] ?? 20;
      const value = request.operation === 'verify' && key === 'q2' ? { nope: true } : modelReply(body, candidates);
      setTimeout(() => send(res, value), delay);
    });
    const snapshots: MaterialExtractionProgress[] = [];
    let activeCallbacks = 0;
    let maxActiveCallbacks = 0;
    const onProgress = async (progress: MaterialExtractionProgress) => {
      activeCallbacks += 1;
      maxActiveCallbacks = Math.max(maxActiveCallbacks, activeCallbacks);
      await new Promise(resolve => setTimeout(resolve, 15));
      snapshots.push(structuredClone(progress));
      activeCallbacks -= 1;
    };
    const result = await extract(stub.chat, { cap: '3', onProgress });
    expect(maxActiveCallbacks).toBe(1);
    expect(snapshots.length).toBeGreaterThan(candidates.length);
    expect(snapshots[0]!.phase).toBe('located');
    expect(snapshots.slice(1).every(snapshot => snapshot.phase === 'enriching')).toBe(true);
    const ids = snapshots[0]!.extraction.fragments.map(fragment => fragment.fragmentId);
    for (const snapshot of snapshots) expect(snapshot.extraction.fragments.map(fragment => fragment.fragmentId)).toEqual(ids);
    // Delivery is ordered, so an older snapshot never overwrites a newer one: text only grows and
    // a check never falls back to unchecked.
    for (let index = 1; index < snapshots.length; index++) {
      for (let position = 0; position < ids.length; position++) {
        const before = snapshots[index - 1]!.extraction.fragments[position]!;
        const after = snapshots[index]!.extraction.fragments[position]!;
        expect(after.text.length).toBeGreaterThanOrEqual(before.text.length);
        if (before.check !== 'unchecked') expect(after.check).not.toBe('unchecked');
      }
    }
    expect(snapshots.at(-1)!.extraction.fragments).toEqual(result.fragments);
    expect(snapshots.at(-1)!.extraction.warnings).toEqual(result.warnings);
  });

  it('does not repeat read or verify calls for regions checkpointed before an interruption', async () => {
    const candidates = questionRegions(6);
    const calls: { operation: string; key: string }[] = [];
    let holdLast = true;
    const stub = await startStub((body, res) => {
      const request = payload(body);
      if (request.operation === 'locate') { send(res, modelReply(body, candidates)); return; }
      const key = request.candidate!.key;
      calls.push({ operation: request.operation, key });
      if (holdLast && (key === 'q4' || key === 'q5')) return; // unreachable until the restarted run
      setTimeout(() => send(res, modelReply(body, candidates)), 25);
    });

    const dir = mkdtempSync(path.join(os.tmpdir(), 'material-region-resume-'));
    const db = new DatabaseSync(path.join(dir, 'app.db'));
    db.exec('PRAGMA foreign_keys=ON');
    db.exec(SCHEMA_SQL);
    migrateMaterials(db);
    db.exec("INSERT INTO student_profile(id,nickname,created_at) VALUES ('student','Synthetic','2026-10-20')");
    const admission = new AdmissionController({ jobCapacity: 2, diskProbe: async () => 10n ** 12n });
    const service = new MobileRecognitionService(await MobileRecognitionStore.open(dir), {
      inventory: async () => ({ candidates: [], warnings: [], capacityReached: false }),
      recognizeQuestion: async () => { throw new Error('unused in this regression'); },
    });
    service.useAdmission(admission);
    const firstJobs = new MaterialJobs(new MaterialStore(db, 'student'), service, admission);
    teardown.push(async () => { await service.stop(); db.close(); rmSync(dir, { recursive: true, force: true }); });

    let extraction: ExtractedMaterial | undefined;
    const bind = (jobs: MaterialJobs) => async (jobId: string, signal: AbortSignal) => {
      vi.stubEnv('SEL_MATERIAL_REGION_CONCURRENCY', '4');
      const provider = createMaterialProvider({ mode: 'openai', chat: stub.chat }, { source, request: (key, invoke) => jobs.request(jobId, key, invoke) });
      extraction = await provider.extract({ assetId: source.assetId, revision: source.revision, bytes: await pageImage(), hints: {} }, signal);
    };

    firstJobs.register('answer', bind(firstJobs));
    const questionId = new MaterialStore(db, 'student').createQuestion().id;
    const ticket = firstJobs.enqueue('answer', questionId, randomUUID(), 'basis-regression');
    const checkpointed = () => Object.entries(firstJobs.execution(ticket.id).stages)
      .filter(([key, stage]) => stage.state === 'succeeded' && /:(read|verify):/.test(key))
      .map(([key]) => key);
    await expect.poll(() => checkpointed().filter(key => key.includes(':verify:')).length, { timeout: 15_000 }).toBeGreaterThanOrEqual(3);
    const doneBefore = checkpointed();
    expect(doneBefore.length).toBeGreaterThanOrEqual(6);

    await service.stop();
    expect(firstJobs.get(ticket.id)?.state).toBe('interrupted');
    const callsBeforeInterrupt = calls.length;
    holdLast = false;

    const restartedService = new MobileRecognitionService(await MobileRecognitionStore.open(dir), service.vision);
    restartedService.useAdmission(admission);
    const reopened = new DatabaseSync(path.join(dir, 'app.db'));
    const restartedJobs = new MaterialJobs(new MaterialStore(reopened, 'student'), restartedService, admission);
    teardown.push(async () => { await restartedService.stop(); reopened.close(); });
    restartedJobs.register('answer', bind(restartedJobs));
    await restartedJobs.resume();
    await expect.poll(() => restartedJobs.get(ticket.id)?.state, { timeout: 15_000 }).toBe('succeeded');

    for (const key of doneBefore) {
      const [, , operation, candidateKey] = key.split(':');
      expect(calls.filter(call => call.operation === operation && call.key === candidateKey), `${operation}:${candidateKey}`).toHaveLength(1);
    }
    expect(calls.length).toBeGreaterThan(callsBeforeInterrupt);
    expect(extraction!.fragments.map(fragment => [fragment.number, fragment.check])).toEqual(candidates.map(item => [item.number, 'passed']));
  });
});