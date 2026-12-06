/** #216: nothing is filed automatically any more. After extraction every question (wrong, right,
 * undecided) is offered; only an explicit pick files it. Items filed before the change keep their
 * place. Synthetic data only; no real model calls. */
import { afterEach, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import sharp from 'sharp';
import { SCHEMA_SQL } from '../../src/db/schema.js';
import { newId, now, getDb } from '../../src/db/connection.js';
import { migrateMaterials } from '../../src/materials/schema.js';
import { MaterialStore } from '../../src/materials/store.js';
import { MaterialJobs } from '../../src/materials/jobs.js';
import { MaterialUploads } from '../../src/materials/uploads.js';
import { extractMaterial } from '../../src/materials/extraction.js';
import { questionIncluded, syncMaterialLearning, excludeQuestions, notYetIncluded } from '../../src/materials/learning.js';
import { learningIncluded } from '../../src/learning/sources.js';
import { ensureStudentProfile } from '../../src/services/studentService.js';
import { MobileRecognitionService } from '../../src/mobile/service.js';
import { MobileRecognitionStore } from '../../src/mobile/store.js';
import { AdmissionController } from '../../src/mobile/admission.js';
import { createStudentApi } from '../../src/web/api.js';
import type { Extraction, Fragment } from '../../src/materials/contracts.js';
import type { MaterialProvider } from '../../src/materials/provider.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function piece(assetId: string, sourceHash: string, role: Fragment['role'], text: string, number: string, extra: Partial<Fragment> = {}): Fragment {
  return {
    assetId, fragmentId: newId('mfr'), revision: 1, sourceHash, box: { x: 0.05, y: 0.05, width: 0.4, height: 0.1 },
    role, text, number, subpart: null, page: 1, order: 0, requiresDiagram: false, check: 'passed', uncertainties: [], ...extra,
  };
}

async function runtime(store: MaterialStore) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'intake-explicit-'));
  const admission = new AdmissionController({ jobCapacity: 8, diskProbe: async () => 10n ** 12n });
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
  return { dir, jobs, uploads, scheduler };
}

type Candidate = { id: string; label: string; excerpt: string; verdict: string; preselected?: boolean };
type Intake = { busy: boolean; photos: { id: string; state: string; statusText: string; candidates: Candidate[]; questions: { id: string; excerpt: string }[] }[] };

