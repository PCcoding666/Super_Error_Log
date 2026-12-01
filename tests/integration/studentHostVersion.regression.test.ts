/**
 * Independent regression suite for the public release endpoint GET /s/version (issue #195).
 *
 * Every test drives a real gateway over real loopback HTTP, with its own manifest fixture and its
 * own distinctive values. A future change that leaks extra fields, skips validation, re-reads the
 * file per request, drops the cache header, gates the route behind a session, touches a worker or
 * responds to write methods makes at least one of these fail.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StudentRegistry } from '../../src/studentHost/registry.js';
import { createStudentHostGateway, SESSION_COOKIE, type StudentHostGateway, type StudentHostGatewayOptions } from '../../src/studentHost/router.js';
import { StudentWorkerPool } from '../../src/studentHost/workers.js';
import { RateLimiter } from '../../src/mobile/rateLimit.js';

const roots: string[] = [];
const gateways: StudentHostGateway[] = [];
const servers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(gateways.splice(0).map(gateway => gateway.close()));
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true }));
});

function tempRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

/** 40 lowercase hex characters, unique per test through the pair passed in. */
function sha(pair: string): string {
  return pair.repeat(20);
}

interface Host { base: string; gateway: StudentHostGateway; registry: StudentRegistry; pool: StudentWorkerPool }

/** Write a manifest fixture into its own temp directory and return the file path. */
function manifestFile(content: string): string {
  const file = path.join(tempRoot('sel-regression-manifest-'), 'ci-release.json');
  fs.writeFileSync(file, content);
  return file;
}

async function setupHost(manifestPath?: string, extra: Partial<StudentHostGatewayOptions> = {}): Promise<Host> {
  const hostDir = tempRoot('sel-regression-host-');
  const registry = StudentRegistry.open(hostDir);
  const pool = new StudentWorkerPool({
    dirFor: studentId => registry.studentDir(studentId),
    env: { SEL_STUDENT_WORKER_FAKE: '1', SEL_AI_MODE: 'mock' },
  });
  const gateway = await createStudentHostGateway({
    hostDir,
    registry,
    pool,
    ...(manifestPath === undefined ? {} : { releaseManifestPath: manifestPath }),
    ...extra,
  });
  gateways.push(gateway);
  const app = express();
  app.disable('x-powered-by');
  app.use('/s', gateway.router({ limiter: new RateLimiter(), ipOf: request => request.socket.remoteAddress ?? 'unknown' }));
  app.use((_request, response) => response.status(404).json({ error: { code: 'not_found', message: '接口不存在。' } }));
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, gateway, registry, pool };
}

async function hostFor(manifest: Record<string, unknown> | string): Promise<Host> {
  return setupHost(manifestFile(typeof manifest === 'string' ? manifest : JSON.stringify(manifest)));
}

interface VersionResponse { status: number; headers: Headers; text: string; body: Record<string, unknown> }

async function version(base: string, headers: Record<string, string> = {}): Promise<VersionResponse> {
  const response = await fetch(`${base}/s/version`, { headers, redirect: 'manual' });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, body: JSON.parse(text) as Record<string, unknown> };
}

function keySet(): string[] {
  return ['commit', 'createdAt', 'run'];
}

