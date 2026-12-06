import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatClient, type BeforeRequestInfo, type ChatOptions } from '../../src/ai/chatClient.js';
import { AiError } from '../../src/ai/errors.js';
import { BackgroundFallbackBlockedError, FALLBACK_BLOCKED_MESSAGE, FALLBACK_LEDGER_FILE, readFallbackToday, setFallbackClockForTests, withFallbackBudget } from '../../src/ai/fallbackBudget.js';

/**
 * #215: the Token Plan → pay-as-you-go failover is ONE stage attempt (beforeRequest is told so),
 * and background fallback spend is counted separately from the foreground daily cap.
 */
const original = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const primary = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
const options = (extra: Partial<ChatOptions> = {}): ChatOptions => ({ baseUrl: original, apiKey: 'payg-fake', models: { followup: 'qwen-fake' }, timeoutMs: 1000, bailianOnly: true, ...extra });
const ok = (tokens = { prompt_tokens: 1000, completion_tokens: 50 }) => new Response(JSON.stringify({ usage: tokens, choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }] }));
const quota = () => new Response(JSON.stringify({ error: { code: 'Throttling.AllocationQuota' } }), { status: 429 });
const msg = [{ role: 'user' as const, content: 'synthetic' }];

let ledger: string; let usage: string;
beforeEach(() => {
  ledger = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-bg-fallback-'));
  usage = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-bg-fallback-usage-'));
  vi.stubEnv('SEL_TOKEN_PLAN_API_KEY', 'plan-fake');
  vi.stubEnv('SEL_AI_FALLBACK_LEDGER_DIR', ledger);
  vi.stubEnv('SEL_STUDENT_DATA_DIR', usage);
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); setFallbackClockForTests(null);
  fs.rmSync(ledger, { recursive: true, force: true }); fs.rmSync(usage, { recursive: true, force: true });
});
const ledgerRows = () => {
  const db = new DatabaseSync(path.join(ledger, FALLBACK_LEDGER_FILE), { readOnly: true });
  try { return db.prepare('SELECT operation,status,tokens FROM ai_fallback ORDER BY rowid').all() as { operation: string; status: string; tokens: number | null }[]; }
  finally { db.close(); }
};

describe('failover is one attempt (#215)', () => {
  it('beforeRequest sees the primary request plain and the failover tagged { failover: true }', async () => {
    const seen: (BeforeRequestInfo | undefined)[] = [];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(quota()).mockResolvedValueOnce(ok()));
    await new ChatClient(options({ beforeRequest: async info => { seen.push(info); } })).call('followup', msg);
    expect(seen).toEqual([undefined, { failover: true }]);
  });

  it('without a Token Plan key there is no failover argument at all', async () => {
    vi.stubEnv('SEL_TOKEN_PLAN_API_KEY', '');
    const seen: (BeforeRequestInfo | undefined)[] = [];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(ok()));
    await new ChatClient(options({ beforeRequest: async info => { seen.push(info); } })).call('followup', msg);
    expect(seen).toEqual([undefined]);
  });
});

describe('background fallback budget is separate from the foreground', () => {
  it('a long operation name keeps the @background suffix and never counts against the foreground (review #215)', async () => {
    const long = 'x'.repeat(58);
    await withFallbackBudget({ operation: long, primaryError: 'rate_limited', background: true }, async () => 'done', blocked => blocked);
    await withFallbackBudget({ operation: 'y'.repeat(70), primaryError: 'rate_limited' }, async () => 'done', blocked => blocked);
    expect(ledgerRows().map(row => row.operation)).toEqual([`${'x'.repeat(49)}@background`, 'y'.repeat(60)]);
    expect(readFallbackToday(ledger)!.calls).toBe(1);
  });

  it('tags background rows @background and keeps the foreground tally unchanged', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string) => String(url).startsWith(primary) ? quota() : ok()));
    await new ChatClient(options({ background: true })).call('followup', msg);
    await new ChatClient(options()).call('followup', msg);
    expect(ledgerRows()).toEqual([
      { operation: 'followup@background', status: 'succeeded', tokens: 1050 },
      { operation: 'followup', status: 'succeeded', tokens: 1050 },
    ]);
    // Admin/health reads the foreground lane only.
    expect(readFallbackToday(ledger)).toMatchObject({ calls: 1, tokens: 1050, blocked: 0 });
  });

  it('the background call cap fails the background call with a clear code; the foreground keeps working', async () => {
    vi.stubEnv('SEL_AI_FALLBACK_BACKGROUND_DAILY_CALLS', '1');
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string) => String(url).startsWith(primary) ? quota() : ok()));
    const client = new ChatClient(options({ background: true }));
    await client.call('followup', msg);
    await expect(client.call('followup', msg)).rejects.toMatchObject({ name: 'BackgroundFallbackBlockedError', code: 'background_fallback_budget', retryable: false });
    expect(ledgerRows().filter(r => r.operation.endsWith('@background')).map(r => r.status)).toEqual(['succeeded', 'blocked']);
    // The foreground cap (default 200) is untouched by the background spend or its block.
    await new ChatClient(options()).call('followup', msg);
    expect(readFallbackToday(ledger)).toMatchObject({ calls: 1, blocked: 0 });
  });

  it('the foreground call cap blocks the foreground with the student message; the background keeps working', async () => {
    vi.stubEnv('SEL_AI_FALLBACK_DAILY_CALLS', '1');
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string) => String(url).startsWith(primary) ? quota() : ok()));
    const foreground = new ChatClient(options());
    await foreground.call('followup', msg);
    await expect(foreground.call('followup', msg)).rejects.toMatchObject({ kind: 'rate_limited', message: FALLBACK_BLOCKED_MESSAGE });
    await new ChatClient(options({ background: true })).call('followup', msg);
    expect(readFallbackToday(ledger)).toMatchObject({ calls: 1, blocked: 1 });
    expect(ledgerRows().filter(r => r.operation.endsWith('@background')).map(r => r.status)).toEqual(['succeeded']);
  });

  it('background tokens count against the token limit per lane, not against the foreground', async () => {
    vi.stubEnv('SEL_AI_FALLBACK_DAILY_TOKENS', '1050');
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string) => String(url).startsWith(primary) ? quota() : ok()));
    // One foreground call fills the foreground token budget exactly.
    await new ChatClient(options()).call('followup', msg);
    await expect(new ChatClient(options()).call('followup', msg)).rejects.toBeInstanceOf(AiError);
    // The background lane has its own token tally: its first call still fits, the second is blocked.
    const background = new ChatClient(options({ background: true }));
    await background.call('followup', msg);
    await expect(background.call('followup', msg)).rejects.toBeInstanceOf(BackgroundFallbackBlockedError);
  });

  it('the in-process memory ledger (no shared dir, non-worker) also separates the lanes', async () => {
    vi.stubEnv('SEL_AI_FALLBACK_LEDGER_DIR', '');
    vi.stubEnv('SEL_AI_FALLBACK_DAILY_CALLS', '1');
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string) => String(url).startsWith(primary) ? quota() : ok()));
    const foreground = new ChatClient(options());
    await foreground.call('followup', msg);
    await expect(foreground.call('followup', msg)).rejects.toMatchObject({ kind: 'rate_limited' });
    // Same day, same process: the background lane must not inherit the exhausted foreground counter.
    await new ChatClient(options({ background: true })).call('followup', msg);
  });
});
