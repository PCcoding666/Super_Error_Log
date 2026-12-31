// #399. Exercise capture ownership and reconciliation against the real schema.
// Synthetic extractions only, without a model, image contents or network access.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SCHEMA_SQL } from '../../src/db/schema.js';
import type { CaptureHints, Extraction, Fragment } from '../../src/materials/contracts.js';
import { MaterialJobs } from '../../src/materials/jobs.js';
import { assignDocument, assetLinkRevision, linkRevision, relink, undoLink } from '../../src/materials/links.js';
import { reconcileAsset } from '../../src/materials/matching.js';
import { currentLink, readQuestion } from '../../src/materials/queries.js';
import { migrateMaterials } from '../../src/materials/schema.js';
import { MaterialStore } from '../../src/materials/store.js';
import { MobileRecognitionService } from '../../src/mobile/service.js';
import { MobileRecognitionStore } from '../../src/mobile/store.js';
import { readIntakePaper } from '../../src/web/intakePaper.js';
import { readIntakeCandidateDetail } from '../../src/web/intakeCandidateDetail.js';
import { candidateResponses, readIntakeResponses } from '../../src/web/intakeResponses.js';

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(SCHEMA_SQL);
  migrateMaterials(db);
  db.exec(`INSERT INTO student_profile(id,nickname,created_at) VALUES
    ('alpha','Synthetic A',CURRENT_TIMESTAMP),('beta','Synthetic B',CURRENT_TIMESTAMP)`);
});
afterEach(() => db.close());

type Row = Pick<Fragment, 'role' | 'text'> & Partial<Fragment>;
const question = (number = '1', text = number + '. 计算 5 + 7。'): Row => ({ role: 'question', number, text });
const work = (text: string, number: string | null = '1', subpart: string | null = null): Row =>
  ({ role: 'student_work', number, subpart, text });

function capture(count = 2, owner = 'alpha', key: string = randomUUID()) {
  const store = new MaterialStore(db, owner);
  const captureId = store.createCapture(key).id;
  db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES (?,?,CURRENT_TIMESTAMP)').run(captureId, owner);
  db.prepare('UPDATE material_capture SET source_batch_id=? WHERE id=?').run(captureId, captureId);
  function page(index: number, kind: 'paper' | 'answer_sheet' | 'single', printed = index, hash = 'synthetic-' + index) {
    const id = randomUUID();
    const hints: CaptureHints = kind === 'single' ? { captureMode: 'single' }
      : { captureMode: 'multi', pageKind: kind, pageIndex: index, pageCount: count };
    db.prepare(`INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at)
      VALUES (?,?,'test.jpg','image/jpeg',1,?,'/synthetic-only',CURRENT_TIMESTAMP)`).run('source-' + id, captureId, hash);
    db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id,hints_json) VALUES (?,?,?,?,?)')
      .run(id, owner, captureId, 'source-' + id, JSON.stringify(hints));

    function extract(rows: Row[], status = 'extracted', subject = '数学') {
      const fragments = rows.map((row, order): Fragment => ({
        assetId: id, fragmentId: randomUUID(), revision: 1, sourceHash: hash, order, page: printed,
        box: { x: 0, y: order / rows.length, width: 0.8, height: 0.8 / rows.length },
        number: '1', subpart: null, check: 'passed', uncertainties: [], requiresDiagram: false, ...row,
      }));
      const extraction: Extraction = {
        assetId: id, revision: 1, fragments, runs: [], warnings: ['internal-only-warning'],
        document: { title: '合成试卷', subject, page: printed, date: null, printedCode: null },
      };
      for (const f of fragments) store.putFragment(f);
      db.prepare('UPDATE material_asset SET extraction_json=?, status=? WHERE id=?').run(JSON.stringify(extraction), status, id);
      reconcileAsset(store, id);
      return fragments;
    }
    return { id, extract, read: () => readIntakeResponses(store, id)! };
  }
  return { store, page, captureId };
}

