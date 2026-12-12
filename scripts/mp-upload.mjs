#!/usr/bin/env node
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMiniprogram } from './mp-build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MP_DIR = path.join(ROOT, 'miniprogram');

function parseArgs(argv) {
  const out = {
    appid: process.env.WECHAT_APPID || '',
    privateKeyPath: process.env.WECHAT_PRIVATE_KEY || '',
    version: process.env.MP_VERSION || '1.0.0',
    desc: process.env.MP_DESC || `超级错题本小程序 (${new Date().toISOString().slice(0, 10)})`,
    origin: process.env.MP_API_ORIGIN || 'https://study.pccoding666.com',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--appid' && argv[i + 1]) out.appid = argv[++i];
    else if (arg === '--key' && argv[i + 1]) out.privateKeyPath = argv[++i];
    else if (arg === '--version' && argv[i + 1]) out.version = argv[++i];
    else if (arg === '--desc' && argv[i + 1]) out.desc = argv[++i];
    else if (arg === '--origin' && argv[i + 1]) out.origin = argv[++i];
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.appid || !/^wx[0-9a-f]{16}$/i.test(args.appid)) {
    throw new Error('缺少有效的微信小程序 AppID（请通过 --appid 或环境变量 WECHAT_APPID 提供）。');
  }
  if (!args.privateKeyPath) {
    throw new Error('缺少代码上传私钥路径（请通过 --key 或环境变量 WECHAT_PRIVATE_KEY 提供）。');
  }
  const resolvedKey = path.resolve(args.privateKeyPath);
  if (!fs.existsSync(resolvedKey)) {
    throw new Error(`找不到代码上传私钥文件：${resolvedKey}`);
  }

  const built = buildMiniprogram({ origin: args.origin, appid: args.appid });
  console.log(`[mp-upload] 构建完成 (${(built.sizeBytes / 1024).toFixed(1)} KB)，开始上传体验版 v${args.version}...`);

  const require = createRequire(path.join(MP_DIR, 'package.json'));
  const ci = require('miniprogram-ci');
  const project = new ci.Project({
    appid: args.appid,
    type: 'miniProgram',
    projectPath: built.distDir,
    privateKeyPath: resolvedKey,
    ignores: [],
  });

  const result = await ci.upload({
    project,
    version: args.version,
    desc: args.desc,
    setting: {
      es6: false,
      es7: false,
      minify: true,
      autoPrefixWXSS: true,
    },
    onProgressUpdate: () => {},
  });

  console.log('[mp-upload] 上传成功:', JSON.stringify(result));
}

main().catch(err => {
  console.error('[mp-upload] 失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
