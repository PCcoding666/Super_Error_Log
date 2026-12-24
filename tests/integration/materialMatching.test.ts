/** #381: mergeQuestions must pass `paired` so opposite-side reprinted stems join in a paired
 * document, while conflicting stems on the same side (or a non-paired set) stay refused.
 * Synthetic data only; no real model calls. */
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
import { mergeQuestions } from '../../src/materials/matching.js';
import { preferredQuestionStem } from '../../src/materials/answerSheet.js';
import { readQuestion } from '../../src/materials/queries.js';
import { buildIntakeGroups } from '../../src/web/intakeGroups.js';
import { MobileRecognitionService } from '../../src/mobile/service.js';
import { MobileRecognitionStore } from '../../src/mobile/store.js';
import { AdmissionController } from '../../src/mobile/admission.js';
import type { CaptureHints, Fragment } from '../../src/materials/contracts.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'material-matching-'));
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
  return { db, store, uploads, captureId, jpeg };
}

type F = Awaited<ReturnType<typeof fixture>>;

async function page(f: F, name: string, color: string, hints: CaptureHints) {
  return f.uploads.save({ captureId: f.captureId, uploadId: randomUUID(), filename: name, bytes: await f.jpeg(color), hints });
}

function fragment(f: F, assetId: string, role: Fragment['role'], text: string, number: string, order: number): Fragment {
  return {
    assetId, fragmentId: newId('mfr'), revision: 1, sourceHash: f.uploads.source(assetId).sourceHash,
    box: { x: 0, y: order / 8, width: 1, height: 1 / 8 }, role, text, number, subpart: null, page: 1, order,
    requiresDiagram: false, check: 'passed', uncertainties: [],
  };
}

/** Create a question with a stem (and optional sheet work/mark) linked directly, no extraction. */
function questionWith(f: F, documentId: string, number: string, stem: Fragment, extras: { work?: Fragment; mark?: Fragment } = {}): string {
  f.store.db.prepare('INSERT OR IGNORE INTO material_document(id,owner_id,clues_json) VALUES (?,?,?)')
    .run(documentId, 'student', JSON.stringify({ title: null, subject: '数学', date: null, printedCode: null, page: null }));
  const id = f.store.createQuestion({ documentId, number, subject: '数学' }).id;
  f.store.putFragment(stem);
  f.store.linkFragment(stem.fragmentId, stem.revision, { questionId: id, attemptId: null });
  if (extras.work) {
    const attemptId = f.store.createAttempt(id).id;
    f.store.putFragment(extras.work);
    f.store.linkFragment(extras.work.fragmentId, extras.work.revision, { questionId: id, attemptId });
  }
  if (extras.mark) {
    f.store.putFragment(extras.mark);
    f.store.linkFragment(extras.mark.fragmentId, extras.mark.revision, { questionId: id, attemptId: null });
  }
  return id;
}

describe('#381 mergeQuestions paired awareness', () => {
  it('merges opposite-side reprinted stems in the same paired document and prefers the paper stem', async () => {
    const f = await fixture();
    const paper = await page(f, 'p.jpg', '#ddd', { captureMode: 'multi', pageIndex: 1, pageCount: 2, pageKind: 'paper' });
    const sheet = await page(f, 's.jpg', '#eee', { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' });
    const documentId = `set_${f.captureId}`;
    const paperStem = fragment(f, paper.assetId, 'question', '17. 解方程：x²-6x-7=0.', '17', 0);
    const sheetStem = fragment(f, sheet.assetId, 'question', '17.（6分）解方程：x²-6x-7=0', '17', 0);
    const work = fragment(f, sheet.assetId, 'student_work', 'WRONG 合成正式作答 17', '17', 1);
    const mark = fragment(f, sheet.assetId, 'teacher_mark', '×', '17', 2);
    const paperQ = questionWith(f, documentId, '17', paperStem);
    const sheetQ = questionWith(f, documentId, '17', sheetStem, { work, mark });
    const afterLinks: (() => void)[] = [];
    const winner = mergeQuestions(f.store, paperQ, sheetQ, afterLinks);
    expect(winner).not.toBeNull();
    for (const complete of afterLinks) complete();
    const merged = readQuestion(f.store, winner!)!;
    expect(merged.unresolved).not.toContain('association');
    expect(merged.stem.filter(s => s.role === 'question').map(s => s.text).sort())
      .toEqual(['17. 解方程：x²-6x-7=0.', '17.（6分）解方程：x²-6x-7=0'].sort());
    expect(preferredQuestionStem(f.store, merged, merged.stem).filter(s => s.role === 'question').map(s => s.text))
      .toEqual(['17. 解方程：x²-6x-7=0.']);
    expect(merged.attempts.flatMap(a => a.fragments).map(w => w.text)).toEqual(['WRONG 合成正式作答 17']);
    expect(merged.teacherMarks.map(m => m.text)).toEqual(['×']);
  });

  it('refuses conflicting stems for the same number in a non-paired worksheet', async () => {
    const f = await fixture();
    const a = await page(f, 'a.jpg', '#ddd', { captureMode: 'multi', pageIndex: 1, pageCount: 2 });
    const b = await page(f, 'b.jpg', '#ccc', { captureMode: 'multi', pageIndex: 2, pageCount: 2 });
    const documentId = `set_${f.captureId}`;
    const stemA = fragment(f, a.assetId, 'question', '合成题干甲', '17', 0);
    const stemB = fragment(f, b.assetId, 'question', '合成题干乙', '17', 0);
    const qa = questionWith(f, documentId, '17', stemA);
    const qb = questionWith(f, documentId, '17', stemB);
    const afterLinks: (() => void)[] = [];
    expect(mergeQuestions(f.store, qa, qb, afterLinks)).toBeNull();
    expect(readQuestion(f.store, qa)!.stem.filter(s => s.role === 'question').map(s => s.text)).toEqual(['合成题干甲']);
    expect(readQuestion(f.store, qb)!.stem.filter(s => s.role === 'question').map(s => s.text)).toEqual(['合成题干乙']);
  });

  it('groups separate questions whose numbers differ only in punctuation into one intake group', async () => {
    const f = await fixture();
    await page(f, 'p.jpg', '#ddd', { captureMode: 'multi', pageIndex: 1, pageCount: 2, pageKind: 'paper' });
    await page(f, 's.jpg', '#eee', { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' });
    const documentId = `set_${f.captureId}`;
    const paper = f.store.db.prepare('SELECT id FROM material_asset ORDER BY rowid LIMIT 1').get() as { id: string };
    const sheet = f.store.db.prepare('SELECT id FROM material_asset ORDER BY rowid DESC LIMIT 1').get() as { id: string };
    const stemA = { ...fragment(f, paper.id, 'question', '合成题干 22(1)', '22.', 0), subpart: '(1)' };
    const stemB = { ...fragment(f, sheet.id, 'question', '合成题干 22(2)', '22', 0), subpart: '(2)' };
    const workA = { ...fragment(f, paper.id, 'student_work', 'WRONG 合成作答 22(1)', '22.', 1), subpart: '(1)' };
    const workB = { ...fragment(f, sheet.id, 'student_work', 'WRONG 合成作答 22(2)', '22', 1), subpart: '(2)' };
    const qa = questionWith(f, documentId, '22.', stemA, { work: workA });
    const qb = questionWith(f, documentId, '22', stemB, { work: workB });
    const groups = buildIntakeGroups(f.store, [readQuestion(f.store, qa)!, readQuestion(f.store, qb)!], [], new Map());
    expect(groups).toHaveLength(1);
    expect(groups[0]!.candidates).toHaveLength(2);
  });
});