describe('#399 作答归属的独立 SQLite 回归', () => {
  it('整页改卷引起的拆分不会丢失小问。分属两卷时保留待核，同卷时恢复并且不重复', () => {
    const { store, page } = capture();
    const paper = page(1, 'paper'), sheet = page(2, 'answer_sheet');
    paper.extract([question('1', '1. 按要求计算。'), { ...question('1', '（1）求长度。'), subpart: '(1)' }]);
    const [answer] = sheet.extract([work('八厘米', '1', '(1)')]);
    const initial = currentLink(store, answer!.fragmentId)!.question_id;
    expect(sheet.read().questions[0]!.regions).toMatchObject([{ part: '1' }]);
    db.prepare('INSERT INTO material_document(id,owner_id,clues_json) VALUES (?,?,?)').run('split', 'alpha', '{}');
    const assign = (assetId: string) => assignDocument(store, {
      assetId, documentId: 'split', expectedRevision: assetLinkRevision(store, assetId),
    });
    assign(sheet.id);
    expect(currentLink(store, answer!.fragmentId)!.question_id).not.toBe(initial);
    expect(paper.read().questions[0]!.regions).toEqual([]);
    expect(sheet.read().pending).toMatchObject([{ fragmentId: answer!.fragmentId, reason: 'page_conflict' }]);
    // A manual move followed by undo must restore the current split,
    // which need not have the same internal ID as the initial link.
    const target = store.createQuestion({ documentId: 'split', number: '1' }).id;
    const change = relink(store, { fragmentIds: [answer!.fragmentId],
      target: { questionId: target, attemptId: store.createAttempt(target).id }, expectedRevision: linkRevision(store) });
    expect(sheet.read().questions[0]!.regions).toEqual([]);
    undoLink(store, change.id, linkRevision(store));
    expect(sheet.read().pending).toMatchObject([{ fragmentId: answer!.fragmentId, reason: 'page_conflict' }]);
    assign(paper.id);
    expect(sheet.read().questions[0]!.regions).toMatchObject([{ part: '1', fragmentId: answer!.fragmentId }]);
    expect(sheet.read().pending).toEqual([]);
  });

  it('先传答题卡，原卷到达前不建题，补齐后草稿、作答、批改和订正各自可追溯，重复读不写库', () => {
    const { page } = capture();
    const sheet = page(2, 'answer_sheet');
    const [answer, mark, correction] = sheet.extract([
      work('5 + 7 = 13'), { role: 'teacher_mark', text: '×' }, { role: 'correction', text: '订正为 12' },
      { role: 'reference_answer', text: 'reference-only' },
    ]);
    const before = sheet.read();
    expect(before.questions).toEqual([]);
    expect(before.pending).toEqual(expect.arrayContaining([expect.objectContaining({ fragmentId: answer!.fragmentId })]));
    const paper = page(1, 'paper');
    const draft = paper.extract([question(), work('草稿 7 + 7')])[1]!;
    db.exec('PRAGMA query_only=ON');
    const changes = () => db.prepare('SELECT total_changes() AS n').get();
    const baseline = changes();
    const result = paper.read();
    expect(sheet.read()).toEqual(result);
    expect(changes()).toEqual(baseline);
    expect(result.snapshot).toBeTruthy();
    expect(result.snapshot).not.toBe(before.snapshot);
    expect(result.questions.map(q => q.number)).toEqual(['1']);
    const regions = result.questions[0]!.regions;
    expect(regions).toHaveLength(4);
    for (const [source, kind] of [[draft, 'draft'], [answer!, 'formal'], [mark!, 'mark'], [correction!, 'correction']] as const) {
      const row = regions.find(r => r.fragmentId === source.fragmentId)!;
      expect(row).toMatchObject({ kind, assetId: source.assetId, text: source.text, part: null, number: '1' });
      const crop = new URL(row.crop, 'https://example.invalid');
      expect(crop.pathname).toBe('/s/materials/fragments/' + source.fragmentId + '/crop');
      expect(crop.searchParams.get('revision')).toBe('1');
    }
    expect(JSON.stringify(result)).not.toMatch(/reference-only|internal-only|synthetic-only/);
  });

  it('嵌套小问只接受完整路径，整题作答、孤立圈号和错号都不能补齐缺失的小问', () => {
    const { page } = capture();
    const paper = page(1, 'paper');
    paper.extract([
      question('1', '1. 已知矩形长宽为 5 和 3。（1）①求周长。②求面积。（2）比较两者。'),
      question('2', '2. 计算下列各式。（1）求 2 + 2。（2）求 7 + 9。'),
    ]);
    const sheet = page(2, 'answer_sheet');
    const [nested, orphan, extra, whole] = sheet.extract([
      work('面积是 15', '第１题', '（１）②'), work('缺父问', '1', '①'),
      work('多余答案', '1', '(3)'), work('写在整题下方', '2'),
    ]);
    const result = sheet.read();
    expect(result.questions).toHaveLength(2);
    const [first, second] = result.questions;
    expect(first!.regions).toMatchObject([{ fragmentId: nested!.fragmentId, kind: 'formal', part: '1.2' }]);
    expect([...first!.missingParts].sort()).toEqual(['1.1', '2']);
    expect(second!.regions).toMatchObject([{ fragmentId: whole!.fragmentId, kind: 'formal', part: null }]);
    expect([...second!.missingParts].sort()).toEqual(['1', '2']);
    for (const f of [orphan!, extra!]) {
      expect(result.pending).toContainEqual(expect.objectContaining({ fragmentId: f.fragmentId, reason: expect.any(String) }));
    }
  });

  it('学生作图有独立出处，原卷插图及答题卡备用底图不算作答', () => {
    const { page, store } = capture();
    const paper = page(1, 'paper');
    paper.extract([
      question('1', '1. 画一个三角形。'), { role: 'diagram', text: '原卷示意图' },
      question('2', '2. 在方格内画一个正方形。'), question('3', '3. 补全折线图。'),
    ]);
    const sheet = page(2, 'answer_sheet');
    const [drawing] = sheet.extract([
      { role: 'diagram', text: '学生手绘三角形' }, { role: 'diagram', text: '空白方格备用图', number: '2' },
      work('学生未作图，仅有空白备用图', '3'),
    ]);
    const rows = sheet.read().questions.flatMap(q => q.regions);
    expect(rows).toMatchObject([{ fragmentId: drawing!.fragmentId, assetId: sheet.id, kind: 'drawing', number: '1' }]);
    const linked = readQuestion(store, currentLink(store, drawing!.fragmentId)!.question_id!)!;
    const result = readIntakeCandidateDetail(store, linked.id, linked.revision);
    if (!result.ok) throw new Error(result.code);
    expect(result.detail.stem.map(f => f.text)).not.toContain(drawing!.text);
    expect(result.detail.figures.map(f => f.crop)).not.toContain(rows[0]!.crop);
    expect(result.detail.work).toMatchObject([{ label: '作图', role: 'diagram', revision: 1, crop: rows[0]!.crop }]);
    expect(result.detail).not.toHaveProperty('paperDiagrams');
  });

  it('只有原卷配图的候选即使没有题干也能回看原照，图本身不能成为正式作答', () => {
    const { page, store } = capture();
    const paper = page(1, 'paper');
    const [diagram] = paper.extract([{ role: 'diagram', text: '合成正方形图', subpart: '(2)' }]);
    page(2, 'answer_sheet').extract([work('4', '1', '(2)')]);
    const q = readQuestion(store, currentLink(store, diagram!.fragmentId)!.question_id!)!;
    const detail = readIntakeCandidateDetail(store, q.id, q.revision);
    if (!detail.ok) throw new Error(detail.code);
    expect(detail.detail.source).toContain(paper.id);
    expect(detail.detail.crop).toContain(diagram!.fragmentId);
    expect(paper.read().questions).toEqual([]);
    expect(detail.detail.work.every(t => t.pending)).toBe(true);
  });

  it('印刷小问号冲突只隔离相关笔迹，函数参数和引用仍保留在正确小问', () => {
    const { page, store } = capture();
    const paper = page(1, 'paper');
    paper.extract([
      question('1', '1. 根据函数图像回答问题。'),
      { ...question('1', '（2）求函数的零点。'), subpart: '(1)' },
      { ...question('1', '（2）计算函数值。'), subpart: '(2)' },
    ]);
    const sheet = page(2, 'answer_sheet', 1);
    const [held, valid] = sheet.extract([
      work('（1）x=3', '1', '(1)'),
      work('（2）由（1）可知 f(1)=4', '1', '(2)'),
    ]);
    const view = sheet.read();
    expect(view.questions[0]?.regions).toMatchObject([{ fragmentId: valid!.fragmentId, kind: 'formal', part: '2' }]);
    expect(view.questions[0]?.missingParts).toEqual(['1']);
    expect(view.pending).toMatchObject([{ fragmentId: held!.fragmentId, reason: 'part_conflict', crop: expect.any(String) }]);
    const q = readQuestion(store, currentLink(store, held!.fragmentId)!.question_id!)!;
    const detail = readIntakeCandidateDetail(store, q.id, q.revision);
    if (!detail.ok) throw new Error(detail.code);
    expect(detail.detail.work.find(row => row.fragmentId === held!.fragmentId)).toMatchObject({ pending: true });
    expect(paper.read()).toEqual(view);
  });

  it('答题卡小问号冲突时不让分框的后续步骤单独通过，目录和候选都保留待核裁图', () => {
    const { page, store } = capture();
    page(1, 'paper').extract([question('1', '1. 按要求计算。（1）求差。（2）求积。')]);
    const sheet = page(2, 'answer_sheet', 1);
    const rows = sheet.extract([
      work('（2）先做乘法', '1', '(1)'),
      work('乘积等于六', '1', '(1)'),
      work('两数之差等于一', '1', '(2)'),
    ]);
    const view = sheet.read();
    expect(view.questions[0]?.regions).toEqual([]);
    expect(view.questions[0]?.missingParts).toEqual(['1', '2']);
    expect(view.pending).toHaveLength(rows.length);
    for (const row of rows) {
      expect(view.pending).toContainEqual(expect.objectContaining({
        fragmentId: row.fragmentId, reason: 'part_conflict', crop: expect.any(String),
      }));
      const q = readQuestion(store, currentLink(store, row.fragmentId)!.question_id!)!;
      const detail = readIntakeCandidateDetail(store, q.id, q.revision);
      if (!detail.ok) throw new Error(detail.code);
      expect(detail.detail.work.find(item => item.fragmentId === row.fragmentId)).toMatchObject({ pending: true });
    }
    expect(sheet.read()).toEqual(view);
  });

  it('匹配题号仍需可信原卷和作答，互相冲突、无号、未校验和低置信均不可猜配', () => {
    const { page } = capture(3);
    page(1, 'paper').extract([
      question(), { ...question('2'), check: 'low' }, question('3'), question('4'), question('5'), question('6'),
    ]);
    page(2, 'paper').extract([question('3', '3. 求 15 的所有正因数。')]);
    const sheet = page(3, 'answer_sheet');
    const [good, ...doubtful] = sheet.extract([
      work('可信 12'), work('题干低置信', '2'), work('同号多题干', '3'),
      { ...work('可能是 9', '4'), check: 'low' }, { ...work('未知', '5'), check: 'unchecked' },
      { ...work('可能串行', '6'), uncertainties: ['internal-only-uncertain'] },
      work('无对应题目', '10'), work('无题号', null),
    ]);
    const result = sheet.read();
    const rows = result.questions.flatMap(q => q.regions);
    expect(rows).toMatchObject([{ fragmentId: good!.fragmentId, kind: 'formal' }]);
    for (const f of doubtful) {
      const held = result.pending.find(p => p.fragmentId === f.fragmentId);
      expect(held, f.text).toMatchObject({ text: f.text, assetId: sheet.id, crop: expect.any(String) });
      expect(held!.reason).toBeTruthy();
    }
    expect(JSON.stringify(result)).not.toContain('internal-only');
  });

  it.each([true, false])('倒序提取两张同题卡，明确续写为 %s 时保留对应证据', continued => {
    const { page } = capture(3);
    const paper = page(2, 'paper', 1);
    paper.extract([question()]);
    const last = page(1, 'answer_sheet', 2);
    const first = page(3, 'answer_sheet', 1);
    const [tail] = last.extract([work(continued ? '（续上页）所以结果是 12' : '另一个答案是 16')]);
    const [head] = first.extract([work('先凑十，5 + 5 = 10')]);
    const result = last.read();
    expect(first.read()).toEqual(result);
    const ids = [head!.fragmentId, tail!.fragmentId];
    if (continued) {
      expect(result.questions[0]!.regions.map(r => r.fragmentId)).toEqual(ids);
      expect(result.pending).toEqual([]);
    } else {
      expect(result.questions[0]!.regions).toEqual([]);
      expect(result.pending.map(r => r.fragmentId).sort()).toEqual(ids.sort());
      expect(result.pending.every(p => !!p.reason)).toBe(true);
    }
  });

  it('部分提取和完整提取来自同一张答题卡时，选完整副本且每题只出现一次', () => {
    const { page } = capture(3);
    const paper = page(1, 'paper');
    paper.extract([question(), question('2')]);
    const partial = page(2, 'answer_sheet', 1, 'same-sheet');
    const complete = page(3, 'answer_sheet', 1, 'same-sheet');
    partial.extract([work('12')], 'partial');
    const rows = complete.extract([work('12'), work('14', '2')]);
    const result = partial.read();
    expect(complete.read()).toEqual(result);
    expect(result.questions.flatMap(q => q.regions.map(r => r.fragmentId))).toEqual(rows.map(f => f.fragmentId));
    expect(result.pending).toEqual([]);
  });

  it('同一照片同时标原卷和答题卡，不得用自己的题干和草稿证明正式作答', () => {
    const { page } = capture();
    const paper = page(1, 'paper', 1, 'same-source');
    const sheet = page(2, 'answer_sheet', 1, 'same-source');
    for (const copy of [paper, sheet]) copy.extract([question(), work('试算 12')]);
    const result = sheet.read();
    expect(result.questions.flatMap(q => q.regions)).toEqual([]);
    expect(result.pending.length + result.issues.length).toBeGreaterThan(0);
  });

  it('相同请求键、来源哈希和题号不能越过学生或批次，来源转给另一学生后两种入口都要失效', () => {
    const key = randomUUID();
    const own = capture(2, 'alpha', key);
    const other = capture(2, 'beta', key);
    const paper = own.page(1, 'paper');
    paper.extract([question()]);
    const sheet = own.page(2, 'answer_sheet');
    sheet.extract([work('mine-only')]);
    const initial = sheet.read();
    expect(initial.questions[0]!.regions[0]!.text).toBe('mine-only');
    const foreign = other.page(2, 'answer_sheet');
    foreign.extract([work('foreign-only')]);
    const separate = capture().page(2, 'answer_sheet');
    separate.extract([work('other-capture-only')]);
    const single = capture(1).page(1, 'single');
    single.extract([question(), work('single-only')]);
    for (const id of [foreign.id, single.id, 'unknown']) expect(readIntakeResponses(own.store, id)).toBeNull();
    expect(paper.read()).toEqual(initial);
    expect(separate.read().questions).toEqual([]);
    db.prepare('UPDATE source_asset SET batch_id=? WHERE id=?').run(other.captureId, 'source-' + sheet.id);
    expect(readIntakeResponses(own.store, sheet.id)).toBeNull();
    expect(readIntakeResponses(other.store, sheet.id)).toBeNull();
    expect(JSON.stringify(paper.read())).not.toMatch(/mine-only|foreign-only|other-capture-only|single-only/);
  });

  it.each(['解绑', '同号移至另卷', '裁框变化', '新版本尚未关联'])('%s 后不把作答从旧提取结果恢复到目录或待定区', mode => {
    const { page, store } = capture();
    const paper = page(1, 'paper');
    paper.extract([question(), question('2')]);
    const sheet = page(2, 'answer_sheet');
    const [old, active] = sheet.extract([work('obsolete-only'), work('still-current', '2')]);
    const f = old!;
    const before = sheet.read();
    expect(before.questions[0]!.regions[0]!.fragmentId).toBe(f.fragmentId);
    const link = currentLink(store, f.fragmentId)!;
    if (mode === '解绑') store.linkFragment(f.fragmentId, 1, null, link.revision);
    else if (mode === '同号移至另卷') {
      const target = capture().page(2, 'answer_sheet').extract([work('other-capture-only')])[0]!;
      const to = currentLink(store, target.fragmentId)!;
      store.linkFragment(f.fragmentId, 1, { questionId: to.question_id!, attemptId: to.attempt_id }, link.revision);
    } else {
      store.putFragment({ ...f, revision: 2, box: { ...f.box, x: 0.1 } });
      if (mode === '裁框变化') {
        store.linkFragment(f.fragmentId, 2, { questionId: link.question_id!, attemptId: link.attempt_id }, link.revision);
      }
    }
    const result = paper.read();
    expect(result.snapshot).not.toBe(before.snapshot);
    expect(result.questions.flatMap(q => q.regions.map(r => r.fragmentId))).toEqual([active!.fragmentId]);
    expect(JSON.stringify(result)).not.toContain(f.text);
    expect(JSON.stringify(result)).not.toContain(f.fragmentId);
  });

  it.each(['来源过期', '提取版号过期', '解析失败', '提取中断'])('%s 时保留原图，旧作答不得藏在待定区', failure => {
    const { page, store } = capture();
    const paper = page(1, 'paper');
    paper.extract([question()]);
    const sheet = page(2, 'answer_sheet');
    const [old] = sheet.extract([work('stale-sheet')]);
    const before = paper.read();
    expect(before.questions[0]!.regions[0]!.fragmentId).toBe(old!.fragmentId);
    if (failure === '来源过期') db.prepare("UPDATE source_asset SET content_hash='new' WHERE id=?").run('source-' + sheet.id);
    if (failure === '提取版号过期') db.prepare('UPDATE material_asset SET revision=2 WHERE id=?').run(sheet.id);
    if (failure === '解析失败') db.prepare("UPDATE material_asset SET extraction_json='{' WHERE id=?").run(sheet.id);
    if (failure === '提取中断') {
      db.prepare(`INSERT INTO material_job(id,owner_id,request_id,kind,asset_id,state)
        VALUES ('stopped',?,?,'extract',?,'interrupted')`).run(store.studentId, randomUUID(), sheet.id);
    }
    const result = sheet.read();
    expect(result.snapshot).not.toBe(before.snapshot);
    expect(result.questions.flatMap(q => q.regions)).toEqual([]);
    expect(result.issues.length + result.questions.flatMap(q => q.issues).length).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toContain(old!.text);
    const source = readIntakePaper(store, paper.id)!.pages.find(p => p.assetId === sheet.id)!;
    expect(source.source).toContain('/s/materials/assets/' + sheet.id + '/image?');
  });

  it('重试尚未成功时不读新旧作答，同键重复提交只执行一次，成功后只认新片段', async () => {
    const { page, store } = capture();
    const paper = page(1, 'paper');
    paper.extract([question()]);
    const sheet = page(2, 'answer_sheet');
    const [prior] = sheet.extract([work('old-attempt')]);
    expect(paper.read().questions[0]!.regions[0]!.fragmentId).toBe(prior!.fragmentId);
    const insert = db.prepare(`INSERT INTO material_job(id,owner_id,request_id,kind,asset_id,state)
      VALUES (?,?,?,'extract',?,?)`);
    insert.run('earlier', store.studentId, randomUUID(), sheet.id, 'succeeded');
    insert.run('latest', store.studentId, randomUUID(), sheet.id, 'failed');
    const failed = sheet.read();
    expect(JSON.stringify(failed)).not.toContain('old-attempt');
    const dir = mkdtempSync(join(tmpdir(), 'sel-response-retry-'));
    const scheduler = new MobileRecognitionService(await MobileRecognitionStore.open(dir), {
      inventory: async () => { throw new Error('unexpected model call'); },
      recognizeQuestion: async () => { throw new Error('unexpected model call'); },
    });
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    try {
      const jobs = new MaterialJobs(store, scheduler, null);
      let executions = 0;
      jobs.register('extract', async () => {
        executions++;
        sheet.extract([work('new-attempt')]);
        await hold;
      });
      const key = randomUUID();
      jobs.retry('latest', key);
      await expect.poll(() => executions, { timeout: 5_000 }).toBe(1);
      expect(jobs.retry('latest', key).state).toBe('running');
      expect(JSON.stringify(paper.read())).not.toMatch(/old-attempt|new-attempt/);
      release();
      await expect.poll(() => jobs.get('latest')?.state, { timeout: 5_000 }).toBe('succeeded');
      expect(jobs.retry('latest', key).state).toBe('succeeded');
      expect(executions).toBe(1);
      expect(currentLink(store, prior!.fragmentId)?.question_id).toBeTruthy();
      const result = paper.read();
      expect(result.snapshot).not.toBe(failed.snapshot);
      expect(result.questions[0]!.regions).toMatchObject([{ kind: 'formal', text: 'new-attempt' }]);
      expect(JSON.stringify(result)).not.toContain('old-attempt');
    } finally {
      release();
      await scheduler.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('只有原卷草稿、批改与订正时，对应小问仍缺正式作答', () => {
    const { page } = capture();
    const paper = page(1, 'paper');
    paper.extract([question('1', '1. 已知正方形边长为 2。（1）求周长。（2）求面积。'),
      work('试算 8', '1', '(1)')]);
    expect(paper.read().questions.flatMap(q => q.regions).some(r => r.kind === 'formal')).toBe(false);
    const sheet = page(2, 'answer_sheet');
    sheet.extract([
      { role: 'teacher_mark', text: '×', subpart: '(1)' },
      { role: 'correction', text: '订正为 8', subpart: '(1)' },
      work('4', '1', '(2)'),
    ]);
    const [q] = paper.read().questions;
    expect(q!.missingParts).toEqual(['1']);
    expect(q!.regions.map(r => [r.kind, r.part])).toEqual(expect.arrayContaining([
      ['draft', '1'], ['mark', '1'], ['correction', '1'], ['formal', '2'],
    ]));
    expect(q!.regions).toHaveLength(4);
  });

  it('作答字段与明确写出的题号相冲突时，不按任意一边自动归题', () => {
    const { page } = capture();
    page(1, 'paper').extract([question(), question('2')]);
    const sheet = page(2, 'answer_sheet');
    const [mismatch] = sheet.extract([work('第２题：答案为 7', '1')]);
    const result = sheet.read();
    expect(result.questions.flatMap(q => q.regions)).toEqual([]);
    expect(result.pending).toMatchObject([{ fragmentId: mismatch!.fragmentId, reason: expect.any(String) }]);
  });

  it('只改作答文字后沿用来源，原卷和作答读取都换到同一个新快照及新裁图版本', () => {
    const { page, store } = capture();
    const paper = page(1, 'paper');
    paper.extract([question()]);
    const sheet = page(2, 'answer_sheet');
    const source = sheet.extract([work('old-transcription')])[0]!;
    const before = readIntakePaper(store, paper.id)!;
    expect(sheet.read().snapshot).toBe(before.snapshot);
    const link = currentLink(store, source.fragmentId)!;
    store.putFragment({ ...source, revision: 2, text: 'updated-transcription' });
    store.linkFragment(source.fragmentId, 2, { questionId: link.question_id!, attemptId: link.attempt_id }, link.revision);
    const result = paper.read();
    expect(result.snapshot).not.toBe(before.snapshot);
    expect(result.snapshot).toBe(readIntakePaper(store, sheet.id)!.snapshot);
    expect(result.questions[0]!.regions).toMatchObject([{
      fragmentId: source.fragmentId, assetId: source.assetId, text: 'updated-transcription', kind: 'formal',
    }]);
    const crop = new URL(result.questions[0]!.regions[0]!.crop, 'https://example.invalid');
    expect(crop.searchParams.get('revision')).toBe('2');
    expect(JSON.stringify(result)).not.toContain('old-transcription');
  });

  it('空框、题号占位、作图说明和否定描述不能算作答，保留单独的数字答案', () => {
    const { page } = capture();
    const paper = page(1, 'paper');
    paper.extract(['1', '2', '3', '4', '5', '6'].map(n => question(n)));
    const sheet = page(2, 'answer_sheet');
    const [numeric, ...blank] = sheet.extract([
      work('12'), work('', '2'), work('   ', '3'), work('第 4 题：', '4'),
      { role: 'diagram', number: '5', text: '未见学生手绘图形' },
      { role: 'diagram', number: '6', text: '请学生手绘三角形' },
    ]);
    const result = sheet.read();
    expect(result.questions.flatMap(q => q.regions)).toMatchObject([{
      kind: 'formal', fragmentId: numeric!.fragmentId, text: '12',
    }]);
    expect(result.pending.map(p => p.fragmentId).sort()).toEqual(blank.map(f => f.fragmentId).sort());
    for (const q of result.questions.slice(1)) expect(q.issues).toContain('missing_work');
  });

  it('续写缺失前一张答题卡时不独立算作完整作答', () => {
    const { page } = capture(3);
    page(1, 'paper').extract([question()]);
    const sheet = page(3, 'answer_sheet', 2);
    const [tail] = sheet.extract([work('（续上页）因此得 12')]);
    const result = sheet.read();
    expect(result.questions[0]!.regions).toEqual([]);
    expect(result.pending).toMatchObject([{ fragmentId: tail!.fragmentId, reason: expect.any(String) }]);
    expect(result.issues).toContain('missing_page');
  });

  it('同框手写包含两问，但标签只写第一问时，不得把第二问的内容一并归到第一问', () => {
    const { page } = capture();
    page(1, 'paper').extract([question('1', '1. 请计算。（1）求面积。（2）求周长。')]);
    const sheet = page(2, 'answer_sheet');
    const [mixed] = sheet.extract([work('（1）6；（2）7', '1', '(1)')]);
    const result = sheet.read();
    expect(result.questions[0]!.regions).toEqual([]);
    expect(result.questions[0]!.missingParts).toEqual(['1', '2']);
    expect(result.pending).toMatchObject([{ fragmentId: mixed!.fragmentId, reason: expect.any(String) }]);
  });

  it.each(['物理', 'Chemistry'])('同一份上传中，%s 答题卡不能给数学原题补齐作答或批改', subject => {
    const { page, store } = capture();
    const paper = page(1, 'paper');
    const [parent] = paper.extract([question()]);
    page(2, 'answer_sheet').extract([work('12'), { role: 'teacher_mark', text: '×' }], 'extracted', subject);
    const result = paper.read();
    expect(result.questions[0]?.regions).toEqual([]);
    expect(result.pending.map(f => f.reason)).toEqual(['subject_conflict', 'subject_conflict']);
    const q = readQuestion(store, currentLink(store, parent!.fragmentId)!.question_id!)!;
    const trace = candidateResponses(store, q);
    expect([...trace.work, ...trace.marks].every(row => row.pending)).toBe(true);
  });

  it.each(['teacher_mark', 'diagram'] as const)('把整题 %s 移到分问时保留待核裁图，撤销恢复原位置', role => {
    const { page, store } = capture();
    const paper = page(1, 'paper');
    paper.extract([question('1', '1. 按要求作图。（1）标出顶点。（2）求面积。')]);
    const [m, child] = page(2, 'answer_sheet').extract([
      { role, text: role === 'diagram' ? '学生手绘三角形' : '×' }, work('标记为 A', '1', '(1)')]);
    const target = currentLink(store, child!.fragmentId)!.question_id!;
    expect(target).not.toBe(currentLink(store, m!.fragmentId)!.question_id);
    const change = relink(store, {
      fragmentIds: [m!.fragmentId], target: { questionId: target, attemptId: null }, expectedRevision: linkRevision(store),
    });
    const index = paper.read();
    expect(index.questions[0]!.regions.map(r => r.fragmentId)).toEqual([child!.fragmentId]);
    expect(index.pending).toMatchObject([{ fragmentId: m!.fragmentId, reason: 'part_conflict', crop: expect.any(String) }]);
    const detail = candidateResponses(store, readQuestion(store, target)!);
    expect([...detail.work, ...detail.marks].filter(t => t.pending)).toMatchObject([{ pending: true, fragmentId: m!.fragmentId }]);
    undoLink(store, change.id, linkRevision(store));
    expect(paper.read().questions[0]!.regions.map(r => r.fragmentId)).toEqual([m!.fragmentId, child!.fragmentId]);
  });

  it('人工移到同号另一小问时，旧框不重新归回原问。撤销后目录和候选详情各恢复一次', () => {
    const { page, store } = capture();
    const original = page(1, 'paper');
    original.extract([question('1', '1. 计算下列两式。'),
      { ...question('1', '（1）计算 3 + 4。'), subpart: '(1)' },
      { ...question('1', '（2）计算 5 + 6。'), subpart: '(2)' }]);
    const sheet = page(2, 'answer_sheet');
    const [a, b] = sheet.extract([work('first-line', '1', '(1)'), work('second-line', '1', '(2)')]);
    const from = currentLink(store, a!.fragmentId)!, to = currentLink(store, b!.fragmentId)!;
    const detail = (id: string) => candidateResponses(store, readQuestion(store, id)!).work.map(t => t.text);
    expect(from.question_id).not.toBe(to.question_id);
    expect(detail(from.question_id!)).toEqual(['first-line']);
    const change = relink(store, {
      fragmentIds: [a!.fragmentId], target: { questionId: to.question_id!, attemptId: to.attempt_id },
      expectedRevision: linkRevision(store),
    });
    expect(JSON.stringify(original.read())).not.toContain('first-line');
    expect(original.read().issues).toContain('stale_region');
    expect(detail(to.question_id!)).toEqual(['second-line']);
    undoLink(store, change.id, linkRevision(store));
    expect(sheet.read().questions[0]!.regions.map(f => f.text)).toEqual(['first-line', 'second-line']);
    expect(detail(from.question_id!)).toEqual(['first-line']);
    expect(detail(to.question_id!)).toEqual(['second-line']);
  });

  it('整题候选保留正文开头的分问编号，只有作答的临时记录不吸收兄弟小问', () => {
    const { page, store } = capture();
    page(1, 'paper').extract([question('1', '1. 请计算。（1）求面积。（2）求周长。')]);
    const [one] = page(2, 'answer_sheet').extract([work('（1）面积为 12'), work('周长 14', '1', '(2)')]);
    const q = readQuestion(store, currentLink(store, one!.fragmentId)!.question_id!)!;
    expect(q.stem.some(f => f.role === 'question')).toBe(true);
    expect(candidateResponses(store, q).work).toMatchObject([
      { text: '（1）面积为 12', part: '1', pending: false }, { text: '周长 14', part: '2' },
    ]);
    expect(candidateResponses(store, { ...q, stem: [] }).work).toMatchObject([
      { text: '（1）面积为 12', part: '1', pending: false },
    ]);
  });

  it('整题候选聚合已核实分问，分问候选仍只展示自身', () => {
    const { page, store } = capture();
    const [parent] = page(1, 'paper').extract([question('1', '1. 按要求计算。（1）求面积。（2）求周长。')]);
    const [one] = page(2, 'answer_sheet').extract([work('12', '1', '(1)'), work('14', '1', '(2)')]);
    const show = (f: Fragment) => candidateResponses(store, readQuestion(store, currentLink(store, f.fragmentId)!.question_id!)!);
    expect(show(parent!).work).toMatchObject([{ text: '12', part: '1' }, { text: '14', part: '2' }]);
    expect(show(parent!).responseNotice).not.toContain('暂未核实');
    expect(show(one!).work).toMatchObject([{ text: '12', part: '1' }]);
  });

  it('只带本问续页链接的候选也能查看同一问的首页、草稿和批改，不能借同号吸收其他问', () => {
    const { page, store } = capture(3);
    page(1, 'paper').extract([question('1', '1. 按要求计算。（1）求面积。（2）求周长。'), work('试算', '1', '(1)')]);
    page(2, 'answer_sheet', 1).extract([work('先求底边', '1', '(1)'), work('周长', '1', '(2)')]);
    const [tail] = page(3, 'answer_sheet', 2).extract([work('续上页，计算面积', '1', '(1)'),
      { role: 'teacher_mark', text: '单位', subpart: '(1)' }]);
    const full = readQuestion(store, currentLink(store, tail!.fragmentId)!.question_id!)!;
    const isolated = { ...full, stem: [], teacherMarks: [], attempts: [{ ...full.attempts[0]!, fragments: [tail!] }] };
    const projected = candidateResponses(store, isolated);
    expect(projected.work.map(t => t.text)).toEqual(['试算', '先求底边', '续上页，计算面积']);
    expect(projected.marks.map(t => t.text)).toEqual(['单位']);
    expect(candidateResponses(store, { ...isolated, attempts: [] }).work).toEqual([]);
  });
});
