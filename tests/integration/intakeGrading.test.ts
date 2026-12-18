/** Intake grades suggest a page verdict. They never file a notebook item by themselves. Synthetic pages only. */
import { afterEach, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import http from 'node:http';
import sharp from 'sharp';
import { SCHEMA_SQL } from '../../src/db/schema.js';
import { getDb, newId } from '../../src/db/connection.js';
import { ensureStudentProfile } from '../../src/services/studentService.js';
import { migrateMaterials } from '../../src/materials/schema.js';
import { MaterialStore } from '../../src/materials/store.js';
import { MaterialJobs } from '../../src/materials/jobs.js';
import { MaterialUploads } from '../../src/materials/uploads.js';
import { extractMaterial } from '../../src/materials/extraction.js';
import { generateAnswer } from '../../src/materials/answers.js';
import { intakeVerdict, requestGrades, requestIntakeGrades, gradeQuestion } from '../../src/materials/grading.js';
import { createMaterialActionProvider, validateMaterialGrade } from '../../src/materials/provider.js';
import { flushIntakeSelections, readIntakeProgress } from '../../src/materials/intakeProgress.js';
import { includeQuestions, markedRight, notYetIncluded, syncMaterialLearning } from '../../src/materials/learning.js';
import { readQuestion } from '../../src/materials/queries.js';
import { MobileRecognitionService, MobileRequestError } from '../../src/mobile/service.js';
import { MobileRecognitionStore } from '../../src/mobile/store.js';
import { AdmissionController } from '../../src/mobile/admission.js';
import { createStudentApi } from '../../src/web/api.js';
import { parentAggregateJson } from '../../src/routes/parent.js';
import { seedPracticeItems } from '../helpers/practiceTask.js';
import type { Extraction, Fragment, Grade } from '../../src/materials/contracts.js';
import type { MaterialProvider } from '../../src/materials/provider.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const answerRun = { stage: 'material_answer' as const, model: 'synthetic', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 100, thinking: false as const, promptVersion: 'test' };
const gradeRun = { stage: 'material_grade' as const, model: 'synthetic', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 100, thinking: false as const, promptVersion: 'test' };

function resultOf(work: string): 'incorrect' | 'partial' | 'correct' | 'uncertain' {
  if (work.includes('WRONG')) return 'incorrect';
  if (work.includes('PARTIAL')) return 'partial';
  if (work.includes('RIGHT')) return 'correct';
  return 'uncertain';
}

function gradingProvider() {
  return {
    answer: async (input: { fragments: Fragment[] }) => ({ text: 'Synthetic reference: 2', fragmentIds: input.fragments.map(fragment => fragment.fragmentId), run: answerRun }),
    grade: async (input: { work: Fragment[] }) => ({
      result: resultOf(input.work.map(fragment => fragment.text).join('\n')),
      findings: [{ fragmentIds: input.work.filter(fragment => fragment.role === 'student_work').map(fragment => fragment.fragmentId), text: 'Synthetic comparison only.' }],
      score: null,
      run: gradeRun,
    }),
  };
}

async function runtime(store: MaterialStore, capacity = 8) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'intake-grade-'));
  const admission = new AdmissionController({ jobCapacity: capacity, diskProbe: async () => 10n ** 12n });
  const scheduler = new MobileRecognitionService(await MobileRecognitionStore.open(dir), {
    inventory: async () => ({ candidates: [], warnings: [], capacityReached: false }),
    recognizeQuestion: async () => { throw new Error('unused'); },
  });
  scheduler.useAdmission(admission);
  const jobs = new MaterialJobs(store, scheduler, admission);
  jobs.retryDelaysMs = [1, 2];
  const uploads = new MaterialUploads(store, jobs, admission);
  await uploads.initialize();
  cleanups.push(async () => { await scheduler.stop(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, jobs, uploads, scheduler, admission };
}

async function studentApi(store: MaterialStore, rt: Awaited<ReturnType<typeof runtime>>) {
  const app = express();
  app.use('/s/api', createStudentApi({
    mobileDataDir: rt.dir, materials: store, service: rt.scheduler, timeZone: 'Asia/Singapore', now: () => new Date(),
  }, { studentHostWorker: true, service: rt.scheduler, materialsJobs: rt.jobs, accountRoleOf: () => 'student', inviteExpiresOf: () => null }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(SCHEMA_SQL);
  migrateMaterials(db);
  db.exec("INSERT INTO student_profile(id,nickname,created_at) VALUES ('a','Synthetic','2026-11-21')");
  cleanups.push(() => db.close());
  return { db, store: new MaterialStore(db, 'a') };
}

function piece(assetId: string, sourceHash: string, role: Fragment['role'], text: string, number: string, extra: Partial<Fragment> = {}): Fragment {
  return {
    assetId, fragmentId: newId('mfr'), revision: 1, sourceHash, box: { x: 0.05, y: 0.05, width: 0.4, height: 0.1 },
    role, text, number, subpart: null, page: 1, order: 0, requiresDiagram: false, check: 'passed', uncertainties: [], ...extra,
  };
}

async function settled(jobs: MaterialJobs, id: string) {
  for (let i = 0; i < 200; i++) {
    const job = jobs.get(id);
    if (job && !['queued', 'running'].includes(job.state)) return job;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('not settled');
}

type Candidate = { id: string; label: string; excerpt: string; verdict: string; preselected?: boolean; unanswered?: boolean; submitted?: boolean };
type Intake = { busy: boolean; photos: { id: string; state: string; statusText: string; grading?: boolean; candidates: Candidate[]; questions: { id: string; excerpt: string }[] }[] };

it('keeps a provisional result only when the stem and work are readable', () => {
  const stem = piece('asset', 'hash', 'question', 'Synthetic stem', '1');
  const work = piece('asset', 'hash', 'student_work', 'WRONG', '1');
  const output = { result: 'incorrect' as const, findings: [{ fragmentIds: [work.fragmentId], text: 'Synthetic comparison only.' }], score: null, run: gradeRun };
  expect(validateMaterialGrade(output, { stem: [stem], work: [{ ...work, check: 'low', uncertainties: ['text_mismatch'] }] }, { provisional: true }).result).toBe('incorrect');
  expect(validateMaterialGrade(output, { stem: [stem], work: [{ ...work, check: 'low' }] }).result).toBe('uncertain');
  expect(validateMaterialGrade(output, { stem: [{ ...stem, uncertainties: ['missing_diagram'], check: 'low' }], work: [work] }, { provisional: true }).result).toBe('uncertain');
  expect(validateMaterialGrade(output, { stem: [{ ...stem, uncertainties: ['incomplete_coverage'], check: 'low' }], work: [work] }, { provisional: true }).result).toBe('uncertain');
  expect(validateMaterialGrade(output, { stem: [stem], work: [{ ...work, check: 'low', uncertainties: ['incomplete_coverage'] }] }, { provisional: true }).result).toBe('uncertain');
  expect(validateMaterialGrade(output, { stem: [{ ...stem, check: 'failed' }], work: [work] }, { provisional: true }).result).toBe('uncertain');
  expect(validateMaterialGrade(output, { stem: [{ ...stem, text: '   ' }], work: [work] }, { provisional: true }).result).toBe('uncertain');
});

it('asks the real grader to keep a provisional result and still downgrades a strict one', async () => {
  const bytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#9cf' } }).jpeg().toBuffer();
  const hash = createHash('sha256').update(bytes).digest('hex');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'intake-grade-provider-'));
  const file = path.join(dir, 'page.jpg');
  writeFileSync(file, bytes);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as { messages: { content: { text?: string }[] }[] };
    const data = JSON.parse(body.messages[1]!.content[0]!.text!) as { questionId: string; attemptId: string; basisKey: string; work: { fragmentId: string }[] };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      questionId: data.questionId, attemptId: data.attemptId, basisKey: data.basisKey, result: 'incorrect',
      findings: [{ fragmentIds: [data.work[0]!.fragmentId], text: 'Synthetic comparison only.' }], score: null,
    }) } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const provider = createMaterialActionProvider({
    mode: 'openai', chat: { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, apiKey: 'synthetic', timeoutMs: 2000, bailianOnly: false, models: { material_extract: 'e', material_verify: 'v', material_answer: 'a', material_grade: 'g' } },
  }, { source: () => ({ sourceHash: hash, originalPath: file }), request: (_key, invoke) => invoke(new AbortController().signal) });
  const stem = piece('page', hash, 'question', 'Synthetic stem', '1');
  const work = piece('page', hash, 'student_work', 'WRONG', '1', { check: 'low', uncertainties: ['text_mismatch'] });
  const input = { questionId: 'q', attemptId: 'a', stem: [stem], work: [work], answers: [] };
  expect((await provider.grade({ ...input, basisKey: 'provisional-basis', provisional: true }, new AbortController().signal)).result).toBe('incorrect');
  expect((await provider.grade({ ...input, basisKey: 'strict-basis' }, new AbortController().signal)).result).toBe('uncertain');
});

