import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { BenchmarkError, check, hash, uniq } from './lib/common.mjs';
import { compareScenarios } from './lib/compare.mjs';
import { runChecks } from './checks/canary.mjs';
import { demo } from './demo.mjs';
import { goldFor } from './lib/gold.mjs';
import { observations } from './lib/input.mjs';
import { loadPhotos } from './lib/photos.mjs';
import { isolated } from './lib/sandbox.mjs';
import { variants } from './lib/variants.mjs';
import { score } from './lib/score.mjs';
import { scoreStructure } from './lib/structure.mjs';
import { scoreResponses } from './lib/responses.mjs';
import { exportFiles, json, photoIndex, verifyExport } from './lib/export.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const repo = path.resolve(root, '../..');
const help = `多页评测 P0 · 仅在本机离线运行

  npm run bench:multipage
  npm run bench:multipage -- --out <新目录> [--scenarios tagged_all,duplicate_sheet] [--strict]
  npm run bench:multipage -- --scenarios tagged_all --strict-structure
  npm run bench:multipage -- --scenarios tagged_all --strict-responses
  npm run bench:multipage -- --init <新目录>
  npm run bench:multipage -- --input <manifest.json> [--out <新目录>]
  npm run bench:multipage -- --self-check
  npm run bench:multipage -- --verify-export <报告目录>

默认使用合成样卷。--input 只读指定清单和已审核的同目录图片，绝不调用模型。
默认按工具是否成功退出。--strict 检查原有产品指标，--strict-structure 检查原卷结构，--strict-responses 检查作答关联。
指定的检查未通过或图片不齐时返回 1。工具错误返回 2。`;

function argumentsForRun() {
  const value = { type: 'string' },
    flag = { type: 'boolean' };
  const { values: args, tokens } = parseArgs({
    tokens: true,
    options: {
      help: flag,
      init: value,
      'self-check': flag,
      'verify-export': value,
      input: value,
      scenarios: value,
      out: value,
      strict: flag,
      'strict-structure': flag,
      'strict-responses': flag,
    },
  });
  const keys = Object.keys(args);
  check(
    keys.length === tokens.length && !Object.values(args).some((v) => typeof v === 'string' && !v.trim()),
    'invalid_or_repeated_option',
  );
  if (['help', 'init', 'self-check', 'verify-export'].some((k) => args[k]))
    check(keys.length === 1, 'incompatible_options');
  return args;
}

function digestTree(base, pattern) {
  const files = fs
    .readdirSync(base, { recursive: true })
    .filter((file) => pattern.test(file))
    .sort();
  return hash(files.map((file) => [file, hash(fs.readFileSync(path.join(base, file)))]));
}

function readInput(file) {
  const stat = fs.lstatSync(file);
  check(stat.isFile() && stat.size <= 24 * 1024 * 1024, 'invalid_manifest_file');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { doc, folder: path.dirname(file) };
}

