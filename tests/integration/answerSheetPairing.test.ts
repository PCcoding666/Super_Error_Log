import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import sharp from 'sharp';
import { SCHEMA_SQL } from '../../src/db/schema.js';
import { newId } from '../../src/db/connection.js';
import { migrateMaterials } from '../../src/materials/schema.js';
import { MaterialStore } from '../../src/materials/store.js';
import { MaterialJobs } from '../../src/materials/jobs.js';
import { MaterialUploads } from '../../src/materials/uploads.js';
import { extractMaterial } from '../../src/materials/extraction.js';
import { answerEligibility, generateAnswer, requestAnswers } from '../../src/materials/answers.js';
import { gradeQuestion, intakeVerdict } from '../../src/materials/grading.js';
import { assembledQuestionTexts, capturePairing, decisiveIntakeAttempt, decisiveMarks, effectivePageKindOf, preferredQuestionStem } from '../../src/materials/answerSheet.js';
import { assembledEffectiveStem, readQuestion } from '../../src/materials/queries.js';
import { decisiveTeacherMark, includeQuestions, markedRight, questionIntakeVerdict, verifiedMaterialStem } from '../../src/materials/learning.js';
import { createStudentApi } from '../../src/web/api.js';
import { readIntakeCandidateDetail } from '../../src/web/intakeCandidateDetail.js';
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
  return { db, dir, store, jobs, uploads, scheduler, captureId, jpeg };
}

