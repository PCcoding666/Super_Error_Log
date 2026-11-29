import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { CaseResult, RegressionCase, RegressionSummary } from '../evaluation/materialRegression.js';
// Project modules are imported after --env-file is loaded: config.ts reads the environment once, at import time,
// and several modules (chat client → admission → config) pull it in.

const USAGE = `用法：npm run ai:regression -- [选项]

用真实模型把一组固定的页跑一遍生产的材料抽取（定位 → 精读 → 校验），输出可对比的指标。
不启动服务、不碰学生数据；会产生按量费用（每页约几十次调用）。
  --manifest <文件>     页集清单，默认 tests/ai-regression/manifest.json
  --cases <id,id>       只跑这几页
  --out <目录>          结果目录，默认 data/ai-regression/<时间>（data/ 不入库）
  --local-dir <目录>    真实照片（清单里写 local:文件名）所在目录，默认 data/ai-regression/local
  --env-file <文件>     先读这个 .env（密钥和模型配置），默认读当前目录的 .env
  --concurrency <n>     同时跑几页，默认 2
  --max-calls <n>       本次最多发多少次模型请求，到了就停，默认 800
  --compare <summary.json>  和上一次结果并排对比
  --dry-run             只检查清单和文件，不调用模型
  --rescore <summary.json>  按当前指标和清单期望重算一次已有结果（用结果里存的区域），不调用模型
结果：<out>/summary.json、<out>/summary.md；<out>/store 里有这次的 ai-usage.db 和 ai-raw.db，
可以用 npm run ai:replay -- <out>/store 回放。`;

function fail(message: string): never { process.stderr.write(`${message}\n\n${USAGE}\n`); process.exit(2); }
function positiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fail(`${name} 必须是正整数`);
}

