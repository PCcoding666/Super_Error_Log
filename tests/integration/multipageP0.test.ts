import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { chromium } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const loadBench = (file: string) => import(/* @vite-ignore */ pathToFileURL(path.resolve('scripts/multipage-p0', file)).href);
await loadBench('checks/structure.test.mjs');
await loadBench('checks/responses.test.mjs');

type PaperResult = {
  detected: number;
  expected: number;
  matched: number;
  verified: number;
  pass: boolean;
  parts: { detected: number; matched: number; verified: number; expected: number; unassessed: number };
  questions: { n: number; matched: boolean; verified: boolean; flags: string[]; failedRegions: string[] }[];
};

type Result = {
  scenario: string;
  pass: boolean;
  changedQuestions?: number[];
  structure?: PaperResult;
  responses?: {
    pass: boolean;
    snapshotValid: boolean;
    counts: Record<string, [number, number]>;
    questions: { n: number; complete: boolean; parts: { part: string }[] }[];
    claims: { id: string; verified: boolean }[];
    pending: { id: string }[];
  };
  removed: string[];
  events: { code: string; fragments: string[] }[];
  counts: Record<string, [number, number]>;
  regions: Record<
    string,
    { page: string; role: string; number: number | null; assigned: Array<number | null>; uncertain: boolean }
  >;
  questions: { n: number; pass: boolean; area: { id: string; page: string; kind: string; refs?: string[] }[] }[];
};
type Report = {
  schema: number;
  synthetic: boolean;
  productPass: boolean;
  photoReady: boolean;
  photos: Record<string, { error?: string }>;
  results: Result[];
  checks: { pass: boolean; positives: { pass: boolean }[]; negatives: { pass: boolean }[] };
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-p0-'));
const demo = path.join(root, 'demo');
const dataDir = path.join(root, 'existing-data');
const example = path.join(root, 'input');
const canary = 'synthetic-credential-never-export';
const files = ['index.html', 'report.json', 'questions.csv', 'scenarios.csv', 'summary.md', 'digests.json'];
const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), 'utf8');
const report = (dir: string): Report => JSON.parse(read(dir, 'report.json'));
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function run(...args: string[]) {
  // Do not inherit local API keys, student storage, proxy settings or provider mode.
  const proc = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/multipage-p0/bench.mjs', ...args], {
    encoding: 'utf8',
    timeout: 45_000,
    env: { PATH: process.env.PATH, HOME: root, SEL_DATA_DIR: dataDir, SEL_AI_MODE: 'mock', SEL_AI_API_KEY: canary },
  });
  if (proc.error) throw proc.error;
  expect(proc.signal, proc.stderr).toBeNull();
  expect((proc.stdout + proc.stderr).includes(canary)).toBe(false);
  return proc;
}

function exit(code: number, ...args: string[]) {
  const proc = run(...args);
  expect(proc.status, proc.stderr || proc.stdout).toBe(code);
}

