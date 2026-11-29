import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { renderToStaticMarkup } from 'react-dom/server';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatClient } from '../../src/ai/chatClient.js';
import { AiError } from '../../src/ai/errors.js';
import { parseAdminFilters, readAdminReport } from '../../src/admin/report.js';
import { AdminDashboard } from '../../src/admin/views.js';
import { createMaterialProvider, type MaterialRequestExecutor, type MaterialSource } from '../../src/materials/provider.js';
import { listAiRaw, markAiRawParse, openRawReader } from '../../src/observability/aiRaw.js';
import { replayRecord, summarizeReplay } from '../../src/observability/aiReplay.js';
import { recordAiParse, recordAiUsage } from '../../src/observability/aiUsage.js';
import { StudentRegistry } from '../../src/studentHost/registry.js';

const KEY = 'sk-trace-test-secret';
const source: MaterialSource = { assetId: 'asset', revision: 1, sourceHash: 'original-upload-hash' };
const document = { title: 'Synthetic page', subject: 'math', date: null, printedCode: 'SYNTH', page: 1 };
const candidate = (key: string, order: number) => ({ key, role: 'question', box: { x: 0, y: order / 10, width: 1, height: 0.1 }, number: String(order + 1), subpart: null, page: 1, order, requiresDiagram: false });
type Body = { messages: { role: string; content: string | { type: string; text?: string }[] }[] };
const payload = (body: Body) => JSON.parse((body.messages.find(m => m.role === 'user')!.content as { type: string; text?: string }[]).find(p => p.type === 'text')!.text!) as { operation: string; candidate?: { key: string } };
function send(res: http.ServerResponse, value: unknown) {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
}

