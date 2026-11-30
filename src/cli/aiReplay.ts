import path from 'node:path';
import { parseArgs } from 'node:util';
import { iterateAiRaw, listAiRaw, openRawReader } from '../observability/aiRaw.js';
import { modelContent, replayRecord, requestPayload, summarizeReplay, type ReplayOutcome } from '../observability/aiReplay.js';

const USAGE = `用法：npm run ai:replay -- <学生数据目录> [选项]
  （生产机上：node dist/cli/aiReplay.js <学生数据目录> [选项]）

用今天的校验代码重跑 ai-raw.db 里存下的模型原始输出，不调用模型。
  --stage <阶段>       只看一个阶段，如 material_extract、material_verify、explain
  --op <操作>          只看材料操作：locate、locate-set、read、verify、answer、grade
  --since <时间>       只看这个时间之后的调用（ISO，如 2026-11-20 或 2026-11-20T08:00:00Z）
  --until <时间>       只看这个时间之前的调用
  --only <rejected|changed>  只列出现在不通过的，或结论和当时记录不一样的
  --show <调用 ID>     打印这一次的请求内容和模型原文（含学生材料，只在本机看）
  --json               输出 JSON
默认只打印编号、阶段、错误码和代码位置，不打印题目和作答内容。`;

function fail(message: string): never { process.stderr.write(`${message}\n\n${USAGE}\n`); process.exit(2); }

function main(): void {
  const parsed = (() => {
    try {
      return parseArgs({ allowPositionals: true, options: {
        stage: { type: 'string' }, op: { type: 'string' }, since: { type: 'string' }, until: { type: 'string' },
        only: { type: 'string' }, show: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      } });
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  })();
  if (parsed.values.help) { process.stdout.write(`${USAGE}\n`); return; }
  if (parsed.positionals.length !== 1) fail('需要且只需要一个学生数据目录。');
  const only = parsed.values.only;
  if (only !== undefined && only !== 'rejected' && only !== 'changed') fail('--only 只能是 rejected 或 changed。');
  const dataDir = path.resolve(parsed.positionals[0]!);
  const db = openRawReader(dataDir);
  if (!db) fail(`${dataDir} 里没有 ai-raw.db（原始输出存储没开，或这个目录还没有模型调用）。`);
  try {
    if (parsed.values.show) {
      const [record] = listAiRaw(db, { id: parsed.values.show });
      if (!record) fail(`没有编号为 ${parsed.values.show} 的调用。`);
      const outcome = replayRecord(record);
      const content = modelContent(record.responseRaw);
      process.stdout.write(`${JSON.stringify({
        outcome, httpStatus: record.httpStatus, errorCode: record.errorCode,
        requestTruncated: record.requestTruncated, responseTruncated: record.responseTruncated,
        payload: requestPayload(record.request), modelContent: content.ok ? content.value : record.responseRaw,
      }, null, 2)}\n`);
      return;
    }
    const records = iterateAiRaw(db, { operation: parsed.values.stage, since: parsed.values.since, until: parsed.values.until });
    const outcomes: ReplayOutcome[] = [];
    for (const record of records) {
      const item = replayRecord(record);
      if (!parsed.values.op || item.op === parsed.values.op) outcomes.push(item);
    }
    const changed = (item: ReplayOutcome) => (item.stored === 'rejected' && item.now === 'ok') || (item.stored === 'ok' && item.now === 'rejected');
    const listed = outcomes.filter(item => only === 'rejected' ? item.now === 'rejected' : only === 'changed' ? changed(item) : item.now === 'rejected' || changed(item));
    const groups = summarizeReplay(outcomes);
    if (parsed.values.json) { process.stdout.write(`${JSON.stringify({ dataDir, groups, outcomes: listed }, null, 2)}\n`); return; }
    if (!outcomes.length) { process.stdout.write('没有符合条件的调用。\n'); return; }
    process.stdout.write('阶段 / 操作\t共\t通过\t不通过\t无输出\t无回放器\t当时拒、现在过\t当时过、现在拒\n');
    for (const g of groups) process.stdout.write(`${g.stage}${g.op ? ` / ${g.op}` : ''}\t${g.total}\t${g.ok}\t${g.rejected}\t${g.noOutput}\t${g.noValidator}\t${g.nowAccepted}\t${g.nowRejected}\n`);
    if (listed.length) {
      process.stdout.write(`\n${only === 'changed' ? '结论变化' : '现在不通过或结论变化'}的调用（最多 50 条，用 --show <编号> 看原文）：\n`);
      for (const item of listed.slice(0, 50)) {
        process.stdout.write(`${item.id}\t${item.startedAt}\t${item.stage}${item.op ? `/${item.op}` : ''}\t当时 ${item.stored ?? '未记录'}${item.storedCode ? `(${item.storedCode})` : ''} → 现在 ${item.now}${item.code ? `(${item.code})` : ''}\t${item.site ?? ''}\n`);
      }
      if (listed.length > 50) process.stdout.write(`……另有 ${listed.length - 50} 条，用 --json 看全部。\n`);
    }
  } finally { db.close(); }
}

main();
