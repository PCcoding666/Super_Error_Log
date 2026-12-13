import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { SCHEMA_SQL } from '../../src/db/schema.js';
import { newId } from '../../src/db/connection.js';
import { migrateMaterials } from '../../src/materials/schema.js';
import { MaterialStore } from '../../src/materials/store.js';
import { MaterialJobs } from '../../src/materials/jobs.js';
import { MaterialUploads } from '../../src/materials/uploads.js';
import { extractMaterial } from '../../src/materials/extraction.js';
import { generateAnswer, requestAnswers } from '../../src/materials/answers.js';
import { gradeQuestion, intakeVerdict } from '../../src/materials/grading.js';
import { assembledQuestionTexts } from '../../src/materials/answerSheet.js';
import { includeQuestions, questionIntakeVerdict } from '../../src/materials/learning.js';
import { MobileRecognitionService } from '../../src/mobile/service.js';
import { MobileRecognitionStore } from '../../src/mobile/store.js';
import { AdmissionController } from '../../src/mobile/admission.js';
import type { CaptureHints, Extraction, Fragment } from '../../src/materials/contracts.js';
import type { MaterialUploads as Uploads } from '../../src/materials/uploads.js';
import { buildIntakeGroups } from '../../src/web/intakeGroups.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'answer-sheet-'));
  const db = new DatabaseSync(path.join(dir, 'app.db'));
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(SCHEMA_SQL);
  migrateMaterials(db);
  db.exec("INSERT INTO student_profile(id,nickname,created_at) VALUES ('student','Synthetic','2026-10-20')");
  const store = new MaterialStore(db, 'student');
  const captureId = store.createCapture(randomUUID()).id;
  const admission = new AdmissionController({ jobCapacity: 4, diskProbe: async () => 10n ** 12n });
  const scheduler = new MobileRecognitionService(await MobileRecognitionStore.open(dir), { inventory: async () => ({ candidates: [], warnings: [], capacityReached: false }), recognizeQuestion: async () => { throw new Error('unused'); } });
  scheduler.useAdmission(admission);
  const jobs = new MaterialJobs(store, scheduler, admission);
  const uploads = new MaterialUploads(store, jobs, admission);
  await uploads.initialize();
  cleanups.push(async () => { await scheduler.stop(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const jpeg = (color: string) => sharp({ create: { width: 32, height: 24, channels: 3, background: color } }).jpeg().toBuffer();
  return { db, store, jobs, uploads, captureId, jpeg };
}

function fragment(uploads: Uploads, assetId: string, role: Fragment['role'], text: string, number: string, subpart: string | null, order: number): Fragment {
  return {
    assetId, fragmentId: newId('mfr'), revision: 1, sourceHash: uploads.source(assetId).sourceHash,
    box: { x: 0, y: order / 8, width: 1, height: 1 / 8 }, role, text, number, subpart, page: 1, order,
    requiresDiagram: false, check: 'passed', uncertainties: [],
  };
}

function extraction(assetId: string, fragments: Fragment[], page: number): Extraction {
  return { assetId, revision: 1, document: { title: null, subject: '数学', date: null, printedCode: null, page }, fragments, warnings: [], runs: [] };
}

describe('answer sheet joined to paper subparts', () => {
  it('assembles each marked blank with its stem, and leaves an unmatched number visible', async () => {
    const f = await fixture();
    const sheetHints: CaptureHints = { captureMode: 'multi', pageIndex: 1, pageCount: 3, pageKind: 'answer_sheet' };
    const paper6Hints: CaptureHints = { captureMode: 'multi', pageIndex: 2, pageCount: 3, pageKind: 'paper' };
    const paper7Hints: CaptureHints = { captureMode: 'multi', pageIndex: 3, pageCount: 3, pageKind: 'paper' };
    const sheet = await f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: 'sheet.jpg', bytes: await f.jpeg('#eee'), hints: sheetHints });
    const paper6 = await f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: 'p6.jpg', bytes: await f.jpeg('#ddd'), hints: paper6Hints });
    const paper7 = await f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: 'p7.jpg', bytes: await f.jpeg('#ccc'), hints: paper7Hints });
    const sheetExtraction = extraction(sheet.assetId, [
      fragment(f.uploads, sheet.assetId, 'teacher_mark', '×', '16', '(2)', 0),
      fragment(f.uploads, sheet.assetId, 'student_work', '合成作答甲', '16', '(2)', 1),
      fragment(f.uploads, sheet.assetId, 'teacher_mark', '√', '16', '(1)', 2),
      fragment(f.uploads, sheet.assetId, 'student_work', '合成作答乙', '16', '(1)', 3),
      fragment(f.uploads, sheet.assetId, 'teacher_mark', '-2', '17', '(2)', 4),
      fragment(f.uploads, sheet.assetId, 'student_work', '合成作答丙', '17', '(2)', 5),
      fragment(f.uploads, sheet.assetId, 'teacher_mark', '×', '99', null, 6),
      fragment(f.uploads, sheet.assetId, 'student_work', '没有题干的作答', '99', null, 7),
    ], 1);
    const page6 = extraction(paper6.assetId, [
      fragment(f.uploads, paper6.assetId, 'question', '合成大题 16 的共用题干。', '16', null, 0),
      fragment(f.uploads, paper6.assetId, 'question', '合成小问 16(1) 的题干。', '16', '(1)', 1),
      fragment(f.uploads, paper6.assetId, 'question', '合成小问 16(2) 的题干。', '16', '(2)', 2),
    ], 6);
    const page7 = extraction(paper7.assetId, [
      fragment(f.uploads, paper7.assetId, 'diagram', '合成小问 16(2) 的图', '16', '(2)', 0),
      fragment(f.uploads, paper7.assetId, 'question', '合成小问 17(2) 的题干。', '17', '(2)', 1),
    ], 7);
    await extractMaterial(f.store, { extract: async () => ({ ...sheetExtraction, set: [sheetExtraction, page6, page7] }) }, sheet.job.id, new AbortController().signal);
    const questions = f.store.listQuestions();
    const by = (number: string, subpart: string | null) => questions.find(question => question.number === number && (question.stem.find(item => item.role === 'question')?.subpart ?? question.teacherMarks[0]?.subpart ?? null) === subpart);
    const wrong = by('16', '(2)')!;
    const right = by('16', '(1)')!;
    const partial = by('17', '(2)')!;
    const missing = by('99', null)!;
    const parent = by('16', null)!;
    expect(wrong.teacherMarks.map(mark => mark.text)).toEqual(['×']);
    expect(wrong.attempts.flatMap(attempt => attempt.fragments).map(item => item.text)).toEqual(['合成作答甲']);
    expect(wrong.stem.some(item => item.role === 'diagram' && item.text.includes('16(2)'))).toBe(true);
    expect(assembledQuestionTexts(f.store, wrong)).toEqual(['合成大题 16 的共用题干。', '合成小问 16(2) 的题干。']);
    expect(questionIntakeVerdict(f.store, wrong)).toEqual({ verdict: 'wrong', preselected: true });
    expect(questionIntakeVerdict(f.store, right)).toEqual({ verdict: 'right', preselected: false });
    expect(questionIntakeVerdict(f.store, partial)).toEqual({ verdict: 'partial', preselected: true });
    expect(questionIntakeVerdict(f.store, missing)).toEqual({ verdict: 'confirm', preselected: false });
    expect(missing.stem.some(item => item.role === 'question')).toBe(false);
    expect(wrong.itemId).toBeNull();
    expect(right.itemId).toBeNull();
    expect(parent.itemId).toBeNull();
    const groups = buildIntakeGroups(f.store, questions, [], new Map());
    const card16 = groups.find(group => group.title === '第 16 题')!;
    expect(card16.status).toBe('答题卡 + 试卷第 6、7 页');
    expect(card16.candidates.map(candidate => candidate.verdict)).toEqual(['wrong', 'right']);
    expect(card16.candidates.map(candidate => candidate.preselected)).toEqual([true, false]);
    expect(card16.candidates.map(candidate => candidate.label)).toEqual(['(2)', '(1)']);
    expect(card16.thumbs.map(thumb => thumb.pageKind)).toEqual(['answer_sheet', 'paper', 'paper']);
    expect(groups.find(group => group.title === '第 99 题')?.candidates[0]?.excerpt).toBe('题干不在上传的页面里');
    expect(groups.some(group => group.candidates.some(candidate => candidate.excerpt.includes('共用题干')))).toBe(false);
  });

  it('does not join a mark when two stems share a number and subpart', async () => {
    const f = await fixture();
    const hints = (pageIndex: number, pageKind: CaptureHints['pageKind']): CaptureHints => ({ captureMode: 'multi', pageIndex, pageCount: 3, pageKind });
    const sheet = await f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: 'sheet.jpg', bytes: await f.jpeg('#111'), hints: hints(1, 'answer_sheet') });
    const first = await f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: 'a.jpg', bytes: await f.jpeg('#222'), hints: hints(2, 'paper') });
    const second = await f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: 'b.jpg', bytes: await f.jpeg('#333'), hints: hints(3, 'paper') });
    const sheetExtraction = extraction(sheet.assetId, [fragment(f.uploads, sheet.assetId, 'teacher_mark', '×', '3', '(1)', 0)], 1);
    const left = extraction(first.assetId, [fragment(f.uploads, first.assetId, 'question', '合成题干甲', '3', '(1)', 0)], 1);
    const right = extraction(second.assetId, [fragment(f.uploads, second.assetId, 'question', '合成题干乙', '3', '(1)', 0)], 2);
    await extractMaterial(f.store, { extract: async () => ({ ...sheetExtraction, set: [left, right, sheetExtraction] }) }, sheet.job.id, new AbortController().signal);
    const questions = f.store.listQuestions();
    const holdingMark = questions.filter(question => question.teacherMarks.some(mark => mark.text === '×'));
    expect(holdingMark).toHaveLength(1);
    expect(holdingMark[0]!.stem.some(item => item.role === 'question')).toBe(false);
    expect(questions.filter(question => question.stem.some(item => item.role === 'question')).every(question => question.teacherMarks.length === 0)).toBe(true);
    expect(buildIntakeGroups(f.store, questions, [], new Map()).some(group => group.candidates.some(candidate => candidate.excerpt === '题干不在上传的页面里'))).toBe(true);
  });

  it('#216: a cross on a same-page worksheet is offered preselected; only an explicit pick files it', async () => {
    const f = await fixture();
    const paper = await f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: 'one.jpg', bytes: await f.jpeg('#fff'), hints: { captureMode: 'single' } });
    const stem = fragment(f.uploads, paper.assetId, 'question', '1. 合成单页题干。', '1', null, 0);
    const mark = fragment(f.uploads, paper.assetId, 'teacher_mark', '×', '1', null, 1);
    await extractMaterial(f.store, { extract: async () => extraction(paper.assetId, [stem, mark], 1) }, paper.job.id, new AbortController().signal);
    const questions = f.store.listQuestions();
    expect(questions).toHaveLength(1);
    // #216: the cross no longer files by itself; the question waits, preselected, for the student.
    expect(questions[0]!.itemId).toBeNull();
    expect(questions[0]!.teacherMarks.map(item => item.text)).toEqual(['×']);
    expect(questionIntakeVerdict(f.store, questions[0]!)).toEqual({ verdict: 'wrong', preselected: true });
    expect(includeQuestions(f.store, [{ questionId: questions[0]!.id, revision: questions[0]!.revision }])).toEqual({ included: 1, skipped: 0 });
    expect(f.store.getQuestion(questions[0]!.id)!.itemId).toBeTruthy();
    expect(buildIntakeGroups(f.store, f.store.listQuestions(), [], new Map())).toEqual([]);
  });

  it('auto-grades unmarked paper + answer_sheet sets with context stems, parent-only stems, sheet-over-scratch work, and unanswered answers', async () => {
    const f = await fixture();
    const answerRun = { stage: 'material_answer' as const, model: 'synthetic', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 100, thinking: false as const, promptVersion: 'test' };
    const gradeRun = { stage: 'material_grade' as const, model: 'synthetic', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 100, thinking: false as const, promptVersion: 'test' };
    const seenStems = new Map<string, string[]>();
    const seenWork = new Map<string, string[]>();
    const provider = {
      answer: async (input: { fragments: Fragment[] }) => ({ text: '合成参考答案：42', fragmentIds: input.fragments.map(item => item.fragmentId), run: answerRun }),
      grade: async (input: { questionId: string; stem: Fragment[]; work: Fragment[] }) => {
        seenStems.set(input.questionId, input.stem.map(item => item.text));
        seenWork.set(input.questionId, input.work.map(item => item.text));
        const text = input.work.map(item => item.text).join('\n');
        const result = text.includes('WRONG') ? 'incorrect' as const : text.includes('PARTIAL') ? 'partial' as const : text.includes('RIGHT') ? 'correct' as const : 'uncertain' as const;
        return { result, findings: [{ fragmentIds: input.work.map(item => item.fragmentId), text: '合成核对依据。' }], score: null, run: gradeRun };
      },
    };
    f.jobs.register('grade', (id, signal) => gradeQuestion(f.store, provider, id, signal));
    f.jobs.register('answer', (id, signal) => generateAnswer(f.store, provider, id, signal));

    const sheet = await f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: 'sheet.jpg', bytes: await f.jpeg('#eee'), hints: { captureMode: 'multi', pageIndex: 1, pageCount: 2, pageKind: 'answer_sheet' } });
    const paper = await f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: 'paper.jpg', bytes: await f.jpeg('#ddd'), hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'paper' } });

    const sheetExtraction = extraction(sheet.assetId, [
      // Q16: shared parent stem + separate subpart stems on paper
      fragment(f.uploads, sheet.assetId, 'student_work', 'RIGHT 16(1)', '16', '(1)', 0),
      fragment(f.uploads, sheet.assetId, 'student_work', 'WRONG 16(2)', '16', '(2)', 1),
      // Q17: paper has ONLY a single parent stem (subpart: null), answer sheet splits into (1)/(2)
      fragment(f.uploads, sheet.assetId, 'student_work', 'WRONG 17(1)', '17', '(1)', 2),
      fragment(f.uploads, sheet.assetId, 'student_work', 'RIGHT 17(2)', '17', '(2)', 3),
      // Q18: paper has scratch work (RIGHT), answer sheet has formal work (WRONG) — sheet must win
      fragment(f.uploads, sheet.assetId, 'student_work', 'WRONG formal sheet work', '18', null, 4),
      // Q99: no stem anywhere on paper — stays unmatched and ungraded
      fragment(f.uploads, sheet.assetId, 'student_work', 'WRONG orphan', '99', null, 5),
    ], 1);
    const paperExtraction = extraction(paper.assetId, [
      fragment(f.uploads, paper.assetId, 'question', '16. 合成大题共用条件。', '16', null, 0),
      fragment(f.uploads, paper.assetId, 'question', '(1) 合成小问一。', '16', '(1)', 1),
      fragment(f.uploads, paper.assetId, 'question', '(2) 合成小问二。', '16', '(2)', 2),
      fragment(f.uploads, paper.assetId, 'question', '17. 合成总题干：(1) 求值；(2) 证明。', '17', null, 3),
      fragment(f.uploads, paper.assetId, 'question', '18. 合成草稿对比题。', '18', null, 4),
      fragment(f.uploads, paper.assetId, 'student_work', 'RIGHT scratch paper work', '18', null, 5),
      // Q19: completely unanswered on both paper and answer sheet
      fragment(f.uploads, paper.assetId, 'question', '19. 合成空白未作答题。', '19', null, 6),
    ], 2);

    f.jobs.register('extract', (id, signal) => extractMaterial(f.store, {
      extract: async () => ({ ...sheetExtraction, set: [sheetExtraction, paperExtraction] }),
    }, id, signal, undefined, f.jobs));
    await f.jobs.resume();
    await expect.poll(() => JSON.stringify(f.db.prepare('SELECT state FROM material_job WHERE id=?').get(sheet.job.id)), { timeout: 5_000 }).toBe(JSON.stringify({ state: 'succeeded' }));
    // 5 answered paired questions get graded (16(1), 16(2), 17(1), 17(2), 18); 1 unanswered question (19) gets reference answer only.
    await expect.poll(() => f.db.prepare("SELECT count(*) n FROM material_job WHERE kind='grade' AND state='succeeded'").get(), { timeout: 5_000 }).toEqual({ n: 5 });
    await expect.poll(() => f.db.prepare("SELECT count(*) n FROM material_job WHERE kind='answer' AND state='succeeded'").get(), { timeout: 5_000 }).toEqual({ n: 1 });

    const questions = f.store.listQuestions();
    const by = (number: string, subpart: string | null) => questions.find(question =>
      question.number === number
      && ((question.stem.find(item => item.role === 'question')?.subpart ?? question.attempts.flatMap(a => a.fragments)[0]?.subpart ?? null) === subpart),
    );
    const q16_1 = by('16', '(1)')!;
    const q16_2 = by('16', '(2)')!;
    const q17_1 = by('17', '(1)')!;
    const q17_2 = by('17', '(2)')!;
    const q18 = by('18', null)!;
    const q19 = by('19', null)!;
    const q99 = by('99', null)!;

    // Q16(2) received both the shared parent stem and its own subpart stem.
    expect(seenStems.get(q16_2.id)).toEqual(['16. 合成大题共用条件。', '(2) 合成小问二。']);
    expect(intakeVerdict(q16_2, f.store)).toEqual({ verdict: 'wrong', preselected: true });
    expect(intakeVerdict(q16_1, f.store)).toEqual({ verdict: 'right', preselected: false });

    // Q17(1)/(2) inherited the parent-only stem, got graded, show real excerpts, and can be filed.
    expect(seenStems.get(q17_1.id)).toEqual(['17. 合成总题干：(1) 求值；(2) 证明。']);
    expect(intakeVerdict(q17_1, f.store)).toEqual({ verdict: 'wrong', preselected: true });
    expect(intakeVerdict(q17_2, f.store)).toEqual({ verdict: 'right', preselected: false });

    // Q18 merged paper scratch + sheet formal work into 2 attempts, and graded the answer-sheet work.
    expect(q18.unresolved).toEqual([]);
    expect(q18.attempts).toHaveLength(2);
    expect(seenWork.get(q18.id)).toEqual(['WRONG formal sheet work']);
    expect(intakeVerdict(q18, f.store)).toEqual({ verdict: 'wrong', preselected: true });

    // Q19 was not graded, is flagged unanswered, not preselected, and has an AI reference answer.
    expect(intakeVerdict(q19, f.store)).toEqual({ verdict: 'confirm', preselected: false, unanswered: true });
    expect(q19.grades).toEqual([]);
    expect(q19.answers).toEqual([expect.objectContaining({ source: 'ai', text: '合成参考答案：42' })]);

    // Q99 still has no stem and is not graded.
    expect(intakeVerdict(q99, f.store)).toEqual({ verdict: 'confirm', preselected: false });
    expect(q99.grades).toEqual([]);

    const groups = buildIntakeGroups(f.store, questions, [], new Map());
    const card16 = groups.find(group => group.title === '第 16 题')!;
    expect(card16.candidates.map(c => ({ label: c.label, verdict: c.verdict, preselected: c.preselected }))).toEqual([
      { label: '(2)', verdict: 'wrong', preselected: true },
      { label: '(1)', verdict: 'right', preselected: false },
    ]);
    const card17 = groups.find(group => group.title === '第 17 题')!;
    expect(card17.candidates[0]).toMatchObject({ label: '(1)', verdict: 'wrong', preselected: true });
    expect(card17.candidates[0]!.excerpt).toContain('合成总题干');
    const card19 = groups.find(group => group.title === '第 19 题')!;
    expect(card19.candidates[0]).toMatchObject({ verdict: 'confirm', preselected: false, unanswered: true });
    expect(groups.find(group => group.title === '第 99 题')?.candidates[0]?.excerpt).toBe('题干不在上传的页面里');

    // Filing Q17(1) (parent-only stem) succeeds and creates an error_item with the parent stem text.
    expect(includeQuestions(f.store, [{ questionId: q17_1.id, revision: q17_1.revision }])).toEqual({ included: 1, skipped: 0 });
    expect(f.store.getQuestion(q17_1.id)!.itemId).toBeTruthy();

    // Editing the shared parent context stem of Q16 invalidates Q16(2)'s inherited answer & grade immediately.
    const parent16 = by('16', null)!;
    const parentStem = parent16.stem.find(item => item.role === 'question')!;
    const revisedParentStem = { ...parentStem, revision: parentStem.revision + 1, text: '16. 修订后的共用条件。' };
    f.store.putFragment(revisedParentStem);
    f.store.linkFragment(revisedParentStem.fragmentId, revisedParentStem.revision, { questionId: parent16.id, attemptId: null });
    const afterEdit = f.store.getQuestion(q16_2.id)!;
    expect(afterEdit.grades.every(grade => grade.stale)).toBe(true);
    expect(afterEdit.answers.every(answer => answer.stale)).toBe(true);
    expect(intakeVerdict(afterEdit, f.store)).toEqual({ verdict: 'confirm', preselected: false });
  });

  it('does not fall back to paper scratch work when the formal answer-sheet attempt is unreadable, and does not label unreadable work unanswered', async () => {
    const f = await fixture();
    const answerRun = { stage: 'material_answer' as const, model: 'synthetic', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 100, thinking: false as const, promptVersion: 'test' };
    const gradeRun = { stage: 'material_grade' as const, model: 'synthetic', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 100, thinking: false as const, promptVersion: 'test' };
    const provider = {
      answer: async (input: { fragments: Fragment[] }) => ({ text: '合成参考答案', fragmentIds: input.fragments.map(item => item.fragmentId), run: answerRun }),
      grade: async () => { throw new Error('must not grade scratch work when formal sheet work is unreadable'); },
    };
    f.jobs.register('grade', (id, signal) => gradeQuestion(f.store, provider, id, signal));
    f.jobs.register('answer', (id, signal) => generateAnswer(f.store, provider, id, signal));

    const sheet = await f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: 'sheet.jpg', bytes: await f.jpeg('#eee'), hints: { captureMode: 'multi', pageIndex: 1, pageCount: 2, pageKind: 'answer_sheet' } });
    const paper = await f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: 'paper.jpg', bytes: await f.jpeg('#ddd'), hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'paper' } });

    const sheetExtraction = extraction(sheet.assetId, [
      { ...fragment(f.uploads, sheet.assetId, 'student_work', '', '18', null, 0), check: 'failed' },
    ], 1);
    const paperExtraction = extraction(paper.assetId, [
      fragment(f.uploads, paper.assetId, 'question', '18. 合成草稿与模糊答题卡题。', '18', null, 0),
      fragment(f.uploads, paper.assetId, 'student_work', 'WRONG readable paper scratch', '18', null, 1),
    ], 2);

    f.jobs.register('extract', (id, signal) => extractMaterial(f.store, {
      extract: async () => ({ ...sheetExtraction, set: [sheetExtraction, paperExtraction] }),
    }, id, signal, undefined, f.jobs));
    await f.jobs.resume();
    await expect.poll(() => JSON.stringify(f.db.prepare('SELECT state FROM material_job WHERE id=?').get(sheet.job.id)), { timeout: 5_000 }).toBe(JSON.stringify({ state: 'succeeded' }));

    expect(f.db.prepare("SELECT count(*) n FROM material_job WHERE kind IN ('grade','answer')").get()).toEqual({ n: 0 });
    const q18 = f.store.listQuestions().find(item => item.number === '18')!;
    expect(intakeVerdict(q18, f.store)).toEqual({ verdict: 'confirm', preselected: false });
  });

  it('rejects manual and intake answer/grade when a paired parent stem failed inspection or is missing a required diagram', async () => {
    const f = await fixture();
    const answerRun = { stage: 'material_answer' as const, model: 'synthetic', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 100, thinking: false as const, promptVersion: 'test' };
    const provider = {
      answer: async (input: { fragments: Fragment[] }) => ({ text: '合成参考答案', fragmentIds: input.fragments.map(item => item.fragmentId), run: answerRun }),
      grade: async () => { throw new Error('must not grade when parent stem is unverified or missing diagram'); },
    };
    f.jobs.register('grade', (id, signal) => gradeQuestion(f.store, provider, id, signal));
    f.jobs.register('answer', (id, signal) => generateAnswer(f.store, provider, id, signal));

    const sheet = await f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: 'sheet.jpg', bytes: await f.jpeg('#eee'), hints: { captureMode: 'multi', pageIndex: 1, pageCount: 2, pageKind: 'answer_sheet' } });
    const paper = await f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: 'paper.jpg', bytes: await f.jpeg('#ddd'), hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'paper' } });

    const sheetExtraction = extraction(sheet.assetId, [
      fragment(f.uploads, sheet.assetId, 'student_work', 'WRONG 20(1)', '20', '(1)', 0),
      fragment(f.uploads, sheet.assetId, 'student_work', 'WRONG 21(1)', '21', '(1)', 1),
    ], 1);
    const paperExtraction = extraction(paper.assetId, [
      // Q20 parent failed check, child passed
      { ...fragment(f.uploads, paper.assetId, 'question', '20. 模糊父题干。', '20', null, 0), check: 'failed' },
      fragment(f.uploads, paper.assetId, 'question', '(1) 清晰子题干。', '20', '(1)', 1),
      // Q21 parent requires diagram but diagram is missing, child passed
      { ...fragment(f.uploads, paper.assetId, 'question', '21. 如图所示共用题干。', '21', null, 2), requiresDiagram: true },
      fragment(f.uploads, paper.assetId, 'question', '(1) 清晰子题干。', '21', '(1)', 3),
    ], 2);

    f.jobs.register('extract', (id, signal) => extractMaterial(f.store, {
      extract: async () => ({ ...sheetExtraction, set: [sheetExtraction, paperExtraction] }),
    }, id, signal, undefined, f.jobs));
    await f.jobs.resume();
    await expect.poll(() => JSON.stringify(f.db.prepare('SELECT state FROM material_job WHERE id=?').get(sheet.job.id)), { timeout: 5_000 }).toBe(JSON.stringify({ state: 'succeeded' }));

    // Intake must not grade either child when its parent failed check or is missing a diagram.
    expect(f.db.prepare("SELECT count(*) n FROM material_job WHERE kind IN ('grade','answer')").get()).toEqual({ n: 0 });
    const q20_1 = f.store.listQuestions().find(item => item.number === '20' && item.stem.some(s => s.subpart === '(1)'))!;
    const q21_1 = f.store.listQuestions().find(item => item.number === '21' && item.stem.some(s => s.subpart === '(1)'))!;
    // Manual requestAnswers must also skip both children with clear reasons.
    const manual = requestAnswers(f.store, f.jobs, { requestId: randomUUID(), questionIds: [q20_1.id, q21_1.id] });
    expect(manual.jobs).toEqual([]);
    expect(manual.skipped).toEqual(expect.arrayContaining([
      { questionId: q20_1.id, reason: '题干或图形尚未通过检查' },
      { questionId: q21_1.id, reason: '缺少所需图形' },
    ]));
  });
});