function writeFresh(dir, files, verify = false) {
  // Reserve the leaf exclusively. Never replace an existing or concurrently created run.
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    for (const [name, body] of Object.entries(files))
      fs.writeFileSync(path.join(dir, name), body, { flag: 'wx', mode: 0o600 });
    if (verify) verifyExport(dir);
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

let stage = '参数';
async function main() {
  const args = argumentsForRun();
  if (args.help) {
    console.log(help);
    return;
  }
  if (args['verify-export']) {
    stage = '导出校验';
    const report = verifyExport(args['verify-export']);
    console.log('文件校验通过，共', report.results.length, '个场景。');
    return;
  }
  const output =
    args.init ?? args.out ?? path.join(repo, 'artifacts/multipage-p0', new Date().toISOString().replaceAll(':', '-'));
  check(!fs.existsSync(output), 'output_already_exists');
  if (args.init) {
    stage = '生成样卷';
    const { doc, images } = await demo();
    writeFresh(output, { 'manifest.json': json(doc), ...Object.fromEntries(images) });
    console.log('已生成合成样卷', path.resolve(output, 'manifest.json'));
    return;
  }
  stage = '评分器自检';
  const checks = runChecks();
  if (!checks.pass) {
    for (const c of [...checks.positives, ...checks.negatives])
      if (!c.pass) console.error(c.name ?? c.id, c.expected ?? '');
    throw new BenchmarkError('self_check_failed');
  }
  console.log('评分器自检通过，共', checks.positives.length, '组正确对照，', checks.negatives.length, '个故障用例。');
  if (args['self-check']) return;

  stage = '输入检查';
  const input = args.input ? readInput(path.resolve(args.input)) : await demo();
  const { doc } = input;
  const scenes = variants(observations(doc));
  const names = args.scenarios?.split(',').map((s) => s.trim()) ?? [...scenes.keys()];
  check(
    uniq(names).length === names.length && names.every((name) => scenes.has(name)),
    '场景重复或不适用，可用场景为 ' + [...scenes.keys()].join(', '),
  );
  const gold = goldFor(doc, names);
  stage = '本机图片校验';
  const photos = await loadPhotos(doc, input);
  const photoReady = Object.values(photos).every((p) => !p.error);
  for (const [id, p] of Object.entries(photos)) if (p.error) console.warn('图片无法核验', id, p.error);

  stage = '隔离应用';
  console.log(args.input ? '本机清单' : '合成样卷', '· 离线回放 · 0 次模型调用');
  const results = await isolated(repo, async (project) => {
    const results = [];
    for (const name of names) {
      stage = '回放 ' + name;
      console.log('回放', results.length + 1 + '/' + names.length, name);
      const projection = await project(scenes.get(name)());
      stage = '评分 ' + name;
      results.push({
        ...score(gold, projection),
        structure: scoreStructure(gold, projection),
        responses: scoreResponses(gold, projection, photos),
      });
    }
    return results;
  });
  compareScenarios(results);
  const productPass = results.every((s) => s.pass);
  const report = {
    schema: 1,
    synthetic: !args.input,
    inputDigest: hash(doc),
    sourceDigest: digestTree(path.join(repo, 'src'), /\.ts$/),
    toolDigest: digestTree(root, /^(?:[^/]+\.(?:mjs|js)|(?:lib|checks|ui)\/[^/]+\.(?:js|mjs|css))$/),
    photos: photoIndex(photos),
    photoReady,
    checks,
    results,
    productPass,
  };

  stage = '导出';
  writeFresh(output, exportFiles(report, photos), true);
  const s = results[0];
  console.log(s.scenario, s.targetCount, '道原题，', s.candidates, '个候选，', s.recordCount, '条实际记录。');
  console.log(s.scenario, 'P1 唯一题号命中', s.structure.matched + '/' + s.structure.expected,
    '，原卷结构核实', s.structure.verified + '/' + s.structure.expected);
  console.log('P0 产品严格通过', results.filter((s) => s.pass).length + '/' + results.length, '个场景。');
  console.log('P1 原卷结构通过', results.filter((s) => s.structure.pass).length + '/' + results.length, '个场景。');
  console.log(s.scenario, 'P2 作答区域召回', s.responses.counts.recall.join('/'),
    '，关联精度', s.responses.counts.precision.join('/'), '，整题覆盖', s.responses.counts.allWork.join('/'));
  console.log('P2 作答关联通过', results.filter(s => s.responses.pass).length + '/' + results.length, '个场景。');
  console.log('仅供本机复核', path.resolve(output, 'index.html'));
  if (args.strict && (!productPass || !photoReady)) process.exitCode = 1;
  if (args['strict-structure'] && (!results.every(s => s.structure.pass) || !photoReady)) process.exitCode = 1;
  if (args['strict-responses'] && (!results.every(s => s.responses.pass) || !photoReady)) process.exitCode = 1;
}

process.umask(0o077);
try {
  await main();
} catch (error) {
  // Invalid input and provider/parser exceptions can contain full private text.
  // Surface safe validation locations and error codes, never the original payload.
  const message =
    error instanceof BenchmarkError
      ? error.message
      : error instanceof SyntaxError
        ? 'invalid_json'
        : /^[A-Z0-9_]+$/.test(error?.code)
          ? error.code
          : 'invalid_input_or_runtime_failure';
  console.error('P0 失败 ·', stage, '·', message);
  process.exitCode = 2;
}