/** Mount the student API so questionOnPhoto is exercised through the real select route. */
async function apiBase(f: Awaited<ReturnType<typeof fixture>>): Promise<string> {
  const app = express();
  app.use('/s/api', createStudentApi({
    mobileDataDir: f.dir, materials: f.store, service: f.scheduler, timeZone: 'Asia/Singapore', now: () => new Date(),
  }, { studentHostWorker: true, service: f.scheduler, materialsJobs: f.jobs, accountRoleOf: () => 'student', inviteExpiresOf: () => null }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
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

describe('#381 multi-page paper + answer-sheet pairing', () => {
  const upload = async (f: Awaited<ReturnType<typeof fixture>>, name: string, color: string, hints: CaptureHints) =>
    f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: name, bytes: await f.jpeg(color), hints });
  const run = (f: Awaited<ReturnType<typeof fixture>>, set: Extraction[], leadJobId: string) =>
    extractMaterial(f.store, { extract: async () => ({ ...set[0]!, set }) }, leadJobId, new AbortController().signal);

  it('merges a paper "22." with an answer-sheet "22" (subpart + diagram) into one question and one group', async () => {
    for (const order of ['paper-first', 'sheet-first'] as const) {
      const f = await fixture();
      const paper = await upload(f, 'p.jpg', '#ddd', { captureMode: 'multi', pageIndex: order === 'paper-first' ? 1 : 2, pageCount: 2, pageKind: 'paper' });
      const sheet = await upload(f, 's.jpg', '#eee', { captureMode: 'multi', pageIndex: order === 'paper-first' ? 2 : 1, pageCount: 2, pageKind: 'answer_sheet' });
      const stem = { ...fragment(f.uploads, paper.assetId, 'question', '合成题干：计算第 22 题的值。', '22.', '(1)', 0), requiresDiagram: true };
      const diagram = fragment(f.uploads, paper.assetId, 'diagram', '合成第 22 题的图', '22', '(1)', 1);
      const work = fragment(f.uploads, sheet.assetId, 'student_work', 'WRONG 合成答题卡作答 22', '22', '(1)', 0);
      const mark = fragment(f.uploads, sheet.assetId, 'teacher_mark', '×', '22', '(1)', 1);
      const paperEx = extraction(paper.assetId, [stem, diagram], 1);
      const sheetEx = extraction(sheet.assetId, [work, mark], 2);
      const set = order === 'paper-first' ? [paperEx, sheetEx] : [sheetEx, paperEx];
      await run(f, set, order === 'paper-first' ? paper.job.id : sheet.job.id);
      const questions = f.store.listQuestions();
      expect(questions).toHaveLength(1);
      const q = questions[0]!;
      expect(q.unresolved).toEqual([]);
      expect(readQuestion(f.store, q.id)!.missing).not.toContain('diagram');
      expect(q.stem.filter(s => s.role === 'question').map(s => s.text)).toEqual(['合成题干：计算第 22 题的值。']);
      expect(q.stem.some(s => s.role === 'diagram' && s.text === '合成第 22 题的图')).toBe(true);
      expect(q.attempts.flatMap(a => a.fragments).map(w => w.text)).toEqual(['WRONG 合成答题卡作答 22']);
      expect(q.teacherMarks.map(m => m.text)).toEqual(['×']);
      expect(intakeVerdict(q, f.store).verdict).toBe('wrong');
      const groups = buildIntakeGroups(f.store, questions, [], new Map());
      expect(groups).toHaveLength(1);
      expect(groups[0]!.title).toBe('第 22 题');
      expect(groups[0]!.candidates[0]!.excerpt).toContain('合成题干');
    }
  });

  it('joins an answer-sheet reprinted stem to the paper stem, prefers paper text, and accepts the paper photo in both orders', async () => {
    for (const order of ['paper-first', 'sheet-first'] as const) {
      const f = await fixture();
      const paper = await upload(f, 'p.jpg', '#ddd', { captureMode: 'multi', pageIndex: order === 'paper-first' ? 1 : 2, pageCount: 2, pageKind: 'paper' });
      const sheet = await upload(f, 's.jpg', '#eee', { captureMode: 'multi', pageIndex: order === 'paper-first' ? 2 : 1, pageCount: 2, pageKind: 'answer_sheet' });
      // The sheet reprint sits on the lower physical page so it is the raw-first stem;
      // every student-facing surface must still prefer the paper stem/photo/crop.
      const paperStem = { ...fragment(f.uploads, paper.assetId, 'question', '17. 解方程：x²-6x-7=0.', '17', null, 0), page: 2 };
      const sheetStem = { ...fragment(f.uploads, sheet.assetId, 'question', '17.（6分）解方程：x²-6x-7=0', '17', null, 0), page: 1 };
      const work = { ...fragment(f.uploads, sheet.assetId, 'student_work', 'WRONG 合成正式作答 17', '17', null, 1), page: 1 };
      const mark = { ...fragment(f.uploads, sheet.assetId, 'teacher_mark', '×', '17', null, 2), page: 1 };
      const paperEx = extraction(paper.assetId, [paperStem], 1);
      const sheetEx = extraction(sheet.assetId, [sheetStem, work, mark], 2);
      const set = order === 'paper-first' ? [paperEx, sheetEx] : [sheetEx, paperEx];
      await run(f, set, order === 'paper-first' ? paper.job.id : sheet.job.id);
      const questions = f.store.listQuestions();
      expect(questions).toHaveLength(1);
      const q = questions[0]!;
      expect(q.unresolved).toEqual([]);
      // Raw storage keeps both stems (conservative dependency invalidation).
      expect(q.stem.filter(s => s.role === 'question').map(s => s.text).sort())
        .toEqual(['17. 解方程：x²-6x-7=0.', '17.（6分）解方程：x²-6x-7=0'].sort());
      expect(assembledQuestionTexts(f.store, q)).toEqual(['17. 解方程：x²-6x-7=0.']);
      const effective = assembledEffectiveStem(f.store, q).filter(s => s.role === 'question');
      expect(effective.map(s => s.text)).toEqual(['17. 解方程：x²-6x-7=0.']);
      expect(effective.every(s => s.assetId === paper.assetId)).toBe(true);
      const groups = buildIntakeGroups(f.store, questions, [], new Map());
      expect(groups).toHaveLength(1);
      const candidate = groups[0]!.candidates[0]!;
      expect(candidate.excerpt).toContain('解方程');
      expect(candidate.excerpt).not.toContain('（6分）');
      expect(candidate.photoId).toBe(paper.assetId);
      expect(candidate.crop).toContain(paperStem.fragmentId);
      const detail = readIntakeCandidateDetail(f.store, q.id, q.revision);
      expect(detail.ok).toBe(true);
      if (detail.ok) expect(detail.detail.stem.filter(s => s.role === 'question').map(s => s.text)).toEqual(['17. 解方程：x²-6x-7=0.']);
      // questionOnPhoto via the real select route accepts the paper photoId regardless of reconcile order.
      const base = await apiBase(f);
      // The intake list (materialsIntake assetOf/cropOf) also prefers the paper photo and crop.
      const intake = await (await fetch(`${base}/s/api/intake`, { headers: { accept: 'application/json' } })).json() as { photos: { id: string; candidates: { crop: string | null }[] }[] };
      const paperPhoto = intake.photos.find(photo => photo.id === paper.assetId);
      expect(paperPhoto?.candidates.some(candidate => candidate.crop?.includes(paperStem.fragmentId))).toBe(true);
      const response = await fetch(`${base}/s/api/intake/photos/${paper.assetId}/select`, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ ids: [`${q.id}:${q.revision}`] }),
      });
      expect(response.status).toBe(200);
      expect((await response.json() as { included: number }).included).toBe(1);
      expect(f.store.getQuestion(q.id)!.itemId).toBeTruthy();
    }
  });

  it('keeps an answer-sheet reprinted stem as fallback when no paper page was uploaded', async () => {
    const f = await fixture();
    const sheet = await f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: 's.jpg', bytes: await f.jpeg('#eee'), hints: { captureMode: 'single' } });
    const sheetStem = fragment(f.uploads, sheet.assetId, 'question', '17.（6分）解方程：x²-6x-7=0', '17', null, 0);
    const work = fragment(f.uploads, sheet.assetId, 'student_work', 'WRONG 合成正式作答 17', '17', null, 1);
    const mark = fragment(f.uploads, sheet.assetId, 'teacher_mark', '×', '17', null, 2);
    await extractMaterial(f.store, { extract: async () => extraction(sheet.assetId, [sheetStem, work, mark], 1) }, sheet.job.id, new AbortController().signal);
    const q = f.store.listQuestions()[0]!;
    expect(assembledQuestionTexts(f.store, q)).toEqual(['17.（6分）解方程：x²-6x-7=0']);
    expect(preferredQuestionStem(f.store, q, q.stem).filter(s => s.role === 'question').map(s => s.text)).toEqual(['17.（6分）解方程：x²-6x-7=0']);
  });

  it('resolves an untagged 8-page set: stray-mark paper pages stay paper, stemless-heavy sheet page is a sheet, sheet work/marks win', async () => {
    for (const order of ['paper-first', 'sheet-first'] as const) {
      const f = await fixture();
      const hints = (pageIndex: number): CaptureHints => ({ captureMode: 'multi', pageIndex, pageCount: 8 });
      const paperBase = order === 'paper-first' ? 0 : 4;
      const sheetBase = order === 'paper-first' ? 4 : 0;
      const p1 = await upload(f, 'p1.jpg', '#d01', hints(paperBase + 1));
      const p2 = await upload(f, 'p2.jpg', '#d02', hints(paperBase + 2));
      const p3 = await upload(f, 'p3.jpg', '#d03', hints(paperBase + 3));
      const p4 = await upload(f, 'p4.jpg', '#d04', hints(paperBase + 4));
      const s1 = await upload(f, 's1.jpg', '#e01', hints(sheetBase + 1));
      const s2 = await upload(f, 's2.jpg', '#e02', hints(sheetBase + 2));
      const s3 = await upload(f, 's3.jpg', '#e03', hints(sheetBase + 3));
      const s4 = await upload(f, 's4.jpg', '#e04', hints(sheetBase + 4));
      const q = (asset: string, number: string, text: string, order: number) => fragment(f.uploads, asset, 'question', text, number, null, order);
      const w = (asset: string, number: string, text: string, order: number) => fragment(f.uploads, asset, 'student_work', text, number, null, order);
      const m = (asset: string, number: string, text: string, order: number) => fragment(f.uploads, asset, 'teacher_mark', text, number, null, order);
      const P1 = extraction(p1.assetId, [q(p1.assetId, '1', '合成试卷题干一。', 0), q(p1.assetId, '2', '合成试卷题干二。', 1), q(p1.assetId, '3', '合成试卷题干三。', 2)], 1);
      const P2 = extraction(p2.assetId, [q(p2.assetId, '4', '合成试卷题干四。', 0), q(p2.assetId, '5', '合成试卷题干五。', 1)], 2);
      const P3 = extraction(p3.assetId, [q(p3.assetId, '6', '合成试卷题干六。', 0), q(p3.assetId, '7', '合成试卷题干七。', 1), q(p3.assetId, '8', '合成试卷题干八。', 2), m(p3.assetId, '7', '√', 3), w(p3.assetId, '7', '合成草稿七', 4)], 3);
      const P4 = extraction(p4.assetId, [q(p4.assetId, '9', '合成试卷题干九。', 0), q(p4.assetId, '10', '合成试卷题干十。', 1), q(p4.assetId, '11', '合成试卷题干十一。', 2), m(p4.assetId, '10', '√', 3), w(p4.assetId, '10', '合成草稿十', 4)], 4);
      const S1 = extraction(s1.assetId, [w(s1.assetId, '1', 'WRONG 合成正式作答一', 0), m(s1.assetId, '1', '×', 1), w(s1.assetId, '2', 'RIGHT 合成正式作答二', 2), m(s1.assetId, '2', '√', 3)], 5);
      const S2 = extraction(s2.assetId, [w(s2.assetId, '3', 'WRONG 合成正式作答三', 0), m(s2.assetId, '3', '×', 1), w(s2.assetId, '4', 'RIGHT 合成正式作答四', 2), m(s2.assetId, '4', '√', 3)], 6);
      const S3 = extraction(s3.assetId, [w(s3.assetId, '5', 'WRONG 合成正式作答五', 0), m(s3.assetId, '5', '×', 1), w(s3.assetId, '6', 'RIGHT 合成正式作答六', 2), m(s3.assetId, '6', '√', 3)], 7);
      const S4 = extraction(s4.assetId, [q(s4.assetId, '7', '合成短题干七。', 0), w(s4.assetId, '7', 'WRONG 合成正式作答七', 1), m(s4.assetId, '7', '×', 2), w(s4.assetId, '8', 'WRONG 合成正式作答八', 3), m(s4.assetId, '8', '×', 4), w(s4.assetId, '9', '合成正式作答九', 5), w(s4.assetId, '10', 'WRONG 合成正式作答十', 6), m(s4.assetId, '10', '×', 7)], 8);
      const papers = [P1, P2, P3, P4], sheets = [S1, S2, S3, S4];
      const set = order === 'paper-first' ? [...papers, ...sheets] : [...sheets, ...papers];
      await run(f, set, order === 'paper-first' ? p1.job.id : s1.job.id);
      expect(capturePairing(f.store, f.captureId)).toBe('paired');
      expect(effectivePageKindOf(f.store, p3.assetId)).toBe('paper');
      expect(effectivePageKindOf(f.store, p4.assetId)).toBe('paper');
      expect(effectivePageKindOf(f.store, s4.assetId)).toBe('answer_sheet');
      const questions = f.store.listQuestions();
      expect(questions).toHaveLength(11);
      const byNumber = (n: string) => questions.find(item => item.number === n)!;
      const q7 = byNumber('7');
      expect(q7.unresolved).toEqual([]);
      expect(q7.attempts).toHaveLength(2);
      expect(decisiveMarks(f.store, q7).map(mark => mark.text)).toEqual(['×']);
      expect(decisiveIntakeAttempt(f.store, q7, () => true)!.fragments.filter(fr => fr.role === 'student_work').map(fr => fr.text)).toEqual(['WRONG 合成正式作答七']);
      const q10 = byNumber('10');
      expect(decisiveMarks(f.store, q10).map(mark => mark.text)).toEqual(['×']);
      expect(decisiveIntakeAttempt(f.store, q10, () => true)!.fragments.filter(fr => fr.role === 'student_work').map(fr => fr.text)).toEqual(['WRONG 合成正式作答十']);
      const groups = buildIntakeGroups(f.store, questions, [], new Map());
      expect(groups).toHaveLength(11);
      const card7 = groups.find(group => group.title === '第 7 题')!;
      expect(card7.candidates[0]!.excerpt).toBe('合成试卷题干七。');
      expect(card7.candidates[0]!.photoId).toBe(p3.assetId);
      expect(groups.some(group => group.candidates.some(candidate => candidate.excerpt.includes('合成短题干七')))).toBe(false);
    }
  });

  it('resolves a partially-tagged set with fully-reprinted mixed sheet pages (worked and shorter-reprint)', async () => {
    for (const order of ['paper-first', 'sheet-first'] as const) {
      const f = await fixture();
      const paperBase = order === 'paper-first' ? 0 : 3;
      const sheetBase = order === 'paper-first' ? 3 : 0;
      const paperHints = (pageIndex: number): CaptureHints => ({ captureMode: 'multi', pageIndex, pageCount: 6, pageKind: 'paper' });
      const p1 = await upload(f, 'p1.jpg', '#d01', paperHints(paperBase + 1));
      const p2 = await upload(f, 'p2.jpg', '#d02', paperHints(paperBase + 2));
      const p3 = await upload(f, 'p3.jpg', '#d03', paperHints(paperBase + 3));
      const s1 = await upload(f, 's1.jpg', '#e01', { captureMode: 'multi', pageIndex: sheetBase + 1, pageCount: 6, pageKind: 'answer_sheet' });
      const s2 = await upload(f, 's2.jpg', '#e02', { captureMode: 'multi', pageIndex: sheetBase + 2, pageCount: 6 });
      const s3 = await upload(f, 's3.jpg', '#e03', { captureMode: 'multi', pageIndex: sheetBase + 3, pageCount: 6 });
      const q = (asset: string, number: string, text: string, order: number) => fragment(f.uploads, asset, 'question', text, number, null, order);
      const w = (asset: string, number: string, text: string, order: number) => fragment(f.uploads, asset, 'student_work', text, number, null, order);
      const m = (asset: string, number: string, text: string, order: number) => fragment(f.uploads, asset, 'teacher_mark', text, number, null, order);
      const P1 = extraction(p1.assetId, [q(p1.assetId, '12', '合成试卷题干十二，完整较长的题干。', 0), q(p1.assetId, '13', '合成试卷题干十三，完整较长的题干。', 1)], 1);
      const P2 = extraction(p2.assetId, [q(p2.assetId, '15', '合成试卷题干十五，完整较长的题干。', 0), q(p2.assetId, '16', '合成试卷题干十六，完整较长的题干。', 1)], 2);
      const P3 = extraction(p3.assetId, [q(p3.assetId, '17', '合成试卷题干十七，完整较长的题干。', 0), q(p3.assetId, '18', '合成试卷题干十八，完整较长的题干。', 1)], 3);
      const S1 = extraction(s1.assetId, [w(s1.assetId, '15', 'WRONG 合成正式作答十五', 0), m(s1.assetId, '15', '×', 1), w(s1.assetId, '16', 'RIGHT 合成正式作答十六', 2), m(s1.assetId, '16', '√', 3)], 4);
      const S2 = extraction(s2.assetId, [q(s2.assetId, '12', '合成短题干十二。', 0), q(s2.assetId, '13', '合成短题干十三。', 1), w(s2.assetId, '12', 'WRONG 合成正式作答十二', 2), m(s2.assetId, '12', '×', 3), w(s2.assetId, '13', 'RIGHT 合成正式作答十三', 4), m(s2.assetId, '13', '√', 5)], 5);
      const S3 = extraction(s3.assetId, [q(s3.assetId, '17', '合成短题干十七。', 0), q(s3.assetId, '18', '合成短题干十八。', 1), w(s3.assetId, '17', 'WRONG 合成正式作答十七', 2), m(s3.assetId, '17', '×', 3)], 6);
      const papers = [P1, P2, P3], sheets = [S1, S2, S3];
      const set = order === 'paper-first' ? [...papers, ...sheets] : [...sheets, ...papers];
      await run(f, set, order === 'paper-first' ? p1.job.id : s1.job.id);
      expect(capturePairing(f.store, f.captureId)).toBe('paired');
      expect(effectivePageKindOf(f.store, s2.assetId)).toBe('answer_sheet');
      expect(effectivePageKindOf(f.store, s3.assetId)).toBe('answer_sheet');
      const questions = f.store.listQuestions();
      const byNumber = (n: string) => questions.find(item => item.number === n)!;
      expect(assembledQuestionTexts(f.store, byNumber('12'))).toEqual(['合成试卷题干十二，完整较长的题干。']);
      expect(decisiveMarks(f.store, byNumber('12')).map(mark => mark.text)).toEqual(['×']);
      expect(assembledQuestionTexts(f.store, byNumber('17'))).toEqual(['合成试卷题干十七，完整较长的题干。']);
      expect(assembledQuestionTexts(f.store, byNumber('18'))).toEqual(['合成试卷题干十八，完整较长的题干。']);
      const groups = buildIntakeGroups(f.store, questions, [], new Map());
      const card12 = groups.find(group => group.title === '第 12 题')!;
      expect(card12.candidates[0]!.excerpt).toContain('合成试卷题干十二');
      expect(groups.some(group => group.candidates.some(candidate => candidate.excerpt.includes('合成短题干')))).toBe(false);
    }
  });

  it('leaves an untagged mixed page null when its stems are not all covered by paper siblings', async () => {
    const f = await fixture();
    const paper = await upload(f, 'p.jpg', '#ddd', { captureMode: 'multi', pageIndex: 1, pageCount: 3, pageKind: 'paper' });
    const pureSheet = await upload(f, 's.jpg', '#eee', { captureMode: 'multi', pageIndex: 2, pageCount: 3 });
    const mixed = await upload(f, 'm.jpg', '#ccc', { captureMode: 'multi', pageIndex: 3, pageCount: 3 });
    const P = extraction(paper.assetId, [fragment(f.uploads, paper.assetId, 'question', '合成试卷题干二十，完整较长的题干。', '20', null, 0)], 1);
    const S = extraction(pureSheet.assetId, [fragment(f.uploads, pureSheet.assetId, 'student_work', '合成正式作答二十二', '22', null, 0), fragment(f.uploads, pureSheet.assetId, 'teacher_mark', '×', '22', null, 1)], 2);
    const M = extraction(mixed.assetId, [
      fragment(f.uploads, mixed.assetId, 'question', '合成试卷题干二十，完整较长的题干。', '20', null, 0),
      fragment(f.uploads, mixed.assetId, 'teacher_mark', '×', '20', null, 1),
      fragment(f.uploads, mixed.assetId, 'question', '合成试卷题干二十一。', '21', null, 2),
      fragment(f.uploads, mixed.assetId, 'teacher_mark', '×', '21', null, 3),
    ], 3);
    await run(f, [P, S, M], paper.job.id);
    expect(capturePairing(f.store, f.captureId)).toBe('paired');
    expect(effectivePageKindOf(f.store, mixed.assetId)).toBeNull();
  });

  it('still refuses to merge two paper pages with conflicting stems in a paired set', async () => {
    const f = await fixture();
    const a = await upload(f, 'a.jpg', '#ddd', { captureMode: 'multi', pageIndex: 1, pageCount: 3, pageKind: 'paper' });
    const b = await upload(f, 'b.jpg', '#ccc', { captureMode: 'multi', pageIndex: 2, pageCount: 3, pageKind: 'paper' });
    const sheet = await upload(f, 's.jpg', '#eee', { captureMode: 'multi', pageIndex: 3, pageCount: 3, pageKind: 'answer_sheet' });
    const S = extraction(sheet.assetId, [fragment(f.uploads, sheet.assetId, 'teacher_mark', '×', '5', null, 0)], 1);
    const A = extraction(a.assetId, [fragment(f.uploads, a.assetId, 'question', '合成题干甲', '5', null, 0)], 2);
    const B = extraction(b.assetId, [fragment(f.uploads, b.assetId, 'question', '合成题干乙', '5', null, 0)], 3);
    await run(f, [A, B, S], a.job.id);
    const stemQuestions = f.store.listQuestions().filter(question => question.stem.some(s => s.role === 'question'));
    expect(stemQuestions).toHaveLength(2);
    expect(stemQuestions.map(question => question.stem.find(s => s.role === 'question')!.text).sort()).toEqual(['合成题干甲', '合成题干乙'].sort());
    expect(stemQuestions.every(question => question.stem.filter(s => s.role === 'question').length === 1)).toBe(true);
  });

  it('review regressions: noisy sheet reprint does not poison verifiedMaterialStem, punctuation-only number never merges into unnumbered question, and bare subpart 1 does not swallow 10', async () => {
    const f = await fixture();
    const paper = await upload(f, 'p.jpg', '#ddd', { captureMode: 'multi', pageIndex: 1, pageCount: 2, pageKind: 'paper' });
    const sheet = await upload(f, 's.jpg', '#eee', { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' });
    const P = extraction(paper.assetId, [
      fragment(f.uploads, paper.assetId, 'question', '17. 完整清晰的试卷题干。', '17', null, 0),
      { ...fragment(f.uploads, paper.assetId, 'question', '无编号独立题干。', '1', null, 1), number: null },
      fragment(f.uploads, paper.assetId, 'question', '16-1 独立小题一。', '16', '1', 2),
      fragment(f.uploads, paper.assetId, 'question', '16-10 独立小题十。', '16', '10', 3),
    ], 1);
    const S = extraction(sheet.assetId, [
      { ...fragment(f.uploads, sheet.assetId, 'question', '17.（6分）模糊重印题干', '17', null, 0), check: 'low', uncertainties: ['blurry'] },
      fragment(f.uploads, sheet.assetId, 'student_work', '作答十七', '17', null, 1),
      fragment(f.uploads, sheet.assetId, 'question', '纯标点题号片段', '...', null, 2),
      fragment(f.uploads, sheet.assetId, 'student_work', '作答十六之十', '16', '10', 3),
    ], 2);
    await run(f, [P, S], paper.job.id);
    const questions = f.store.listQuestions();
    const q17 = questions.find(q => q.number === '17')!;
    expect(q17.stem.filter(s => s.role === 'question')).toHaveLength(2);
    expect(verifiedMaterialStem(q17, [], f.store)).toBe(true);
    // Punctuation-only "..." must not collide with the unnumbered (number: null) question.
    const unnumbered = questions.filter(q => q.number === null);
    const punct = questions.filter(q => q.number === '...');
    expect(unnumbered).toHaveLength(1);
    expect(punct).toHaveLength(1);
    expect(unnumbered[0]!.stem.map(s => s.text)).toEqual(['无编号独立题干。']);
    // Bare subpart "1" must not act as parent context for subpart "10".
    const q16_10 = questions.find(q => q.number === '16' && q.stem.some(s => s.subpart === '10'))!;
    expect(assembledQuestionTexts(f.store, q16_10)).toEqual(['16-10 独立小题十。']);
    const groups = buildIntakeGroups(f.store, questions, [], new Map());
    const card16 = groups.find(g => g.title === '第 16 题')!;
    expect(card16.candidates.map(c => c.label)).toEqual(['1', '10']);
  });

  it('pairs untagged paper + bare-header answer sheets (both marked and unmarked student-work-only) with 0 association splits', async () => {
    // Marked case: paper has full stems; untagged answer sheet emits printed header "question" for every question + red mark.
    const f = await fixture();
    const paper = await upload(f, 'p.jpg', '#ddd', { captureMode: 'multi', pageIndex: 1, pageCount: 2 });
    const sheet = await upload(f, 's.jpg', '#eee', { captureMode: 'multi', pageIndex: 2, pageCount: 2 });
    const P = extraction(paper.assetId, [
      fragment(f.uploads, paper.assetId, 'question', '23.（12分）合成长题干二十三：已知某矩形区域满足给定边长与面积条件，求未知边长并写出步骤。', '23', null, 0),
      fragment(f.uploads, paper.assetId, 'question', '24.（14分）合成长题干二十四：阅读给定代数关系示例，利用已知条件求所求表达式的值。', '24', null, 1),
    ], 1);
    const S = extraction(sheet.assetId, [
      fragment(f.uploads, sheet.assetId, 'question', '23.（12分）', '23', null, 0),
      fragment(f.uploads, sheet.assetId, 'student_work', '合成作答二十三', '23', null, 1),
      fragment(f.uploads, sheet.assetId, 'teacher_mark', '-6', '23', null, 2),
      fragment(f.uploads, sheet.assetId, 'question', '24.（14分）', '24', null, 3),
      fragment(f.uploads, sheet.assetId, 'student_work', '合成作答二十四', '24', null, 4),
      fragment(f.uploads, sheet.assetId, 'teacher_mark', '-1', '24', null, 5),
    ], 2);
    await run(f, [P, S], paper.job.id);
    expect(capturePairing(f.store, f.captureId)).toBe('paired');
    expect(effectivePageKindOf(f.store, paper.assetId)).toBe('paper');
    expect(effectivePageKindOf(f.store, sheet.assetId)).toBe('answer_sheet');
    const qs = f.store.listQuestions();
    expect(qs.filter(q => q.unresolved.includes('association'))).toHaveLength(0);
    expect(qs).toHaveLength(2);
    const q23 = qs.find(q => q.number === '23')!;
    expect(assembledQuestionTexts(f.store, q23)).toEqual(['23.（12分）合成长题干二十三：已知某矩形区域满足给定边长与面积条件，求未知边长并写出步骤。']);
    expect(decisiveMarks(f.store, q23).map(m => m.text)).toEqual(['-6']);

    // Unmarked case (no teacher_mark on either page): answer sheet has bare header + student_work only.
    const f2 = await fixture();
    const p2 = await upload(f2, 'p2.jpg', '#ddd', { captureMode: 'multi', pageIndex: 1, pageCount: 2 });
    const s2 = await upload(f2, 's2.jpg', '#eee', { captureMode: 'multi', pageIndex: 2, pageCount: 2 });
    await run(f2, [
      extraction(p2.assetId, [fragment(f2.uploads, p2.assetId, 'question', '25.（14分）合成长题干二十五：已知坐标系中某曲线满足给定条件，求解析式并写出完整推导过程。', '25', null, 0)], 1),
      extraction(s2.assetId, [
        fragment(f2.uploads, s2.assetId, 'question', '25.（14分）', '25', null, 0),
        fragment(f2.uploads, s2.assetId, 'student_work', '合成作答二十五', '25', null, 1),
      ], 2),
    ], p2.job.id);
    expect(capturePairing(f2.store, f2.captureId)).toBe('paired');
    expect(effectivePageKindOf(f2.store, p2.assetId)).toBe('paper');
    expect(effectivePageKindOf(f2.store, s2.assetId)).toBe('answer_sheet');
    expect(f2.store.listQuestions().filter(q => q.unresolved.includes('association'))).toHaveLength(0);
  });

  it('codex review regressions: sheet-only expected fragments pass verifiedMaterialStem, and discarded sheet requiresDiagram never disables eligibility', async () => {
    const f = await fixture();
    const paper = await upload(f, 'p.jpg', '#ddd', { captureMode: 'multi', pageIndex: 1, pageCount: 2, pageKind: 'paper' });
    const sheet = await upload(f, 's.jpg', '#eee', { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' });
    const sheetStem: Fragment = {
      ...fragment(f.uploads, sheet.assetId, 'question', '19.（8分）', '19', null, 0),
      requiresDiagram: true,
    };
    const P = extraction(paper.assetId, [
      fragment(f.uploads, paper.assetId, 'question', '19.（8分）化简求值：无需配图的代数计算题。', '19', null, 0),
    ], 1);
    const S = extraction(sheet.assetId, [
      sheetStem,
      fragment(f.uploads, sheet.assetId, 'student_work', '原式 = 3', '19', null, 1),
    ], 2);
    await run(f, [P, S], paper.job.id);
    const fromList = f.store.listQuestions().find(q => q.number === '19')!;
    const fromRead = readQuestion(f.store, fromList.id)!;
    // Discarded answer-sheet reprint flagged requiresDiagram must not mark the complete paper question missing diagram.
    expect(fromList.missing).not.toContain('diagram');
    expect(fromRead.missing).not.toContain('diagram');
    expect(answerEligibility(f.store, fromList.id)).toBeNull();
    // previewStatus passes only the current answer-sheet page's expected fragments; verifiedMaterialStem must still pass.
    expect(verifiedMaterialStem(fromList, [sheetStem], f.store)).toBe(true);
  });

  it('codex review regression: mixedPageKind fallback in an already-paired capture keeps uncovered subpart 16(2) page null and preserves 16(1) continuation', async () => {
    const f = await fixture();
    const paper = await upload(f, 'p.jpg', '#ddd', { captureMode: 'multi', pageIndex: 1, pageCount: 3, pageKind: 'paper' });
    const sheet = await upload(f, 's.jpg', '#eee', { captureMode: 'multi', pageIndex: 2, pageCount: 3, pageKind: 'answer_sheet' });
    const mixed = await upload(f, 'm.jpg', '#ccc', { captureMode: 'multi', pageIndex: 3, pageCount: 3 });
    const P = extraction(paper.assetId, [
      fragment(f.uploads, paper.assetId, 'question', '16.(1) 合成长题干：已知几何与代数条件以及多步说明，求边长。', '16', '(1)', 0),
    ], 1);
    const S = extraction(sheet.assetId, [
      fragment(f.uploads, sheet.assetId, 'student_work', '合成答题卡作答', '16', '(1)', 0),
    ], 2);
    const M = extraction(mixed.assetId, [
      fragment(f.uploads, mixed.assetId, 'question', '16.(1) 续：写出结论。', '16', '(1)', 0),
      fragment(f.uploads, mixed.assetId, 'question', '16.(2) 独立第二小问：求动点坐标。', '16', '(2)', 1),
      fragment(f.uploads, mixed.assetId, 'teacher_mark', '×', '16', '(2)', 2),
    ], 3);
    await run(f, [P, S, M], paper.job.id);
    expect(capturePairing(f.store, f.captureId)).toBe('paired');
    expect(effectivePageKindOf(f.store, mixed.assetId)).toBeNull();
    const all = f.store.listQuestions();
    const paperQ16_1 = all.find(q => q.number === '16' && q.stem.some(s => s.assetId === paper.assetId && s.subpart === '(1)'))!;
    const mixedQ16_1 = all.find(q => q.number === '16' && q.stem.some(s => s.assetId === mixed.assetId && s.subpart === '(1)'))!;
    expect(paperQ16_1).toBeDefined();
    expect(mixedQ16_1).toBeDefined();
    expect(preferredQuestionStem(f.store, mixedQ16_1, [...paperQ16_1.stem, ...mixedQ16_1.stem]).some(s => s.assetId === mixed.assetId)).toBe(true);
  });
});

describe('#389 paired answer-sheet full-marks fallback and subpart safety', () => {
  const upload = async (f: Awaited<ReturnType<typeof fixture>>, name: string, color: string, hints: CaptureHints) =>
    f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: name, bytes: await f.jpeg(color), hints });
  const run = (f: Awaited<ReturnType<typeof fixture>>, set: Extraction[], leadJobId: string) =>
    extractMaterial(f.store, { extract: async () => ({ ...set[0]!, set }) }, leadJobId, new AbortController().signal);

  it('judges prime/bare earned scores against the answer-sheet header when the paper stem prints no score, without showing the header', async () => {
    const f = await fixture();
    const paper = await upload(f, 'p.jpg', '#ddd', { captureMode: 'multi', pageIndex: 1, pageCount: 2, pageKind: 'paper' });
    const sheet = await upload(f, 's.jpg', '#eee', { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' });
    const P = extraction(paper.assetId, [
      fragment(f.uploads, paper.assetId, 'question', '22. 合成三角形题干，无印刷分值。', '22', null, 0),
      fragment(f.uploads, paper.assetId, 'question', '24. 合成抛物线题干，无印刷分值。', '24', null, 1),
      fragment(f.uploads, paper.assetId, 'question', '25. 合成矩形题干，无印刷分值。', '25', null, 2),
    ], 1);
    const S = extraction(sheet.assetId, [
      fragment(f.uploads, sheet.assetId, 'question', '22.（10分）', '22', null, 0),
      fragment(f.uploads, sheet.assetId, 'teacher_mark', '9', '22', null, 1),
      fragment(f.uploads, sheet.assetId, 'question', '24.（14分）', '24', null, 2),
      fragment(f.uploads, sheet.assetId, 'teacher_mark', "8'", '24', null, 3),
      fragment(f.uploads, sheet.assetId, 'question', '25.（14分）', '25', null, 4),
      fragment(f.uploads, sheet.assetId, 'teacher_mark', "1'", '25', null, 5),
    ], 2);
    await run(f, [P, S], paper.job.id);
    expect(capturePairing(f.store, f.captureId)).toBe('paired');
    const qs = f.store.listQuestions();
    expect(qs).toHaveLength(3);
    expect(qs.filter(q => q.unresolved.includes('association'))).toHaveLength(0);
    const q22 = qs.find(q => q.number === '22')!;
    const q24 = qs.find(q => q.number === '24')!;
    const q25 = qs.find(q => q.number === '25')!;
    expect(questionIntakeVerdict(f.store, q22)).toEqual({ verdict: 'partial', preselected: true });
    expect(questionIntakeVerdict(f.store, q24)).toEqual({ verdict: 'partial', preselected: true });
    expect(questionIntakeVerdict(f.store, q25)).toEqual({ verdict: 'partial', preselected: true });
    // Display stays paper-only: the answer-sheet score header never leaks into the assembled stem.
    expect(assembledQuestionTexts(f.store, q22)).toEqual(['22. 合成三角形题干，无印刷分值。']);
    expect(assembledQuestionTexts(f.store, q24)).toEqual(['24. 合成抛物线题干，无印刷分值。']);
    expect(assembledQuestionTexts(f.store, q25)).toEqual(['25. 合成矩形题干，无印刷分值。']);
    expect(assembledEffectiveStem(f.store, q24).filter(s => s.role === 'question').map(s => s.text)).toEqual(['24. 合成抛物线题干，无印刷分值。']);
  });

  it('never judges a subpart mark against the parent whole-question total; a subpart-own printed score still decides', async () => {
    const f = await fixture();
    const paper = await upload(f, 'p.jpg', '#ddd', { captureMode: 'multi', pageIndex: 1, pageCount: 2, pageKind: 'paper' });
    const sheet = await upload(f, 's.jpg', '#eee', { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' });
    const P = extraction(paper.assetId, [
      fragment(f.uploads, paper.assetId, 'question', '16.（9分）合成大题共用题干。', '16', null, 0),
      fragment(f.uploads, paper.assetId, 'question', '16.(1) 合成第一小问，无单独分值。', '16', '(1)', 1),
      fragment(f.uploads, paper.assetId, 'question', '16.(2) 合成第二小问无单独分值。', '16', '(2)', 2),
    ], 1);
    const S = extraction(sheet.assetId, [
      fragment(f.uploads, sheet.assetId, 'question', '16.(1)（4分）', '16', '(1)', 0),
      fragment(f.uploads, sheet.assetId, 'teacher_mark', "2'", '16', '(1)', 1),
      fragment(f.uploads, sheet.assetId, 'teacher_mark', "3'", '16', '(2)', 2),
    ], 2);
    await run(f, [P, S], paper.job.id);
    const qs = f.store.listQuestions();
    expect(qs).toHaveLength(3);
    expect(qs.filter(q => q.unresolved.includes('association'))).toHaveLength(0);
    const bySubpart = (subpart: string | null) => qs.find(q => q.number === '16' && (q.stem.find(s => s.role === 'question')?.subpart ?? null) === subpart)!;
    const q16_2 = bySubpart('(2)');
    const q16_1 = bySubpart('(1)');
    expect(q16_2.teacherMarks.map(m => m.text)).toEqual(["3'"]);
    expect(q16_1.teacherMarks.map(m => m.text)).toEqual(["2'"]);
    // 3' is full credit on a 3-point subpart; the parent's 9分 total must not make it partial.
    expect(questionIntakeVerdict(f.store, q16_2)).toEqual({ verdict: 'confirm', preselected: false });
    // The sibling's own answer-sheet header （4分） does decide: 2' < 4.
    expect(questionIntakeVerdict(f.store, q16_1)).toEqual({ verdict: 'partial', preselected: true });
    // The parent stem stays visible as context, but its 9分 is display-only for the subpart.
    expect(assembledQuestionTexts(f.store, q16_1)).toEqual(['16.（9分）合成大题共用题干。', '16.(1) 合成第一小问，无单独分值。']);
    expect(assembledQuestionTexts(f.store, q16_2)).toEqual(['16.（9分）合成大题共用题干。', '16.(2) 合成第二小问无单独分值。']);
  });

  it('review regressions (#389): worksheet subpart never borrows parent total inside same bundle, uncertain sheet header is ignored, and paper score wins', async () => {
    // 1) Single-page worksheet bundle containing parent 16.（9分） + subpart 16.(2) + subpart mark 3'.
    const f1 = await fixture();
    const ws = await upload(f1, 'ws.jpg', '#ddd', { captureMode: 'single', pageIndex: 1, pageCount: 1 });
    const W = extraction(ws.assetId, [
      fragment(f1.uploads, ws.assetId, 'question', '16.（9分）合成单页大题总干。', '16', null, 0),
      fragment(f1.uploads, ws.assetId, 'question', '16.(2) 合成单页第二小问。', '16', '(2)', 1),
      fragment(f1.uploads, ws.assetId, 'teacher_mark', "3'", '16', '(2)', 2),
    ], 1);
    await run(f1, [W], ws.job.id);
    const q16 = f1.store.listQuestions().find(q => q.number === '16')!;
    expect(questionIntakeVerdict(f1.store, q16)).toEqual({ verdict: 'confirm', preselected: false });
    expect(decisiveTeacherMark(q16)).toBeNull();

    // 2) Uncertain / low-check answer-sheet score header must not drive preselection;
    //    verified paper score wins over conflicting sheet score; verified prime marks work in decisiveTeacherMark / markedRight.
    const f2 = await fixture();
    const paper = await upload(f2, 'p2.jpg', '#ddd', { captureMode: 'multi', pageIndex: 1, pageCount: 2, pageKind: 'paper' });
    const sheet = await upload(f2, 's2.jpg', '#eee', { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' });
    const lowHeader: Fragment = {
      ...fragment(f2.uploads, sheet.assetId, 'question', '24.（14分）', '24', null, 0),
      check: 'low',
      uncertainties: ['blurry'],
    };
    const P2 = extraction(paper.assetId, [
      fragment(f2.uploads, paper.assetId, 'question', '24. 合成无分值原卷题干。', '24', null, 0),
      fragment(f2.uploads, paper.assetId, 'question', '19.（8分）合成以原卷分值为准的题干。', '19', null, 1),
      fragment(f2.uploads, paper.assetId, 'question', '20.（10分）合成满分对勾题干。', '20', null, 2),
    ], 1);
    const S2 = extraction(sheet.assetId, [
      lowHeader,
      fragment(f2.uploads, sheet.assetId, 'teacher_mark', "8'", '24', null, 1),
      fragment(f2.uploads, sheet.assetId, 'question', '19.（10分）', '19', null, 2),
      fragment(f2.uploads, sheet.assetId, 'teacher_mark', "8'", '19', null, 3),
      fragment(f2.uploads, sheet.assetId, 'teacher_mark', "√ 10'", '20', null, 4),
    ], 2);
    await run(f2, [P2, S2], paper.job.id);
    const qs2 = f2.store.listQuestions();
    const q24 = qs2.find(q => q.number === '24')!;
    const q19 = qs2.find(q => q.number === '19')!;
    const q20 = qs2.find(q => q.number === '20')!;
    // Low-confidence sheet header (14分) must not turn 8' into partial.
    expect(questionIntakeVerdict(f2.store, q24)).toEqual({ verdict: 'confirm', preselected: false });
    expect(decisiveTeacherMark(q24)).toBeNull();
    // Paper (8分) takes precedence over sheet reprint (10分), so 8' is NOT partial.
    expect(questionIntakeVerdict(f2.store, q19)).toEqual({ verdict: 'confirm', preselected: false });
    // Ticked prime full score passes both intake and markedRight/decisiveTeacherMark.
    expect(questionIntakeVerdict(f2.store, q20)).toEqual({ verdict: 'right', preselected: false });
    expect(decisiveTeacherMark(q20)).toBe('right');
    expect(markedRight(q20)).toBe(true);
  });
});
