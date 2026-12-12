/**
 * #295 详情页只读展示提示 textOnly：只有已有证据正面确认「文字完整可读、置信可靠、明确无图形依赖」才为 true。
 * 每题用不同的合成文字与证据；不写库规则、不调模型、不用真实学生数据。
 */
import { afterEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { getDb, newId, now } from '../../src/db/connection.js';
import { ensureStudentProfile } from '../../src/services/studentService.js';
import { MaterialStore } from '../../src/materials/store.js';
import { MaterialJobs } from '../../src/materials/jobs.js';
import { MaterialUploads } from '../../src/materials/uploads.js';
import { includeQuestions } from '../../src/materials/learning.js';
import { MobileRecognitionService } from '../../src/mobile/service.js';
import { MobileRecognitionStore } from '../../src/mobile/store.js';
import { AdmissionController } from '../../src/mobile/admission.js';
import type { ItemDetailResponse } from '../../src/web/apiTypes.js';
import { createStudentApi } from '../../src/web/api.js';
import { seedPracticeItems } from '../helpers/practiceTask.js';
import type { Evidence } from '../../src/ai/evidence.js';
import type { Fragment } from '../../src/materials/contracts.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function studentApi() {
  const db = getDb(), owner = ensureStudentProfile().id, store = new MaterialStore(db, owner);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'detail-text-only-'));
  const admission = new AdmissionController({ jobCapacity: 8, diskProbe: async () => 10n ** 12n });
  const scheduler = new MobileRecognitionService(await MobileRecognitionStore.open(dir), {
    inventory: async () => ({ candidates: [], warnings: [], capacityReached: false }),
    recognizeQuestion: async () => { throw new Error('unused'); },
  });
  scheduler.useAdmission(admission);
  const jobs = new MaterialJobs(store, scheduler, admission);
  const uploads = new MaterialUploads(store, jobs, admission);
  await uploads.initialize();
  const app = express();
  app.use('/s/api', createStudentApi({
    mobileDataDir: dir, materials: store, service: scheduler, timeZone: 'Asia/Singapore', now: () => new Date(),
  }, { studentHostWorker: true, service: scheduler, materialsJobs: jobs, accountRoleOf: () => 'student', inviteExpiresOf: () => null }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  cleanups.push(async () => { await scheduler.stop(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const detail = async (id: string) => {
    const response = await fetch(`${base}/s/api/items/${id}`, { headers: { accept: 'application/json' } });
    expect(response.status).toBe(200);
    return response.json() as Promise<ItemDetailResponse>;
  };
  return { store, detail };
}

/** 旧流程题：error_item + mobile_item_link + 已保存的 evidence_record。 */
function legacyItem(questionText: string, extra: Partial<Evidence> = {}, badge: 'ok' | 'low' = 'ok'): string {
  const [item] = seedPracticeItems(1);
  const evidence: Evidence = {
    version: 1, questionNumber: '1', questionText, subject: '数学', chapter: '', knowledgeTags: [], questionType: '计算',
    questionRegion: { x: 0, y: 0, width: 1, height: 1 }, requiresDiagram: false, regions: [], observations: [], uncertainties: [], ...extra,
  };
  getDb().prepare('INSERT INTO evidence_record (item_id, content_json, confidence_badge, updated_at) VALUES (?,?,?,?)')
    .run(item!, JSON.stringify(evidence), badge, now());
  return item!;
}

type Part = Partial<Fragment> & { role: Fragment['role']; text: string };
function assetFor(store: MaterialStore, captureId?: string): { assetId: string; hash: string; captureId: string } {
  const db = getDb(), owner = store.studentId;
  const assetId = newId('mas'), source = newId('ast'), batch = newId('bat'), hash = randomUUID();
  const capture = captureId ?? store.createCapture(randomUUID()).id;
  db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES(?,?,?)').run(batch, owner, now());
  db.prepare('INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(source, batch, 'synthetic.jpg', 'image/jpeg', 1, hash, 'synthetic-unused', now());
  db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id) VALUES(?,?,?,?)').run(assetId, owner, capture, source);
  return { assetId, hash, captureId: capture };
}
function linkParts(store: MaterialStore, questionId: string, asset: { assetId: string; hash: string }, parts: Part[]): void {
  parts.forEach((part, order) => {
    const fragment: Fragment = {
      assetId: asset.assetId, fragmentId: newId('mfr'), revision: 1, sourceHash: asset.hash,
      box: { x: 0.05, y: 0.05 + order * 0.2, width: 0.6, height: 0.15 },
      number: '1', subpart: null, page: 1, order,
      requiresDiagram: false, check: 'passed', uncertainties: [], ...part,
    };
    store.putFragment(fragment);
    store.linkFragment(fragment.fragmentId, 1, { questionId, attemptId: null });
  });
}
function include(store: MaterialStore, questionId: string): string {
  const revision = store.getQuestion(questionId)!.revision;
  expect(includeQuestions(store, [{ questionId, revision }])).toEqual({ included: 1, skipped: 0 });
  return store.getQuestion(questionId)!.itemId!;
}
/** 材料流程题：一页一题，片段证据各题不同。 */
function materialItem(store: MaterialStore, parts: Part[], questionInput: { unresolved?: string[] } = {}): string {
  const asset = assetFor(store);
  const question = store.createQuestion({ number: '1', subject: '数学', unresolved: questionInput.unresolved ?? [] }).id;
  linkParts(store, question, asset, parts);
  return include(store, question);
}

it('marks a legacy item text-only only when saved evidence positively rules out diagrams and doubt', async () => {
  const { detail } = await studentApi();
  const plain = legacyItem('旧流程文字题：解方程 2x = 6。');
  expect(await detail(plain)).toMatchObject({ textOnly: true, badge: 'ok', questionText: '旧流程文字题：解方程 2x = 6。' });

  const diagram = legacyItem('旧流程图形题：如图，求三角形 ABC 的面积。', {
    requiresDiagram: true,
    regions: [{ id: 'd1', kind: 'diagram', box: { x: 0.6, y: 0.1, width: 0.3, height: 0.3 }, confidence: 0.9, cleanForPrint: true }],
  });
  expect(await detail(diagram)).toMatchObject({ textOnly: false });

  // requiresDiagram 为 false 也挡不住已保存的 diagram 区域：关键配图不能因有文字就收起。
  const regionOnly = legacyItem('旧流程带图题：求阴影部分面积。', {
    regions: [{ id: 'd2', kind: 'diagram', box: { x: 0.6, y: 0.1, width: 0.3, height: 0.3 }, confidence: 0.9, cleanForPrint: true }],
  });
  expect(await detail(regionOnly)).toMatchObject({ textOnly: false });

  const low = legacyItem('旧流程存疑题：计算 9 + 1。', {}, 'low');
  expect(await detail(low)).toMatchObject({ textOnly: false, badge: 'low' });

  const uncertain = legacyItem('旧流程缺字题：计算 3 + □。', { uncertainties: ['一个数字看不清'] });
  expect(await detail(uncertain)).toMatchObject({ textOnly: false });

  // 证据没有题干时接口回落摘要文字；非空摘要不能当成纯文字题。
  const noStem = seedPracticeItems(1)[0]!; // 旧数据没有 evidence_record，保留已有摘要。
  const noStemDetail = await detail(noStem);
  expect(noStemDetail.questionText.length).toBeGreaterThan(0);
  expect(noStemDetail.textOnly).toBe(false);
});

it('marks a material item text-only only when its stem fragments are readable, checked and diagram-free', async () => {
  const { store, detail } = await studentApi();
  const plain = materialItem(store, [{ role: 'question', text: '材料文字题：计算 3 + 4。' }]);
  expect(await detail(plain)).toMatchObject({ textOnly: true, badge: 'ok', questionText: '材料文字题：计算 3 + 4。' });

  const diagram = materialItem(store, [
    { role: 'question', text: '材料图形题：如图，求长方形的周长。', requiresDiagram: true },
    { role: 'diagram', text: '' },
  ]);
  expect(await detail(diagram)).toMatchObject({ textOnly: false });

  // 历史片段未记录是否依赖图形，或带有独立的图形片段。即使 badge 为 ok，也没有足够证据收起整页。
  const unknown = materialItem(store, [
    { role: 'question', text: '早期材料：求线段长。', requiresDiagram: undefined },
  ]);
  expect(await detail(unknown)).toMatchObject({ textOnly: false, badge: 'ok' });

  const diagramOnly = materialItem(store, [
    { role: 'question', text: '带图题：求阴影的周长。' },
    { role: 'diagram', text: '阴影区域' },
  ]);
  expect(await detail(diagramOnly)).toMatchObject({ textOnly: false, badge: 'ok' });

  const missingDiagram = materialItem(store, [
    { role: 'question', text: '材料缺图题：如图，求角的度数。', requiresDiagram: true },
  ]);
  expect(await detail(missingDiagram)).toMatchObject({ textOnly: false, badge: 'low' });

  const low = materialItem(store, [
    { role: 'question', text: '材料存疑题：计算 6 + 7。', check: 'low', uncertainties: ['字迹模糊'] },
  ]);
  expect(await detail(low)).toMatchObject({ textOnly: false, badge: 'low' });

  const missingDiagramMark = materialItem(store, [
    { role: 'question', text: '材料缺标记题：求图中阴影面积。', requiresDiagram: true, check: 'low', uncertainties: ['missing_diagram'] },
    { role: 'diagram', text: '' },
  ]);
  expect(await detail(missingDiagramMark)).toMatchObject({ textOnly: false });

  const unresolved = materialItem(store, [{ role: 'question', text: '材料未决题：计算 8 + 9。' }], { unresolved: ['邻题遮挡待核对'] });
  expect(await detail(unresolved)).toMatchObject({ textOnly: false, badge: 'low' });
});

it('keeps a paired-set blank image-first when its parent context carries a diagram', async () => {
  const { store, detail } = await studentApi();
  // 试卷页（母题带图 + 小问）与答题卡页（批改）成对；小问自己的片段干净，但母题的图仍是它的依赖。
  const paper = assetFor(store);
  const sheet = assetFor(store, paper.captureId);
  const documentId = `set_${paper.captureId}`;
  getDb().prepare('INSERT INTO material_document(id,owner_id,clues_json) VALUES(?,?,?)')
    .run(documentId, store.studentId, JSON.stringify({ title: null, subject: '数学', date: null, printedCode: null, page: null, setCaptureId: paper.captureId }));
  const parent = store.createQuestion({ number: '1', subject: '数学', documentId }).id;
  linkParts(store, parent, paper, [
    { role: 'question', text: '材料上下文母题：如图，长方形 ABCD 中 AB = 6。', requiresDiagram: true },
    { role: 'diagram', text: '' },
  ]);
  const blank = store.createQuestion({ number: '1', subject: '数学', documentId }).id;
  linkParts(store, blank, paper, [{ role: 'question', text: '材料上下文小问：求 BC 的长。', subpart: '(1)' }]);
  linkParts(store, blank, sheet, [{ role: 'teacher_mark', text: '×', subpart: '(1)' }]);
  const item = include(store, blank);
  const body = await detail(item);
  expect(body.badge).toBe('ok');
  expect(body.questionText).toContain('长方形 ABCD');
  expect(body.questionText).toContain('求 BC 的长。');
  expect(body.images.map(image => image.fullUrl)).toEqual([`/s/materials/assets/${paper.assetId}/image`]);
  expect(body.textOnly).toBe(false);

  // 收录后小问题干解绑，仅剩批改记录，不能因展示共用图就丢了答题卡原页。
  const stem = store.getQuestion(blank)!.stem[0]!;
  store.linkFragment(stem.fragmentId, stem.revision, null);
  const incomplete = await detail(item);
  expect(incomplete.textOnly).toBe(false);
  expect(incomplete.images.map(image => image.fullUrl)).toEqual([
    `/s/materials/assets/${paper.assetId}/image`,
    `/s/materials/assets/${sheet.assetId}/image`,
  ]);
});
