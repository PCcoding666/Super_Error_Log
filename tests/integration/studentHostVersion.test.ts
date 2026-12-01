/**
 * Public read-only release identity: GET /s/version (issue #195).
 * Real gateway over real HTTP; no student worker is ever started by these tests.
 * Covers: exact three validated fields, missing/malformed manifest -> nulls without crashing,
 * no session needed, no-store + JSON, GET/HEAD only (other methods and subpaths fall through),
 * startup-only read, exact manifest paths for the built and tsx layouts (never the working
 * directory), and zero worker contact (anonymous and logged-in).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StudentRegistry } from '../../src/studentHost/registry.js';
import { defaultReleaseManifestPath, releaseManifestPathFor } from '../../src/studentHost/releaseManifest.js';
import { createStudentHostGateway, SESSION_COOKIE, type StudentHostGateway } from '../../src/studentHost/router.js';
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

interface HostSetup { base: string; gateway: StudentHostGateway; registry: StudentRegistry; pool: StudentWorkerPool; hostDir: string }

/** Mount the gateway on a real loopback port; manifestPath is injected per test. */
async function setupHost(manifestPath?: string): Promise<HostSetup> {
  const hostDir = tempRoot('sel-version-');
  const registry = StudentRegistry.open(hostDir);
  const pool = new StudentWorkerPool({
    dirFor: studentId => registry.studentDir(studentId),
    env: { SEL_STUDENT_WORKER_FAKE: '1', SEL_AI_MODE: 'mock' },
  });
  const gateway = await createStudentHostGateway({ hostDir, registry, pool, ...(manifestPath === undefined ? {} : { releaseManifestPath: manifestPath }) });
  gateways.push(gateway);
  const app = express();
  app.disable('x-powered-by');
  app.use('/s', gateway.router({ limiter: new RateLimiter(), ipOf: request => request.socket.remoteAddress ?? 'unknown' }));
  app.use((_request, response) => response.status(404).json({ error: { code: 'not_found', message: '接口不存在。' } }));
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, gateway, registry, pool, hostDir };
}

const VALID = { commit: 'a'.repeat(40), run: '12345678901-2', createdAt: '2026-11-20T08:30:00.000Z' };
const NULLS = { commit: null, run: null, createdAt: null };
const THREE_KEYS = ['commit', 'createdAt', 'run'];

/** Write a manifest fixture (raw string when given a string) and serve a gateway pointed at it. */
async function hostWithManifest(content: string | Record<string, unknown>): Promise<HostSetup> {
  const file = path.join(tempRoot('sel-manifest-'), 'ci-release.json');
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return setupHost(file);
}