it('grades an unmarked page after extract, preselects wrong items, and files nothing until confirm', async () => {
  const { db, store } = setup();
  const rt = await runtime(store);
  let openGrades!: () => void;
  const gradesOpen = new Promise<void>(resolve => { openGrades = resolve; });
  const provider = gradingProvider();
  rt.jobs.register('grade', (id, signal) => gradeQuestion(store, {
    answer: provider.answer,
    grade: async input => { await gradesOpen; return provider.grade(input); },
  }, id, signal));
  const base = await studentApi(store, rt);
  const intake = async (): Promise<Intake> => {
    const response = await fetch(`${base}/s/api/intake`, { headers: { accept: 'application/json' } });
    expect(response.status).toBe(200);
    return response.json() as Promise<Intake>;
  };
  const bytes = await sharp({ create: { width: 80, height: 80, channels: 3, background: '#fff' } }).png().toBuffer();
  const saved = await rt.uploads.save({ captureId: store.createCapture(randomUUID()).id, uploadId: randomUUID(), filename: 'synthetic.png', bytes, hints: {} });
  const source = rt.uploads.source(saved.assetId);
  const revision = (db.prepare('SELECT revision FROM material_asset WHERE id=?').get(saved.assetId) as { revision: number }).revision;
  const spec = (number: string, stem: string, work: string | null, extra: Partial<Fragment> = {}, workExtra: Partial<Fragment> = {}, mark?: string): Fragment[] => {
    const fragments = [piece(saved.assetId, source.sourceHash, 'question', stem, number, extra)];
    if (work !== null) fragments.push(piece(saved.assetId, source.sourceHash, 'student_work', work, number, workExtra));
    if (mark) fragments.push(piece(saved.assetId, source.sourceHash, 'teacher_mark', mark, number));
    return fragments;
  };
  const fragments = [
    ...spec('1', 'STEM-WRONG', 'WRONG 3'),
    ...spec('2', 'STEM-RIGHT', 'RIGHT 4'),
    ...spec('3', 'STEM-PARTIAL', 'PARTIAL 5', { check: 'low', uncertainties: ['text_mismatch'] }, { check: 'low', uncertainties: ['text_mismatch'] }),
    ...spec('4', 'STEM-BLANK', null),
    ...spec('5', 'STEM-FAILED', 'WRONG 9', { check: 'failed' }, { check: 'failed' }),
    ...spec('6', 'STEM-DIAGRAM', 'WRONG 8', { check: 'low', requiresDiagram: true, uncertainties: ['missing_diagram'] }),
    ...spec('9', 'STEM-CUT', 'WRONG 7', { check: 'low', uncertainties: ['incomplete_coverage'] }, { check: 'low', uncertainties: ['incomplete_coverage'] }),
    ...spec('7', 'STEM-CROSS', 'RIGHT 1', {}, {}, '×'),
    ...spec('8', 'STEM-TICK', 'WRONG 0', {}, {}, '√'),
  ];
  const extraction = (rows: Fragment[]): Extraction => ({
    assetId: saved.assetId, revision, document: { title: 'Synthetic worksheet', subject: '数学', date: null, printedCode: null, page: 1 },
    fragments: rows, warnings: [], runs: [],
  });
  const boundary: MaterialProvider = { extract: async (input, signal) => {
    signal.throwIfAborted();
    const final = extraction(fragments);
    await input.onProgress?.({ phase: 'located', extraction: extraction(fragments.map(fragment => ({ ...fragment, text: fragment.role === 'question' ? fragment.text : '', check: 'unchecked', uncertainties: [] }))) });
    await input.onProgress?.({ phase: 'enriching', extraction: final });
    return final;
  } };
  rt.jobs.register('extract', (id, signal) => extractMaterial(store, boundary, id, signal, undefined, rt.jobs));
  // save() queued the extract before the handler existed. Resume starts it now.
  await rt.jobs.resume();
  await expect.poll(() => JSON.stringify(db.prepare('SELECT state, error FROM material_job WHERE id=?').get(saved.job.id)), { timeout: 5_000 }).toBe(JSON.stringify({ state: 'succeeded', error: null }));
  await expect.poll(() => db.prepare("SELECT count(*) n FROM material_job WHERE kind='grade' AND state IN ('queued','running')").get(), { timeout: 5_000 }).toEqual({ n: 3 });
  const before = await intake();
  const photo = before.photos.find(item => item.id === saved.assetId)!;
  expect(before.busy).toBe(true);
  // #216: the teacher cross no longer files itself — nothing is in the notebook before a pick.
  expect(photo.questions).toHaveLength(0);
  expect(photo.candidates.map(candidate => candidate.excerpt)).toEqual(expect.arrayContaining(['STEM-WRONG', 'STEM-RIGHT', 'STEM-PARTIAL', 'STEM-BLANK', 'STEM-FAILED', 'STEM-DIAGRAM', 'STEM-CUT', 'STEM-CROSS', 'STEM-TICK']));
  // #216: the ticked row is offered (right, not preselected) instead of hidden; the cross is preselected.
  const earlyByExcerpt = new Map(photo.candidates.map(candidate => [candidate.excerpt, candidate]));
  expect(earlyByExcerpt.get('STEM-TICK')).toMatchObject({ verdict: 'right', preselected: false });
  expect(earlyByExcerpt.get('STEM-CROSS')).toMatchObject({ verdict: 'wrong', preselected: true });
  expect(photo.candidates.filter(candidate => !['STEM-TICK', 'STEM-CROSS'].includes(candidate.excerpt)).every(candidate => candidate.verdict === 'confirm' && candidate.preselected === false)).toBe(true);
  expect(readIntakeProgress(store).get(saved.assetId)?.selected).toEqual([]);
  expect((db.prepare('SELECT count(*) n FROM error_item').get() as { n: number }).n).toBe(0);
  openGrades();
  const gradeIds = (db.prepare("SELECT id FROM material_job WHERE kind='grade'").all() as { id: string }[]).map(row => row.id);
  for (const id of gradeIds) expect((await settled(rt.jobs, id)).state).toBe('succeeded');
  expect(requestIntakeGrades(store, rt.jobs, saved.assetId)).toBeUndefined();
  expect(db.prepare("SELECT count(*) n FROM material_job WHERE kind='grade'").get()).toEqual({ n: 3 });
  const graded = (await intake()).photos.find(item => item.id === saved.assetId)!;
  const byExcerpt = new Map(graded.candidates.map(candidate => [candidate.excerpt, candidate]));
  expect(byExcerpt.get('STEM-WRONG')).toMatchObject({ verdict: 'wrong', preselected: true });
  expect(byExcerpt.get('STEM-RIGHT')).toMatchObject({ verdict: 'right', preselected: false });
  expect(byExcerpt.get('STEM-PARTIAL')).toMatchObject({ verdict: 'partial', preselected: true });
  for (const excerpt of ['STEM-BLANK', 'STEM-FAILED', 'STEM-DIAGRAM', 'STEM-CUT']) expect(byExcerpt.get(excerpt)).toMatchObject({ verdict: 'confirm', preselected: false });
  expect((await intake()).busy).toBe(false);
  const storedGrades = (db.prepare('SELECT content_json FROM material_grade').all() as { content_json: string }[]).map(row => JSON.parse(row.content_json) as Grade);
  expect(storedGrades.map(grade => grade.source)).toEqual(['intake', 'intake', 'intake']);
  expect(storedGrades.map(grade => grade.result).sort()).toEqual(['correct', 'incorrect', 'partial']);
  expect(readIntakeProgress(store).get(saved.assetId)?.selected).toEqual([]);
  flushIntakeSelections(store, saved.assetId);
  // #216: no selection was saved, so nothing is filed — not even the crossed question.
  expect((db.prepare('SELECT count(*) n FROM error_item').get() as { n: number }).n).toBe(0);
  const wrong = byExcerpt.get('STEM-WRONG')!;
  for (const candidate of graded.candidates) expect(`${candidate.label}\n${candidate.excerpt}`).not.toMatch(/做错|做对|请确认|部分做错/);
  const detail = await fetch(`${base}/s/api/intake/candidates/${wrong.id.split(':')[0]}?revision=${wrong.id.split(':')[1]}`, { headers: { accept: 'application/json' } });
  expect(detail.status).toBe(200);
  const detailBody = await detail.json() as { verdict: string; preselected?: boolean; label: string; grades: unknown[] };
  expect(detailBody).toMatchObject({ verdict: 'wrong', preselected: true, grades: [] });
  expect(detailBody.label).not.toMatch(/做错|做对|请确认|部分做错/);
  const selected = await fetch(`${base}/s/api/intake/photos/${saved.assetId}/select`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ ids: [wrong.id] }),
  });
  expect(selected.status).toBe(200);
  expect(await selected.json()).toMatchObject({ included: 1 });
  const questions = store.listQuestions();
  const filed = questions.find(question => question.stem.some(fragment => fragment.text.includes('STEM-WRONG')))!;
  expect(filed.itemId).toBeTruthy();
  const notes = db.prepare('SELECT text FROM item_note WHERE item_id=?');
  expect(notes.get(filed.itemId)).toBeUndefined();
  db.prepare('INSERT INTO item_note(item_id,text,updated_at) VALUES(?,?,?)').run(filed.itemId, '学生自己的笔记', '2026-11-21');
  syncMaterialLearning(store);
  expect(notes.get(filed.itemId)).toEqual({ text: '学生自己的笔记' });
  const right = questions.find(question => question.stem.some(fragment => fragment.text.includes('STEM-RIGHT')))!;
  expect(right.itemId).toBeNull();
  expect(includeQuestions(store, [{ questionId: right.id, revision: right.revision }])).toEqual({ included: 1, skipped: 0 });
  expect(notes.get(store.getQuestion(right.id)!.itemId)).toBeUndefined();
  expect(questions.find(question => question.stem.some(fragment => fragment.text.includes('STEM-PARTIAL')))?.itemId).toBeNull();
  expect(questions.find(question => question.stem.some(fragment => fragment.text.includes('STEM-TICK')))?.itemId).toBeNull();
  expect(markedRight(questions.find(question => question.stem.some(fragment => fragment.text.includes('STEM-TICK')))!)).toBe(true);
  // #216: the ticked question stays offered until the student files or removes it.
  expect(notYetIncluded(store).flatMap(group => group.questions).some(question => question.stem.some(fragment => fragment.text.includes('STEM-TICK')))).toBe(true);
  const low = questions.find(question => question.stem.some(fragment => fragment.text.includes('STEM-PARTIAL')))!;
  expect(requestGrades(store, rt.jobs, { requestId: randomUUID(), questionIds: [low.id] }).jobs).toEqual([]);
});

