import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { check, hash } from './common.mjs';
import { formal, partOf } from './gold.mjs';
import { responseCounts, responsesPass } from './responses.mjs';
import { renderHtml, structureLabels } from '../ui/render.mjs';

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

// Schema 1 exports made before P1 must still reproduce their original tables byte for byte.
function withStructure(results) {
  const enabled = results.some((r) => Object.hasOwn(r, 'structure'));
  check(!enabled || results.every((r) => r.structure), 'missing_structure_result');
  return enabled;
}
const responseMetrics = Object.keys(responseCounts({ questions: [], claims: [] }));
const groups = ['stems', 'diagrams', 'parts'];
const paperColumns = [
  'p1_matched', 'p1_verified',
  'p1_parts_detected', 'p1_parts_matched',
  ...groups.flatMap((k) => ['p1_' + k + '_verified', 'p1_' + k + '_expected']),
  'p1_parts_unassessed',
];
const paperValues = (s) => [
  s.matched, s.verified, s.parts.detected, s.parts.matched,
  ...groups.flatMap((k) => [s[k].verified, s[k].expected]), s.parts.unassessed,
];
const extras = (s) => s.extra.map((n) => n ?? '?').join(' ');
const reasons = (flags) => flags.map((code) => structureLabels[code] ?? code).join('、');

function paperSummary(md, results) {
  const ratio = (g, key = 'verified') => g.expected ? g[key] + '/' + g.expected : '—';
  const failures = [];
  md.push(
    '', '## P1 原卷结构', '',
    `通过 ${results.filter((r) => r.structure.pass).length} / ${results.length} 个场景。题号命中只计出现一次的原题号。结构核实还要求题干、配图、小问和续页区域均能核对。文字仅检查已标注的片段。`,
    '',
    '| 场景 | 识别题数 | 题号命中 | 结构核实 | 题干 | 配图 | 跨页题 | 场景通过 | 整卷异常 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |',
  );
  for (const { scenario, structure: s } of results) {
    const alerts = s.issues.map((code) => {
      if (code === 'extra_question') return '额外题号 ' + extras(s);
      if (code === 'pending_region') return s.pending + ' 个片段待核';
      return structureLabels[code] ?? code;
    });
    const row = [scenario, s.detected, ratio(s, 'matched'), ratio(s), ratio(s.stems), ratio(s.diagrams),
      ratio(s.continued), s.pass ? '是' : '否', alerts.join(' · ') || '—'];
    md.push('| ' + row.join(' | ') + ' |');
    for (const q of s.questions.filter((q) => !q.verified)) {
      const fields = [scenario, q.n, q.matched ? '是' : '否', reasons(q.flags),
        q.failedParts.join('、') || '—', q.unassessedParts.join('、') || '—'];
      failures.push('| ' + fields.join(' | ') + ' |');
    }
  }
  md.push(
    '', '### 末级小问', '',
    '编号命中要求小问编号和层级一致，并引用原卷片段。取证核实还要核对原卷区域及片段归属。缺少原卷标注框的小问保留在分母，单列为无法核验。P0 结论和图片状态独立统计。',
    '',
    '| 场景 | 识别小问数 | 小问编号命中 | 原卷取证核实 | 无法核验小问数 |',
    '| --- | ---: | ---: | ---: | ---: |',
  );
  for (const { scenario, structure: { parts } } of results) {
    md.push('| ' + [scenario, parts.detected, ratio(parts, 'matched'), ratio(parts), parts.unassessed].join(' | ') + ' |');
  }
  if (failures.length) md.push(
    '', '### 未核实的原题', '',
    '| 场景 | 原题号 | 题号命中 | 原因 | 未通过小问 | 缺少原卷框的小问 |',
    '| --- | ---: | --- | --- | --- | --- |', ...failures,
  );
}