/** Same-origin form POST, never auto-following the redirect. */
function postLogin(base: string, code: string): Promise<Response> {
  return fetch(`${base}/s/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
    body: new URLSearchParams({ code }),
  });
}

/** The three fields the built app would serve from its own deploy/ci-release.json (absent in this repo). */
function defaultManifestVersion(): Record<string, unknown> {
  const file = fileURLToPath(new URL('../../deploy/ci-release.json', import.meta.url));
  if (!fs.existsSync(file)) return { commit: null, run: null, createdAt: null };
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  return {
    commit: typeof raw.commit === 'string' && /^[0-9a-f]{40}$/.test(raw.commit) ? raw.commit : null,
    run: typeof raw.run === 'string' && /^\d+-\d+$/.test(raw.run) ? raw.run : null,
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt.length > 0 && raw.createdAt.length <= 64 ? raw.createdAt : null,
  };
}

describe('GET /s/version regression (issue #195)', () => {
  it('req 1: serves exactly commit, run and createdAt with the manifest values as JSON', async () => {
    const expected = { commit: sha('0a'), run: '31415926535-7', createdAt: '2026-12-01T05:06:07.123Z' };
    const env = await hostFor(expected);

    const result = await version(env.base);
    expect(result.status).toBe(200);
    expect(result.headers.get('content-type')).toContain('application/json');
    expect(result.body).toEqual(expected);
    expect(Object.keys(result.body).sort()).toEqual(keySet());
  });

  it('req 2a: needs no login and ignores a garbage session cookie', async () => {
    const expected = { commit: sha('1b'), run: '27182818-2', createdAt: '2026-11-30T23:59:59.999Z' };
    const env = await hostFor(expected);

    const anonymous = await version(env.base);
    expect(anonymous.status).toBe(200);
    expect(anonymous.body).toEqual(expected);

    const forged = await version(env.base, { cookie: `${SESSION_COOKIE}=forged-not-a-session` });
    expect(forged.status).toBe(200);
    expect(forged.body).toEqual(expected);
    expect(forged.headers.get('content-type')).toContain('application/json');
  });

  it('req 2b: keeps answering 200 after the login attempt limit for the IP is exhausted, and is not counted by it', async () => {
    const expected = { commit: sha('2c'), run: '16180339-4', createdAt: '2026-10-01T00:00:00.000Z' };
    const env = await setupHost(manifestFile(JSON.stringify(expected)), { failureDelayMs: 0 });

    // 80 counted failures. A fresh code prefix is still accepted (400, not 429) because the IP cap is 100.
    for (let i = 0; i < 80; i += 1) await postLogin(env.base, 'WXYZ-2345-6789');
    expect((await postLogin(env.base, 'QQQQ-1111-2222')).status).toBe(400);

    // Reading the public endpoint must not consume login budget: 81 failures + 30 version reads is still under 100.
    for (let i = 0; i < 30; i += 1) expect((await version(env.base)).body).toEqual(expected);
    expect((await postLogin(env.base, 'RRRR-3333-4444')).status).toBe(400);

    // Reach exactly 100 counted failures, then confirm the IP is actually blocked for a fresh code prefix.
    for (let i = 0; i < 18; i += 1) await postLogin(env.base, 'SSSS-5555-6666');
    expect((await postLogin(env.base, 'TTTT-7777-8888')).status).toBe(429);

    // The version endpoint is unaffected by that exhausted budget, with and without a cookie.
    const afterLimit = await version(env.base);
    expect(afterLimit.status).toBe(200);
    expect(afterLimit.body).toEqual(expected);
    const afterLimitWithCookie = await version(env.base, { cookie: `${SESSION_COOKIE}=stale` });
    expect(afterLimitWithCookie.status).toBe(200);
    expect(afterLimitWithCookie.body).toEqual(expected);
  });

  it('req 3: drops extra manifest fields, paths and the request hostname', async () => {
    const expected = { commit: sha('3d'), run: '42424242-13', createdAt: '2026-09-09T09:09:09.090Z' };
    const manifestPath = manifestFile(JSON.stringify({
      ...expected,
      secret: 'LEAK-CANARY-195-alpha',
      internalPath: '/srv/releases/195/private/ci-release.json',
      hostname: 'release-internal-195.example',
      SEL_STUDENT_DATA_DIR: '/private/leak/data',
    }));
    const env = await setupHost(manifestPath);

    const response = await rawHostRequest(env.base, '/s/version', 'release-bot-195.example');
    expect(response.status).toBe(200);
    const body = JSON.parse(response.text) as Record<string, unknown>;
    expect(body).toEqual(expected);
    expect(Object.keys(body).sort()).toEqual(keySet());
    for (const leak of ['LEAK-CANARY-195-alpha', '/srv/releases/195/private/ci-release.json', 'release-internal-195.example', '/private/leak/data', manifestPath]) {
      expect(response.text).not.toContain(leak);
    }
  });

  it('req 4: missing, unreadable, malformed and non-object manifests yield three nulls and never throw at creation', async () => {
    const missing = path.join(tempRoot('sel-regression-missing-'), 'absent.json');
    const unreadable = tempRoot('sel-regression-unreadable-'); // a directory: readFileSync throws EISDIR
    const cases: Array<string | null> = [missing, unreadable, '{ this is not json', '[]', '42', '"release"', 'null'];

    for (const source of cases) {
      // setupHost awaits createStudentHostGateway: if creation threw, this test would fail here.
      const env = await setupHost(source === null ? undefined : source);
      const result = await version(env.base);
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ commit: null, run: null, createdAt: null });
    }
  });

  it('req 5a: commit must be 40 lowercase hex; other fields survive an invalid commit', async () => {
    const run = '55667788-9';
    const createdAt = '2026-08-15T12:00:00.000Z';
    const invalidCommits: unknown[] = [sha('4e').toUpperCase(), 'a'.repeat(39), 'a'.repeat(41), 'g'.repeat(40), 4_000_000, null];
    for (const commit of invalidCommits) {
      const env = await hostFor({ commit, run, createdAt });
      const result = await version(env.base);
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ commit: null, run, createdAt });
    }
  });

  it('req 5b: run must match <digits>-<digits>; other fields survive an invalid run', async () => {
    const commit = sha('5f');
    const createdAt = '2026-08-16T13:14:15.161Z';
    const invalidRuns: unknown[] = ['1357924680', '12-3-4', 'ABC-1', '', 98765, null, true];
    for (const run of invalidRuns) {
      const env = await hostFor({ commit, run, createdAt });
      const result = await version(env.base);
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ commit, run: null, createdAt });
    }
  });

  it('req 5c: createdAt must be the exact toISOString() shape CI writes; other fields survive', async () => {
    const commit = sha('6a');
    const run = '24680-12';
    const invalid: unknown[] = ['', 'u'.repeat(24), '2026-12-01', '2026-12-01T08:30:00Z', '2026-12-01 08:30:00.000Z', ' 2026-12-01T08:30:00.000Z', 1763627400000, true, null];
    for (const createdAt of invalid) {
      const env = await hostFor({ commit, run, createdAt });
      const result = await version(env.base);
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ commit, run, createdAt: null });
    }
    // A real new Date().toISOString() value is kept, and the other two fields stay intact.
    const iso = '2031-07-09T04:05:06.789Z';
    const env = await hostFor({ commit, run, createdAt: iso });
    expect((await version(env.base)).body).toEqual({ commit, run, createdAt: iso });
  });

  it('req 6: cache-control is exactly no-store', async () => {
    const env = await hostFor({ commit: sha('7b'), run: '10101010-1', createdAt: '2026-06-01T01:02:03.456Z' });
    const result = await version(env.base);
    expect(result.status).toBe(200);
    expect(result.headers.get('cache-control')).toBe('no-store');
  });

  it('req 7: reads the manifest once at creation; later file edits are not served', async () => {
    const first = { commit: sha('8c'), run: '111-1', createdAt: '2026-05-05T05:05:05.005Z' };
    const file = manifestFile(JSON.stringify(first));
    const env = await setupHost(file);
    expect((await version(env.base)).body).toEqual(first);

    const second = { commit: sha('9d'), run: '222-2', createdAt: '2027-01-01T00:00:00.000Z' };
    fs.writeFileSync(file, JSON.stringify(second));
    expect((await version(env.base)).body).toEqual(first);

    fs.rmSync(file);
    expect((await version(env.base)).body).toEqual(first);
  });

  it('req 8: answers GET and HEAD only; write methods never return the manifest and create no student data', async () => {
    const expected = { commit: sha('a0'), run: '20202020-20', createdAt: '2026-04-20T20:20:20.020Z' };
    const env = await hostFor(expected);

    const head = await fetch(`${env.base}/s/version`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toContain('application/json');
    expect(head.headers.get('cache-control')).toBe('no-store');
    expect(await head.text()).toBe('');

    const post = await fetch(`${env.base}/s/version`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: env.base },
      body: new URLSearchParams({ anything: 'x' }),
    });
    expect(post.status).toBe(303);
    expect(post.headers.get('location')).toBe('/s/');

    for (const method of ['PUT', 'DELETE', 'PATCH']) {
      const response = await fetch(`${env.base}/s/version`, { method, redirect: 'manual', headers: { accept: 'application/json' } });
      expect(response.status).toBe(401);
      const body = await response.json() as Record<string, unknown>;
      expect(body.commit).toBeUndefined();
      expect(body.run).toBeUndefined();
      expect(body.createdAt).toBeUndefined();
    }
    // None of the non-version payloads may carry the manifest values.
    expect(await post.text()).not.toContain(expected.commit);

    // No student row, no student directory, no worker: the write attempts created nothing.
    expect(env.registry.listStudents()).toHaveLength(0);
    expect(fs.readdirSync(env.registry.studentsRoot())).toHaveLength(0);
    expect(env.pool.size).toBe(0);

    // The public read still works after the rejected writes.
    expect((await version(env.base)).body).toEqual(expected);
  });

  it('req 9: never starts or contacts a student worker', async () => {
    const expected = { commit: sha('b1'), run: '30303030-3', createdAt: '2026-03-30T03:30:30.030Z' };
    const env = await hostFor(expected);
    const ensure = vi.spyOn(env.pool, 'ensure');
    const retain = vi.spyOn(env.pool, 'retain');

    expect((await version(env.base)).body).toEqual(expected);
    expect((await version(env.base, { cookie: `${SESSION_COOKIE}=forged` })).body).toEqual(expected);

    expect(ensure).not.toHaveBeenCalled();
    expect(retain).not.toHaveBeenCalled();
    expect(env.pool.size).toBe(0);
    expect(fs.readdirSync(env.registry.studentsRoot())).toHaveLength(0);
  });

  it('req 10: existing anonymous behaviour is unchanged next to /s/version', async () => {
    const expected = { commit: sha('c2'), run: '40404040-4', createdAt: '2026-02-02T02:02:02.002Z' };
    const env = await hostFor(expected);

    expect((await version(env.base)).body).toEqual(expected);

    // Behaviour 1: the login page is still the anonymous HTML entry point.
    const page = await fetch(`${env.base}/s/`, { redirect: 'manual' });
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    const html = await page.text();
    expect(html).toContain('data-testid="login-title"');
    expect(html).toContain('输入邀请码');
    expect(html).toContain('action="/s/login"');

    // Behaviour 2: /s/login without a code still redirects to the login page.
    const redirect = await fetch(`${env.base}/s/login`, { redirect: 'manual' });
    expect(redirect.status).toBe(303);
    expect(redirect.headers.get('location')).toBe('/s/');

    expect((await version(env.base)).body).toEqual(expected);
  });

  it('reqs 3/4: the default manifest is resolved next to the app, not from the working directory', async () => {
    const decoy = { commit: 'f'.repeat(40), run: '99999999-9', createdAt: '2099-12-31T23:59:59.999Z' };
    const cwd = tempRoot('sel-regression-cwd-');
    fs.mkdirSync(path.join(cwd, 'deploy'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'deploy', 'ci-release.json'), JSON.stringify(decoy));

    const previous = process.cwd();
    process.chdir(cwd);
    try {
      const env = await setupHost(); // no injected path: exercise the real default resolution
      const result = await version(env.base);
      expect(result.status).toBe(200);
      expect(result.body).not.toEqual(decoy);
      expect(result.body).toEqual(defaultManifestVersion());
    } finally {
      process.chdir(previous);
    }
  });
});

function rawHostRequest(base: string, pathname: string, host: string): Promise<{ status: number; text: string }> {
  const url = new URL(pathname, base);
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: url.hostname, port: url.port, path: url.pathname, method: 'GET', headers: { host } }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, text }));
    });
    request.on('error', reject);
    request.end();
  });
}