// Recreate the shape of a filed item from before and after #286. The student API reads its
// worker's database, so use Vitest's isolated getDb() here as well as for the material side.
const gradeReason = 'Synthetic comparison only.';
const historicalNoteDate = '2024-04-02T12:00:00.000Z';
const historicalSaveDate = '2024-04-02T12:00:00.007Z';
async function filedNoteFixture(result: Grade['result'] | null = 'incorrect', reason = gradeReason) {
  const db = getDb();
  const owner = ensureStudentProfile().id;
  const store = new MaterialStore(db, owner);
  const base = await studentApi(store, await runtime(store));
  const asset = newId('mas'), source = newId('ast'), batch = newId('bat'), hash = randomUUID();
  db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES(?,?,?)').run(batch, owner, '2024-04-01');
  db.prepare('INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(source, batch, 'synthetic.jpg', 'image/jpeg', 1, hash, 'synthetic-unused', '2024-04-01');
  db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id) VALUES(?,?,?,?)')
    .run(asset, owner, store.createCapture(randomUUID()).id, source);
  const question = store.createQuestion({ number: '1', subject: '数学' }).id;
  const attempt = store.createAttempt(question).id;
  const stem = piece(asset, hash, 'question', '1 + 1 = ?', '1');
  const work = piece(asset, hash, 'student_work', result === 'correct' ? '2' : '3', '1');
  store.putFragment(stem);
  store.putFragment(work);
  store.linkFragment(stem.fragmentId, 1, { questionId: question, attemptId: null });
  store.linkFragment(work.fragmentId, 1, { questionId: question, attemptId: attempt });
  const addGrade = (gradeResult: Grade['result'], finding: string, createdAt: string) => {
    const grade: Grade = {
      id: newId('mgr'), attemptId: attempt, answerIds: [], basisKey: 'synthetic', result: gradeResult, source: 'intake',
      findings: [{ fragmentIds: [work.fragmentId], text: finding }], score: null, stale: false, run: gradeRun,
    };
    db.prepare('INSERT INTO material_grade(id,owner_id,attempt_id,basis_key,content_json,created_at) VALUES(?,?,?,?,?,?)')
      .run(grade.id, owner, attempt, grade.basisKey, JSON.stringify(grade), createdAt);
    return grade.id;
  };
  const gradeId = result ? addGrade(result, reason, '2024-04-01T12:00:00.000Z') : null;
  expect(includeQuestions(store, [{ questionId: question, revision: store.getQuestion(question)!.revision }])).toEqual({ included: 1, skipped: 0 });
  const item = store.getQuestion(question)!.itemId!;
  const url = (id: string) => `${base}/s/api/items/${id}`;
  const stored = (id = item) => db.prepare('SELECT text, updated_at FROM item_note WHERE item_id=?').get(id);
  const legacyNote = (text: string, id = item) => db.prepare('INSERT OR REPLACE INTO item_note(item_id,text,updated_at) VALUES(?,?,?)')
    .run(id, text, historicalNoteDate);
  const oldStudentSave = (savedAt = historicalSaveDate) => {
    // All old edits, including dictation, emitted this event just after writing the note.
    db.prepare('INSERT INTO audit_event(id,name,entity_type,entity_id,created_at) VALUES(?,?,?,?,?)')
      .run(newId('evt'), 'item_note_saved', 'item', item, savedAt);
  };
  const detail = async (id = item) => {
    const response = await fetch(url(id), { headers: { accept: 'application/json' } });
    expect(response.status).toBe(200);
    return response.json();
  };
  const save = async (text: string) => {
    const response = await fetch(`${url(item)}/remark`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ text }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ remark: { text } });
  };
  return { base, db, store, item, gradeId, addGrade, stored, legacyNote, oldStudentSave, detail, save };
}

