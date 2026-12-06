import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatClient, type ChatOptions, type ChatResponseFormat, type ChatTrace } from '../../src/ai/chatClient.js';
import { FAST_JSON_SCHEMA } from '../../src/materials/fastExtract.js';

/** The same format the provider's fast branch passes (#220); other stages must keep json_object. */
const fastFormat: ChatResponseFormat = { type: 'json_schema', json_schema: { name: 'fast_page', strict: true, schema: FAST_JSON_SCHEMA } };
const ok = () => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }] }));
const sentBodies = (fetcher: ReturnType<typeof vi.fn>): Array<Record<string, unknown>> => fetcher.mock.calls.map(call => JSON.parse((call[1] as RequestInit).body as string));
const original = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const tokenPlan = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('per-call response format (#220)', () => {
  it('a fast-stage call sends strict json_schema with the schema; a material_extract call in the same test sends json_object', async () => {
    const fetcher = vi.fn().mockImplementation(ok); vi.stubGlobal('fetch', fetcher);
    const traces: ChatTrace[] = [];
    const base = { baseUrl: 'https://synthetic.example/v1', apiKey: 'synthetic', timeoutMs: 1000, bailianOnly: false };
    // The provider builds one client per call; only the fast call opts into json_schema.
    const fast = new ChatClient({ ...base, models: { material_fast: 'fast-model' }, responseFormat: fastFormat, trace: t => { traces.push(t); } });
    await fast.call('material_fast', [{ role: 'user', content: 'fast' }]);
    const extract = new ChatClient({ ...base, models: { material_extract: 'extract-model' }, trace: t => { traces.push(t); } });
    await extract.call('material_extract', [{ role: 'user', content: 'extract' }]);
    const sent = sentBodies(fetcher);
    expect(sent[0]!.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'fast_page', strict: true, schema: FAST_JSON_SCHEMA } });
    expect(sent[1]!.response_format).toEqual({ type: 'json_object' });
    // The recorded request object (ai-raw / trace) carries the same per-call value, not a hard-coded json_object.
    expect(traces[0]!.request.response_format).toEqual(fastFormat);
    expect(traces[1]!.request.response_format).toEqual({ type: 'json_object' });
  });

  it('Token Plan and the pay-as-you-go fallback both carry the format of their own call', async () => {
    vi.stubEnv('SEL_TOKEN_PLAN_API_KEY', 'plan-secret');
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response('{}', { status: 503 })).mockResolvedValueOnce(ok())
      .mockResolvedValueOnce(new Response('{}', { status: 503 })).mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetcher);
    const base: ChatOptions = { baseUrl: original, apiKey: 'synthetic', timeoutMs: 1000, bailianOnly: true, models: { material_fast: 'qwen-fast', material_extract: 'qwen-extract' } };
    await new ChatClient({ ...base, responseFormat: fastFormat }).call('material_fast', [{ role: 'user', content: 'fast' }]);
    await new ChatClient(base).call('material_extract', [{ role: 'user', content: 'extract' }]);
    expect(fetcher.mock.calls.map(call => call[0])).toEqual([
      `${tokenPlan}/chat/completions`, `${original}/chat/completions`,
      `${tokenPlan}/chat/completions`, `${original}/chat/completions`,
    ]);
    const sent = sentBodies(fetcher);
    // Distinct values per call: a mix-up between the fast and the non-fast format fails here.
    expect(sent[0]!.response_format).toEqual(fastFormat);
    expect(sent[1]!.response_format).toEqual(fastFormat);
    expect(sent[2]!.response_format).toEqual({ type: 'json_object' });
    expect(sent[3]!.response_format).toEqual({ type: 'json_object' });
  });

  it('a 400 rejecting json_schema surfaces as an error: no second attempt, no downgrade to json_object', async () => {
    // Token Plan configured on purpose: a wrong "400 is a transport failure" classification would fail over here.
    vi.stubEnv('SEL_TOKEN_PLAN_API_KEY', 'plan-secret');
    const fetcher = vi.fn().mockResolvedValue(new Response('{"error":"unsupported response_format"}', { status: 400 }));
    vi.stubGlobal('fetch', fetcher);
    const client = new ChatClient({ baseUrl: original, apiKey: 'synthetic', timeoutMs: 1000, bailianOnly: true, models: { material_fast: 'qwen-fast' }, responseFormat: fastFormat });
    await expect(client.call('material_fast', [{ role: 'user', content: 'fast' }])).rejects.toMatchObject({ kind: 'unsupported' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(sentBodies(fetcher)[0]!.response_format).toEqual(fastFormat);
  });
});