// Country, school, filenames, recognized text and gold anchors have no place in
// these tables. The only export containing masked pixels is the offline viewer.
function tables(report) {
  const { results, checks, productPass, synthetic, photoReady } = report;
  const p1 = withStructure(results);
  const p2 = results.some(r => Object.hasOwn(r, 'responses'));
  check(!p2 || results.every(r => r.responses), 'missing_response_result');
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
  if (p1) {
    scenarios[0].push('p1_detected', 'p1_expected', ...paperColumns, 'p1_continued_verified',
      'p1_continued_expected', 'p1_pending', 'p1_extra', 'p1_issues', 'p1_pass');
    questions[0].push(...paperColumns, 'p1_continued', 'p1_failed_parts', 'p1_unassessed_parts',
      'p1_failed_regions', 'p1_flags');
  }
  if (p2) {
    const columns = responseMetrics.map(key => 'p2_' + key.replace(/[A-Z]/g, s => '_' + s.toLowerCase()));
    scenarios[0].push(...columns.flatMap(k => [k, k + '_total']), 'p2_pending_fragments', 'p2_issues', 'p2_pass');
    questions[0].push('p2_matched', 'p2_expected', 'p2_complete', 'p2_missing_parts', 'p2_failed_regions', 'p2_flags');
  }
  const md = [
    p1 ? p2 ? '# 多页评测 · P0、P1 与 P2' : '# 多页评测 · P0 与 P1' : '# P0 多页评测',
    '',
    (synthetic ? '本次使用公开合成样卷。' : '本次使用本机输入。') +
      '运行从已有识别片段开始，没有调用模型。此报告只供本机复核。',
    '',
    '[打开逐题图片对照](index.html) · [题目明细](questions.csv) · [场景明细](scenarios.csv)',
    '',
    ...(p1 ? ['## P0 配对、展示与入库', ''] : []),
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
    const paper = s.structure;
    if (paper) scenarios.at(-1).push(paper.detected, paper.expected, ...paperValues(paper),
      paper.continued.verified, paper.continued.expected, paper.pending, extras(paper), paper.issues.join(' '), paper.pass);
    const response = s.responses;
    if (response) scenarios.at(-1).push(...responseMetrics.flatMap(k => response.counts[k]),
      response.pending.length, response.issues.join(' '), response.pass);
    const byNumber = new Map(paper?.questions.map((q) => [q.n, q]));
    for (const q of s.questions) {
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
      const item = byNumber.get(q.n);
      if (item) questions.at(-1).push(...paperValues(item), item.continued, item.failedParts.join(' '),
        item.unassessedParts.join(' '), item.failedRegions.join(' '), item.flags.join(' '));
      const answer = response?.questions.find(t => t.n === q.n);
      if (answer) {
        const work = answer.area.filter(a => !a.optional && formal(a.kind));
        questions.at(-1).push(work.filter(a => a.verified).length, work.length, work.length ? answer.complete : '',
          answer.missingParts.join(' '), work.filter(a => !a.verified).map(a => a.id).join(' '), answer.flags.join(' '));
      }
    }
  }
  if (p1) paperSummary(md, results);
  if (p2) {
    md.push('', '## P2 正式作答关联', '',
      '召回按人工必需区域统计，精度按学生可见关联统计，均含作图。缺页、图片无法核验和漏检仍保留在分母里。错配和待核列为数量。批改只核对来源。',
      '', '| 场景 | 作答召回 | 关联精度 | 作图召回 | 整题覆盖 | 跨页题 | 小问 | 错题覆盖 | 批改 | 串题 | 错问 | 草稿混入 | 待核片段 | 通过 |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
    for (const { scenario, responses: r } of results) {
      const m = r.counts;
      const values = [m.recall, m.precision, m.drawingRecall, m.allWork, m.continued, m.parts, m.wrongWork, m.marks];
      md.push('| ' + [scenario, ...values.map(v => v[1] ? v.join('/') : '—'), m.wrongOwner[0], m.wrongPart[0],
        m.draftLeak[0], r.pending.length, r.pass ? '是' : '否'].join(' | ') + ' |');
    }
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

// Recount P1 against the independently exported inventory, including missing pages.
// Never use P0's candidate, answer or filing verdict as proof of structure.
function verifyStructure({ structure: s, questions }) {
  const valid = (ok) => check(ok, 'inconsistent_structure_result');
  const rows = new Map(s.questions.map((q) => [q.n, q]));
  valid(rows.size === questions.length && s.questions.length === rows.size && s.expected === rows.size);
  for (const source of questions) {
    const q = rows.get(source.n);
    valid(q && q.matched === !q.flags.some((f) => f === 'missing_question' || f === 'duplicate_question'));
    valid(q.verified === (q.flags.length === 0));
    const required = source.area.filter((a) => !a.optional && ['stem', 'figure'].includes(a.kind));
    const failed = new Set(q.failedRegions);
    valid(failed.size === q.failedRegions.length && required.filter((a) => failed.has(a.id)).length === failed.size);
    valid(q.continued === (new Set(required.map((a) => a.page)).size > 1));
    for (const [group, kind, flag] of [
      ['stems', 'stem', 'incomplete_stem'], ['diagrams', 'figure', 'incomplete_diagram'],
    ]) {
      const regions = required.filter((a) => a.kind === kind);
      const verified = regions.filter((a) => !failed.has(a.id)).length;
      valid(q[group].expected === regions.length && q[group].verified === verified);
      valid(q.flags.includes(flag) === (verified < regions.length));
    }
    const leaves = source.leaves.map((t) => t.part).filter(Boolean);
    const unknown = leaves.filter((key) => !required.some((a) => a.kind === 'stem' && a.part === key));
    valid(isDeepStrictEqual(q.unassessedParts, unknown) && q.parts.unassessed === unknown.length);
    valid(q.flags.includes('unassessed_part') === (unknown.length > 0));
    valid(q.flags.includes('incomplete_part') === (q.failedParts.length > 0));
    const absent = [...unknown, ...q.failedParts];
    valid(new Set(absent).size === absent.length && absent.every((k) => leaves.includes(k)));
    valid(q.parts.expected === leaves.length && q.parts.verified === leaves.length - absent.length);
    const { detected, matched, verified, expected } = q.parts;
    valid(Number.isSafeInteger(detected) && Number.isSafeInteger(matched));
    valid(verified <= matched && matched <= Math.min(detected, expected));
  }
  for (const group of groups) {
    for (const key of group === 'parts' ? ['verified', 'expected', 'detected', 'matched', 'unassessed'] : ['verified', 'expected'])
      valid(s[group][key] === s.questions.reduce((sum, q) => sum + q[group][key], 0));
  }
  const continued = s.questions.filter((q) => q.continued);
  valid(s.continued.expected === continued.length && s.continued.verified === continued.filter((q) => q.verified).length);
  valid(s.matched === s.questions.filter((q) => q.matched).length);
  valid(s.verified === s.questions.filter((q) => q.verified).length);
  const duplicates = s.questions.filter((q) => q.flags.includes('duplicate_question')).length;
  const surplus = s.detected - s.matched - s.extra.length;
  valid(Number.isSafeInteger(s.detected) && (duplicates ? surplus >= 2 * duplicates : surplus === 0));
  valid(s.extra.every((n) => !rows.has(n)) && s.issues.includes('extra_question') === (s.extra.length > 0));
  valid(Number.isSafeInteger(s.pending) && s.pending >= 0 && s.issues.includes('pending_region') === (s.pending > 0));
  valid(s.pass === (s.verified === s.expected && s.issues.length === 0));
}

// Cross-check the independent inventory and both directions of each verified link.
// Raw writing and answer keys are deliberately unavailable to the export reader.
function verifyResponses({ responses: r, regions, questions }) {
  const valid = ok => check(ok, 'inconsistent_response_result');
  valid(r.questions.length === questions.length && isDeepStrictEqual(r.counts, responseCounts(r))
    && r.pass === responsesPass(r));
  const verified = new Set();
  const held = new Set(r.pending.map(t => t.id));
  valid(typeof r.snapshotValid === 'boolean' && r.snapshotValid === !r.issues.includes('stale_snapshot'));
  valid((r.pending.length > 0) === r.issues.includes('pending_region'));
  valid(r.pending.every(t => Object.hasOwn(regions, t.id) || (t.id === null && r.issues.includes('invalid_reference'))));
  valid(held.size === r.pending.length || r.issues.includes('duplicate'));
  valid(r.claims.every(t => Object.hasOwn(regions, t.id) || (t.id === null && t.flags.includes('invalid_reference'))));
  for (const [i, q] of r.questions.entries()) {
    const row = questions[i];
    valid(row.n === q.n && q.expectedWrong === row.expectedWrong);
    const fields = ({ id, page, kind, part, optional, box }) => ({ id, page, kind, part, optional, box });
    const source = row.area.filter(a => !['blank', 'template', 'stem', 'figure'].includes(a.kind));
    valid(isDeepStrictEqual(source.map(fields), q.area.map(fields)));
    const work = q.area.filter(a => !a.optional && formal(a.kind));
    const expected = row.leaves.filter(p => p.part && p.expected !== 'unanswered'
      && work.some(a => partOf(p.part, a.part))).map(p => p.part);
    valid(isDeepStrictEqual(q.parts.map(p => p.part), expected));
    for (const a of q.area) {
      valid(a.verified === (a.status === 'ok') && a.verified === !!a.matched.length);
      valid(a.refs.every(id => regions[id]?.page === a.page) && isDeepStrictEqual(a.pending, a.refs.filter(id => held.has(id))));
      for (const id of a.matched) {
        const links = r.claims.filter(t => t.id === id);
        valid(r.snapshotValid && !verified.has(id) && !held.has(id) && a.refs.includes(id) && links.length === 1
          && links[0].verified && links[0].n === q.n && links[0].part === a.part
          && links[0].kind === (a.kind === 'work' ? 'formal' : a.kind)
          && isDeepStrictEqual(links[0].targets, [a.id]) && regions[id].check === 'passed' && !regions[id].uncertain);
        verified.add(id);
      }
    }
    for (const p of q.parts) {
      const own = work.filter(a => a.part === p.part);
      valid(isDeepStrictEqual(p.regions, own.map(a => a.id)) && p.verified ===
        (own.length > 0 && own.every(a => a.verified) && !q.missingParts.includes(p.part)));
    }
    valid(q.complete === (work.length > 0 && work.every(a => a.verified) && q.parts.every(p => p.verified)
      && !r.claims.some(t => t.n === q.n && ['formal', 'drawing'].includes(t.kind) && !t.verified)));
  }
  valid(r.claims.every(t => t.verified === !t.flags.length && t.verified === verified.has(t.id)));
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
  const p1 = withStructure(report.results);
  for (const row of report.results) {
    check(
      row.questions.length > 0 &&
        row.questions.length === row.targetCount &&
        row.questions.every((q) => q.pass === (q.flags.length === 0)) &&
        row.pass === (row.questions.every((q) => q.pass) && row.events.length === 0),
      'inconsistent_question_verdict',
    );
    if (p1) verifyStructure(row);
    if (row.responses) verifyResponses(row);
  }
  check(report.photoReady === Object.values(report.photos).every((p) => !p.error), 'invalid_photo_status');
  for (const [name, body] of Object.entries(tables(report)))
    check(hash(body) === manifest.digests[name], 'stale_' + name);
  const html = read('index.html').toString('utf8');
  const match = html.match(/<script id="payload" type="application\/json">([^<]+)<\/script>/);
  check(match, 'missing_viewer_payload');
  const payload = JSON.parse(match[1]);
  if (p1) check(isDeepStrictEqual(payload.structureLabels, structureLabels), 'viewer_structure_labels_mismatch');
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
