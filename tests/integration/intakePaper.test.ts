// #397. Real SQLite schema, reconciliation, link history and student-facing projection.
// Only the model's input/output is synthetic. No image bytes or model calls are needed.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SCHEMA_SQL } from '../../src/db/schema.js';
import type { LearningContext } from '../../src/learning/contracts.js';
import { saveManualAnswer } from '../../src/materials/answers.js';
import type { CaptureHints, Extraction, Fragment, Grade } from '../../src/materials/contracts.js';
import { MaterialJobs } from '../../src/materials/jobs.js';
import { linkRevision, relink } from '../../src/materials/links.js';
import { reconcileAsset } from '../../src/materials/matching.js';
import { readPaperCapture } from '../../src/materials/paperCapture.js';
import { currentLink, gradeBasis } from '../../src/materials/queries.js';
import { migrateMaterials } from '../../src/materials/schema.js';
import { MaterialStore } from '../../src/materials/store.js';
import { applyMaterialTextCorrection } from '../../src/materials/textCorrection.js';
import { MobileRecognitionService } from '../../src/mobile/service.js';
import { MobileRecognitionStore } from '../../src/mobile/store.js';
import { readIntakePaper } from '../../src/web/intakePaper.js';

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(SCHEMA_SQL);
  migrateMaterials(db);
  db.exec(`INSERT INTO student_profile(id,nickname,created_at) VALUES
    ('owner','Synthetic A',CURRENT_TIMESTAMP),('other','Synthetic B',CURRENT_TIMESTAMP)`);
});
afterEach(() => db.close());

type Row = Pick<Fragment, 'text'> & Partial<Fragment>;

function capture(count: number, studentId = 'owner', requestId: string = randomUUID()) {
  const store = new MaterialStore(db, studentId);
  const captureId = store.createCapture(requestId).id;
  db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES (?,?,CURRENT_TIMESTAMP)').run(captureId, studentId);
  db.prepare('UPDATE material_capture SET source_batch_id=? WHERE id=?').run(captureId, captureId);

  function photo(index: number, hints: CaptureHints = { captureMode: 'multi', pageCount: count, pageIndex: index, pageKind: 'paper' },
    originalPage = index) {
    const id = `${captureId}_p${index}`;
    const sourceHash = `hash-${originalPage}`; // Two upload slots can contain the exact same photo.
    db.prepare(`INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at)
      VALUES (?,?,'synthetic.jpg','image/jpeg',1,?,'/synthetic-only',CURRENT_TIMESTAMP)`).run(`src_${id}`, captureId, sourceHash);
    db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id,hints_json) VALUES (?,?,?,?,?)')
      .run(id, studentId, captureId, `src_${id}`, JSON.stringify(hints));

    function extract(rows: Row[] = [{ text: `${originalPage}. 计算 ${originalPage} + 3。` }], status = 'extracted') {
      const fragments = rows.map((row, order): Fragment => ({
        assetId: id, revision: 1, sourceHash, fragmentId: `${id}_r${order}`, order, role: 'question',
        box: { x: 0, y: order / rows.length, width: 0.8, height: 0.8 / rows.length }, requiresDiagram: false,
        number: String(originalPage), subpart: null, page: originalPage, check: 'passed', uncertainties: [], ...row,
      }));
      const extraction: Extraction = {
        assetId: id, revision: 1, fragments, warnings: ['internal-only-warning'], runs: [],
        document: { title: '合成练习', subject: '数学', page: originalPage, date: null, printedCode: null },
      };
      for (const f of fragments) store.putFragment(f);
      db.prepare('UPDATE material_asset SET extraction_json=?,status=? WHERE id=?').run(JSON.stringify(extraction), status, id);
      reconcileAsset(store, id);
      return fragments;
    }
    return { id, extract };
  }
  return { store, photo };
}