async function main(): Promise<void> {
  const parsed = (() => {
    try {
      return parseArgs({ allowPositionals: false, options: {
        manifest: { type: 'string' }, cases: { type: 'string' }, out: { type: 'string' }, 'local-dir': { type: 'string' }, 'env-file': { type: 'string' },
        concurrency: { type: 'string' }, 'max-calls': { type: 'string' }, compare: { type: 'string' }, 'dry-run': { type: 'boolean' }, rescore: { type: 'string' }, help: { type: 'boolean', short: 'h' },
      } });
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  })();
  const v = parsed.values;
  if (v.help) { process.stdout.write(`${USAGE}\n`); return; }
  if (v['env-file']) process.loadEnvFile(path.resolve(v['env-file']));
  const { measureFragments, regionsAsFragments, regressionMarkdown, resolveCaseFile, runRegressionCase, storedExpectation, summarizeRegression, validateRegressionManifest } = await import('../evaluation/materialRegression.js');
  const repoRoot = process.cwd();
  const manifestPath = path.resolve(v.manifest ?? 'tests/ai-regression/manifest.json');
  const manifest = validateRegressionManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown);
  const wanted = v.cases ? new Set(v.cases.split(',').map(item => item.trim()).filter(Boolean)) : null;
  const cases: RegressionCase[] = wanted ? manifest.cases.filter(item => wanted.has(item.id)) : manifest.cases;
  if (wanted && cases.length !== wanted.size) fail(`清单里没有：${[...wanted].filter(id => !cases.some(item => item.id === id)).join('、')}`);
  const roots = { repoRoot, localDir: path.resolve(v['local-dir'] ?? 'data/ai-regression/local') };

  if (v.rescore) {
    const file = path.resolve(v.rescore);
    const old = JSON.parse(fs.readFileSync(file, 'utf8')) as RegressionSummary;
    const expectations = new Map(manifest.cases.map(item => [item.id, item.expect]));
    // A case the manifest no longer lists keeps the expectations it was scored against.
    const expectationFor = (item: RegressionSummary['cases'][number]) => expectations.has(item.id) ? expectations.get(item.id) : storedExpectation(item.expect);
    const rescored = old.cases.map(item => item.regions?.length ? { ...item, ...measureFragments(regionsAsFragments(item.regions), expectationFor(item)) } : item);
    const summary: RegressionSummary = { ...old, cases: rescored };
    fs.writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`);
    const markdown = regressionMarkdown(summary);
    fs.writeFileSync(path.join(path.dirname(file), 'summary.md'), markdown);
    process.stdout.write(`${markdown}\n已重算 ${rescored.filter(item => item.regions?.length).length} 页（没有存区域的旧结果保持不变）：${file}\n`);
    return;
  }

  if (v['dry-run']) {
    for (const item of cases) {
      const files = item.files.map(file => resolveCaseFile(file, roots));
      const missing = files.filter(file => !fs.existsSync(file));
      process.stdout.write(`${item.id}\t${item.mode}\t${item.source}\t${files.length} 页\t${missing.length ? `缺 ${missing.map(file => path.basename(file)).join('、')}` : '文件齐'}\t${item.expect ? '有期望' : '无期望'}\n`);
    }
    return;
  }

  const { config } = await import('../config.js');
  if (config.aiMode !== 'bailian' && config.aiMode !== 'openai') fail('回归需要真实模型：请设置 SEL_AI_MODE=bailian 或 openai 和密钥。不会用 Mock 冒充。');
  const { assertMaterialProviderConfigured } = await import('../materials/provider.js');
  const chat = { baseUrl: config.aiBaseUrl, apiKey: config.aiApiKey, models: config.aiModels, timeoutMs: config.aiTimeoutMs, bailianOnly: config.aiMode === 'bailian' };
  assertMaterialProviderConfigured({ mode: config.aiMode, chat });

  const startedAt = new Date().toISOString();
  const out = path.resolve(v.out ?? path.join('data/ai-regression', startedAt.replace(/[:.]/g, '-')));
  const storeDir = path.join(out, 'store');
  fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  // Call records and raw outputs of this run go here, never into a student's directory.
  process.env.SEL_STUDENT_DATA_DIR = storeDir;
  const previous = v.compare ? JSON.parse(fs.readFileSync(path.resolve(v.compare), 'utf8')) as RegressionSummary : undefined;

  const controller = new AbortController();
  process.once('SIGINT', () => { process.stderr.write('\n收到中断，正在停止……\n'); controller.abort(); });
  const budget = { max: positiveInt(v['max-calls'], 800, '--max-calls'), used: 0 };
  const concurrency = positiveInt(v.concurrency, 2, '--concurrency');
  const results: CaseResult[] = new Array(cases.length);
  let next = 0;
  const worker = async () => {
    while (next < cases.length && !controller.signal.aborted) {
      const index = next++;
      const item = cases[index]!;
      process.stderr.write(`开始 ${item.id}（${item.files.length} 页）\n`);
      results[index] = await runRegressionCase(item, { chat, mode: config.aiMode as 'openai' | 'bailian', roots, storeDir, budget, signal: controller.signal });
      const done = results[index]!;
      process.stderr.write(`完成 ${item.id}：${done.status}${done.error ? ` ${done.error.code}` : ''}，${done.calls.total} 次调用，${Math.round(done.wallMs / 1000)} s\n`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, cases.length) }, worker));
  const summary = summarizeRegression(results.filter(Boolean), {
    startedAt, finishedAt: new Date().toISOString(), manifest: path.relative(repoRoot, manifestPath),
    models: { material_extract: config.aiModels.material_extract ?? '', material_verify: config.aiModels.material_verify ?? '' },
  });
  fs.writeFileSync(path.join(out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  const markdown = regressionMarkdown(summary, previous);
  fs.writeFileSync(path.join(out, 'summary.md'), markdown);
  process.stdout.write(`${markdown}\n结果：${path.join(out, 'summary.md')}\n`);
}

main().catch(error => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exit(1); });