it('serves the intake judgment separately across saving and clearing even an identically worded personal note', async () => {
  const f = await filedNoteFixture('correct');
  const judgment = `做对\n${gradeReason}`;
  expect(await f.detail()).toMatchObject({ intakeJudgment: judgment, remark: { text: '', updatedAt: null } });
  expect(f.stored()).toBeUndefined();

  const ownText = `AI 判断：${judgment}`;
  await f.save(ownText);
  syncMaterialLearning(f.store);
  expect(await f.detail()).toMatchObject({ intakeJudgment: judgment, remark: { text: ownText } });
  expect(f.stored()).toMatchObject({ text: ownText });
  await f.save('');
  syncMaterialLearning(f.store);
  expect(await f.detail()).toMatchObject({ intakeJudgment: judgment, remark: { text: '', updatedAt: null } });
  expect(f.stored()).toBeUndefined();
});

const wrongJudgment = `做错\n${gradeReason}`;
const oldGenerated = `AI 判断：${wrongJudgment}`;
const ownLines = '  下次先画图。\n再检查单位。  ';
it.each([
  { name: 'an exact machine record', raw: oldGenerated, personal: '', savedAt: null },
  { name: 'a machine record newer than the last manual save', raw: oldGenerated, personal: '', savedAt: '2024-04-01T13:00:00.000Z' },
  { name: 'the same exact text explicitly saved by a student on the old app', raw: oldGenerated, personal: oldGenerated, savedAt: historicalSaveDate },
  { name: 'student lines appended to an old judgment', raw: `${oldGenerated}\n${ownLines}`, personal: ownLines, savedAt: historicalSaveDate },
  { name: 'a personal note starting with the same label', raw: 'AI 判断：做错\n这是我写的解释。', personal: 'AI 判断：做错\n这是我写的解释。', savedAt: historicalSaveDate },
])('keeps the original row and timestamp when displaying $name', async ({ raw, personal, savedAt }) => {
  const f = await filedNoteFixture();
  f.legacyNote(raw);
  if (savedAt) f.oldStudentSave(savedAt);
  expect(await f.detail()).toMatchObject({ intakeJudgment: wrongJudgment, remark: { text: personal } });
  expect(f.stored()).toEqual({ text: raw, updated_at: historicalNoteDate });
  syncMaterialLearning(f.store);
  expect(f.stored()).toEqual({ text: raw, updated_at: historicalNoteDate });
});