async function apiBase(store: MaterialStore, rt: Awaited<ReturnType<typeof runtime>>): Promise<string> {
  const app = express();
  app.use('/s/api', createStudentApi({
    mobileDataDir: rt.dir, materials: store, service: rt.scheduler, timeZone: 'Asia/Singapore', now: () => new Date(),
  }, { studentHostWorker: true, service: rt.scheduler, materialsJobs: rt.jobs, accountRoleOf: () => 'student', inviteExpiresOf: () => null }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

it('after extraction a wrong, a right and an undecided question are all offered; nothing is filed until a pick', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON'); db.exec(SCHEMA_SQL); migrateMaterials(db);
  db.exec("INSERT INTO student_profile(id,nickname,created_at) VALUES ('a','Synthetic','2026-11-21')");
  cleanups.push(() => db.close());
  const store = new MaterialStore(db, 'a');
  const rt = await runtime(store);
  const base = await apiBase(store, rt);
  const intake = async (): Promise<Intake> => {
    const response = await fetch(`${base}/s/api/intake`, { headers: { accept: 'application/json' } });
    expect(response.status).toBe(200);
    return response.json() as Promise<Intake>;
  };
  const bytes = await sharp({ create: { width: 80, height: 80, channels: 3, background: '#fff' } }).png().toBuffer();
  const saved = await rt.uploads.save({ captureId: store.createCapture(randomUUID()).id, uploadId: randomUUID(), filename: 'synthetic.png', bytes, hints: {} });
  const source = rt.uploads.source(saved.assetId);
  const revision = (db.prepare('SELECT revision FROM material_asset WHERE id=?').get(saved.assetId) as { revision: number }).revision;
  const fragments = [
    piece(saved.assetId, source.sourceHash, 'question', 'EXPLICIT-WRONG 计算 1+1。', '1'),
    piece(saved.assetId, source.sourceHash, 'teacher_mark', '×', '1'),
    piece(saved.assetId, source.sourceHash, 'question', 'EXPLICIT-RIGHT 计算 2+2。', '2'),
    piece(saved.assetId, source.sourceHash, 'teacher_mark', '√', '2'),
    piece(saved.assetId, source.sourceHash, 'question', 'EXPLICIT-UNDECIDED 计算 3+3。', '3'),
  ];
  const extraction: Extraction = {
    assetId: saved.assetId, revision, document: { title: 'Synthetic worksheet', subject: '数学', date: null, printedCode: null, page: 1 },
    fragments, warnings: [], runs: [],
  };
  const boundary: MaterialProvider = { extract: async (_input, signal) => { signal.throwIfAborted(); return extraction; } };
  rt.jobs.register('extract', (id, signal) => extractMaterial(store, boundary, id, signal, undefined, rt.jobs));
  await rt.jobs.resume();
  await expect.poll(() => JSON.stringify(db.prepare('SELECT state, error FROM material_job WHERE id=?').get(saved.job.id)), { timeout: 5_000 }).toBe(JSON.stringify({ state: 'succeeded', error: null }));

  // Nothing filed by itself — not even the crossed question.
  expect((db.prepare('SELECT count(*) n FROM error_item').get() as { n: number }).n).toBe(0);
  expect(store.listQuestions().every(question => question.itemId === null)).toBe(true);
  const photo = (await intake()).photos.find(item => item.id === saved.assetId)!;
  expect(photo.questions).toHaveLength(0);
  expect(photo.candidates).toHaveLength(3);
  const byExcerpt = new Map(photo.candidates.map(candidate => [candidate.excerpt, candidate]));
  expect(byExcerpt.get('EXPLICIT-WRONG 计算 1+1。')).toMatchObject({ verdict: 'wrong', preselected: true });
  expect(byExcerpt.get('EXPLICIT-RIGHT 计算 2+2。')).toMatchObject({ verdict: 'right', preselected: false });
  expect(byExcerpt.get('EXPLICIT-UNDECIDED 计算 3+3。')).toMatchObject({ verdict: 'confirm', preselected: false });
  // The photo line must not claim the unfiled wrong row is already in the notebook.
  expect(photo.statusText).not.toContain('已加入错题本');

  // Selecting the RIGHT row is accepted and files exactly that question.
  const right = byExcerpt.get('EXPLICIT-RIGHT 计算 2+2。')!;
  const selected = await fetch(`${base}/s/api/intake/photos/${saved.assetId}/select`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ ids: [right.id] }),
  });
  expect(selected.status).toBe(200);
  expect(await selected.json()).toMatchObject({ included: 1 });
  expect((db.prepare('SELECT count(*) n FROM error_item').get() as { n: number }).n).toBe(1);
  expect((db.prepare('SELECT text_excerpt FROM error_item').get() as { text_excerpt: string }).text_excerpt).toContain('EXPLICIT-RIGHT');
  const after = (await intake()).photos.find(item => item.id === saved.assetId)!;
  expect(after.questions.map(question => question.excerpt)).toEqual(['EXPLICIT-RIGHT 计算 2+2。']);
  expect(after.candidates.map(candidate => candidate.excerpt).sort()).toEqual(['EXPLICIT-UNDECIDED 计算 3+3。', 'EXPLICIT-WRONG 计算 1+1。']);
  // The wrong row is still offered and preselected; the undecided one is offered, not preselected.
  const still = new Map(after.candidates.map(candidate => [candidate.excerpt, candidate]));
  expect(still.get('EXPLICIT-WRONG 计算 1+1。')).toMatchObject({ verdict: 'wrong', preselected: true });
  expect(still.get('EXPLICIT-UNDECIDED 计算 3+3。')).toMatchObject({ verdict: 'confirm', preselected: false });
});