describe('#397 整卷目录的 SQLite 边界', () => {
  it('25 道原题通过实际对账和目录读取仍然逐一对应，卡上重复题号、小问和配图不增题', () => {
    const { store, photo } = capture(5);
    const numbers = Array.from({ length: 25 }, (_, i) => String(i + 1));
    const card = photo(5, { captureMode: 'multi', pageKind: 'answer_sheet', pageIndex: 5, pageCount: 5 });
    card.extract(numbers.flatMap((number): Row[] => [
      { number, text: number + '. 答题位置' }, { number, role: 'student_work', text: '合成笔迹' },
    ]));
    const originals = numbers.map(number => ({ number, text: number + '. 计算 ' + number + ' × 17。' }));
    photo(2).extract(originals.slice(8, 16));
    const last = photo(4);
    const end = last.extract([{ number: '25', text: '（2）求体积。', subpart: '(2)' }]);
    photo(1).extract(originals.slice(0, 8));
    const start = photo(3).extract([
      ...originals.slice(16, 24),
      { number: '25', text: '25. 如图，长方体的长、宽、高分别是 3、4、5。', requiresDiagram: true },
      { number: '25', text: '长方体', role: 'diagram' },
      { number: '25', text: '（1）求表面积。', subpart: '(1)' },
    ]);
    const result = readIntakePaper(store, card.id)!;
    expect(result.issues).toEqual([]);
    expect(result.pending).toEqual([]);
    expect(result.questions.map(q => q.number)).toEqual(numbers);
    expect(result.questions.slice(0, 24).map(q => q.stems.map(f => f.text)))
      .toEqual(originals.slice(0, 24).map(f => [f.text]));
    expect(result.questions[24]).toMatchObject({
      stems: [start[8], start[10], end[0]].map(f => ({ fragmentId: f!.fragmentId })),
      diagrams: [{ fragmentId: start[9]!.fragmentId }],
      parts: [{ key: '1', fragmentIds: [start[10]!.fragmentId] }, { key: '2', fragmentIds: [end[0]!.fragmentId] }],
      issues: [],
    });
    expect(readIntakePaper(store, last.id)).toEqual(result);
  });

  it('同一裁框内未标注小问字段时，依原文顺序保留父问、两个子问及各自出处', () => {
    const { store, photo } = capture(1);
    const p = photo(1);
    const text = '1. 已知矩形的两边长为3和4。（1）①求周长；②求面积。';
    const [source] = p.extract([{ text }]);
    const result = readIntakePaper(store, p.id)!;
    expect(result.pending).toEqual([]);
    expect(result.questions).toMatchObject([{
      number: '1',
      stems: [{ assetId: p.id, fragmentId: source!.fragmentId, subpart: null, text }],
      parts: ['1', '1.1', '1.2'].map(key => ({ key, fragmentIds: [source!.fragmentId] })),
      issues: [],
    }]);
  });

  it('相同原图先部分识别、再完整识别，两个入口都采用完整页且不重复生题', () => {
    const { store, photo } = capture(2);
    const partial = photo(1);
    const complete = photo(2, undefined, 1);
    const first = { number: '1', text: '1. 计算 2 + 5。', box: { x: 0, y: 0, width: 0.8, height: 0.4 } };
    partial.extract([first], 'partial');
    const sources = complete.extract([first, { number: '2', text: '2. 计算 5 × 7。' }]);
    const result = readIntakePaper(store, partial.id)!;
    expect(result.pages.map(p => [p.printedPage, p.status])).toEqual([[1, 'partial'], [1, 'ready']]);
    expect(result.issues).toContain('duplicate_page');
    expect(result.questions).toMatchObject(sources.map(f => ({
      number: f.number, stems: [{ assetId: complete.id, fragmentId: f.fragmentId, text: f.text }],
    })));
    expect(result.pending).toEqual([]);
    expect(readIntakePaper(store, complete.id)).toEqual(result);
  });

  it('相同请求键和照片哈希不串学生或批次，单页模式和旧照片没有整卷目录', () => {
    const key = randomUUID();
    const a = capture(1, 'owner', key);
    const b = capture(1, 'other', key);
    const anchor = a.photo(1);
    const foreign = b.photo(1);
    anchor.extract();
    foreign.extract([{ text: '1. other-owner-only' }]);
    capture(1).photo(1).extract([{ text: '1. other-capture-only' }]);
    expect(readPaperCapture(b.store, foreign.id)).toHaveLength(1);
    const mine = readIntakePaper(a.store, anchor.id)!;
    expect(mine.pages.map(p => p.assetId)).toEqual([anchor.id]);
    expect(mine.questions[0]!.stems[0]!.text).toBe('1. 计算 1 + 3。');
    const single = capture(1).photo(1, { captureMode: 'single' });
    const legacy = capture(1).photo(1, {});
    single.extract();
    legacy.extract();
    for (const id of [single.id, legacy.id, foreign.id, 'missing']) {
      expect(readPaperCapture(a.store, id)).toBeNull();
      expect(readIntakePaper(a.store, id)).toBeNull();
    }
  });

  it('历史来源照片被归入其他学生的批次后，不能从整卷或单张入口取回', () => {
    const { store, photo } = capture(2);
    const intact = photo(1), moved = photo(2);
    intact.extract();
    moved.extract([{ text: '2. foreign-only-stem' }]);
    db.exec("INSERT INTO source_batch(id,student_id,created_at) VALUES ('foreign-batch','other',CURRENT_TIMESTAMP)");
    db.prepare("UPDATE source_asset SET batch_id='foreign-batch' WHERE id=?").run(`src_${moved.id}`);
    expect(readIntakePaper(store, moved.id)).toBeNull();
    const result = readIntakePaper(store, intact.id)!;
    expect(result.pages.map(p => p.assetId)).toEqual([intact.id]);
    expect(result.issues).toContain('missing_page');
    expect(JSON.stringify(result)).not.toContain('foreign-only-stem');
  });

  it('乱序存入 15 页，从列表前八页、后七页或答题卡任一处进入都能看全卷', () => {
    const { store, photo } = capture(15);
    const pages = Array.from({ length: 15 }, (_, i) => 15 - i).map(i => {
      const p = photo(i, { captureMode: 'multi', pageCount: 15, pageIndex: i, pageKind: i === 15 ? 'answer_sheet' : 'paper' });
      p.extract();
      return p.id;
    }).reverse();
    const full = readIntakePaper(store, pages[0]!)!;
    expect(full.pages.map(p => p.assetId)).toEqual(pages);
    expect(full.questions.map(q => [q.number, q.stems.map(f => f.assetId)]))
      .toEqual(pages.slice(0, 14).map((id, i) => [String(i + 1), [id]]));
    expect(full.pages[14]).toMatchObject({ pageKind: 'answer_sheet', status: 'ready' });
    expect(readIntakePaper(store, pages[8]!)).toEqual(full);
    expect(readIntakePaper(store, pages[14]!)).toEqual(full);
  });

  it('学生只修改文字后展示最新文字和对应版本的裁图，不能读回旧快照', () => {
    const { store, photo } = capture(1);
    const p = photo(1);
    const original = p.extract()[0]!;
    const questionId = currentLink(store, original.fragmentId)!.question_id!;
    const before: LearningContext = {
      questionNumber: '1', questionText: original.text, subject: '数学', chapter: '', knowledgeTags: [],
      questionType: '计算', requiresDiagram: false, observations: [], uncertainties: [],
    };
    const revised = '1. 计算 1 + 8。';
    applyMaterialTextCorrection(store, questionId, before, { ...before, questionText: revised },
      [{ field: 'questionText', before: original.text, after: revised }]);
    expect(readPaperCapture(store, p.id)![0]!.fragments).toMatchObject([{ revision: 2, text: revised }]);
    const paper = readIntakePaper(store, p.id)!;
    expect(paper.pages[0]!.status).toBe('ready');
    const stem = paper.questions[0]!.stems[0]!;
    expect(stem.text).toBe(revised);
    const crop = new URL(stem.crop, 'https://synthetic.invalid');
    expect(crop.pathname).toBe(`/s/materials/fragments/${original.fragmentId}/crop`);
    expect(crop.searchParams.get('revision')).toBe('2');
    expect(JSON.stringify(paper)).not.toContain(original.text);
  });

  it.each(['解绑', '移到别题', '跨卷同号', '裁框改变', '新版尚未关联'])('%s后旧片段不再可见，同页其它题仍保留', action => {
    const { store, photo } = capture(1);
    const p = photo(1);
    const [first, second] = p.extract([{ text: '1. old-only' }, { number: '2', text: '2. 计算 2 + 4。' }]);
    const f = first!;
    const link = currentLink(store, f.fragmentId)!;
    if (action === '解绑') store.linkFragment(f.fragmentId, 1, null, link.revision);
    else if (action === '移到别题' || action === '跨卷同号') {
      const target = action === '跨卷同号' ? capture(1).photo(1).extract()[0]! : second!;
      relink(store, {
        fragmentIds: [f.fragmentId], expectedRevision: linkRevision(store),
        target: { questionId: currentLink(store, target.fragmentId)!.question_id!, attemptId: null },
      });
    } else {
      store.putFragment({ ...f, revision: 2, box: { ...f.box, x: 0.1 } });
      if (action === '裁框改变') store.linkFragment(f.fragmentId, 2, { questionId: link.question_id!, attemptId: null }, link.revision);
    }
    const result = readIntakePaper(store, p.id)!;
    expect(result.pages[0]!.status).toBe('partial');
    expect(result.issues).toContain('partial_page');
    expect(result.questions.map(q => q.number)).toEqual(['2']);
    expect(JSON.stringify(result)).not.toContain('old-only');
  });

  it('重提后历史片段和链接仍在数据库，旧题干和旧批注不参与本次归类', () => {
    const { store, photo } = capture(1);
    const p = photo(1, { captureMode: 'multi', pageIndex: 1, pageCount: 1 });
    const [old] = p.extract([{ text: '1. obsolete-only' }, { role: 'teacher_mark', text: 'old-mark-only' }]);
    p.extract([{ fragmentId: 'fresh', text: '1. 计算 12 + 34。' }]);
    expect(currentLink(store, old!.fragmentId)?.question_id).toBeTruthy();
    expect(readPaperCapture(store, p.id)).toMatchObject([{ pageKind: 'paper', fragments: [{ fragmentId: 'fresh' }] }]);
    const result = readIntakePaper(store, p.id)!;
    expect(result.questions).toMatchObject([{ number: '1', stems: [{ fragmentId: 'fresh' }] }]);
    expect(result.pending).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/obsolete-only|old-mark-only/);
  });

  it.each(['无结果', '损坏', '来源过期', '版本过期'])('%s的页可查看原图，不把过期题干混入其它页', failure => {
    const { store, photo } = capture(2);
    const good = photo(1), bad = photo(2);
    good.extract();
    bad.extract([{ text: '2. stale-only' }]);
    if (failure === '无结果') db.prepare("UPDATE material_asset SET status='saved',extraction_json=NULL WHERE id=?").run(bad.id);
    if (failure === '损坏') db.prepare("UPDATE material_asset SET extraction_json='{' WHERE id=?").run(bad.id);
    if (failure === '来源过期') db.prepare("UPDATE source_asset SET content_hash='changed' WHERE id=?").run(`src_${bad.id}`);
    if (failure === '版本过期') db.prepare('UPDATE material_asset SET revision=revision+1 WHERE id=?').run(bad.id);
    const result = readIntakePaper(store, bad.id)!;
    expect(result.pages.map(p => p.status)).toEqual(['ready', 'unavailable']);
    expect(result.pages[1]!.source).toContain(`/s/materials/assets/${bad.id}/image?`);
    expect(result.issues).toContain('unavailable_page');
    expect(result.questions.map(q => q.number)).toEqual(['1']);
    expect(JSON.stringify(result)).not.toContain('stale-only');
  });

  it.each(['queued', 'running', 'interrupted', 'stale'])('提取任务为 %s 时不能继续显示缓存中的旧题干', state => {
    const { store, photo } = capture(1);
    const p = photo(1);
    p.extract();
    db.prepare(`INSERT INTO material_job(id,owner_id,request_id,kind,asset_id,state)
      VALUES ('pending',?,?,'extract',?,?)`).run(store.studentId, randomUUID(), p.id, state);
    expect(readIntakePaper(store, p.id)).toMatchObject({
      pages: [{ status: 'unavailable' }], questions: [], pending: [],
    });
  });

  it('部分提取成功时保留已读题目，剔除校验已否定的标题，内部错误不下发', () => {
    const { store, photo } = capture(1);
    const p = photo(1);
    p.extract([
      { text: '1. 计算 3 + 7。' },
      { number: '2', text: '2. rejected-only', check: 'failed', uncertainties: ['role_mismatch'] },
    ], 'partial');
    const result = readIntakePaper(store, p.id)!;
    expect(result.pages[0]!.status).toBe('partial');
    expect(result.questions.map(q => q.number)).toEqual(['1']);
    expect(result.issues).toContain('partial_page');
    expect(JSON.stringify(result)).not.toMatch(/rejected-only|role_mismatch|internal-only-warning/);
  });

  it('最新提取失败时隐藏旧结果，用同一请求键重试只执行一次，恢复后整卷无重复', async () => {
    const { store, photo } = capture(2);
    const one = photo(1), two = photo(2);
    one.extract();
    two.extract([{ text: '2. stale-only' }]);
    const insert = db.prepare(`INSERT INTO material_job(id,owner_id,request_id,kind,asset_id,state)
      VALUES (?,?,?,'extract',?,?)`);
    insert.run('previous', store.studentId, randomUUID(), two.id, 'succeeded');
    insert.run('latest', store.studentId, randomUUID(), two.id, 'failed');
    const failed = readIntakePaper(store, one.id)!;
    expect(failed.pages.map(p => p.status)).toEqual(['ready', 'unavailable']);
    expect(failed.questions.map(q => q.number)).toEqual(['1']);
    expect(JSON.stringify(failed)).not.toContain('stale-only');

    const dir = mkdtempSync(join(tmpdir(), 'sel-paper-retry-'));
    const scheduler = new MobileRecognitionService(await MobileRecognitionStore.open(dir), {
      inventory: async () => { throw new Error('unexpected model call'); },
      recognizeQuestion: async () => { throw new Error('unexpected model call'); },
    });
    try {
      const jobs = new MaterialJobs(store, scheduler, null);
      let executions = 0;
      jobs.register('extract', async () => {
        executions++;
        two.extract([{ text: '2. 计算 5 + 8。', fragmentId: 'retried' }]);
      });
      const key = randomUUID();
      jobs.retry('latest', key);
      jobs.retry('latest', key);
      await expect.poll(() => jobs.get('latest')?.state).toBe('succeeded');
      expect(jobs.retry('latest', key).state).toBe('succeeded');
      expect(jobs.execution('latest').retryRequestIds).toEqual([key]);
      expect(executions).toBe(1);
      const recovered = readIntakePaper(store, one.id)!;
      expect(recovered.pages.map(p => p.status)).toEqual(['ready', 'ready']);
      expect(recovered.questions).toMatchObject([{ number: '1' }, { number: '2', stems: [{ fragmentId: 'retried' }] }]);
      expect(readIntakePaper(store, two.id)).toEqual(recovered);
      expect(JSON.stringify(recovered)).not.toContain('stale-only');
    } finally {
      await scheduler.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('目录可在 SQLite 只读模式下重复读取，不泄漏或修改作答、答案、批改和判分', () => {
    const { store, photo } = capture(2);
    const paper = photo(1);
    const sheet = photo(2, { captureMode: 'multi', pageCount: 2, pageIndex: 2, pageKind: 'answer_sheet' });
    const [stem] = paper.extract([{ text: '1. 计算 1 + 3。', check: 'low', uncertainties: ['internal-only-detail'] }]);
    const [work] = sheet.extract([
      { number: '1', role: 'student_work', text: 'student-only-work' },
      { number: '1', role: 'teacher_mark', text: 'teacher-only-mark' },
    ]);
    const link = currentLink(store, work!.fragmentId)!;
    const questionId = link.question_id!, attemptId = link.attempt_id!;
    expect(currentLink(store, stem!.fragmentId)?.question_id).toBe(questionId);
    const answer = saveManualAnswer(store, {
      questionId, subpart: null, text: 'reference-only-answer', claimedSource: null,
      expectedRevision: store.getQuestion(questionId)!.revision,
    });
    const basis = gradeBasis(store, questionId, attemptId, [answer.id]);
    const grade: Grade = {
      id: 'grade', attemptId, answerIds: [answer.id], basisKey: basis.basisKey, result: 'partial',
      findings: [{ fragmentIds: [work!.fragmentId], text: 'grade-only-finding' }], score: { earned: 1, total: 2, rubricFragmentIds: [] },
      stale: false,
      run: { stage: 'material_grade', model: 'internal-only-model', durationMs: 0, promptTokens: null,
        completionTokens: null, maxTokens: 50, thinking: false, promptVersion: 'synthetic' },
    };
    db.prepare(`INSERT INTO material_grade(id,owner_id,attempt_id,basis_key,dependencies_json,content_json)
      VALUES (?,?,?,?,?,?)`).run(grade.id, store.studentId, attemptId, grade.basisKey, JSON.stringify(basis.dependencies), JSON.stringify(grade));
    const before = store.getQuestion(questionId)!;
    expect(before.grades).toEqual([grade]);
    expect(before.attempts[0]?.fragments[0]?.text).toBe('student-only-work');
    expect(before.teacherMarks[0]?.text).toBe('teacher-only-mark');
    expect(before.answers[0]?.text).toBe('reference-only-answer');
    const changes = () => db.prepare('SELECT total_changes() AS n').get();
    const baseline = changes();
    db.exec('PRAGMA query_only=ON');
    const result = readIntakePaper(store, paper.id)!;
    expect(readIntakePaper(store, sheet.id)).toEqual(result);
    expect(result.questions).toMatchObject([{ number: '1', stems: [{ check: 'low', uncertain: true }] }]);
    expect(JSON.stringify(result)).not.toMatch(/student-only|teacher-only|reference-only|grade-only|internal-only/);
    expect(store.getQuestion(questionId)).toEqual(before);
    expect(changes()).toEqual(baseline);
  });
});