// Here the old writer's 1000th code unit is the first half of 📐. SQLite stored the
// replacement character in the note; the separate grade retained the complete original.
const longFindingStart = '题'.repeat(999 - 'AI 判断：做错\n'.length);
it.each([
  { name: 'a judgment followed by student text', reason: gradeReason, oldMachineText: oldGenerated, personal: ownLines },
  { name: 'a machine-only note truncated at its old 1,000-character limit', reason: `${longFindingStart}📐合成的尾句。`, oldMachineText: `AI 判断：做错\n${longFindingStart}\uFFFD`, personal: '' },
])('retains $name as the grading evidence changes', async ({ reason, oldMachineText, personal }) => {
  const f = await filedNoteFixture('incorrect', reason);
  const raw = personal ? `${oldMachineText}\n${personal}` : oldMachineText;
  f.legacyNote(raw);
  if (personal) f.oldStudentSave();
  const history = expect.arrayContaining([`做错\n${reason}`]);
  f.db.prepare('UPDATE material_grade SET stale=1 WHERE id=?').run(f.gradeId);
  expect(await f.detail()).toMatchObject({ intakeJudgment: null, intakeJudgmentHistory: history, remark: { text: personal } });
  const currentReason = '合成的新依据。';
  f.addGrade('correct', currentReason, '2024-04-03T12:00:00.000Z');
  syncMaterialLearning(f.store);
  expect(await f.detail()).toMatchObject({ intakeJudgment: `做对\n${currentReason}`, intakeJudgmentHistory: history, remark: { text: personal } });
  expect(f.stored()).toEqual({ text: raw, updated_at: historicalNoteDate });
  await f.save('');
  expect(await f.detail()).toMatchObject({ intakeJudgment: `做对\n${currentReason}`, intakeJudgmentHistory: history, remark: { text: '' } });
});

it('does not label conflicting live grades as previous judgments without a matching old machine record', async () => {
  const f = await filedNoteFixture(null);
  const firstReason = '第一份合成依据。';
  f.addGrade('correct', firstReason, '2024-04-01T10:00:00.000Z');
  f.addGrade('incorrect', '另一份合成依据。', '2024-04-01T11:00:00.000Z');
  syncMaterialLearning(f.store);
  expect(await f.detail()).toMatchObject({ intakeJudgment: null, intakeJudgmentHistory: [], remark: { text: '' } });

  const previouslyShown = `做对\n${firstReason}`;
  f.legacyNote(`AI 判断：${previouslyShown}`);
  expect(await f.detail()).toMatchObject({ intakeJudgment: null, intakeJudgmentHistory: [previouslyShown], remark: { text: '' } });
  await f.save('我的新笔记。');
  expect(await f.detail()).toMatchObject({ intakeJudgment: null, intakeJudgmentHistory: [previouslyShown], remark: { text: '我的新笔记。' } });
});

it('preserves the full old note on a material or legacy item without supporting grading evidence', async () => {
  const f = await filedNoteFixture(null);
  const [legacy] = seedPracticeItems(1);
  for (const id of [f.item, legacy!]) {
    f.legacyNote(oldGenerated, id);
    expect(await f.detail(id)).toMatchObject({ intakeJudgment: null, remark: { text: oldGenerated, updatedAt: historicalNoteDate } });
    expect(f.stored(id)).toEqual({ text: oldGenerated, updated_at: historicalNoteDate });
  }
  // A later grade can coincidentally match an older student's text. It was not the author of that note.
  f.addGrade('incorrect', gradeReason, '2024-04-03T12:00:00.000Z');
  syncMaterialLearning(f.store);
  expect(await f.detail()).toMatchObject({ intakeJudgment: wrongJudgment, remark: { text: oldGenerated, updatedAt: historicalNoteDate } });
});