let dir: string;
const cleanup: (() => Promise<void>)[] = [];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-trace-')); vi.stubEnv('SEL_STUDENT_DATA_DIR', dir); });
afterEach(async () => {
  vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function stubModel(): Promise<{ baseUrl: string }> {
  let verifyMisses = 0;
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const p = payload(JSON.parse(raw) as Body);
    if (p.operation === 'locate') return send(res, { source, document, candidates: [candidate('a', 0), candidate('b', 1)] });
    // A body that happens to contain the key must not be stored with it.
    if (p.operation === 'read') return send(res, { source, candidateKey: p.candidate!.key, text: `题干 ${p.candidate!.key} ${KEY}`, uncertainties: [] });
    if (p.candidate!.key === 'b' && verifyMisses++ === 0) return send(res, { candidateKey: 'b', check: 'maybe' });
    return send(res, { source, candidateKey: p.candidate!.key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` };
}

/** The job layer's budget: a retryable stage error gets up to three attempts. */
const retrying: MaterialRequestExecutor = async (_key, invoke) => {
  for (let attempt = 1; ; attempt++) {
    try { return await invoke(new AbortController().signal); }
    catch (error) { if ((error as { retryable?: unknown }).retryable !== true || attempt >= 3) throw error; }
  }
};

describe('model call trace: parse outcome, raw output and replay', () => {
  it('records which answers were usable, keeps the raw exchange without images or keys, and replays it', async () => {
    const { baseUrl } = await stubModel();
    const provider = createMaterialProvider({ mode: 'openai', chat: { baseUrl, apiKey: KEY, timeoutMs: 5000, bailianOnly: false,
      models: { material_extract: 'extract-model', material_verify: 'verify-model', material_answer: 'a', material_grade: 'g' } } }, { source, request: retrying });
    const image = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#fff' } }).jpeg().toBuffer();
    const result = await provider.extract({ assetId: source.assetId, revision: 1, bytes: image, hints: {} }, new AbortController().signal);
    expect(result.fragments.filter(f => f.role === 'question').map(f => f.check)).toEqual(['passed', 'passed']);

    const usage = new DatabaseSync(path.join(dir, 'ai-usage.db'), { readOnly: true });
    const rows = usage.prepare('SELECT operation, status, parse_status AS parse, parse_code AS code FROM ai_usage ORDER BY started_at').all() as Array<{ operation: string; status: string; parse: string | null; code: string | null }>;
    usage.close();
    // locate + 2 reads + 3 verifies (one rejected, retried); every HTTP call is "succeeded", one answer was not usable.
    expect(rows).toHaveLength(6);
    expect(rows.every(row => row.status === 'succeeded')).toBe(true);
    expect(rows.filter(row => row.parse === 'ok')).toHaveLength(5);
    expect(rows.filter(row => row.parse === 'rejected')).toEqual([{ operation: 'material_verify', status: 'succeeded', parse: 'rejected', code: 'invalid_output' }]);

    const reader = openRawReader(dir)!;
    const raw = listAiRaw(reader);
    reader.close();
    expect(raw).toHaveLength(6);
    const stored = fs.readFileSync(path.join(dir, 'ai-raw.db'));
    expect(stored.includes(Buffer.from(KEY))).toBe(false);
    expect(raw.some(row => row.responseRaw?.includes('[REDACTED]'))).toBe(true);
    expect(JSON.stringify(raw.map(row => row.request))).not.toContain('base64');
    const rejected = raw.find(row => row.parseStatus === 'rejected')!;
    expect(rejected.parseSite).toMatch(/interpretVerify@provider\.ts:\d+/);

    const outcomes = raw.map(replayRecord);
    expect(outcomes.find(item => item.id === rejected.id)).toMatchObject({ stage: 'material_verify', op: 'verify', stored: 'rejected', now: 'rejected', code: 'invalid_output' });
    expect(summarizeReplay(outcomes)).toEqual([
      { stage: 'material_extract', op: 'locate', total: 1, ok: 1, rejected: 0, noOutput: 0, noValidator: 0, nowAccepted: 0, nowRejected: 0 },
      { stage: 'material_extract', op: 'read', total: 2, ok: 2, rejected: 0, noOutput: 0, noValidator: 0, nowAccepted: 0, nowRejected: 0 },
      { stage: 'material_verify', op: 'verify', total: 3, ok: 2, rejected: 1, noOutput: 0, noValidator: 0, nowAccepted: 0, nowRejected: 0 },
    ]);

    // A verdict recorded under an older validator: replay reports the answer the current code now accepts.
    const ok = raw.find(row => row.parseStatus === 'ok' && row.operation === 'material_extract')!;
    markAiRawParse(ok.id, 'rejected', 'invalid_output', null, dir);
    const cli = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'src/cli/aiReplay.ts', dir, '--only', 'changed', '--json'], { encoding: 'utf8' })) as { groups: Array<{ op: string; nowAccepted: number }>; outcomes: Array<{ id: string }> };
    expect(cli.outcomes.map(item => item.id)).toEqual([ok.id]);
    expect(cli.groups.find(group => group.op === payloadOp(ok))?.nowAccepted).toBe(1);
  });

  it('records the verdict of checked staged calls, including the AiError kind', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"answer":1}' } }] }))));
    const client = new ChatClient({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', models: { explain: 'm' }, timeoutMs: 1000, bailianOnly: false });
    await expect(client.callChecked('explain', [{ role: 'user', content: 'x' }], () => { throw new AiError('invalid_json', 'bad'); })).rejects.toThrow('bad');
    await expect(client.callChecked('explain', [{ role: 'user', content: 'x' }], value => value)).resolves.toMatchObject({ value: { answer: 1 } });
    const usage = new DatabaseSync(path.join(dir, 'ai-usage.db'), { readOnly: true });
    expect(usage.prepare('SELECT parse_status AS parse, parse_code AS code FROM ai_usage ORDER BY started_at').all()).toEqual([{ parse: 'rejected', code: 'invalid_json' }, { parse: 'ok', code: null }]);
    usage.close();
  });

  it('shows rejected answers per operation on the admin dashboard', async () => {
    vi.unstubAllEnvs();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-trace-admin-'));
    const registry = StudentRegistry.open(root);
    try {
      const student = registry.createStudent();
      const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
      for (const id of ids) recordAiUsage({ id, startedAt: '2026-11-20T02:00:00.000Z', operation: 'material_verify', model: 'm', provider: 'bailian', source: 'live', status: 'succeeded', inputTokens: 1, outputTokens: 1, durationMs: 10, httpStatus: 200, errorCode: null }, student.studentDir);
      recordAiParse(ids[0], 'ok', null, null, student.studentDir);
      recordAiParse(ids[1], 'rejected', 'invalid_output', null, student.studentDir);
      const report = await readAdminReport(registry, parseAdminFilters({}));
      expect(report.parseChecks).toEqual([{ operation: 'material_verify', checked: 2, rejected: 1, codes: [{ code: 'invalid_output', count: 1 }] }]);
      const html = renderToStaticMarkup(AdminDashboard(report) as React.ReactElement);
      expect(html).toContain('输出没通过校验');
      expect(html).toContain('1 / 2 次 · 50%');
    } finally { registry.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });
});

function payloadOp(row: { request: Record<string, unknown> }): string {
  const messages = row.request.messages as Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
  return (JSON.parse(messages.find(m => m.role === 'user')!.content.find(p => p.type === 'text')!.text!) as { operation: string }).operation;
}
