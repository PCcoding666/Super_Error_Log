/** #383 regression: GET /s/api/intake reads the question table exactly once per request.
 * Synthetic data only. Every test asserts exact call counts AND byte-for-byte verdict/group
 * equivalence against the uncached baseline, plus request-scoped lookup isolation. */
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { intakeVerdict } from '../../src/materials/grading.js';
import { capturePairing, createPairingLookup, effectivePageKindOf, questionInPairedSet } from '../../src/materials/answerSheet.js';
import { dismissPreviewCandidates, saveIntakeProgress } from '../../src/materials/intakeProgress.js';
import { inclusionIntent, setQuestionIncluded, sortQuestions, syncMaterialLearning, unplacedMaterial } from '../../src/materials/learning.js';
import { mergeQuestions, reconcileAsset } from '../../src/materials/matching.js';
import { answerBasis, readQuestion } from '../../src/materials/queries.js';
import { buildIntakeGroups } from '../../src/web/intakeGroups.js';
import { createStudentApi } from '../../src/web/api.js';
import { MobileRecognitionService } from '../../src/mobile/service.js';
import { MobileRecognitionStore } from '../../src/mobile/store.js';
import { AdmissionController } from '../../src/mobile/admission.js';
import type { CaptureHints, Extraction, Fragment, QuestionBundle } from '../../src/materials/contracts.js';
import type { MaterialUploads as Uploads } from '../../src/materials/uploads.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'intake-perf-'));
  const db = new DatabaseSync(path.join(dir, 'app.db'));
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(SCHEMA_SQL);
  migrateMaterials(db);
  db.exec("INSERT INTO student_profile(id,nickname,created_at) VALUES ('student','Synthetic','2026-10-20')");
  const store = new MaterialStore(db, 'student');
  const admission = new AdmissionController({ jobCapacity: 8, diskProbe: async () => 10n ** 12n });
  const scheduler = new MobileRecognitionService(await MobileRecognitionStore.open(dir), { inventory: async () => ({ candidates: [], warnings: [], capacityReached: false }), recognizeQuestion: async () => { throw new Error('unused'); } });
  scheduler.useAdmission(admission);
  const jobs = new MaterialJobs(store, scheduler, admission);
  const uploads = new MaterialUploads(store, jobs, admission);
  await uploads.initialize();
  const app = express();
  app.use('/s/api', createStudentApi(
    { mobileDataDir: dir, materials: store, service: scheduler, timeZone: 'Asia/Singapore', now: () => new Date('2026-11-05T03:00:00Z') },
    { studentHostWorker: true, service: scheduler, accountRoleOf: () => 'student', inviteExpiresOf: () => null },
  ));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/s/api`;
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await scheduler.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const jpeg = (color: string) => sharp({ create: { width: 32, height: 24, channels: 3, background: color } }).jpeg().toBuffer();
  const intake = async (query = ''): Promise<Record<string, unknown>> => {
    const response = await fetch(`${base}/intake${query}`, { headers: { accept: 'application/json' } });
    expect(response.status).toBe(200);
    return response.json() as Promise<Record<string, unknown>>;
  };
  return { dir, db, store, jobs, uploads, jpeg, intake };
}

function fragment(uploads: Uploads, assetId: string, role: Fragment['role'], text: string, number: string | null, subpart: string | null, order: number, page = 1): Fragment {
  return {
    assetId, fragmentId: newId('mfr'), revision: 1, sourceHash: uploads.source(assetId).sourceHash,
    box: { x: 0, y: order / 16, width: 1, height: 1 / 16 }, role, text, number, subpart, page, order,
    requiresDiagram: false, check: 'passed', uncertainties: [],
  };
}

function extraction(assetId: string, fragments: Fragment[], page: number): Extraction {
  return { assetId, revision: 1, document: { title: null, subject: '数学', date: null, printedCode: null, page }, fragments, warnings: [], runs: [] };
}

type Verdict = { verdict: string; preselected: boolean; unanswered?: boolean };
type Candidate = { id: string; verdict: string; preselected: boolean; unanswered?: boolean; excerpt?: string; label?: string; photoId?: string; status?: string };
type Photo = { id: string; state: string; candidates: Candidate[]; questions: { id: string }[]; progress?: { stage: string } };
type Group = { id: string; title: string; candidates: Candidate[] };

function candidatesOf(body: Record<string, unknown>): Candidate[] {
  const photos = (body.photos ?? []) as Photo[];
  const groups = (body.groups ?? []) as Group[];
  return [...photos.flatMap(photo => photo.candidates), ...groups.flatMap(group => group.candidates)];
}

/** Every candidate that names a real question must carry exactly the uncached baseline verdict. */
function expectBaselineEquivalence(candidates: Candidate[], baseline: Map<string, Verdict>): void {
  for (const candidate of candidates) {
    const questionId = candidate.id.split(':')[0]!;
    const expected = baseline.get(questionId);
    if (!expected) continue; // preview-only fragments have no question row
    expect({ verdict: candidate.verdict, preselected: candidate.preselected, unanswered: candidate.unanswered ?? false }, questionId)
      .toEqual({ verdict: expected.verdict, preselected: expected.preselected, unanswered: expected.unanswered ?? false });
  }
}

function baselineVerdicts(store: MaterialStore, questions: readonly QuestionBundle[]): Map<string, Verdict> {
  return new Map(questions.map(q => [q.id, intakeVerdict(q, store)]));
}

/** One historical single-page photo + question, inserted directly (no extraction needed). */
function addSingle(store: MaterialStore, index: number): string {
  const db = store.db;
  const assetId = newId('ast');
  const batch = newId('bat');
  const source = newId('src');
  const at = '2026-10-01 00:00:00';
  db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES (?,?,?)').run(batch, store.studentId, at);
  db.prepare('INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at) VALUES (?,?,?,?,?,?,?,?)').run(source, batch, 's.jpg', 'image/jpeg', 1, 'hash', '/synthetic.jpg', at);
  db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id,created_at) VALUES (?,?,?,?,?)').run(assetId, store.studentId, store.createCapture(randomUUID()).id, source, at);
  const number = String(index);
  const questionId = store.createQuestion({ number, subject: '数学', documentId: null }).id;
  const put = (role: Fragment['role'], text: string, order: number, attemptId: string | null = null) => {
    const f: Fragment = {
      assetId, fragmentId: newId('mfr'), revision: 1, sourceHash: 'hash',
      box: { x: 0, y: order / 8, width: 1, height: 1 / 8 }, role, text, number, subpart: null, page: null, order,
      requiresDiagram: false, check: 'passed', uncertainties: [],
    };
    store.putFragment(f);
    store.linkFragment(f.fragmentId, 1, { questionId, attemptId });
  };
  put('question', `合成历史题干 ${index}。`, 0);
  if (index % 4 === 0) put('teacher_mark', '×', 1);
  else if (index % 4 === 1) put('teacher_mark', '√', 1);
  else if (index % 4 === 2) put('student_work', `合成历史作答 ${index}`, 1, store.createAttempt(questionId).id);
  return questionId;
}

/** The 8-page paired set: numbers 1–8 with parent + (1) + (2), number 9 parent-only (25 questions). */
async function buildPairedSet(f: Awaited<ReturnType<typeof fixture>>) {
  const captureId = f.store.createCapture(randomUUID()).id;
  const hints = (pageIndex: number, pageKind: CaptureHints['pageKind']): CaptureHints => ({ captureMode: 'multi', pageIndex, pageCount: 9, pageKind });
  const colors = ['#101', '#102', '#103', '#104', '#201', '#202', '#203', '#204', '#301'];
  type SavedPage = { assetId: string; job: { id: string } };
  const pages: SavedPage[] = [];
  for (let i = 0; i < 9; i += 1) {
    const saved = await f.uploads.save({ captureId, uploadId: randomUUID(), filename: `p${i}.jpg`, bytes: await f.jpeg(colors[i]!), hints: hints(i, i < 4 || i === 8 ? 'paper' : 'answer_sheet') });
    pages.push(saved);
  }
  const [p1, p2, p3, p4, s1, s2, s3, s4, preview] = pages as [SavedPage, SavedPage, SavedPage, SavedPage, SavedPage, SavedPage, SavedPage, SavedPage, SavedPage];
  const stem = (asset: string, number: string, subpart: string | null, order: number, page: number) =>
    fragment(f.uploads, asset, 'question', subpart ? `合成小问 ${number}${subpart} 的题干。` : `合成大题 ${number} 的共用题干。`, number, subpart, order, page);
  const paperExtractions = [p1, p2, p3, p4].map((paper, k) => {
    const numbers = [String(2 * k + 1), String(2 * k + 2)];
    const fragments = numbers.flatMap((number, j) => [
      stem(paper.assetId, number, null, j * 3, k + 1),
      stem(paper.assetId, number, '(1)', j * 3 + 1, k + 1),
      stem(paper.assetId, number, '(2)', j * 3 + 2, k + 1),
    ]);
    if (k === 3) fragments.push(stem(p4.assetId, '9', null, 6, 4));
    return extraction(paper.assetId, fragments, k + 1);
  });
  const sheetFragments = (sheet: SavedPage, marks: [string, string | null, string, string][], page: number) =>
    extraction(sheet.assetId, marks.flatMap(([number, subpart, mark, work], i) => [
      ...(mark ? [fragment(f.uploads, sheet.assetId, 'teacher_mark', mark, number, subpart, i * 2, page)] : []),
      ...(work ? [fragment(f.uploads, sheet.assetId, 'student_work', work, number, subpart, i * 2 + 1, page)] : []),
    ]), page);
  const sheetExtractions = [
    sheetFragments(s1, [['1', '(1)', '×', '合成作答 1(1)'], ['1', '(2)', '√', '合成作答 1(2)'], ['2', '(1)', '-2', '合成作答 2(1)'], ['2', '(2)', '', '合成作答 2(2)']], 5),
    sheetFragments(s2, [['3', '(1)', '√', '合成作答 3(1)'], ['3', '(2)', '×', '合成作答 3(2)'], ['4', '(1)', '', '合成作答 4(1)']], 6),
    sheetFragments(s3, [['5', '(1)', '×', '合成作答 5(1)'], ['5', '(2)', '√', '合成作答 5(2)'], ['6', '(1)', '-1', '合成作答 6(1)'], ['6', '(2)', '', '合成作答 6(2)']], 7),
    sheetFragments(s4, [['7', '(1)', '√', '合成作答 7(1)'], ['7', '(2)', '×', '合成作答 7(2)'], ['8', '(1)', '', '合成作答 8(1)']], 8),
  ];
  // An unplaced mark (no printed number, no stem) on the same paired document.
  sheetExtractions[3]!.fragments.push(fragment(f.uploads, s4.assetId, 'teacher_mark', '×', null, null, 15, 8));
  // The ninth page stays pending with an active located preview, so previewCandidates runs too.
  const previewFragment = fragment(f.uploads, preview.assetId, 'question', '合成预览题干 30。', '30', null, 0, 9);
  const previewExtraction = extraction(preview.assetId, [previewFragment], 9);
  saveIntakeProgress(f.store, p1!.job.id, { extraction: previewExtraction, phase: 'located' }, f.uploads.source(preview.assetId).sourceHash);
  await extractMaterial(f.store, { extract: async () => ({ ...paperExtractions[0]!, set: [...paperExtractions, ...sheetExtractions] }) }, p1!.job.id, new AbortController().signal);
  // Link the preview stem to a real paired question so previewCandidates evaluates a full
  // intakeVerdict (not the undefined-question short circuit).
  const previewQuestionId = f.store.createQuestion({ number: '30', subject: '数学', documentId: `set_${captureId}` }).id;
  f.store.putFragment(previewFragment);
  f.store.linkFragment(previewFragment.fragmentId, 1, { questionId: previewQuestionId, attemptId: null });
  return { captureId, previewAssetId: preview.assetId, previewFragment, previewQuestionId };
}

/** number+subpart → question, using the first stem/mark/work subpart (parents have subpart null). */
function bySubpart(questions: readonly QuestionBundle[], number: string, subpart: string | null): QuestionBundle {
  const found = questions.find(q => q.number === number
    && (q.stem.find(f => f.role === 'question')?.subpart ?? q.teacherMarks[0]?.subpart ?? q.attempts.flatMap(a => a.fragments)[0]?.subpart ?? null) === subpart);
  if (!found) throw new Error(`question ${number}${subpart ?? ''} not found`);
  return found;
}

describe('#383 intake read amplification', () => {
  it('GET /s/api/intake reads listQuestions exactly once and getQuestion exactly rawAll.length times, with baseline-identical verdicts', async () => {
    const f = await fixture();
    const singleIds = Array.from({ length: 40 }, (_, i) => addSingle(f.store, i + 1));
    const set = await buildPairedSet(f);
    const rawAll = f.store.listQuestions();
    // 40 singles + 25 paired (8 numbers × parent+(1)+(2), plus number 9 parent)
    // + 1 linked preview question + 1 unplaced mark.
    expect(rawAll).toHaveLength(67);
    expect(rawAll.filter(q => unplacedMaterial(q))).toHaveLength(1);
    const pairedQuestions = rawAll.filter(q => questionInPairedSet(f.store, q) && !unplacedMaterial(q));
    expect(pairedQuestions).toHaveLength(26);
    expect(singleIds).toHaveLength(40);

    const baseline = baselineVerdicts(f.store, rawAll);
    const all = sortQuestions(f.store, rawAll).filter(q => !unplacedMaterial(q));
    const uncachedGroups = buildIntakeGroups(f.store, all, [], new Map());

    // Unique expected verdict per paired item (marks on the answer sheet decide).
    const expectedPaired: [string, string | null, Verdict][] = [
      ['1', '(1)', { verdict: 'wrong', preselected: true }], ['1', '(2)', { verdict: 'right', preselected: false }],
      ['2', '(1)', { verdict: 'partial', preselected: true }], ['2', '(2)', { verdict: 'confirm', preselected: false }],
      ['3', '(1)', { verdict: 'right', preselected: false }], ['3', '(2)', { verdict: 'wrong', preselected: true }],
      ['4', '(1)', { verdict: 'confirm', preselected: false }], ['4', '(2)', { verdict: 'confirm', preselected: false, unanswered: true }],
      ['5', '(1)', { verdict: 'wrong', preselected: true }], ['5', '(2)', { verdict: 'right', preselected: false }],
      ['6', '(1)', { verdict: 'partial', preselected: true }], ['6', '(2)', { verdict: 'confirm', preselected: false }],
      ['7', '(1)', { verdict: 'right', preselected: false }], ['7', '(2)', { verdict: 'wrong', preselected: true }],
      ['8', '(1)', { verdict: 'confirm', preselected: false }], ['8', '(2)', { verdict: 'confirm', preselected: false, unanswered: true }],
      ['9', null, { verdict: 'confirm', preselected: false, unanswered: true }],
    ];
    for (const [number, subpart, expected] of expectedPaired) {
      expect(baseline.get(bySubpart(pairedQuestions, number, subpart).id), `${number}${subpart ?? ''}`).toEqual(expected);
    }
    for (const [i, id] of singleIds.entries()) {
      const index = i + 1;
      const expected: Verdict = index % 4 === 0 ? { verdict: 'wrong', preselected: true }
        : index % 4 === 1 ? { verdict: 'right', preselected: false }
          : index % 4 === 2 ? { verdict: 'confirm', preselected: false }
            : { verdict: 'confirm', preselected: false, unanswered: true };
      expect(baseline.get(id), `single ${index}`).toEqual(expected);
    }

    const listSpy = vi.spyOn(f.store, 'listQuestions');
    const getSpy = vi.spyOn(f.store, 'getQuestion');
    const body = await f.intake();
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledTimes(rawAll.length);
    listSpy.mockRestore();
    getSpy.mockRestore();

    const photos = body.photos as Photo[];
    expect(photos).toHaveLength(49); // 40 single photos + 8 set pages + 1 pending preview page
    const candidates = candidatesOf(body);
    expectBaselineEquivalence(candidates, baseline);

    // Every placed question is offered with its own unique verdict; the unplaced mark never is.
    const offeredIds = new Set(candidates.map(c => c.id.split(':')[0]!));
    for (const q of all) expect(offeredIds.has(q.id), q.id).toBe(true);
    const unplaced = rawAll.find(q => unplacedMaterial(q))!;
    expect(offeredIds.has(unplaced.id)).toBe(false);
    for (const [number, subpart, expected] of expectedPaired) {
      const id = bySubpart(pairedQuestions, number, subpart).id;
      const candidate = candidates.find(c => c.id.startsWith(`${id}:`))!;
      expect({ verdict: candidate.verdict, preselected: candidate.preselected, unanswered: candidate.unanswered ?? false }, `${number}${subpart ?? ''}`)
        .toEqual({ ...expected, unanswered: expected.unanswered ?? false });
    }
    for (const [i, id] of singleIds.entries()) {
      const candidate = candidates.find(c => c.id.startsWith(`${id}:`))!;
      expect(candidate.excerpt, `single ${i + 1}`).toContain(`合成历史题干 ${i + 1}`);
    }

    // Grouping is byte-for-byte the uncached buildIntakeGroups output.
    expect(body.groups ?? []).toEqual(uncachedGroups);
    const groups = body.groups as Group[];
    expect(groups).toHaveLength(10); // numbers 1–9 plus the linked preview question 30
    const card1 = groups.find(g => g.title === '第 1 题')!;
    expect(card1.candidates.map(c => [c.label, c.verdict, c.preselected])).toEqual([['(1)', 'wrong', true], ['(2)', 'right', false]]);
    const card4 = groups.find(g => g.title === '第 4 题')!;
    expect(card4.candidates.map(c => [c.label, c.verdict, c.unanswered ?? false])).toEqual([['(1)', 'confirm', false], ['(2)', 'confirm', true]]);

    // The pending paired preview page still projects its located preview candidate, and the
    // preview verdict is evaluated with the threaded context (a real linked question).
    const previewPhoto = photos.find(p => p.id === set.previewAssetId)!;
    expect(previewPhoto.state).toBe('located');
    expect(previewPhoto.progress?.stage).toBe('located');
    const previewCandidate = previewPhoto.candidates.find(c => c.id.startsWith(`${set.previewFragment.fragmentId}:`))!;
    expect(previewCandidate.status).toBe('verified');
    expect(previewCandidate.verdict).toBe('confirm');
    expect(previewCandidate.preselected).toBe(false);
    expect(previewCandidate.unanswered).toBe(true);
    expect(baseline.get(set.previewQuestionId)).toEqual({ verdict: 'confirm', preselected: false, unanswered: true });
    expect(body.busy).toBe(true);
  });

  it('day-filter pagination keeps verdicts identical to the uncached baseline while excerpts use the filtered paired list', async () => {
    const f = await fixture();
    const captureId = f.store.createCapture(randomUUID()).id;
    const hints = (pageIndex: number, pageKind: CaptureHints['pageKind']): CaptureHints => ({ captureMode: 'multi', pageIndex, pageCount: 3, pageKind });
    // Parent stems photograph on Day 1; the child blank page and the answer sheet on Day 2 (Singapore days).
    const paperDay1 = await f.uploads.save({ captureId, uploadId: randomUUID(), filename: 'd1.jpg', bytes: await f.jpeg('#401'), hints: hints(0, 'paper') });
    const paperDay2 = await f.uploads.save({ captureId, uploadId: randomUUID(), filename: 'd2.jpg', bytes: await f.jpeg('#402'), hints: hints(1, 'paper') });
    const sheetDay2 = await f.uploads.save({ captureId, uploadId: randomUUID(), filename: 'd3.jpg', bytes: await f.jpeg('#403'), hints: hints(2, 'answer_sheet') });
    f.db.prepare('UPDATE material_asset SET created_at=? WHERE id=?').run('2026-11-04 03:00:00', paperDay1.assetId);
    f.db.prepare('UPDATE material_asset SET created_at=? WHERE id IN (?,?)').run('2026-11-05 03:00:00', paperDay2.assetId, sheetDay2.assetId);
    const day1 = extraction(paperDay1.assetId, [
      fragment(f.uploads, paperDay1.assetId, 'question', '合成大题 1 的共用题干。', '1', null, 0, 1),
      fragment(f.uploads, paperDay1.assetId, 'question', '合成大题 2 的共用题干。', '2', null, 1, 1),
    ], 1);
    const day2Paper = extraction(paperDay2.assetId, [
      fragment(f.uploads, paperDay2.assetId, 'question', '合成小问 2(1) 的题干。', '2', '(1)', 0, 2),
    ], 2);
    const day2Sheet = extraction(sheetDay2.assetId, [
      // Child 1(1) has NO own stem: its stem lives on the Day-1 parent page.
      fragment(f.uploads, sheetDay2.assetId, 'teacher_mark', '×', '1', '(1)', 0, 3),
      // An unplaced mark on the same document: never a candidate, still part of rawAll.
      fragment(f.uploads, sheetDay2.assetId, 'teacher_mark', '×', null, null, 1, 3),
    ], 3);
    await extractMaterial(f.store, { extract: async () => ({ ...day1, set: [day1, day2Paper, day2Sheet] }) }, paperDay1.job.id, new AbortController().signal);

    const rawAll = f.store.listQuestions();
    expect(rawAll).toHaveLength(5); // 2 parents + 2 children + 1 unplaced
    const baseline = baselineVerdicts(f.store, rawAll);
    const child1 = bySubpart(rawAll, '1', '(1)');
    const child2 = bySubpart(rawAll, '2', '(1)');
    expect(baseline.get(child1.id)).toEqual({ verdict: 'wrong', preselected: true });
    expect(baseline.get(child2.id)).toEqual({ verdict: 'confirm', preselected: false, unanswered: true });
    const unplaced = rawAll.find(q => unplacedMaterial(q))!;

    const listSpy = vi.spyOn(f.store, 'listQuestions');
    const getSpy = vi.spyOn(f.store, 'getQuestion');
    const body = await f.intake('?date=2026-11-05&page=0');
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledTimes(rawAll.length);
    listSpy.mockRestore();
    getSpy.mockRestore();

    const photos = body.photos as Photo[];
    expect(photos.map(p => p.id).sort()).toEqual([paperDay2.assetId, sheetDay2.assetId].sort());
    expect(body.total).toBe(2);
    expect(body.hasMore).toBe(false);
    const candidates = candidatesOf(body);
    expectBaselineEquivalence(candidates, baseline);
    expect(candidates.some(c => c.id.startsWith(`${unplaced.id}:`))).toBe(false);

    const groups = body.groups as Group[];
    expect(groups).toHaveLength(2);
    const card1 = groups.find(g => g.title === '第 1 题')!;
    const candidate1 = card1.candidates.find(c => c.id.startsWith(`${child1.id}:`))!;
    // Verdict comes from the FULL list (parent stem visible): wrong, preselected.
    expect(candidate1.verdict).toBe('wrong');
    expect(candidate1.preselected).toBe(true);
    // Excerpt/crop come from the FILTERED paired list (parent page not listed today).
    expect(candidate1.excerpt).toBe('题干不在上传的页面里');
    const card2 = groups.find(g => g.title === '第 2 题')!;
    const candidate2 = card2.candidates.find(c => c.id.startsWith(`${child2.id}:`))!;
    expect(candidate2.verdict).toBe('confirm');
    expect(candidate2.unanswered).toBe(true);
    expect(candidate2.excerpt).toContain('合成小问 2(1)');

    // The whole groups projection equals the uncached buildIntakeGroups on the same filtered input.
    const listed = new Set(photos.map(p => p.id));
    const all = sortQuestions(f.store, rawAll).filter(q => !unplacedMaterial(q));
    const listedQuestions = all.filter(q => [...q.stem, ...q.teacherMarks, ...q.attempts.flatMap(a => a.fragments)].some(fr => listed.has(fr.assetId)));
    expect(groups).toEqual(buildIntakeGroups(f.store, listedQuestions, [], new Map()));
  });

  it('a fresh createPairingLookup sees mutations immediately; an older lookup stays request-scoped', async () => {
    const f = await fixture();
    const captureId = f.store.createCapture(randomUUID()).id;
    const addPage = (assetId: string, hints: CaptureHints, roles: Fragment['role'][]): void => {
      const batch = newId('bat');
      const source = newId('src');
      f.db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES (?,?,?)').run(batch, f.store.studentId, '2026-11-05 00:00:00');
      f.db.prepare('INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at) VALUES (?,?,?,?,?,?,?,?)').run(source, batch, 's.jpg', 'image/jpeg', 1, 'hash', '/synthetic.jpg', '2026-11-05 00:00:00');
      f.db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id,hints_json) VALUES (?,?,?,?,?)').run(assetId, f.store.studentId, captureId, source, JSON.stringify(hints));
      roles.forEach((role, i) => {
        const fr: Fragment = {
          assetId, fragmentId: newId('mfr'), revision: 1, sourceHash: 'hash',
          box: { x: 0, y: i / 8, width: 1, height: 1 / 8 }, role, text: '合成内容', number: '1', subpart: null, page: null, order: i,
          requiresDiagram: false, check: 'passed', uncertainties: [],
        };
        f.db.prepare('INSERT INTO material_fragment(id,revision,owner_id,asset_id,content_json) VALUES (?,?,?,?,?)').run(fr.fragmentId, 1, f.store.studentId, assetId, JSON.stringify(fr));
      });
    };
    const assetA = newId('ast');
    addPage(assetA, { captureMode: 'multi', pageIndex: 0, pageCount: 3, pageKind: 'paper' }, ['question']);
    const documentId = `set_${captureId}`;

    const first = createPairingLookup(f.store);
    expect(first.capturePairing(captureId)).toBe('worksheet');
    expect(first.questionInPairedSet({ documentId })).toBe(false);
    expect(first.effectivePageKindOf(assetA)).toBe('paper');
    expect(first.captureIdOfDocument(documentId)).toBe(captureId);
    expect(first.captureIdOfDocument(null)).toBeNull();

    // Mutation between requests: an answer-sheet page joins the previously single-page capture.
    const assetB = newId('ast');
    addPage(assetB, { captureMode: 'multi', pageIndex: 1, pageCount: 3, pageKind: 'answer_sheet' }, ['teacher_mark', 'student_work']);
    // Uncached functions see it immediately...
    expect(capturePairing(f.store, captureId)).toBe('paired');
    expect(questionInPairedSet(f.store, { documentId })).toBe(true);
    // ...and so does a brand-new lookup (no stale cross-request state).
    const second = createPairingLookup(f.store);
    expect(second.capturePairing(captureId)).toBe('paired');
    expect(second.questionInPairedSet({ documentId })).toBe(true);
    expect(second.effectivePageKindOf(assetB)).toBe('answer_sheet');
    // The first lookup memoized only within its own lifetime; it never refreshes globally.
    expect(first.capturePairing(captureId)).toBe('worksheet');
    expect(first.questionInPairedSet({ documentId })).toBe(false);

    // Inferred page kind is request-scoped too: a page without an explicit tag gains roles later.
    const assetC = newId('ast');
    addPage(assetC, { captureMode: 'multi', pageIndex: 2, pageCount: 3 }, []);
    expect(second.effectivePageKindOf(assetC)).toBeNull();
    expect(effectivePageKindOf(f.store, assetC)).toBeNull();
    const fr: Fragment = {
      assetId: assetC, fragmentId: newId('mfr'), revision: 1, sourceHash: 'hash',
      box: { x: 0, y: 0, width: 1, height: 1 }, role: 'student_work', text: '合成补拍作答', number: '1', subpart: null, page: null, order: 0,
      requiresDiagram: false, check: 'passed', uncertainties: [],
    };
    f.db.prepare('INSERT INTO material_fragment(id,revision,owner_id,asset_id,content_json) VALUES (?,?,?,?,?)').run(fr.fragmentId, 1, f.store.studentId, assetC, JSON.stringify(fr));
    expect(second.effectivePageKindOf(assetC)).toBeNull();
    const third = createPairingLookup(f.store);
    expect(third.effectivePageKindOf(assetC)).toBe('answer_sheet');
    expect(effectivePageKindOf(f.store, assetC)).toBe('answer_sheet');
    expect(third.capturePairing(captureId)).toBe('paired');
  });
});

/** #388 write-path helpers. Unique synthetic text per (number, subpart) so every assertion is
 *  per-question, never a generic identical string. */
const wpParentStem = (n: number) => `合成卷大题${n}共用题干·唯一P${n}`;
const wpSubStem = (n: number, s: number) => `合成卷小问${n}(${s})题干·唯一S${n}${s}`;
const wpWork = (n: number, s: number) => `合成卷作答${n}(${s})·唯一W${n}${s}`;
const wpMark = (n: number, s: number) => (s === 1 ? (n % 2 === 1 ? '×' : '√') : (n % 2 === 1 ? '√' : '-1'));

/** A paired write-path set: 2 numbers per paper page (parent + (1) + (2)), mirrored marks/work on
 *  answer-sheet pages, and an optional dismissed preview page. pageCount matches the saved pages so
 *  releaseCapture marks the first page lead. Returns the ordered extraction set + text helpers. */
async function buildWriteSet(f: Awaited<ReturnType<typeof fixture>>, numbers: number[], previewNumber: number | null) {
  const paperCount = Math.ceil(numbers.length / 2);
  const totalPages = paperCount * 2 + (previewNumber !== null ? 1 : 0);
  const captureId = f.store.createCapture(randomUUID()).id;
  const hints = (pageIndex: number, pageKind: CaptureHints['pageKind']): CaptureHints => ({ captureMode: 'multi', pageIndex, pageCount: totalPages, pageKind });
  type SavedPage = { assetId: string; job: { id: string } };
  const papers: SavedPage[] = []; const sheets: SavedPage[] = [];
  for (let i = 0; i < paperCount; i += 1) papers.push(await f.uploads.save({ captureId, uploadId: randomUUID(), filename: `wp${i}.jpg`, bytes: await f.jpeg('#123'), hints: hints(i, 'paper') }));
  for (let i = 0; i < paperCount; i += 1) sheets.push(await f.uploads.save({ captureId, uploadId: randomUUID(), filename: `ws${i}.jpg`, bytes: await f.jpeg('#456'), hints: hints(paperCount + i, 'answer_sheet') }));
  let preview: SavedPage | null = null;
  if (previewNumber !== null) preview = await f.uploads.save({ captureId, uploadId: randomUUID(), filename: 'wpreview.jpg', bytes: await f.jpeg('#789'), hints: hints(paperCount * 2, 'paper') });
  const stem = (asset: string, n: number, subpart: number | null, order: number, page: number) =>
    fragment(f.uploads, asset, 'question', subpart === null ? wpParentStem(n) : wpSubStem(n, subpart), String(n), subpart === null ? null : `(${subpart})`, order, page);
  const paperExtractions = papers.map((paper, k) => {
    const pair = numbers.slice(k * 2, k * 2 + 2);
    const fragments = pair.flatMap((n, j) => [stem(paper.assetId, n, null, j * 3, k + 1), stem(paper.assetId, n, 1, j * 3 + 1, k + 1), stem(paper.assetId, n, 2, j * 3 + 2, k + 1)]);
    return extraction(paper.assetId, fragments, k + 1);
  });
  const sheetExtractions = sheets.map((sheet, k) => {
    const pair = numbers.slice(k * 2, k * 2 + 2);
    const fragments = pair.flatMap((n, j) => [1, 2].flatMap(s => [
      fragment(f.uploads, sheet.assetId, 'teacher_mark', wpMark(n, s), String(n), `(${s})`, (j * 2 + (s - 1)) * 2, paperCount + k + 1),
      fragment(f.uploads, sheet.assetId, 'student_work', wpWork(n, s), String(n), `(${s})`, (j * 2 + (s - 1)) * 2 + 1, paperCount + k + 1),
    ]));
    return extraction(sheet.assetId, fragments, paperCount + k + 1);
  });
  const set: Extraction[] = [...paperExtractions, ...sheetExtractions];
  let previewFrag: Fragment | null = null;
  if (preview && previewNumber !== null) {
    previewFrag = fragment(f.uploads, preview.assetId, 'question', `合成卷预览题干${previewNumber}·唯一PV${previewNumber}`, String(previewNumber), null, 0, paperCount * 2 + 1);
    const previewExtraction = extraction(preview.assetId, [previewFrag], paperCount * 2 + 1);
    saveIntakeProgress(f.store, papers[0]!.job.id, { extraction: previewExtraction, phase: 'located' }, f.uploads.source(preview.assetId).sourceHash);
    // Dismiss before the question row exists: sync must record the exclusion when it appears.
    const dismissed = dismissPreviewCandidates(f.store, preview.assetId, [{ questionId: previewFrag.fragmentId, revision: 1 }]);
    expect(dismissed.dismissed).toEqual([previewFrag.fragmentId]);
    set.push(previewExtraction);
  }
  return { captureId, documentId: `set_${captureId}`, set, leadJobId: papers[0]!.job.id, previewFrag, previewAssetId: preview?.assetId ?? null };
}

function itemOf(f: Awaited<ReturnType<typeof fixture>>, questionId: string): { text_excerpt: string; subject: string | null; chapter: string | null; knowledge_tags: string } | undefined {
  return f.db.prepare('SELECT e.text_excerpt,e.subject,e.chapter,e.knowledge_tags FROM error_item e JOIN material_item_link l ON l.item_id=e.id WHERE l.owner_id=? AND l.question_id=?').get(f.store.studentId, questionId) as { text_excerpt: string; subject: string | null; chapter: string | null; knowledge_tags: string } | undefined;
}

describe('#388 write-path amplification', () => {
  it('multi-page extractMaterial keeps listQuestions constant (<=2) across 4-page and 8-page sets and preserves every unique projection', async () => {
    const f = await fixture();
    // 60 historical single-page questions, distinct numbers 101–160 (never collide with paired 1–8).
    const historyIds = new Map<number, string>();
    for (let i = 101; i <= 160; i += 1) historyIds.set(i, addSingle(f.store, i));
    // Even → included (filed error_item); odd → explicitly excluded. Both survive the write path.
    for (let i = 101; i <= 160; i += 1) {
      const id = historyIds.get(i)!;
      setQuestionIncluded(f.store, id, i % 2 === 0, readQuestion(f.store, id)!.revision);
    }

    // A 4-page paired set (also with a dismissed preview): the same constant bound must hold at
    // this smaller size, proving the count does not scale with page/fragment count.
    const small = await buildWriteSet(f, [1, 2, 3, 4], 40);
    let listSpy = vi.spyOn(f.store, 'listQuestions');
    await extractMaterial(f.store, { extract: async () => ({ ...small.set[0]!, set: small.set }) }, small.leadJobId, new AbortController().signal);
    const smallCalls = listSpy.mock.calls.length;
    listSpy.mockRestore();
    expect(smallCalls, '4-page listQuestions calls').toBeLessThanOrEqual(2);

    // The 8-page paired set + a dismissed preview page: same constant bound, not scaling with pages.
    const big = await buildWriteSet(f, [1, 2, 3, 4, 5, 6, 7, 8], 30);
    listSpy = vi.spyOn(f.store, 'listQuestions');
    await extractMaterial(f.store, { extract: async () => ({ ...big.set[0]!, set: big.set }) }, big.leadJobId, new AbortController().signal);
    const bigCalls = listSpy.mock.calls.length;
    listSpy.mockRestore();
    expect(bigCalls, '8-page listQuestions calls').toBeLessThanOrEqual(2);
    expect(bigCalls, 'bound is page-count independent').toBe(smallCalls);

    const rawAll = f.store.listQuestions();
    const inDoc = (q: QuestionBundle) => q.documentId === big.documentId;
    const paired = rawAll.filter(inDoc);
    // 8 numbers × (parent + (1) + (2)) = 24, plus the dismissed preview question 30.
    expect(paired).toHaveLength(25);

    // Every paired question keeps its OWN unique stem, work, mark, unresolved and missing.
    for (let n = 1; n <= 8; n += 1) {
      const parent = bySubpart(paired, String(n), null);
      expect(parent.stem.map(s => s.text), `parent ${n} stem`).toEqual([wpParentStem(n)]);
      expect(parent.teacherMarks, `parent ${n} marks`).toHaveLength(0);
      expect(parent.attempts.flatMap(a => a.fragments), `parent ${n} work`).toHaveLength(0);
      expect(parent.missing, `parent ${n} missing`).toEqual(['work']);
      expect(parent.unresolved, `parent ${n} unresolved`).toEqual([]);
      expect(parent.itemId, `parent ${n} not filed`).toBeNull();
      for (const s of [1, 2]) {
        const q = bySubpart(paired, String(n), `(${s})`);
        expect(q.stem.map(x => x.text), `${n}(${s}) stem`).toEqual([wpSubStem(n, s)]);
        expect(q.teacherMarks.map(m => m.text), `${n}(${s}) mark`).toEqual([wpMark(n, s)]);
        expect(q.attempts.flatMap(a => a.fragments).map(w => w.text), `${n}(${s}) work`).toEqual([wpWork(n, s)]);
        expect(q.missing, `${n}(${s}) missing`).toEqual([]);
        expect(q.unresolved, `${n}(${s}) unresolved`).toEqual([]);
        expect(q.itemId, `${n}(${s}) not auto-filed`).toBeNull();
        expect(inclusionIntent(f.store, q.id), `${n}(${s}) no intent`).toBeNull();
      }
    }

    // The dismissed preview question is recorded excluded and never filed.
    const previewQ = paired.find(q => q.number === '30')!;
    expect(previewQ.stem.map(s => s.text)).toEqual([`合成卷预览题干30·唯一PV30`]);
    expect(inclusionIntent(f.store, previewQ.id)).toBe(false);
    expect(previewQ.itemId).toBeNull();
    expect(itemOf(f, previewQ.id)).toBeUndefined();

    // Historical included items were UPDATEd by the single final sync and keep their unique excerpt;
    // historical excluded questions stay unfiled.
    for (let i = 101; i <= 160; i += 1) {
      const id = historyIds.get(i)!;
      const q = readQuestion(f.store, id)!;
      if (i % 2 === 0) {
        const item = itemOf(f, id);
        expect(item, `history ${i} item`).toBeDefined();
        expect(item!.text_excerpt, `history ${i} excerpt`).toContain(`合成历史题干 ${i}`);
        expect(item!.subject, `history ${i} subject`).toBe('数学');
        expect(item!.knowledge_tags, `history ${i} tags`).toBe('[]');
        expect(item!.chapter, `history ${i} chapter`).toBeNull();
        expect(q.itemId).not.toBeNull();
      } else {
        expect(q.itemId, `history ${i} excluded`).toBeNull();
        expect(inclusionIntent(f.store, id), `history ${i} intent`).toBe(false);
        expect(itemOf(f, id)).toBeUndefined();
      }
    }

    // Explicit inclusion of a paired subpart files an item whose excerpt prepends the unique parent
    // context stem (assembledQuestionTexts with the threaded all/pairing), proving the write path's
    // learning projection is semantically intact.
    for (const n of [1, 2]) {
      const q = bySubpart(paired, String(n), '(1)');
      setQuestionIncluded(f.store, q.id, true, readQuestion(f.store, q.id)!.revision);
      const item = itemOf(f, q.id);
      expect(item, `paired ${n}(1) item`).toBeDefined();
      expect(item!.text_excerpt, `paired ${n}(1) parent context`).toContain(wpParentStem(n));
      expect(item!.text_excerpt, `paired ${n}(1) own stem`).toContain(wpSubStem(n, 1));
      expect(item!.subject).toBe('数学');
    }
  });

  it('standalone linkFragment, reconcileAsset and mergeQuestions still sync learning immediately by default', async () => {
    const f = await fixture();
    const includeAwaitingStem = (number: string, documentId: string | null = null): string => {
      const id = f.store.createQuestion({ number, subject: '数学', documentId }).id;
      // Included but stem-less: no item yet, so the next operation's default sync must file it.
      setQuestionIncluded(f.store, id, true, readQuestion(f.store, id)!.revision);
      expect(readQuestion(f.store, id)!.itemId).toBeNull();
      return id;
    };
    const putStem = (assetId: string, questionNumber: string, text: string): Fragment => {
      const fr: Fragment = {
        assetId, fragmentId: newId('mfr'), revision: 1, sourceHash: f.uploads.source(assetId).sourceHash,
        box: { x: 0, y: 0, width: 1, height: 1 }, role: 'question', text, number: questionNumber, subpart: null, page: null, order: 0,
        requiresDiagram: false, check: 'passed', uncertainties: [],
      };
      f.store.putFragment(fr);
      return fr;
    };
    const newAsset = async (): Promise<string> => {
      const saved = await f.uploads.save({ captureId: f.store.createCapture(randomUUID()).id, uploadId: randomUUID(), filename: 'solo.jpg', bytes: await f.jpeg('#321'), hints: {} });
      return saved.assetId;
    };

    // (a) linkFragment without deferLearningSync files the item immediately.
    {
      const id = includeAwaitingStem('11');
      const assetId = await newAsset();
      const fr = putStem(assetId, '11', '合成独立 linkFragment 题干·唯一L11');
      f.store.linkFragment(fr.fragmentId, 1, { questionId: id, attemptId: null });
      const q = readQuestion(f.store, id)!;
      expect(q.itemId, 'linkFragment default sync').not.toBeNull();
      expect(itemOf(f, id)!.text_excerpt).toContain('合成独立 linkFragment 题干·唯一L11');
    }

    // (b) reconcileAsset without deferLearningSync files the item immediately. The included
    // question and the asset share a document so the same-document candidate match associates them.
    {
      const documentId = newId('mdoc');
      f.db.prepare('INSERT INTO material_document(id,owner_id,clues_json) VALUES (?,?,?)').run(documentId, f.store.studentId, '{}');
      const id = includeAwaitingStem('12', documentId);
      const assetId = await newAsset();
      const fr = putStem(assetId, '12', '合成独立 reconcileAsset 题干·唯一R12');
      f.db.prepare('UPDATE material_asset SET document_id=?,extraction_json=? WHERE owner_id=? AND id=?').run(documentId, JSON.stringify(extraction(assetId, [fr], 1)), f.store.studentId, assetId);
      reconcileAsset(f.store, assetId);
      const q = readQuestion(f.store, id)!;
      expect(q.itemId, 'reconcileAsset default sync').not.toBeNull();
      expect(itemOf(f, id)!.text_excerpt).toContain('合成独立 reconcileAsset 题干·唯一R12');
    }

    // (c) mergeQuestions without deferLearningSync moves the loser's stem onto the included winner
    // and files it immediately, leaving the loser aliased with no stale projection.
    {
      const winner = includeAwaitingStem('13');
      const loser = f.store.createQuestion({ number: '13', subject: '数学', documentId: null }).id;
      const assetId = await newAsset();
      const fr = putStem(assetId, '13', '合成独立 mergeQuestions 题干·唯一M13');
      f.store.linkFragment(fr.fragmentId, 1, { questionId: loser, attemptId: null }, 0, {}, { deferLearningSync: true });
      expect(readQuestion(f.store, winner)!.itemId).toBeNull();
      const merged = mergeQuestions(f.store, winner, loser, []);
      expect(merged).toBe(winner);
      const q = readQuestion(f.store, winner)!;
      expect(q.itemId, 'mergeQuestions default sync').not.toBeNull();
      expect(itemOf(f, winner)!.text_excerpt).toContain('合成独立 mergeQuestions 题干·唯一M13');
      expect(readQuestion(f.store, loser)!.id, 'loser aliased to winner').toBe(winner);
      expect(itemOf(f, loser), 'no stale loser projection').toBeUndefined();
    }

    // (d) mergeQuestions with deferLearningSync=true moves fragments without syncing until caller syncs.
    {
      const winner = includeAwaitingStem('14');
      const loser = f.store.createQuestion({ number: '14', subject: '数学', documentId: null }).id;
      const assetId = await newAsset();
      const fr = putStem(assetId, '14', '合成延迟 mergeQuestions 题干·唯一M14');
      f.store.linkFragment(fr.fragmentId, 1, { questionId: loser, attemptId: null }, 0, {}, { deferLearningSync: true });
      const merged = mergeQuestions(f.store, winner, loser, [], { deferLearningSync: true });
      expect(merged).toBe(winner);
      expect(readQuestion(f.store, winner)!.itemId, 'deferred merge does not sync early').toBeNull();
      syncMaterialLearning(f.store);
      expect(readQuestion(f.store, winner)!.itemId, 'explicit sync files merged winner').not.toBeNull();
      expect(itemOf(f, winner)!.text_excerpt).toContain('合成延迟 mergeQuestions 题干·唯一M14');
    }
  });

  it('review regressions (#388): multi-page reconcile + sync rolls back atomically on page error, and document-scoped invalidation marks paired child answers stale without touching unrelated docs', async () => {
    // 1) Atomic rollback: page 1 has a valid stem + dismissed preview, page 2 carries a nonexistent hints.questionId
    //    that throws inside reconcileAsset. Neither page 1 links nor partial questions may remain committed.
    {
      const f = await fixture();
      const captureId = f.store.createCapture(randomUUID()).id;
      const p1 = await f.uploads.save({ captureId, uploadId: randomUUID(), filename: 'rb1.jpg', bytes: await f.jpeg('#123'), hints: { captureMode: 'multi', pageIndex: 1, pageCount: 2, pageKind: 'paper' } });
      const p2 = await f.uploads.save({ captureId, uploadId: randomUUID(), filename: 'rb2.jpg', bytes: await f.jpeg('#456'), hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' } });
      // Simulate a stale hints.questionId that became invalid between upload and reconcile.
      f.db.prepare('UPDATE material_asset SET hints_json=? WHERE owner_id=? AND id=?')
        .run(JSON.stringify({ captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet', questionId: 'mqu_missing_target' }), f.store.studentId, p2.assetId);
      const e1 = extraction(p1.assetId, [fragment(f.uploads, p1.assetId, 'question', '1. 合成回滚测试第1页唯一题干', '1', null, 0)], 1);
      const e2 = extraction(p2.assetId, [fragment(f.uploads, p2.assetId, 'student_work', '合成回滚测试第2页作答', '1', null, 0)], 2);
      await expect(
        extractMaterial(f.store, { extract: async () => ({ ...e1, set: [e1, e2] }) }, p1.job.id, new AbortController().signal),
      ).rejects.toThrow('question not found');
      expect(f.store.listQuestions(), 'page 1 questions must roll back with page 2 failure').toHaveLength(0);
      const linkCount = (f.db.prepare('SELECT count(*) AS n FROM material_link_event WHERE owner_id=?').get(f.store.studentId) as { n: number }).n;
      expect(linkCount, 'page 1 link events must roll back atomically').toBe(0);
    }

    // 2) Document-scoped invalidateLinkDependencies: paired parent stem revision marks paired child subpart's
    //    answer stale while leaving an unrelated historical document's answer fresh (and works with aliased IDs).
    {
      const f = await fixture();
      // Historical unrelated document with a saved manual answer.
      const hist = await f.uploads.save({ captureId: f.store.createCapture(randomUUID()).id, uploadId: randomUUID(), filename: 'hist.jpg', bytes: await f.jpeg('#789'), hints: { captureMode: 'single', pageIndex: 1, pageCount: 1 } });
      const histEx = extraction(hist.assetId, [fragment(f.uploads, hist.assetId, 'question', '16. 合成历史卷唯一题干H16', '16', null, 0)], 1);
      await extractMaterial(f.store, { extract: async () => histEx }, hist.job.id, new AbortController().signal);
      const histQ = f.store.listQuestions().find(q => q.stem.some(s => s.text.includes('唯一题干H16')))!;
      const histBasis = answerBasis(f.store, histQ.id);
      const histAnsId = newId('man');
      f.db.prepare('INSERT INTO material_answer(id,revision,owner_id,question_id,source,basis_key,dependencies_json,content_json,stale) VALUES (?,?,?,?,?,?,?,?,0)')
        .run(histAnsId, 1, f.store.studentId, histQ.id, 'manual', histBasis.basisKey, JSON.stringify(histBasis.dependencies), JSON.stringify({ id: histAnsId, revision: 1, source: 'manual', basisKey: histBasis.basisKey, stale: false, steps: ['历史解'] }));

      // Paired multi-page document with parent 16 + child 16(1) + child answer.
      const cap = f.store.createCapture(randomUUID()).id;
      const paper = await f.uploads.save({ captureId: cap, uploadId: randomUUID(), filename: 'p.jpg', bytes: await f.jpeg('#abc'), hints: { captureMode: 'multi', pageIndex: 1, pageCount: 2, pageKind: 'paper' } });
      const sheet = await f.uploads.save({ captureId: cap, uploadId: randomUUID(), filename: 's.jpg', bytes: await f.jpeg('#def'), hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2, pageKind: 'answer_sheet' } });
      const parentFrag = fragment(f.uploads, paper.assetId, 'question', '16. 合成配对父题干初版', '16', null, 0);
      const childFrag = fragment(f.uploads, paper.assetId, 'question', '16.(1) 合成配对子问唯一题干', '16', '(1)', 1);
      const workFrag = fragment(f.uploads, sheet.assetId, 'student_work', '子问作答', '16', '(1)', 0);
      const eP = extraction(paper.assetId, [parentFrag, childFrag], 1);
      const eS = extraction(sheet.assetId, [workFrag], 2);
      await extractMaterial(f.store, { extract: async () => ({ ...eP, set: [eP, eS] }) }, paper.job.id, new AbortController().signal);
      const pairedQs = f.store.listQuestions().filter(q => q.documentId === `set_${cap}`);
      const parentQ = pairedQs.find(q => q.stem.some(s => s.fragmentId === parentFrag.fragmentId))!;
      const childQ = pairedQs.find(q => q.stem.some(s => s.fragmentId === childFrag.fragmentId))!;
      const childBasis = answerBasis(f.store, childQ.id);
      const childAnsId = newId('man');
      f.db.prepare('INSERT INTO material_answer(id,revision,owner_id,question_id,source,basis_key,dependencies_json,content_json,stale) VALUES (?,?,?,?,?,?,?,?,0)')
        .run(childAnsId, 1, f.store.studentId, childQ.id, 'manual', childBasis.basisKey, JSON.stringify(childBasis.dependencies), JSON.stringify({ id: childAnsId, revision: 1, source: 'manual', basisKey: childBasis.basisKey, stale: false, steps: ['子问解'] }));

      // Revise parent stem fragment (rev 2): must propagate staleness to paired child answer without touching histAnsId.
      const parentRev2: Fragment = { ...parentFrag, revision: 2, text: '16. 合成配对父题干修订版' };
      f.store.putFragment(parentRev2);
      f.store.linkFragment(parentRev2.fragmentId, 2, { questionId: parentQ.id, attemptId: null }, 1, { reason: 'revision' });
      const childStale = (f.db.prepare('SELECT stale FROM material_answer WHERE owner_id=? AND id=?').get(f.store.studentId, childAnsId) as { stale: number }).stale;
      const histStale = (f.db.prepare('SELECT stale FROM material_answer WHERE owner_id=? AND id=?').get(f.store.studentId, histAnsId) as { stale: number }).stale;
      expect(childStale, 'paired child answer must become stale after parent stem revision').toBe(1);
      expect(histStale, 'unrelated historical document answer must stay fresh').toBe(0);
    }
  });
});

/** #393: low-confidence multi-fragment paired history + many photos must not re-read question
 * bundles per stem call site (or per asset × question scan). Synthetic data only; asserts exact
 * read counts, byte-for-byte baseline verdict/group equivalence, per-photo √ counts, and
 * request-local isolation (a mark changed between requests is visible immediately). */
describe('#393 intake stem-read amplification', () => {
  it('GET /s/api/intake reads each question bundle once even with low-check paired stems, keeps baseline verdicts/groups and per-photo √ counts', async () => {
    const f = await fixture();
    const singleIds = Array.from({ length: 24 }, (_, i) => addSingle(f.store, i + 1));
    const set = await buildPairedSet(f);
    // Turn the paired paper stems low-confidence: every uncached assembledEffectiveStem call
    // re-read the bundle (getQuestion) per low fragment, per call site, per asset scan.
    f.db.prepare(`UPDATE material_fragment SET content_json=json_set(content_json,'$.check','low')
      WHERE owner_id=? AND json_extract(content_json,'$.role')='question'
      AND asset_id IN (SELECT id FROM material_asset WHERE owner_id=? AND capture_id=?)`)
      .run(f.store.studentId, f.store.studentId, set.captureId);

    const rawAll = f.store.listQuestions();
    const baseline = baselineVerdicts(f.store, rawAll);
    const all = sortQuestions(f.store, rawAll).filter(q => !unplacedMaterial(q));
    const uncachedGroups = buildIntakeGroups(f.store, all, [], new Map());

    const listSpy = vi.spyOn(f.store, 'listQuestions');
    const getSpy = vi.spyOn(f.store, 'getQuestion');
    const body = await f.intake();
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledTimes(rawAll.length);

    const candidates = candidatesOf(body);
    expectBaselineEquivalence(candidates, baseline);
    expect(body.groups ?? []).toEqual(uncachedGroups);

    // Per-photo √ counts stay per-asset: ticked singles show exactly 1, never a global count.
    const photos = body.photos as (Photo & { statusText: string })[];
    for (const [i, id] of singleIds.entries()) {
      const photo = photos.find(p => p.candidates.some(c => c.id.startsWith(`${id}:`)))!;
      const index = i + 1;
      if (index % 4 === 1) expect(photo.statusText, `single ${index}`).toBe('1 道打了 √ · 想加入的题勾上');
      else if (index % 4 === 0) expect(photo.statusText, `single ${index}`).toBe('勾选后点「加入」才会进错题本');
    }

    // Request-local only: flip one ticked single's mark to × between requests; the next GET
    // sees it immediately and still reads each bundle exactly once (no stale cross-request memo).
    const target = singleIds[0]!;
    const mark = f.store.getQuestion(target)!.teacherMarks[0]!;
    f.db.prepare(`UPDATE material_fragment SET content_json=json_set(content_json,'$.text','×') WHERE owner_id=? AND id=?`)
      .run(f.store.studentId, mark.fragmentId);
    listSpy.mockClear();
    getSpy.mockClear();
    const body2 = await f.intake();
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledTimes(rawAll.length);
    const candidate2 = candidatesOf(body2).find(c => c.id.startsWith(`${target}:`))!;
    expect(candidate2.verdict).toBe('wrong');
    expect(candidate2.preselected).toBe(true);
    const photo2 = (body2.photos as (Photo & { statusText: string })[]).find(p => p.candidates.some(c => c.id.startsWith(`${target}:`)))!;
    expect(photo2.statusText).toBe('勾选后点「加入」才会进错题本');
    listSpy.mockRestore();
    getSpy.mockRestore();
  });
});