it('does not let an intake grade override a teacher mark or file a verified stem', () => {
  const { db, store } = setup();
  const asset = 'asset-mark';
  db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES (?,?,?)').run('batch-mark', 'a', '2026-11-21');
  db.prepare('INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at) VALUES (?,?,?,?,?,?,?,?)').run('src-mark', 'batch-mark', 'synthetic.jpg', 'image/jpeg', 1, 'hash', '/synthetic.jpg', '2026-11-21');
  db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id) VALUES (?,?,?,?)').run(asset, 'a', store.createCapture(randomUUID()).id, 'src-mark');
  const make = (number: string, stem: string, mark: string) => {
    const id = store.createQuestion({ number, subject: '数学' }).id;
    const question = piece(asset, 'hash', 'question', stem, number);
    const work = piece(asset, 'hash', 'student_work', 'WRONG', number);
    const tick = piece(asset, 'hash', 'teacher_mark', mark, number);
    for (const fragment of [question, work, tick]) store.putFragment(fragment);
    const attempt = store.createAttempt(id).id;
    store.linkFragment(question.fragmentId, 1, { questionId: id, attemptId: null });
    store.linkFragment(work.fragmentId, 1, { questionId: id, attemptId: attempt });
    store.linkFragment(tick.fragmentId, 1, { questionId: id, attemptId: null });
    return { id, attempt, work };
  };
  const crossed = make('1', 'STEM-CROSS', '×');
  const ticked = make('2', 'STEM-TICK', '√');
  // #216: even a verified cross no longer files by itself; every question waits for an explicit pick.
  expect(store.getQuestion(crossed.id)!.itemId).toBeNull();
  expect(store.getQuestion(ticked.id)!.itemId).toBeNull();
  const insert = (question: { id: string; attempt: string; work: Fragment }, source: 'intake' | undefined, result: Grade['result']) => {
    const grade: Grade = {
      id: newId('mgr'), attemptId: question.attempt, answerIds: [], basisKey: 'synthetic', result,
      findings: [{ fragmentIds: [question.work.fragmentId], text: 'Synthetic comparison only.' }],
      score: null, stale: false, run: gradeRun, ...(source ? { source } : {}),
    };
    db.prepare('INSERT INTO material_grade(id,owner_id,attempt_id,basis_key,dependencies_json,content_json,stale) VALUES (?,?,?,?,?,?,?)')
      .run(grade.id, 'a', question.attempt, grade.basisKey, '[]', JSON.stringify(grade), 0);
  };
  insert(ticked, 'intake', 'incorrect');
  insert(crossed, 'intake', 'correct');
  syncMaterialLearning(store);
  expect(store.getQuestion(ticked.id)!.itemId).toBeNull();
  expect(markedRight(store.getQuestion(ticked.id)!)).toBe(true);
  // #216: a ticked question is offered too (verdict right, not preselected) instead of being hidden.
  expect(notYetIncluded(store).flatMap(group => group.questions).map(question => question.id)).toContain(ticked.id);
  expect(intakeVerdict(readQuestion(store, ticked.id)!)).toEqual({ verdict: 'right', preselected: false });
  expect(intakeVerdict(readQuestion(store, crossed.id)!)).toEqual({ verdict: 'wrong', preselected: true });
  expect(store.getQuestion(crossed.id)!.itemId).toBeNull();
  insert(ticked, undefined, 'incorrect');
  syncMaterialLearning(store);
  // #216: a workspace grade no longer files; only an explicit pick does. The teacher tick still wins
  // the displayed verdict (marks win over grades), while markedRight acknowledges the workspace grade.
  expect(store.getQuestion(ticked.id)!.itemId).toBeNull();
  expect(markedRight(store.getQuestion(ticked.id)!)).toBe(false);
  expect(intakeVerdict(readQuestion(store, ticked.id)!)).toEqual({ verdict: 'right', preselected: false });
  expect(includeQuestions(store, [{ questionId: ticked.id, revision: store.getQuestion(ticked.id)!.revision }])).toEqual({ included: 1, skipped: 0 });
  expect(store.getQuestion(ticked.id)!.itemId).toBeTruthy();
});

it('defers intake grading at capacity 1 and leaves confirm when enqueue rejects with 429 or 503', async () => {
  const { db, store } = setup();
  const limited = await runtime(store, 1);
  const bytes = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#fff' } }).png().toBuffer();
  const saved = await limited.uploads.save({ captureId: store.createCapture(randomUUID()).id, uploadId: randomUUID(), filename: 'synthetic.png', bytes, hints: {} });
  const source = limited.uploads.source(saved.assetId);
  const revision = (db.prepare('SELECT revision FROM material_asset WHERE id=?').get(saved.assetId) as { revision: number }).revision;
  const question = piece(saved.assetId, source.sourceHash, 'question', 'STEM-QUEUED', '1', { revision });
  const work = piece(saved.assetId, source.sourceHash, 'student_work', 'WRONG', '1', { revision });
  const extraction: Extraction = {
    assetId: saved.assetId, revision, document: { title: null, subject: '数学', date: null, printedCode: null, page: 1 },
    fragments: [question, work], warnings: [], runs: [],
  };
  limited.jobs.register('grade', (id, signal) => gradeQuestion(store, gradingProvider(), id, signal));
  limited.jobs.register('extract', (id, signal) => extractMaterial(store, { extract: async () => extraction }, id, signal, undefined, limited.jobs));
  await limited.jobs.resume();
  await expect.poll(() => JSON.stringify(db.prepare('SELECT state, error FROM material_job WHERE id=?').get(saved.job.id)), { timeout: 5_000 }).toBe(JSON.stringify({ state: 'succeeded', error: null }));
  // Deferred grade drains once extract frees the single slot.
  await expect.poll(() => db.prepare("SELECT count(*) n FROM material_job WHERE kind='grade' AND state='succeeded'").get(), { timeout: 5_000 }).toEqual({ n: 1 });
  expect(intakeVerdict(store.listQuestions()[0], store)).toEqual({ verdict: 'wrong', preselected: true });

  const rateLimited = { enqueue() { throw new MobileRequestError(429, 'capacity_full', '处理队列已满，请稍后重试。'); } } as unknown as MaterialJobs;
  const paused = { enqueue() { throw new MobileRequestError(503, 'service_paused', '处理服务已暂停，请稍后重试。'); } } as unknown as MaterialJobs;
  const second = piece(saved.assetId, source.sourceHash, 'question', 'STEM-429', '2', { revision });
  const secondWork = piece(saved.assetId, source.sourceHash, 'student_work', 'WRONG', '2', { revision });
  db.prepare("UPDATE material_job SET state='running' WHERE owner_id=? AND id=?").run(store.studentId, saved.job.id);
  await extractMaterial(store, { extract: async () => ({ ...extraction, fragments: [...extraction.fragments, second, secondWork] }) }, saved.job.id, new AbortController().signal, undefined, rateLimited);
  expect(intakeVerdict(store.listQuestions().find(item => item.number === '2'), store)).toEqual({ verdict: 'confirm', preselected: false });

  const third = piece(saved.assetId, source.sourceHash, 'question', 'STEM-PAUSED', '3', { revision });
  const thirdWork = piece(saved.assetId, source.sourceHash, 'student_work', 'WRONG', '3', { revision });
  db.prepare("UPDATE material_job SET state='running' WHERE owner_id=? AND id=?").run(store.studentId, saved.job.id);
  await extractMaterial(store, { extract: async () => ({ ...extraction, fragments: [...extraction.fragments, second, secondWork, third, thirdWork] }) }, saved.job.id, new AbortController().signal, undefined, paused);
  expect(store.listQuestions().some(item => item.stem.some(fragment => fragment.text === 'STEM-PAUSED'))).toBe(true);
  expect(intakeVerdict(store.listQuestions().find(item => item.number === '3'), store)).toEqual({ verdict: 'confirm', preselected: false });
});