it('an item filed before #216 (no inclusion row) stays filed, listed and removable', async () => {
  // Shared test database so the learning projections (getDb) see the same rows.
  const owner = ensureStudentProfile().id;
  const db = getDb();
  const store = new MaterialStore(db, owner);
  const rt = await runtime(store);
  const base = await apiBase(store, rt);
  const batch = newId('bat'); const asset = newId('ast');
  db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES (?,?,?)').run(batch, owner, now());
  db.prepare('INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at) VALUES (?,?,?,?,?,?,?,?)').run(asset, batch, 'synthetic.jpg', 'image/jpeg', 1, 'hash', '/synthetic.jpg', now());
  db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id) VALUES (?,?,?,?)').run(asset, owner, store.createCapture(randomUUID()).id, asset);
  const question = store.createQuestion({ number: '1', subject: '数学' }).id;
  const stem = piece(asset, 'hash', 'question', 'OLD-FILED 求 x。', '1');
  const cross = piece(asset, 'hash', 'teacher_mark', '×', '1');
  store.putFragment(stem); store.linkFragment(stem.fragmentId, 1, { questionId: question, attemptId: null });
  store.putFragment(cross); store.linkFragment(cross.fragmentId, 1, { questionId: question, attemptId: null });
  // #216: the cross no longer files by itself.
  expect(store.getQuestion(question)!.itemId).toBeNull();
  // Simulate the pre-#216 automatic filing: an error item + link, but NO material_inclusion row.
  const item = newId('itm');
  db.prepare('INSERT INTO error_item(id,student_id,batch_id,asset_id,item_index,subject,knowledge_tags,status,text_excerpt,created_at,updated_at,chapter) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(item, owner, batch, asset, 1, '数学', '[]', 'ready_for_reflection', 'OLD-FILED 求 x。', now(), now(), null);
  db.prepare('INSERT INTO material_item_link(owner_id,question_id,item_id) VALUES (?,?,?)').run(owner, question, item);
  expect(db.prepare('SELECT count(*) n FROM material_inclusion WHERE question_id=?').get(question)).toEqual({ n: 0 });

  // It still counts as included, still projects into learning, and a later sync keeps it.
  expect(questionIncluded(store, question)).toBe(true);
  expect(learningIncluded(item)).toBe(true);
  syncMaterialLearning(store);
  expect(store.getQuestion(question)!.itemId).toBe(item);
  expect(questionIncluded(store, question)).toBe(true);
  // The intake page lists it as filed, not as a candidate; the batch list does not re-offer it.
  const response = await fetch(`${base}/s/api/intake`, { headers: { accept: 'application/json' } });
  expect(response.status).toBe(200);
  const photo = ((await response.json()) as Intake).photos.find(entry => entry.id === asset)!;
  expect(photo.questions.map(entry => entry.id)).toEqual([item]);
  expect(photo.candidates).toHaveLength(0);
  expect(notYetIncluded(store).flatMap(group => group.questions).map(entry => entry.id)).not.toContain(question);
  // The student can still remove it; exclusion of an already-filed item is refused as before.
  expect(excludeQuestions(store, [{ questionId: question, revision: store.getQuestion(question)!.revision }])).toEqual({ excluded: [], skipped: [question] });
  expect(questionIncluded(store, question)).toBe(true);
});

it('an all-ticked page says how many are ticked, never "no marks" (#216 review)', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON'); db.exec(SCHEMA_SQL); migrateMaterials(db);
  db.exec("INSERT INTO student_profile(id,nickname,created_at) VALUES ('a','Synthetic','2026-11-21')");
  cleanups.push(() => db.close());
  const store = new MaterialStore(db, 'a');
  const rt = await runtime(store);
  const base = await apiBase(store, rt);
  const bytes = await sharp({ create: { width: 80, height: 80, channels: 3, background: '#fff' } }).png().toBuffer();
  const saved = await rt.uploads.save({ captureId: store.createCapture(randomUUID()).id, uploadId: randomUUID(), filename: 'synthetic.png', bytes, hints: {} });
  const source = rt.uploads.source(saved.assetId);
  const revision = (db.prepare('SELECT revision FROM material_asset WHERE id=?').get(saved.assetId) as { revision: number }).revision;
  const fragments = [
    piece(saved.assetId, source.sourceHash, 'question', 'TICKED-A 计算 4+4。', '1'),
    piece(saved.assetId, source.sourceHash, 'teacher_mark', '√', '1'),
    piece(saved.assetId, source.sourceHash, 'question', 'TICKED-B 计算 5+5。', '2'),
    piece(saved.assetId, source.sourceHash, 'teacher_mark', '√', '2'),
  ];
  const extraction: Extraction = { assetId: saved.assetId, revision, document: { title: 'Synthetic worksheet', subject: '数学', date: null, printedCode: null, page: 1 }, fragments, warnings: [], runs: [] };
  const boundary: MaterialProvider = { extract: async (_input, signal) => { signal.throwIfAborted(); return extraction; } };
  rt.jobs.register('extract', (id, signal) => extractMaterial(store, boundary, id, signal, undefined, rt.jobs));
  await rt.jobs.resume();
  await expect.poll(() => (db.prepare('SELECT state FROM material_job WHERE id=?').get(saved.job.id) as { state: string }).state, { timeout: 5_000 }).toBe('succeeded');
  const response = await fetch(`${base}/s/api/intake`, { headers: { accept: 'application/json' } });
  const photo = ((await response.json()) as Intake).photos.find(item => item.id === saved.assetId)!;
  expect(photo.candidates.map(candidate => candidate.verdict)).toEqual(['right', 'right']);
  expect(photo.statusText).toBe('2 道打了 √ · 想加入的题勾上');
  expect(photo.statusText).not.toContain('没有批改痕迹');
});