describe('多页 P0、P1 与 P2 离线回放（仅使用合成材料）', () => {
  beforeAll(() => {
    fs.mkdirSync(dataDir);
    exit(0, '--init', example);
    fs.writeFileSync(path.join(dataDir, 'keep'), 'unchanged');
    // Exercise representative page, numbering and duplicate cases through real handlers.
    // The full matrix remains the default of the standalone benchmark.
    exit(0, '--scenarios', 'tagged_all,drop_last_sheet,wrong_work,duplicate_sheet,drop_first_paper', '--out', demo);
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('独立统计原卷题号、区域和末级小问，缺少首页时跨页题仍在分母内', () => {
    const rows = report(demo).results;
    const full = rows.find((r) => r.scenario === 'tagged_all')!.structure!;
    expect(full).toMatchObject({
      detected: 5, expected: 5, matched: 5, verified: 5, pass: true,
      stems: { verified: 9, expected: 9 }, diagrams: { verified: 2, expected: 2 },
      parts: { detected: 4, matched: 4, verified: 4, expected: 4, unassessed: 0 },
      continued: { verified: 1, expected: 1 },
    });
    for (const row of rows.filter((r) => r.scenario !== 'drop_first_paper')) expect(row.structure).toEqual(full);
    const partial = rows.find((r) => r.scenario === 'drop_first_paper')!.structure!;
    expect(partial).toMatchObject({ expected: 5, matched: 2, verified: 2, pass: false, continued: { verified: 0, expected: 1 } });
    expect(partial.questions.find((q) => q.n === 3)?.flags).toContain('missing_paper');
    expect(read(demo, 'summary.md')).toContain('题号命中 | 结构核实');
    expect(read(demo, 'summary.md')).toContain('小问编号命中 | 原卷取证核实');
    expect(read(demo, 'summary.md')).toContain('缺少原卷页');
    expect(read(demo, 'scenarios.csv')).toContain('"p1_matched","p1_verified"');
    expect(read(demo, 'questions.csv')).toContain('"p1_failed_parts","p1_unassessed_parts"');
    expect(read(demo, 'questions.csv')).toContain('missing_paper');
    for (const name of ['scenarios.csv', 'questions.csv'])
      expect(read(demo, name)).toContain('"p1_parts_detected","p1_parts_matched"');
    exit(0, '--strict-structure', '--scenarios', 'tagged_all', '--out', path.join(root, 'strict-structure'));
    exit(1, '--strict-structure', '--scenarios', 'drop_first_paper', '--out', path.join(root, 'missing-paper'));
  });

  it('旧报告仍能校验，重新生成全部摘要和校验码也不能掩盖 P1、P2 明细矛盾', async () => {
    const { exportFiles, verifyExport } = await loadBench('lib/export.mjs');
    const html = read(demo, 'index.html');
    const { photos } = JSON.parse(html.match(/<script id="payload" type="application\/json">([^<]+)<\/script>/)![1]!);
    const rewrite = (name: string, edit: (r: Report) => void) => {
      const dir = path.join(root, name);
      fs.mkdirSync(dir);
      const data = report(demo);
      edit(data);
      const contents: Record<string, string> = exportFiles(data, photos);
      for (const [file, body] of Object.entries(contents)) fs.writeFileSync(path.join(dir, file), body);
      return dir;
    };
    const legacy = rewrite('p0-only', (r) => { for (const s of r.results) { delete s.structure; delete s.responses; } });
    exit(0, '--verify-export', legacy);
    expect(read(legacy, 'summary.md')).toMatch(/^# P0 多页评测/);
    for (const name of ['scenarios.csv', 'questions.csv']) expect(read(legacy, name)).not.toContain('p1_');
    const printed = rewrite('p1-only', r => { for (const s of r.results) delete s.responses; });
    exit(0, '--verify-export', printed);
    expect(read(printed, 'questions.csv')).not.toContain('p2_');
    const standard = report(demo).results[0]!.responses!;
    expect(standard.snapshotValid).toBe(true);
    expect(standard.counts.recall).toEqual([5, 6]);
    expect(standard.pass).toBe(false);
    exit(1, '--strict-responses', '--scenarios', 'tagged_all', '--out', path.join(root, 'strict-responses'));
    for (const [name, change] of [
      ['count', (a: NonNullable<Result['responses']>) => { a.counts.recall![0]++; }],
      ['part', (a: NonNullable<Result['responses']>) => { a.questions[1]!.parts[0]!.part = '7'; }],
      ['claim', (a: NonNullable<Result['responses']>) => { a.claims.find(c => c.verified)!.id = 'missing'; }],
      ['pending', (a: NonNullable<Result['responses']>) => { a.pending.push({ id: 'missing' }); }],
      ['snapshot', (a: NonNullable<Result['responses']>) => { a.snapshotValid = false; }],
    ] as const) {
      const dir = rewrite('bad-p2-' + name, r => change(r.results[0]!.responses!));
      expect(() => verifyExport(dir), name).toThrow('inconsistent_response_result');
    }
    for (const [name, change] of [
      ['count', (s: PaperResult) => { s.verified--; }],
      ['region', (s: PaperResult) => { s.questions[0]!.failedRegions.push('q1e1'); }],
      ['verdict', (s: PaperResult) => { s.pass = !s.pass; }],
      ['part', (s: PaperResult) => { s.parts.unassessed++; }],
      ['part-matched', (s: PaperResult) => { s.parts.matched--; }],
      ['part-detected', (s: PaperResult) => { s.parts.detected++; }],
    ] as const) {
      const dir = rewrite('bad-p1-' + name, (r) => change(r.results[0]!.structure!));
      const proc = run('--verify-export', dir);
      expect(proc.status).toBe(2);
      expect(proc.stderr).toContain('inconsistent_structure_result');
    }
  });

  it('区分自检和产品结论，题目证据可以追溯到对应页，导出不带本机信息', () => {
    const r = report(demo);
    expect(r).toMatchObject({ schema: 1, synthetic: true, photoReady: true, checks: { pass: true } });
    // Losing a named probe must not turn a smaller test matrix green.
    expect(r.checks.positives.length).toBeGreaterThanOrEqual(13);
    expect(r.checks.negatives.length).toBeGreaterThanOrEqual(106);
    for (const group of [r.checks.positives, r.checks.negatives]) {
      expect(group.length).toBeGreaterThan(0);
      expect(group.every((check) => check.pass)).toBe(true);
    }
    expect(r.results.length).toBeGreaterThan(1);
    expect(r.productPass).toBe(r.results.every((row) => row.pass));
    const full = r.results.find((row) => row.scenario === 'tagged_all')!;
    expect(full.questions.length).toBeGreaterThan(0);
    expect(full.changedQuestions).toBeUndefined();
    expect(r.results.find((s) => s.scenario === 'duplicate_sheet')?.changedQuestions).toBeInstanceOf(Array);
    expect(r.results.find((s) => s.scenario === 'drop_last_sheet')?.changedQuestions).toBeUndefined();
    for (const result of r.results) {
      for (const event of result.events) {
        if (event.code === 'ambiguous_origin') expect(event.fragments).toEqual([...event.fragments].sort());
      }
    }
    const areas = full.questions.flatMap((q) => q.area);
    expect(areas.some((a) => a.refs?.length)).toBe(true);
    for (const a of areas) {
      for (const id of a.refs ?? []) expect(full.regions[id]?.page).toBe(a.page);
    }
    for (const file of files) {
      const text = read(demo, file);
      expect(text.trim().length, file).toBeGreaterThan(0);
      for (const marker of [canary, root, process.cwd()]) expect(text.includes(marker), file).toBe(false);
    }
    for (const file of ['scenarios.csv', 'questions.csv']) {
      const csv = read(demo, file);
      for (const row of r.results) expect(csv).toContain(row.scenario);
    }
    expect(fs.readdirSync(dataDir)).toEqual(['keep']);
    expect(read(dataDir, 'keep')).toBe('unchanged');
  });

  it('只重跑指定场景，严格模式退出码跟随产品结论', () => {
    const rows = report(demo).results;
    const other =
      rows.find((r) => r.scenario !== 'tagged_all' && !r.pass) ?? rows.find((r) => r.scenario !== 'tagged_all')!;
    const wanted = ['tagged_all', other.scenario];
    const dir = path.join(root, 'filtered');
    const proc = run('--strict', '--scenarios', wanted.join(','), '--out', dir);
    const subset = report(dir);
    expect(subset.results.map((r) => r.scenario).sort()).toEqual([...wanted].sort());
    for (const result of subset.results) {
      const original = rows.find((r) => r.scenario === result.scenario)!;
      expect(result.counts).toEqual(original.counts);
      expect(result.events).toEqual(original.events);
      expect(result.pass).toBe(original.pass);
    }
    expect(proc.status, proc.stderr).toBe(subset.results.every((r) => r.pass) ? 0 : 1);
  });

  it('校验导出时不重写文件，拒绝被改过的报告和缺失的明细', () => {
    const dir = path.join(root, 'copied');
    fs.cpSync(demo, dir, { recursive: true });
    const verify = (status: number) => {
      const snapshot = () =>
        fs
          .readdirSync(dir)
          .sort()
          .map((file) => [file, digest(read(dir, file)), fs.statSync(path.join(dir, file)).mtimeMs]);
      const before = snapshot();
      exit(status, '--verify-export', dir);
      expect(snapshot()).toEqual(before);
    };
    verify(0);
    fs.appendFileSync(path.join(dir, 'index.html'), '<!-- changed -->');
    verify(2);
    fs.copyFileSync(path.join(demo, 'index.html'), path.join(dir, 'index.html'));
    fs.unlinkSync(path.join(dir, 'questions.csv'));
    verify(2);
  });

  it('拒绝覆盖旧目录，未知场景和无效清单均不能回退到示例', () => {
    const existing = path.join(root, 'existing');
    fs.mkdirSync(existing);
    fs.writeFileSync(path.join(existing, 'index.html'), 'original');
    exit(2, '--out', existing);
    expect(fs.readdirSync(existing)).toEqual(['index.html']);
    expect(read(existing, 'index.html')).toBe('original');
    const invalid = path.join(root, 'invalid.json');
    fs.writeFileSync(invalid, '{"schema":1,"pages":[]}');
    const out = path.join(root, 'invalid-output');
    exit(2, '--scenarios', 'tagged_all,not_a_scenario', '--out', out);
    expect(fs.existsSync(out)).toBe(false);
    exit(2, '--input', invalid, '--out', out);
    expect(fs.existsSync(out)).toBe(false);
  });

  it('每页清单和人工区域独立校验，删掉整题或跨页续题不会缩小分母', () => {
    const broken = path.join(example, 'broken.json');
    const out = path.join(root, 'incomplete-gold');
    const omit = JSON.parse(read(example, 'manifest.json'));
    omit.questions.pop();
    fs.writeFileSync(broken, JSON.stringify(omit));
    exit(2, '--input', broken, '--out', out);

    const lost = JSON.parse(read(example, 'manifest.json'));
    const q = lost.questions.find((q: { n: number }) => q.n === 3);
    q.evidence = q.evidence.filter((a: { page: string }) => a.page !== 'p2');
    fs.writeFileSync(broken, JSON.stringify(lost));
    const proc = run('--input', broken, '--out', out);
    expect(proc.status).toBe(2);
    expect(proc.stderr).toContain('p2.questions.inventory_mismatch');
    expect(fs.existsSync(out)).toBe(false);
  });

  it('实得分需要整题给分区域，不能用同分值的小问代替', () => {
    const sample = JSON.parse(read(example, 'manifest.json'));
    const q = sample.questions.find((v: { score?: { basis: string } }) => v.score?.basis === 'written');
    const mark = q.evidence.find((e: { markValue?: string }) => Number(e.markValue) === q.score.earned);
    mark.part = Object.keys(q.parts)[0];
    const input = path.join(example, 'subpart-score.json');
    const out = path.join(root, 'bad-score');
    fs.writeFileSync(input, JSON.stringify(sample));
    const proc = run('--input', input, '--out', out);
    expect(proc.status).toBe(2);
    expect(proc.stderr).toContain('written_score_without_area');
    expect(fs.existsSync(out)).toBe(false);
  });

  it('按人工登记的小问满分核对分数批注，拒绝小问得分超过满分的清单', () => {
    const sample = JSON.parse(read(example, 'manifest.json'));
    const q = sample.questions.find((v: { n: number }) => v.n === 2);
    const mark = q.evidence.find((e: { symbol?: string }) => e.symbol === 'cross');
    delete mark.symbol;
    Object.assign(mark, { markValue: '2', markTotal: 3 });
    const sheet = sample.pages.find((p: { id: string }) => p.id === mark.page);
    const ink = sheet.fragments.find(
      (f: { role: string; number: string; part: string }) =>
        f.role === 'teacher_mark' && f.number === '2' && f.part === '(2)',
    );
    const input = path.join(example, 'part-maximum.json');
    function eventsFor(text: string, folder: string) {
      ink.text = text;
      const out = path.join(root, folder);
      fs.writeFileSync(input, JSON.stringify(sample));
      exit(0, '--input', input, '--scenarios', 'tagged_all', '--out', out);
      const { results } = report(out);
      expect(results).toHaveLength(1);
      const areas = results.flatMap((s) => s.questions.filter((q) => q.n === 2).flatMap((q) => q.area));
      expect(areas).toContainEqual(
        expect.objectContaining({ kind: 'mark', part: '2', extracted: true, refs: [expect.any(String)] }),
      );
      return results.flatMap((result) => result.events.map((e) => e.code));
    }
    expect(eventsFor('２／３', 'part-maximum')).not.toContain('mark_value_mismatch');
    expect(eventsFor('2/6', 'whole-maximum')).toContain('mark_value_mismatch');

    mark.markTotal = 1;
    fs.writeFileSync(input, JSON.stringify(sample));
    const invalid = run('--input', input, '--out', path.join(root, 'bad-maximum'));
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain('invalid_part_total');

    mark.markTotal = 3;
    delete q.score.total;
    fs.writeFileSync(input, JSON.stringify(sample));
    const missingTotal = run('--input', input, '--out', path.join(root, 'bad-question-score'));
    expect(missingTotal.status).toBe(2);
    expect(missingTotal.stderr).toContain('questions[1].score');
  });

  it('保留“不是题干”的校验结论，屏蔽身份区和附加遮挡区，错误图片不进入报告', async () => {
    const sample = JSON.parse(read(example, 'manifest.json'));
    const [p1, p2, s1, s2] = sample.pages;
    s1.fragments.find((f: { role: string }) => f.role === 'question').uncertainties = ['role_mismatch', canary];
    s1.image.file = 'does-not-exist.webp';
    s2.image.sha256 = '0'.repeat(64);
    p2.image.file = 'malformed.webp';
    fs.writeFileSync(path.join(example, p2.image.file), canary);
    p2.image.sha256 = digest(canary);
    p1.image.masks = [[0, 0, 100, 100]];
    sample.exclusions = [{ page: 'p1', kind: 'identity', box: [900, 0, 1000, 100] }];
    const sourceFile = path.join(example, p1.image.file);
    const original = fs.readFileSync(sourceFile);
    const input = path.join(example, 'masked.json');
    fs.writeFileSync(input, JSON.stringify(sample));
    const output = path.join(root, 'masked');
    exit(1, '--input', input, '--out', output, '--scenarios', 'tagged_all', '--strict');
    const summary = report(output);
    expect(summary).toMatchObject({
      photoReady: false,
      photos: { s1: { error: 'missing' }, s2: { error: 'mismatch' }, p2: { error: 'unreadable' } },
    });
    const header = Object.values(summary.results[0]!.regions).find((f) => f.page === 's1' && f.role === 'question');
    expect(header).toMatchObject({ uncertain: true, assigned: [] });
    expect(fs.readFileSync(sourceFile).equals(original)).toBe(true);
    const standalone = read(output, 'index.html');
    const bytes = Buffer.from(
      JSON.parse(standalone.match(/<script id="payload" type="application\/json">([^<]+)<\/script>/)![1]!).photos.p1
        .data,
      'base64',
    );
    const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
    const pixel = (x: number) =>
      data[info.channels * (Math.floor(info.height / 20) * info.width + Math.floor(x * info.width))]!;
    expect(pixel(0.05)).toBeLessThan(45);
    expect(pixel(0.95)).toBeLessThan(45);
    expect(pixel(0.6)).toBeGreaterThan(200);
    for (const file of files) {
      const contents = read(output, file);
      for (const blocked of [canary, Buffer.from(canary).toString('base64'), original.toString('base64')]) {
        expect(contents.includes(blocked), file).toBe(false);
      }
    }
    exit(0, '--verify-export', output);
  });

  it('单独复制 HTML 后可断网查题、切换标注和放大原图，未审核的图片不能展示', async () => {
    const src = path.join(root, 'example');
    exit(0, '--init', src);
    const manifest = JSON.parse(read(src, 'manifest.json'));
    const p1 = manifest.pages.find((p: { id: string }) => p.id === 'p1');
    p1.image.reviewed = false;
    // The first leaf has an observed number but unverified evidence. The third
    // one has no dedicated paper box and remains explicitly unassessed.
    p1.fragments[2].check = 'low';
    manifest.questions[1].parts['3'] = 'uncertain';
    const bytes = fs.readFileSync(path.join(src, p1.image.file)).toString('base64');
    const input = path.join(src, 'manifest.json');
    fs.writeFileSync(input, JSON.stringify(manifest));
    const dir = path.join(root, 'custom');
    exit(0, '--input', input, '--scenarios', 'tagged_all', '--out', dir);
    const custom = report(dir);
    expect(custom).toMatchObject({ synthetic: false, photoReady: false, photos: { p1: { error: 'unmasked' } } });
    expect(custom.results.map((r) => r.scenario)).toEqual(['tagged_all']);
    expect(custom.results[0]!.structure).toMatchObject({
      matched: 5, verified: 4, pass: false,
      parts: { detected: 4, matched: 4, verified: 3, expected: 5, unassessed: 1 },
    });
    expect(read(dir, 'summary.md')).toContain('| tagged_all | 4 | 4/5 | 3/5 | 1 |');
    expect(read(dir, 'summary.md')).toContain('缺少原卷小问标注框');
    for (const file of files) expect(read(dir, file).includes(bytes), file).toBe(false);

    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ offline: true, serviceWorkers: 'block' });
      page.setDefaultTimeout(8_000);
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('request', (req) => {
        if (!(req.isNavigationRequest() && req.url().startsWith('file:')) && !/^(data|blob):/.test(req.url())) {
          errors.push('unexpected request ' + req.url().slice(0, 100));
        }
      });
      async function openCopy(from: string) {
        const copy = fs.mkdtempSync(path.join(root, 'standalone-'));
        const target = path.join(copy, 'offline.html');
        fs.copyFileSync(path.join(from, 'index.html'), target);
        await page.goto(pathToFileURL(target).href);
        await page.selectOption('#scene', 'tagged_all');
      }
      await openCopy(demo);
      const { results: rows, productPass } = report(demo);
      expect(await page.locator('#sample').innerText()).toContain('合成');
      expect(await page.locator('#checks').innerText()).toContain('自检通过');
      expect(await page.locator('#product').innerText()).toContain(productPass ? '结果通过' : '结果未通过');
      expect(await page.locator('#structure-outcome').innerText()).toContain('4 / 5');
      expect(await page.locator('#structure-totals').innerText()).toContain('题号命中 5/5');
      expect(await page.locator('#structure-verdict').innerText()).toContain('已核实');
      expect(await page.locator('#response-outcome').innerText()).toContain('P2 作答关联');
      expect(await page.locator('#response-scene').innerText()).toContain('正式作答核实 5/6 区');
      await page.goto(page.url().split('#')[0] + '#scenario=tagged_all&q=3');
      await page.locator('#questions button[data-number="3"][aria-pressed="true"]').waitFor();
      expect(await page.locator('#response-verdict').innerText()).toBe('作答已核全');
      await page.locator('#response-next').click();
      expect(await page.locator('#question').innerText()).toContain('第 5 题');
      expect(await page.locator('#response-verdict').innerText()).toBe('作答未核全');
      await page.locator('#response-areas button').first().click();
      expect(await page.locator('#response-areas [aria-pressed="true"]').count()).toBe(1);
      expect(await page.locator('.photo-card.focused').count()).toBe(1);
      const first = rows
        .find((r) => r.scenario === 'tagged_all')!
        .questions.find((q) => q.area.some((a) => a.page === 'p1'))!;
      const question = page.locator(`#questions button[data-number="${first.n}"]`);
      await question.click();
      expect(await question.getAttribute('aria-pressed')).toBe('true');
      const canvas = page.locator('#photos .photo-card[data-page="p1"][data-state="ready"] canvas');
      const pixels = async () => digest(await canvas.evaluate((c) => (c as HTMLCanvasElement).toDataURL()));
      await page.locator('#recognized').uncheck();
      await page.locator('#gold').uncheck();
      const original = await pixels();
      // A changed overlay alone must not let an empty source canvas pass.
      expect(
        await canvas.evaluate((el) => {
          const c = el as HTMLCanvasElement;
          const rgba = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
          return new Uint32Array(rgba.buffer).some((color, _, pixels) => color !== pixels[0]);
        }),
      ).toBe(true);
      await page.locator('#gold').check();
      expect(await pixels()).not.toBe(original);
      const area = first.area.find((a) => a.page === 'p1')!;
      const evidence = page.locator(`#evidence button[data-evidence="${area.id}"]`);
      await evidence.click();
      expect(await evidence.getAttribute('aria-pressed')).toBe('true');
      await canvas.click();
      await page.locator('#zoom canvas').waitFor();
      await page.locator('#close').click();
      await page.locator('#zoom').waitFor({ state: 'hidden' });
      const removed = rows.find((r) => r.removed.length > 0)!;
      await page.selectOption('#scene', removed.scenario);
      await page.locator(`#page-list [data-page="${removed.removed[0]}"][data-status="removed"]`).waitFor();
      await page.selectOption('#scene', 'drop_first_paper');
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await page.locator('#structure-totals').innerText()).toContain('结构核实 2/5');
      await page.locator('#questions button[data-number="5"]').click();
      await page.locator('#structure-next').click();
      expect(await page.locator('#question').innerText()).toContain('第 1 题');
      expect(await page.locator('#structure-reasons').innerText()).toContain('缺少原卷页');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

      await openCopy(dir);
      expect(await page.locator('#structure-totals').innerText()).toMatch(/题号命中 5\/5.*结构核实 4\/5/);
      expect(await page.locator('#structure-parts').innerText()).toContain('小问编号命中 4/5');
      expect(await page.locator('#structure-parts').innerText()).toContain('原卷取证核实 3/5');
      await page.locator('#questions button[data-number="2"]').click();
      expect(await page.locator('#structure-question-parts').innerText()).toContain('小问编号命中 2/3');
      expect(await page.locator('#structure-question-parts').innerText()).toContain('原卷取证核实 1/3');
      expect(await page.locator('#structure-reasons').innerText()).toContain('无法核验小问 3');
      await question.click();
      const blocked = page.locator('#photos .photo-card[data-page="p1"][data-state="error"]');
      await blocked.locator('button[data-retry]').click();
      await blocked.waitFor();
      expect(await blocked.locator('canvas').isVisible()).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  });
});