it('drains all unmarked grades beyond jobCapacity and generates reference answers for unanswered questions without grading them', async () => {
  const { db, store } = setup();
  const rt = await runtime(store, 2);
  let releaseJobs!: () => void;
  const gate = new Promise<void>(resolve => { releaseJobs = resolve; });
  const provider = gradingProvider();
  rt.jobs.register('grade', (id, signal) => gradeQuestion(store, {
    answer: provider.answer,
    grade: async input => { await gate; return provider.grade(input); },
  }, id, signal));
  rt.jobs.register('answer', (id, signal) => generateAnswer(store, {
    answer: async input => { await gate; return provider.answer(input); },
  }, id, signal));
  const base = await studentApi(store, rt);
  const intake = async (): Promise<Intake> => {
    const response = await fetch(`${base}/s/api/intake`, { headers: { accept: 'application/json' } });
    expect(response.status).toBe(200);
    return response.json() as Promise<Intake>;
  };
  const bytes = await sharp({ create: { width: 80, height: 80, channels: 3, background: '#fff' } }).png().toBuffer();
  const saved = await rt.uploads.save({ captureId: store.createCapture(randomUUID()).id, uploadId: randomUUID(), filename: 'unmarked-6.png', bytes, hints: {} });
  const source = rt.uploads.source(saved.assetId);
  const revision = (db.prepare('SELECT revision FROM material_asset WHERE id=?').get(saved.assetId) as { revision: number }).revision;
  const fragments: Fragment[] = [
    piece(saved.assetId, source.sourceHash, 'question', 'STEM-1-WRONG', '1', { revision }),
    piece(saved.assetId, source.sourceHash, 'student_work', 'WRONG 1', '1', { revision }),
    piece(saved.assetId, source.sourceHash, 'question', 'STEM-2-RIGHT', '2', { revision }),
    piece(saved.assetId, source.sourceHash, 'student_work', 'RIGHT 2', '2', { revision }),
    piece(saved.assetId, source.sourceHash, 'question', 'STEM-3-PARTIAL', '3', { revision }),
    piece(saved.assetId, source.sourceHash, 'student_work', 'PARTIAL 3', '3', { revision }),
    piece(saved.assetId, source.sourceHash, 'question', 'STEM-4-WRONG', '4', { revision }),
    piece(saved.assetId, source.sourceHash, 'student_work', 'WRONG 4', '4', { revision }),
    piece(saved.assetId, source.sourceHash, 'question', 'STEM-5-BLANK', '5', { revision }),
    piece(saved.assetId, source.sourceHash, 'question', 'STEM-6-BLANK', '6', { revision }),
    piece(saved.assetId, source.sourceHash, 'question', 'STEM-7-LOW-BLANK', '7', { revision, check: 'low', uncertainties: ['text_mismatch'] }),
  ];
  const extraction: Extraction = {
    assetId: saved.assetId, revision, document: { title: 'Unmarked 6', subject: '数学', date: null, printedCode: null, page: 1 },
    fragments, warnings: [], runs: [],
  };
  const extractions = new Map<string, Extraction>([[saved.assetId, extraction]]);
  rt.jobs.register('extract', (id, signal) => extractMaterial(store, {
    extract: async input => {
      const configured = extractions.get(input.assetId);
      if (configured) return configured;
      const src = rt.uploads.source(input.assetId);
      return {
        assetId: input.assetId, revision: input.revision, document: { title: 'Blank only', subject: '数学', date: null, printedCode: null, page: 1 },
        fragments: [piece(input.assetId, src.sourceHash, 'question', 'STEM-ONLY-BLANK', '1', { revision: input.revision })],
        warnings: [], runs: [],
      };
    },
  }, id, signal, undefined, rt.jobs));
  await rt.jobs.resume();
  await expect.poll(() => JSON.stringify(db.prepare('SELECT state, error FROM material_job WHERE id=?').get(saved.job.id)), { timeout: 5_000 }).toBe(JSON.stringify({ state: 'succeeded', error: null }));
  // All 4 answered questions have grade jobs and both blanks have answer jobs, despite capacity = 2.
  expect(db.prepare("SELECT count(*) n FROM material_job WHERE kind='grade'").get()).toEqual({ n: 4 });
  expect(db.prepare("SELECT count(*) n FROM material_job WHERE kind='answer'").get()).toEqual({ n: 2 });
  const mid = await intake();
  const midPhoto = mid.photos.find(photo => photo.id === saved.assetId)!;
  expect(mid.busy).toBe(true);
  expect(midPhoto.grading).toBe(true);
  expect(midPhoto.statusText).toBe('未见批改痕迹 · AI 正在批改');

  releaseJobs();
  await expect.poll(() => db.prepare("SELECT count(*) n FROM material_job WHERE kind IN ('grade','answer') AND state='succeeded'").get(), { timeout: 5_000 }).toEqual({ n: 6 });

  const after = await intake();
  expect(after.busy).toBe(false);
  const photo = after.photos.find(item => item.id === saved.assetId)!;
  expect(photo.grading).toBeUndefined();
  expect(photo.statusText).toBe('勾选后点「加入」才会进错题本');
  const byExcerpt = new Map(photo.candidates.map(candidate => [candidate.excerpt, candidate]));
  expect(byExcerpt.get('STEM-1-WRONG')).toMatchObject({ verdict: 'wrong', preselected: true });
  expect(byExcerpt.get('STEM-2-RIGHT')).toMatchObject({ verdict: 'right', preselected: false });
  expect(byExcerpt.get('STEM-3-PARTIAL')).toMatchObject({ verdict: 'partial', preselected: true });
  expect(byExcerpt.get('STEM-4-WRONG')).toMatchObject({ verdict: 'wrong', preselected: true });
  expect(byExcerpt.get('STEM-5-BLANK')).toMatchObject({ verdict: 'confirm', preselected: false, unanswered: true });
  expect(byExcerpt.get('STEM-6-BLANK')).toMatchObject({ verdict: 'confirm', preselected: false, unanswered: true });
  // Low-check unanswered stem stays labeled unanswered, but strict answerEligibility blocks generating a reference answer.
  expect(byExcerpt.get('STEM-7-LOW-BLANK')).toMatchObject({ verdict: 'confirm', preselected: false, unanswered: true });
  expect(store.listQuestions().find(item => item.number === '7')?.answers).toEqual([]);
  expect(byExcerpt.get('STEM-1-WRONG')?.unanswered).toBeUndefined();

  // Unanswered candidate detail includes the auto-generated AI reference answer and no grade.
  const blank = byExcerpt.get('STEM-5-BLANK')!;
  const detailResponse = await fetch(`${base}/s/api/intake/candidates/${blank.id.split(':')[0]}?revision=${blank.id.split(':')[1]}`, { headers: { accept: 'application/json' } });
  expect(detailResponse.status).toBe(200);
  const detail = await detailResponse.json() as { unanswered?: boolean; answers: { source: string; text: string }[]; grades: unknown[] };
  expect(detail.unanswered).toBe(true);
  expect(detail.grades).toEqual([]);
  expect(detail.answers).toEqual([expect.objectContaining({ source: 'ai', text: 'Synthetic reference: 2' })]);

  // A page containing only unanswered questions reports answer generation cleanly.
  const blankOnly = await rt.uploads.save({ captureId: store.createCapture(randomUUID()).id, uploadId: randomUUID(), filename: 'blank-only.png', bytes, hints: { captureMode: 'single' } });
  await expect.poll(() => db.prepare("SELECT count(*) n FROM material_job WHERE kind='answer' AND state='succeeded'").get(), { timeout: 5_000 }).toEqual({ n: 3 });
  const blankView = (await intake()).photos.find(item => item.id === blankOnly.assetId)!;
  expect(blankView.statusText).toBe('未作答 · 已备好参考答案，需要时可勾选加入');
  expect(blankView.candidates[0]).toMatchObject({ verdict: 'confirm', preselected: false, unanswered: true });
});

