import { afterEach, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { SCHEMA_SQL } from '../../src/db/schema.js';
import { migrateMaterials } from '../../src/materials/schema.js';
import { MaterialStore } from '../../src/materials/store.js';
import { MaterialJobs } from '../../src/materials/jobs.js';
import { MaterialUploads } from '../../src/materials/uploads.js';
import { MobileRecognitionService } from '../../src/mobile/service.js';
import { MobileRecognitionStore } from '../../src/mobile/store.js';
import { registerMaterialAnswers, requestAnswers } from '../../src/materials/answers.js';
import { registerMaterialGrading, requestGrades } from '../../src/materials/grading.js';
import { readQuestion } from '../../src/materials/queries.js';
import type { Fragment } from '../../src/materials/contracts.js';
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(SCHEMA_SQL);
  migrateMaterials(db);
  db.exec("INSERT INTO student_profile(id,nickname,created_at) VALUES ('a','Synthetic','2026-10-20')");
  cleanups.push(() => db.close());
  return new MaterialStore(db, 'a');
}
function question(store: MaterialStore, withWork: boolean) {
  const q = store.createQuestion({ number: '12' });
  const id = randomUUID();
  const captureId = store.createCapture(randomUUID()).id;
  store.db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES (?,?,?)').run(id, store.studentId, '2026-10-20');
  store.db.prepare('INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at) VALUES (?,?,?,?,?,?,?,?)').run(id, id, 'synthetic.jpg', 'image/jpeg', 1, id, '/synthetic.jpg', '2026-10-20');
  store.db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id) VALUES (?,?,?,?)').run(id, store.studentId, captureId, id);
  const base = { assetId: id, revision: 1, sourceHash: id, box: { x: 0, y: 0, width: 1, height: 1 }, number: '12', subpart: null, page: 1, requiresDiagram: false, check: 'passed' as const, uncertainties: [] };
  const stem: Fragment = { ...base, fragmentId: randomUUID(), role: 'question', text: '（1）求第一天运走的箱数。\n（2）求第二天运走的箱数。', order: 0 };
  store.putFragment(stem);
  store.linkFragment(stem.fragmentId, 1, { questionId: q.id, attemptId: null });
  if (withWork) {
    const attempt = store.createAttempt(q.id);
    const work: Fragment = { ...base, fragmentId: randomUUID(), role: 'student_work', text: '（1）4 箱', order: 1 };
    store.putFragment(work);
    store.linkFragment(work.fragmentId, 1, { questionId: q.id, attemptId: attempt.id });
  }
  return q.id;
}
async function runtime(store: MaterialStore) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'answer-coverage-'));
  const scheduler = new MobileRecognitionService(await MobileRecognitionStore.open(dir), {
    inventory: async () => ({ candidates: [], warnings: [], capacityReached: false }),
    recognizeQuestion: async () => { throw new Error('unused'); },
  });
  const jobs = new MaterialJobs(store, scheduler, null);
  jobs.retryDelaysMs = [0, 0];
  const uploads = new MaterialUploads(store, jobs, null);
  cleanups.push(async () => { await scheduler.stop(); rmSync(dir, { recursive: true, force: true }); });
  return { jobs, uploads };
}
async function fakeOpenAi() {
  const calls = { answer: 0, grade: 0 };
  let answerText = '（1）4 箱';
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const data = JSON.parse(body.messages[1].content[0].text);
    res.setHeader('content-type', 'application/json');
    if (data.operation === 'answer') {
      calls.answer++;
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ questionId: data.questionId, basisKey: data.basisKey, text: answerText, fragmentIds: data.fragments.map((f: Fragment) => f.fragmentId) }) } }] }));
    } else {
      calls.grade++;
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ questionId: data.questionId, attemptId: data.attemptId, basisKey: data.basisKey, result: 'correct', findings: [{ fragmentIds: [data.work[0].fragmentId], text: 'Synthetic grade.' }], score: null }) } }] }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { calls, setAnswer: (text: string) => { answerText = text; }, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` };
}
async function settled(jobs: MaterialJobs, id: string) {
  for (let i = 0; i < 400; i++) {
    const job = jobs.get(id)!;
    if (!['queued', 'running'].includes(job.state)) return job;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('job did not settle');
}
const count = (store: MaterialStore, table: string) => (store.db.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n;
async function expectInvalidAnswerJob(store: MaterialStore, jobs: MaterialJobs, id: string) {
  expect((await settled(jobs, id)).state).toBe('failed');
  const row = store.db.prepare('SELECT error,result_json FROM material_job WHERE owner_id=? AND id=?').get(store.studentId, id) as { error: string; result_json: string | null };
  expect(JSON.parse(row.error)).toMatchObject({ code: 'invalid_output', retryable: false });
  expect(row.result_json).toBeNull();
  const stages = Object.values(jobs.execution(id).stages);
  expect(stages).toHaveLength(1);
  expect(stages[0]).toMatchObject({ state: 'failed', attempts: 1, error: { code: 'invalid_output', retryable: false } });
  expect(stages.some(stage => stage.state === 'succeeded')).toBe(false);
  expect(count(store, 'material_answer')).toBe(0);
  expect(count(store, 'material_answer_operation')).toBe(0);
  expect(count(store, 'material_grade')).toBe(0);
}
it('rejects an answer that omits (2) in an answer job and a grade needing an answer, without retry or persistence', async () => {
  const store = setup();
  const rt = await runtime(store);
  const server = await fakeOpenAi();
  const options = { mode: 'openai' as const, chat: { baseUrl: server.baseUrl, apiKey: 'synthetic', models: { material_extract: 'e', material_verify: 'v', material_answer: 'a', material_grade: 'g' }, timeoutMs: 2000, bailianOnly: false } };
  registerMaterialAnswers(store, rt.jobs, rt.uploads, options);
  registerMaterialGrading(store, rt.jobs, rt.uploads, options);
  const questionId = question(store, true);

  const answerJob = requestAnswers(store, rt.jobs, { requestId: randomUUID(), questionIds: [questionId] }).jobs[0]!;
  await expectInvalidAnswerJob(store, rt.jobs, answerJob.id);
  expect(server.calls).toEqual({ answer: 1, grade: 0 });
  expect(readQuestion(store, questionId)!.answers).toEqual([]);

  const gradeJob = requestGrades(store, rt.jobs, { requestId: randomUUID(), questionIds: [questionId] }).jobs[0]!;
  await expectInvalidAnswerJob(store, rt.jobs, gradeJob.id);
  expect(server.calls).toEqual({ answer: 2, grade: 0 });
  expect(readQuestion(store, questionId)!.grades).toEqual([]);

  server.setAnswer('（1）4 箱\n（2）5 箱');
  const okJob = requestAnswers(store, rt.jobs, { requestId: randomUUID(), questionIds: [questionId] }).jobs[0]!;
  expect((await settled(rt.jobs, okJob.id)).state).toBe('succeeded');
  expect(server.calls).toEqual({ answer: 3, grade: 0 });
  expect(readQuestion(store, questionId)!.answers).toMatchObject([{ source: 'ai', text: '（1）4 箱\n（2）5 箱' }]);
});
