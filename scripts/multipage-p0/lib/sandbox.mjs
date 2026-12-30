/**
 * P0 adapter for the real application. Uses provider output only; never loads gold or a student's DB.
 * Scope starts after validated extraction. No background jobs, no student login, no external provider.
 * Local Express over a private Unix socket exercises the unfiltered /s/api list, detail and filing handlers.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { check, BenchmarkError } from './common.mjs';
import { observe } from './project.mjs';

const time = '2025-01-01T00:00:00Z';
// Load only inside this CLI process and after changing into an empty temporary directory.
export async function isolated(repo, run) {
  const mask = process.umask(0o077);
  const scoped = /^(SEL_|DASHSCOPE_|OPENAI_|BAILIAN_)/;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => scoped.test(k)));
  const previousFetch = globalThis.fetch,
    connect = net.Socket.prototype.connect;
  const before = process.cwd(),
    tmp = fs.mkdtempSync('/tmp/sel-p0-'),
    socket = path.join(tmp, 'app.sock');
  let dbMod;
  // A cancelled CLI must not leave the temporary SQLite database on disk.
  function cleanUp() {
    try {
      dbMod?.resetDbForTest();
    } finally {
      process.chdir(before);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  const onInterrupt = () => {
    try {
      cleanUp();
    } finally {
      process.exit(130);
    }
  };
  const onTerminate = () => {
    try {
      cleanUp();
    } finally {
      process.exit(143);
    }
  };
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onTerminate);
  try {
    process.chdir(tmp);
    for (const key of Object.keys(process.env)) if (scoped.test(key)) delete process.env[key];
    Object.assign(process.env, { SEL_AI_MODE: 'mock', SEL_DATA_DIR: tmp, SEL_STUDENT_DATA_DIR: tmp });
    globalThis.fetch = async () => {
      check(false, 'P0 disallows network');
    };
    net.Socket.prototype.connect = function (...args) {
      const options = Array.isArray(args[0]) ? args[0][0] : args[0];
      check((options?.path ?? options) === socket, 'P0 disallows TCP and other services');
      return connect.apply(this, args);
    };
    const load = (name) => import(pathToFileURL(path.join(repo, 'src', name + '.ts')).href);
    const { config, dbPath } = await load('config');
    check(
      config.aiMode === 'mock' && config.dataDir === tmp && dbPath() === path.join(tmp, 'app.db'),
      'non_isolated_database',
    );
    dbMod = await load('db/connection');
    const modules = await Promise.all(
      [
        'materials/store',
        'materials/matching',
        'materials/answerSheet',
        'materials/displayDerivatives',
        'materials/learning',
        'materials/provider',
        'materials/subjects',
        'materials/intakeProgress',
        'web/api',
        'services/studentService',
        'materials/queries',
      ].map(load),
    );
    const api = Object.assign({}, ...modules);
    const express = createRequire(path.join(repo, 'package.json'))('express');
    const start = async (x) => {
      check(!fs.existsSync(dbPath()), 'unexpected_previous_database');
      const db = dbMod.getDb();
      const actual = db
        .prepare('PRAGMA database_list')
        .all()
        .find((row) => row.name === 'main');
      check(actual && fs.realpathSync(actual.file) === fs.realpathSync(dbPath()), 'database_path_mismatch');
      const owner = api.ensureStudentProfile().id,
        store = new api.MaterialStore(db, owner);
      const server = express();
      const ctx = { materials: store, now: () => new Date(time), timeZone: 'Asia/Singapore', mobileDataDir: tmp };
      server.use(
        '/s/api',
        api.createStudentApi(ctx, { studentHostWorker: true, accountRoleOf: () => null, inviteExpiresOf: () => null }),
      );
      const svc = server.listen(socket);
      try {
        await once(svc, 'listening');
        const call = clientFor(socket);
        return await observe(x, api, store, call);
      } finally {
        svc.closeAllConnections();
        await new Promise((r) => svc.close(r));
        dbMod.resetDbForTest();
        for (const suffix of ['', '-shm', '-wal']) fs.rmSync(dbPath() + suffix, { force: true });
      }
    };
    return await run(start);
  } finally {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
    try {
      cleanUp();
    } finally {
      net.Socket.prototype.connect = connect;
      globalThis.fetch = previousFetch;
      for (const key of Object.keys(process.env)) if (scoped.test(key)) delete process.env[key];
      Object.assign(process.env, env);
      process.umask(mask);
    }
  }
}

function clientFor(socket) {
  return (url, data) =>
    new Promise((resolve, reject) => {
      const body = data ? JSON.stringify(data) : '';
      const req = http.request(
        {
          socketPath: socket,
          path: '/s/api' + url,
          agent: false,
          method: data ? 'POST' : 'GET',
          headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {},
        },
        (r) => {
          let str = '';
          r.setEncoding('utf8');
          r.on('aborted', () => reject(new BenchmarkError('api_aborted')));
          r.on('data', (chunk) => {
            str += chunk;
          });
          r.on('error', reject);
          r.on('end', () => {
            try {
              const decoded = JSON.parse(str);
              check(r.statusCode === 200, 'api_' + url.split('/')[1] + '_' + r.statusCode);
              resolve(decoded);
            } catch (e) {
              reject(e);
            }
          });
        },
      );
      req.on('error', reject);
      req.setTimeout(10_000, () => req.destroy(new BenchmarkError('api_timeout')));
      req.end(body);
    });
}