function get(base: string, pathname: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}${pathname}`, { headers, redirect: 'manual' });
}

describe('GET /s/version (public release identity)', () => {
  it('returns exactly the three manifest values as JSON, no session cookie needed, cache-control no-store', async () => {
    const env = await hostWithManifest(VALID);
    const response = await get(env.base, '/s/version');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json() as Record<string, unknown>;
    expect(body).toEqual(VALID);
    expect(Object.keys(body).sort()).toEqual(THREE_KEYS);
    // A forged/expired session cookie must not turn this public route into a 401 or a login page.
    const withBadCookie = await get(env.base, '/s/version', { cookie: `${SESSION_COOKIE}=forged-token` });
    expect(withBadCookie.status).toBe(200);
    expect(await withBadCookie.json()).toEqual(VALID);
  });

  it('never returns fields other than commit/run/createdAt, even when the manifest carries extras', async () => {
    const env = await hostWithManifest({ ...VALID, secret: 'do-not-leak', path: '/opt/super-error-log', host: 'internal.example', version: '9.9.9' });
    const response = await get(env.base, '/s/version');
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(THREE_KEYS);
    expect(body).toEqual(VALID);
    expect(JSON.stringify(body)).not.toContain('do-not-leak');
  });

  it('missing manifest file: three nulls, HTTP 200, nothing throws at startup', async () => {
    const env = await setupHost(path.join(tempRoot('sel-manifest-'), 'absent.json'));
    const response = await get(env.base, '/s/version');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual(NULLS);
  });

  it('malformed JSON: three nulls, no crash', async () => {
    const env = await hostWithManifest('{ this is not json');
    const response = await get(env.base, '/s/version');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(NULLS);
  });

  it('JSON that is not an object (array, number, string, null): three nulls', async () => {
    for (const raw of ['[]', '42', '"text"', 'null']) {
      const env = await hostWithManifest(raw);
      const response = await get(env.base, '/s/version');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(NULLS);
    }
  });

  it('invalid field shapes become null independently; valid siblings are kept', async () => {
    const cases: Array<{ field: keyof typeof VALID; value: unknown }> = [
      { field: 'commit', value: 'A'.repeat(40) }, // uppercase hex is not a lowercase sha
      { field: 'commit', value: 'a'.repeat(39) },
      { field: 'commit', value: 'a'.repeat(41) },
      { field: 'commit', value: 'g'.repeat(40) },
      { field: 'commit', value: 12345 },
      { field: 'run', value: '12345678901' }, // missing -attempt
      { field: 'run', value: '123-1-2' },
      { field: 'run', value: 'abc-def' },
      { field: 'run', value: '' },
      { field: 'run', value: 123 },
      { field: 'createdAt', value: 1763627400000 },
      { field: 'createdAt', value: '' },
      { field: 'createdAt', value: 'garbage' }, // short, but not an ISO timestamp
      { field: 'createdAt', value: '2026-12-01' }, // date only
      { field: 'createdAt', value: '2026-12-01T08:30:00Z' }, // no milliseconds
      { field: 'createdAt', value: '2026-12-01T08:30:00.000+08:00' }, // offset instead of Z
      { field: 'createdAt', value: '2026-12-01 08:30:00.000Z' }, // space instead of T
      { field: 'createdAt', value: 'x'.repeat(65) },
    ];
    for (const { field, value } of cases) {
      const env = await hostWithManifest({ ...VALID, [field]: value });
      const response = await get(env.base, '/s/version');
      expect(response.status).toBe(200);
      const body = await response.json() as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(THREE_KEYS);
      expect(body[field]).toBeNull();
      for (const other of THREE_KEYS.filter(key => key !== field)) {
        expect(body[other]).toBe(VALID[other as keyof typeof VALID]);
      }
    }
    // A missing field is null too.
    const env = await hostWithManifest({ commit: VALID.commit, run: VALID.run });
    expect(await (await get(env.base, '/s/version')).json()).toEqual({ ...VALID, createdAt: null });
  });

  it('createdAt keeps exactly the new Date().toISOString() shape CI writes', async () => {
    const stamp = new Date().toISOString();
    const env = await hostWithManifest({ ...VALID, createdAt: stamp });
    const response = await get(env.base, '/s/version');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ...VALID, createdAt: stamp });
  });

  it('reads the manifest once at startup: later file changes are not served', async () => {
    const file = path.join(tempRoot('sel-manifest-'), 'ci-release.json');
    fs.writeFileSync(file, JSON.stringify(VALID));
    const env = await setupHost(file);
    expect(await (await get(env.base, '/s/version')).json()).toEqual(VALID);
    const updated = { commit: 'b'.repeat(40), run: '999-9', createdAt: '2099-01-01T00:00:00.000Z' };
    fs.writeFileSync(file, JSON.stringify(updated));
    expect(await (await get(env.base, '/s/version')).json()).toEqual(VALID);
  });

  it('resolves the default manifest relative to the built app, not the working directory', async () => {
    // A decoy release tree in a different working directory must never be picked up.
    const fakeCwd = tempRoot('sel-version-cwd-');
    fs.mkdirSync(path.join(fakeCwd, 'deploy'), { recursive: true });
    const decoy = { commit: 'f'.repeat(40), run: '999-9', createdAt: '2099-01-01T00:00:00.000Z' };
    fs.writeFileSync(path.join(fakeCwd, 'deploy', 'ci-release.json'), JSON.stringify(decoy));
    // Expected outcome comes from the module-relative location (repo root here, release root in production).
    const repoManifest = fileURLToPath(new URL('../../deploy/ci-release.json', import.meta.url));
    let expected: Record<string, unknown> = { ...NULLS };
    if (fs.existsSync(repoManifest)) {
      const raw = JSON.parse(fs.readFileSync(repoManifest, 'utf8')) as Record<string, unknown>;
      expected = {
        commit: typeof raw.commit === 'string' && /^[0-9a-f]{40}$/.test(raw.commit) ? raw.commit : null,
        run: typeof raw.run === 'string' && /^\d+-\d+$/.test(raw.run) ? raw.run : null,
        createdAt: typeof raw.createdAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(raw.createdAt) ? raw.createdAt : null,
      };
    }
    const previousCwd = process.cwd();
    process.chdir(fakeCwd);
    try {
      const env = await setupHost(); // no injected path: exercise the default resolution
      const response = await get(env.base, '/s/version');
      expect(response.status).toBe(200);
      const body = await response.json() as Record<string, unknown>;
      expect(body).not.toEqual(decoy);
      expect(body).toEqual(expected);
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('HEAD answers with the same headers and an empty body', async () => {
    const env = await hostWithManifest(VALID);
    const response = await fetch(`${env.base}/s/version`, { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.text()).toBe('');
  });

  it('POST and PUT are not handled by the version route (existing gateway behaviour applies)', async () => {
    const env = await hostWithManifest(VALID);
    // Anonymous form POST: the session gate redirects to the login page, not a version payload.
    const post = await fetch(`${env.base}/s/version`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: env.base },
      body: new URLSearchParams({ anything: 'x' }),
    });
    expect(post.status).toBe(303);
    expect(post.headers.get('location')).toBe('/s/');
    expect(post.headers.get('content-type') ?? '').not.toContain('application/json');
    // Anonymous PUT asking for JSON: the session gate's 401, not a version payload.
    const put = await fetch(`${env.base}/s/version`, { method: 'PUT', redirect: 'manual', headers: { accept: 'application/json' } });
    expect(put.status).toBe(401);
    const putBody = await put.json() as { error?: { code?: string } };
    expect(putBody.error?.code).toBe('unauthorized');
    expect(putBody).not.toHaveProperty('commit');
  });

  it('subpaths under /s/version fall through to the gateway login page, never the version JSON', async () => {
    const env = await hostWithManifest(VALID);
    for (const subpath of ['/s/version/extra', '/s/version/x/y']) {
      const response = await get(env.base, subpath);
      // Anonymous GET elsewhere under /s/ renders the HTML login page; the version route must not match.
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type') ?? '').toContain('text/html');
      const text = await response.text();
      expect(text).not.toContain(VALID.commit);
      expect(text).not.toContain(VALID.run);
      expect(text).not.toContain('"createdAt"');
    }
  });

  it('never starts or contacts a student worker, anonymous or logged in', async () => {
    const env = await hostWithManifest(VALID);
    const ensure = vi.spyOn(env.pool, 'ensure');
    const anonymous = await get(env.base, '/s/version');
    expect(anonymous.status).toBe(200);
    expect(await anonymous.json()).toEqual(VALID);
    expect(ensure).not.toHaveBeenCalled();
    expect(env.pool.size).toBe(0);
    // Log in over real HTTP (web login does not start a worker), then read the version with the session cookie.
    const { studentId } = env.registry.createStudent();
    const { code } = env.registry.issueInvitation(studentId);
    const login = await fetch(`${env.base}/s/login`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: env.base },
      body: new URLSearchParams({ code }),
    });
    expect(login.status).toBe(303);
    const sessionCookie = login.headers.getSetCookie().find(line => line.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]!;
    const loggedIn = await get(env.base, '/s/version', { cookie: sessionCookie });
    expect(loggedIn.status).toBe(200);
    expect(await loggedIn.json()).toEqual(VALID);
    expect(ensure).not.toHaveBeenCalled();
    expect(env.pool.size).toBe(0);
    expect(env.pool.isRunning(studentId)).toBe(false);
    expect(fs.existsSync(path.join(env.registry.studentDir(studentId), 'app.db'))).toBe(false);
  });
});

describe('release manifest path resolution (pure, exact paths)', () => {
  // These assertions do not depend on any manifest existing: they pin the resolution rule itself,
  // for both the built release layout and the tsx source layout, so a wrong relative depth fails.
  it('built layout: dist/studentHost/releaseManifest.js resolves to <release root>/deploy/ci-release.json', () => {
    expect(releaseManifestPathFor('file:///opt/release/dist/studentHost/releaseManifest.js'))
      .toBe('/opt/release/deploy/ci-release.json');
  });

  it('tsx layout: src/studentHost/releaseManifest.ts resolves to <repo root>/deploy/ci-release.json', () => {
    expect(releaseManifestPathFor(new URL('file:///opt/repo/src/studentHost/releaseManifest.ts')))
      .toBe('/opt/repo/deploy/ci-release.json');
  });

  it('defaultReleaseManifestPath() is <repo root>/deploy/ci-release.json, whether or not the file exists', () => {
    // This test file lives at <repo root>/tests/integration/, two levels below the root.
    const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
    expect(defaultReleaseManifestPath()).toBe(path.resolve(repoRoot, 'deploy/ci-release.json'));
  });
});
