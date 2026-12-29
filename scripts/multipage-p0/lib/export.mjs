import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { check, hash } from './common.mjs';
import { renderHtml } from '../ui/render.mjs';

export const json = (value) => JSON.stringify(value, null, 2) + '\n';
const names = ['report.json', 'summary.md', 'questions.csv', 'scenarios.csv', 'index.html'];
const csv = (rows) =>
  '\uFEFF' +
  rows
    .map((row) =>
      row
        .map((v) => {
          const t = String(v ?? '');
          return '"' + (/^\s*[=+@-]/u.test(t) ? "'" : '') + t.replaceAll('"', '""') + '"';
        })
        .join(','),
    )
    .join('\r\n') +
  '\r\n';

export function photoIndex(photos) {
  return Object.fromEntries(Object.entries(photos).map(([id, { data, ...meta }]) => [id, meta]));
}

// Country, school, filenames, recognized text and gold anchors have no place in
// these tables. The only export containing masked pixels is the offline viewer.
function tables(report) {
  const { results, checks, productPass, synthetic, photoReady } = report;
  const scenarios = [
    ['scenario', 'questions', 'groups', 'candidates', 'records', 'passed_questions', 'strict_pass', 'events'],
  ];
  const questions = [
    [
      'scenario',
      'question',
      'cards',
      'candidates',
      'records',
      'expected_wrong',
      'predicted_wrong',
      'visible_links',
      'strict_pass',
      'flags',
    ],
  ];
  const md = [
    '# P0 多页评测',
    '',
    (synthetic ? '本次使用公开合成样卷。' : '本次使用本机输入。') +
      '运行从已有识别片段开始，没有调用模型。此报告只供本机复核。',
    '',
    '[打开逐题图片对照](index.html) · [题目明细](questions.csv) · [场景明细](scenarios.csv)',
    '',
    `- 评分器自检${checks.pass ? '通过' : '失败'}，含 ${checks.positives.length} 组正确对照和 ${checks.negatives.length} 个故障用例。`,
    `- 产品严格验收${productPass ? '通过' : '未通过'}，${results.filter((s) => s.pass).length} / ${results.length} 个场景通过。每行是同一份材料的不同输入条件。`,
    photoReady ? '- 图片均已通过本机校验。' : '- 部分图片无法核验，请在报告中查看原因。原始评分保留。',
    '',
    '| 场景 | 原题 | 题组 | 候选 | 实际记录 | 通过题数 | 场景通过 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- |',
  ];
  for (const s of results) {
    const pass = s.questions.filter((q) => q.pass).length;
    const row = [s.scenario, s.targetCount, s.groups, s.candidates, s.recordCount, pass];
    md.push('| ' + [...row, s.pass ? '是' : '否'].join(' | ') + ' |');
    scenarios.push([...row, s.pass, s.events.map((e) => e.code).join(' ')]);
    for (const q of s.questions)
      questions.push([
        s.scenario,
        q.n,
        q.cards,
        q.candidates,
        q.records,
        q.expectedWrong,
        q.predictedWrong,
        q.area.flatMap((e) => e.displayed ?? []).length,
        q.pass,
        q.flags.join(' '),
      ]);
  }
  md.push(
    '',
    '输入指纹 `' + report.inputDigest + '`',
    '',
    '评测工具指纹 `' + report.toolDigest + '`',
    '',
    '应用源码指纹 `' + report.sourceDigest + '`',
    '',
  );
  return {
    'report.json': json(report),
    'summary.md': md.join('\n'),
    'scenarios.csv': csv(scenarios),
    'questions.csv': csv(questions),
  };
}

export function exportFiles(report, photos) {
  const files = { ...tables(report), 'index.html': renderHtml(report, photos) };
  const digests = Object.fromEntries(names.map((name) => [name, hash(files[name])]));
  return { ...files, 'digests.json': json({ schema: 1, digests }) };
}

// An integrity check against accidental loss or editing, not an authenticity signature.
// Never execute the HTML or use any paths supplied by its checksum file.
export function verifyExport(dir) {
  const read = (name) => {
    const file = path.join(dir, name);
    check(fs.lstatSync(file).isFile(), 'invalid_export_file_' + name);
    return fs.readFileSync(file);
  };
  const manifest = JSON.parse(read('digests.json'));
  check(manifest.schema === 1 && manifest.digests, 'invalid_digests');
  for (const name of names) check(hash(read(name)) === manifest.digests[name], 'digest_mismatch_' + name);
  const report = JSON.parse(read('report.json'));
  check(
    report.schema === 1 &&
      report.results.length > 0 &&
      report.productPass === report.results.every((r) => r.pass === true) &&
      report.checks.pass === true,
    'invalid_result',
  );
  for (const group of [report.checks.positives, report.checks.negatives]) {
    check(group.length > 0 && group.every((check) => check.pass === true), 'invalid_self_check');
  }
  for (const row of report.results) {
    check(
      row.questions.length > 0 &&
        row.questions.length === row.targetCount &&
        row.questions.every((q) => q.pass === (q.flags.length === 0)) &&
        row.pass === (row.questions.every((q) => q.pass) && row.events.length === 0),
      'inconsistent_question_verdict',
    );
  }
  check(report.photoReady === Object.values(report.photos).every((p) => !p.error), 'invalid_photo_status');
  for (const [name, body] of Object.entries(tables(report)))
    check(hash(body) === manifest.digests[name], 'stale_' + name);
  const html = read('index.html').toString('utf8');
  const match = html.match(/<script id="payload" type="application\/json">([^<]+)<\/script>/);
  check(match, 'missing_viewer_payload');
  const payload = JSON.parse(match[1]);
  check(
    isDeepStrictEqual(report, payload.report) && isDeepStrictEqual(report.photos, photoIndex(payload.photos)),
    'viewer_payload_mismatch',
  );
  for (const p of Object.values(payload.photos)) {
    if (p.error) {
      check(!Object.hasOwn(p, 'data'), 'unverified_image_in_viewer');
      continue;
    }
    check(hash(Buffer.from(p.data, 'base64')) === p.sha256, 'image_mismatch');
  }
  return report;
}
