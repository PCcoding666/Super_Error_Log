#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MP_DIR = path.join(ROOT, 'miniprogram');
const SRC_DIR = path.join(MP_DIR, 'src');
const DIST_DIR = path.join(MP_DIR, 'dist');
const MAX_PACKAGE_BYTES = 2 * 1024 * 1024;

function parseArgs(argv) {
  const out = {
    origin: process.env.MP_API_ORIGIN || 'https://study.pccoding666.com',
    appid: process.env.WECHAT_APPID || '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--origin' && argv[i + 1]) {
      out.origin = argv[++i];
    } else if (arg === '--appid' && argv[i + 1]) {
      out.appid = argv[++i];
    }
  }
  out.origin = out.origin.replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+$/i.test(out.origin)) {
    throw new Error(`Invalid --origin: ${out.origin} (expected http(s)://host[:port])`);
  }
  return out;
}

function copyAssets(fromDir, toDir) {
  fs.mkdirSync(toDir, { recursive: true });
  for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
    const src = path.join(fromDir, entry.name);
    const dst = path.join(toDir, entry.name);
    if (entry.isDirectory()) {
      copyAssets(src, dst);
    } else if (entry.isFile() && /\.(wxml|wxss|json)$/i.test(entry.name)) {
      fs.copyFileSync(src, dst);
    }
  }
}

function totalBytes(dir) {
  let sum = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sum += totalBytes(full);
    else if (entry.isFile()) sum += fs.statSync(full).size;
  }
  return sum;
}

export function buildMiniprogram(options = {}) {
  const args = {
    origin: (options.origin || process.env.MP_API_ORIGIN || 'https://study.pccoding666.com').replace(/\/+$/, ''),
    appid: options.appid || process.env.WECHAT_APPID || '',
  };
  if (!/^https?:\/\/[^/\s]+$/i.test(args.origin)) {
    throw new Error(`Invalid origin: ${args.origin}`);
  }

  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  const tscBin = path.join(MP_DIR, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
  if (!fs.existsSync(tscBin)) {
    throw new Error(`Missing TypeScript compiler at ${tscBin}. Run: npm --prefix miniprogram install`);
  }
  execFileSync(tscBin, ['-p', path.join(MP_DIR, 'tsconfig.json')], { stdio: 'inherit', cwd: MP_DIR });
  copyAssets(SRC_DIR, DIST_DIR);

  // Rewrite API_ORIGIN inside compiled dist/lib/config.js
  const configJsPath = path.join(DIST_DIR, 'lib', 'config.js');
  if (!fs.existsSync(configJsPath)) {
    throw new Error(`Missing compiled config file: ${configJsPath}`);
  }
  const origConfig = fs.readFileSync(configJsPath, 'utf8');
  const replaced = origConfig.replace(
    /exports\.API_ORIGIN\s*=\s*(['"`]).*?\1/,
    `exports.API_ORIGIN = ${JSON.stringify(args.origin)}`,
  );
  if (replaced === origConfig && !origConfig.includes(JSON.stringify(args.origin))) {
    throw new Error('Failed to inject API_ORIGIN into dist/lib/config.js');
  }
  fs.writeFileSync(configJsPath, replaced, 'utf8');

  // Optionally emit a dist/project.config.json copy for standalone DevTools opening
  const rootProjConfig = JSON.parse(fs.readFileSync(path.join(MP_DIR, 'project.config.json'), 'utf8'));
  const resolvedAppId = args.appid || rootProjConfig.appid;
  fs.writeFileSync(
    path.join(DIST_DIR, 'project.config.json'),
    JSON.stringify({ ...rootProjConfig, miniprogramRoot: './', appid: resolvedAppId }, null, 2) + '\n',
    'utf8',
  );

  // Verify app.json pages completeness
  const appJson = JSON.parse(fs.readFileSync(path.join(DIST_DIR, 'app.json'), 'utf8'));
  const pages = Array.isArray(appJson.pages) ? appJson.pages : [];
  if (pages.length === 0) throw new Error('app.json declares no pages');
  for (const page of pages) {
    for (const ext of ['.js', '.wxml', '.wxss', '.json']) {
      const target = path.join(DIST_DIR, `${page}${ext}`);
      if (!fs.existsSync(target)) {
        throw new Error(`Missing page asset: ${path.relative(ROOT, target)}`);
      }
    }
  }

  const size = totalBytes(DIST_DIR);
  if (size >= MAX_PACKAGE_BYTES) {
    throw new Error(`Miniprogram bundle too large: ${(size / 1024).toFixed(1)} KB (limit 2048 KB)`);
  }

  return { distDir: DIST_DIR, sizeBytes: size, origin: args.origin, appid: resolvedAppId, pages };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const result = buildMiniprogram(args);
  console.log(
    `[mp-build] OK: ${result.pages.length} pages, ${(result.sizeBytes / 1024).toFixed(1)} KB, origin=${result.origin}, out=${path.relative(ROOT, result.distDir)}`,
  );
}