it('keeps workspace grading strict; a workspace grade suggests wrong but only an explicit pick files', async () => {
  const { store } = setup();
  const rt = await runtime(store);
  rt.jobs.register('grade', (id, signal) => gradeQuestion(store, gradingProvider(), id, signal));
  const asset = 'asset-workspace';
  store.db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES (?,?,?)').run('batch-ws', 'a', '2026-11-21');
  store.db.prepare('INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at) VALUES (?,?,?,?,?,?,?,?)').run('src-ws', 'batch-ws', 'synthetic.jpg', 'image/jpeg', 1, 'hash', '/synthetic.jpg', '2026-11-21');
  store.db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id) VALUES (?,?,?,?)').run(asset, 'a', store.createCapture(randomUUID()).id, 'src-ws');
  const add = (number: string, text: string, check: Fragment['check']) => {
    const id = store.createQuestion({ number, subject: '数学' }).id;
    const stem = piece(asset, 'hash', 'question', text, number);
    const work = piece(asset, 'hash', 'student_work', 'WRONG', number, { check });
    store.putFragment(stem); store.putFragment(work);
    const attempt = store.createAttempt(id).id;
    store.linkFragment(stem.fragmentId, 1, { questionId: id, attemptId: null });
    store.linkFragment(work.fragmentId, 1, { questionId: id, attemptId: attempt });
    return id;
  };
  const ready = add('1', 'STEM-WORKSPACE', 'passed');
  const low = add('2', 'STEM-LOW', 'low');
  expect(requestGrades(store, rt.jobs, { requestId: randomUUID(), questionIds: [low] }).jobs).toEqual([]);
  const action = requestGrades(store, rt.jobs, { requestId: randomUUID(), questionIds: [ready] });
  expect(action.jobs).toHaveLength(1);
  expect((await settled(rt.jobs, action.jobs[0]!.id)).state).toBe('succeeded');
  const graded = readQuestion(store, ready)!;
  expect(graded.grades[0]!.result).toBe('incorrect');
  expect(graded.grades[0]!.source).toBeUndefined();
  // #216: the workspace grade no longer files the question; an explicit inclusion does.
  expect(graded.itemId).toBeNull();
  expect(includeQuestions(store, [{ questionId: ready, revision: graded.revision }])).toEqual({ included: 1, skipped: 0 });
  expect(readQuestion(store, ready)!.itemId).toBeTruthy();
  expect(readQuestion(store, low)!.itemId).toBeNull();
  const intake = requestIntakeGrades(store, rt.jobs, asset);
  expect(intake).toBeUndefined();
  expect(store.db.prepare("SELECT count(*) n FROM material_job WHERE kind='grade' AND question_id=?").get(low)).toEqual({ n: 1 });
  expect((await settled(rt.jobs, (store.db.prepare("SELECT id FROM material_job WHERE kind='grade' AND question_id=?").get(low) as { id: string }).id)).state).toBe('succeeded');
  const provisional = readQuestion(store, low)!;
  expect(provisional.grades[0]).toMatchObject({ result: 'incorrect', source: 'intake' });
  expect(provisional.itemId).toBeNull();
  expect(intakeVerdict(provisional)).toEqual({ verdict: 'wrong', preselected: true });
});

it('#346 searches the personal suffix of a historical note without matching its AI judgment', async () => {
  const f = await filedNoteFixture('incorrect', 'MachineOnly346');
  const aggregate = parentAggregateJson();
  expect(aggregate).toMatchObject({ topWeakTags: expect.any(Array) });
  const raw = 'AI 判断：做错\nMachineOnly346\nPersonalOnly346 检查符号';
  f.legacyNote(raw);
  f.oldStudentSave();
  const lookup = async (q: string) => {
    const params = new URLSearchParams({ subject: '数学', grade: '全部', q });
    const response = await fetch(f.base + '/s/api/notebook?' + params);
    expect(response.status).toBe(200);
    const body = await response.json() as import('../../src/web/apiTypes.js').NotebookResponse;
    return body.groups.flatMap(group => group.items.map(item => item.id));
  };
  expect(await lookup('PersonalOnly346')).toEqual([f.item]);
  expect(parentAggregateJson()).toEqual(aggregate);
  expect(await lookup('MachineOnly346')).toEqual([]);
  f.db.prepare('UPDATE material_grade SET stale=1 WHERE id=?').run(f.gradeId);
  expect(await lookup('MachineOnly346')).toEqual([]);
  expect(f.stored()).toEqual({ text: raw, updated_at: historicalNoteDate });
  await f.save('MachineOnly346');
  expect(await lookup('MachineOnly346')).toEqual([f.item]);
  expect(await lookup('PersonalOnly346')).toEqual([]);
  expect(parentAggregateJson()).toEqual(aggregate);
});
