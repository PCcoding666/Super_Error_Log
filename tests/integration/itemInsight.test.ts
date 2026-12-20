/**
 * 学生端详情页：AI 参考答案在后台排队生成（不推测错因）、按内容缓存，拍照录入答案，学生备注。
 * 合成学习记录 + 确定性模型桩（统计调用次数），不调真实模型、不读 .env 与 data/。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { legacyFigureToParts, type AnswerReading, type Evidence, type Insight } from '../../src/ai/evidence.js';
import { AiError } from '../../src/ai/errors.js';
import { PreemptedError } from '../../src/studentHost/parentPermit.js';
import type { AnswerPhotoRequest, InsightProvider, InsightRequest } from '../../src/ai/provider.js';
import { getDb, now } from '../../src/db/connection.js';
import { categoryForItem, editItemCategory, updateStudentGrade } from '../../src/classification/itemCategories.js';
import { listTraces } from '../../src/observability/aiTrace.js';
import { figureUrlFor, toItemInsight } from '../../src/web/api.js';
import { ensureStudentProfile } from '../../src/services/studentService.js';
import {
  addAnswerPhoto, deleteAnswerPhoto, drainInsightQueue, editAnswerPhoto, getItemNote, INSIGHT_RATE_LIMIT, insightState, listAnswerPhotos, NOTE_MAX_CHARS,
  requestInsight, resetInsightQueueForTest, retryAnswerPhoto, saveItemNote, startInsightQueue,
} from '../../src/v2/insightService.js';
import { clearPracticeFixtures, seedPracticeItems } from '../helpers/practiceTask.js';

const INSIGHT: Insight = { answer: '$x = 10$', solution: '1. 列式\n2. 求解', uncertain: null, figures: [] };

function evidence(observations: Evidence['observations'], questionText = '有一个人患了流感，经过两轮传染后共有 121 个人患了流感，每轮传染中平均一个人传染了几个人？'): Evidence {
  return {
    version: 1, questionNumber: '1', questionText, subject: '数学', chapter: '', knowledgeTags: ['传播问题'], questionType: '填空',
    questionRegion: { x: 0, y: 0, width: 1, height: 1 }, requiresDiagram: false, regions: [], observations, uncertainties: [],
  };
}
const WORK = { id: 'o1', kind: 'student_work' as const, text: '(1+x)² = 121，x = 11', regionId: null, confidence: 0.9 };

function seed(content: Evidence): string {
  const [item] = seedPracticeItems(1);
  getDb().prepare('INSERT INTO evidence_record (item_id, content_json, confidence_badge, updated_at) VALUES (?,?,?,?)').run(item!, JSON.stringify(content), 'ok', now());
  return item!;
}

class StubProvider implements InsightProvider {
  explains: InsightRequest[] = [];
  reads: AnswerPhotoRequest[] = [];
  explainError: Error | null = null;
  insight: Insight = INSIGHT;
  reading: AnswerReading = { found: true, text: '答案：$x = 10$' };
  async explainItem(request: InsightRequest) {
    this.explains.push(request);
    if (this.explainError) throw this.explainError;
    return { value: this.insight, run: { stage: 'explain' as const, model: 'stub', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 0, thinking: false as const, promptVersion: 'stub' } };
  }
  async readAnswerPhoto(request: AnswerPhotoRequest) {
    this.reads.push(request);
    return { value: this.reading, run: { stage: 'answer_read' as const, model: 'stub', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 0, thinking: false as const, promptVersion: 'stub' } };
  }
}

let stub: StubProvider;
let busy = false;
let stop: () => void = () => undefined;
const jpeg = (): Promise<Buffer> => sharp({ create: { width: 40, height: 30, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();

beforeAll(() => { ensureStudentProfile(); });
beforeEach(() => {
  clearPracticeFixtures();
  resetInsightQueueForTest();
  stub = new StubProvider();
  busy = false;
  stop = startInsightQueue({ busy: () => busy, provider: stub, intervalMs: 0, backfillDays: 30 });
});
afterEach(() => { stop(); });

describe('讲解视频在排队时只停后台回填（#206 独立审查）', () => {
  it('deferBackfill 为真：新收的题不自动做，学生打开的题照常做；恢复后再回填', async () => {
    stop();
    let defer = true;
    stop = startInsightQueue({ busy: () => busy, provider: stub, intervalMs: 0, backfillDays: 30, deferBackfill: () => defer });
    const backlog = seed(evidence([WORK], '甲题：一共 121 个人患了流感，每轮平均传染几个人？'));
    const opened = seed(evidence([WORK], '乙题：一共 256 个人患了流感，每轮平均传染几个人？'));
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(0);
    requestInsight(opened);
    await drainInsightQueue();
    expect(stub.explains.map(r => r.context.questionText)).toEqual(['乙题：一共 256 个人患了流感，每轮平均传染几个人？']);
    expect(insightState(opened).state).toBe('ready');
    expect(insightState(backlog).state).not.toBe('ready');
    defer = false;
    await drainInsightQueue();
    expect(stub.explains.map(r => r.context.questionText)).toContain('甲题：一共 121 个人患了流感，每轮平均传染几个人？');
    expect(insightState(backlog).state).toBe('ready');
  });
});

describe('详情页 AI 解答在后台排队生成', () => {
  it('新收的题不用打开详情页，空闲时就生成；同一内容只调用一次模型', async () => {
    const item = seed(evidence([WORK]));
    expect(insightState(item)).toEqual({ state: 'none' });
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(1);
    expect(stub.explains[0]!.context.questionText).toContain('121');
    expect(stub.explains[0]!.background).toBe(true);
    expect(insightState(item)).toEqual({ state: 'ready', insight: INSIGHT, requiresDiagram: false, images: 0 });
    await drainInsightQueue();
    expect(requestInsight(item)).toMatchObject({ state: 'ready' });
    expect(stub.explains).toHaveLength(1);
  });

  it('看题目照片：旧流程的题把整题图（题目和作答区域）缩到长边 1600 发给模型', async () => {
    const item = seed({ ...evidence([WORK]), regions: [{ id: 'r1', kind: 'student_work', box: { x: 0.5, y: 0.5, width: 0.4, height: 0.4 }, confidence: 0.9, cleanForPrint: false }], questionRegion: { x: 0, y: 0, width: 0.6, height: 0.5 } });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sel-insight-')), 'page.jpg');
    fs.writeFileSync(file, await sharp({ create: { width: 3000, height: 4000, channels: 3, background: '#f0f0f0' } }).jpeg().toBuffer());
    getDb().prepare('UPDATE source_asset SET storage_path = ? WHERE id = (SELECT asset_id FROM error_item WHERE id = ?)').run(file, item);
    await drainInsightQueue();
    expect(stub.explains[0]!.images).toHaveLength(1);
    const meta = await sharp(stub.explains[0]!.images[0]!).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(1600);
    expect(insightState(item)).toMatchObject({ state: 'ready', images: 1 });
  });

  it('学生正在上传 / 识别时不做，忙完再做', async () => {
    const item = seed(evidence([WORK]));
    busy = true;
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(0);
    busy = false;
    await drainInsightQueue();
    expect(insightState(item)).toMatchObject({ state: 'ready' });
  });

  it('早于自动处理范围的题不自动做；打开详情页才排到最前', async () => {
    const item = seed(evidence([WORK]));
    getDb().prepare('UPDATE error_item SET created_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', item);
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(0);
    expect(requestInsight(item)).toEqual({ state: 'queued' });
    expect(insightState(item)).toEqual({ state: 'queued' });
    await drainInsightQueue();
    expect(insightState(item)).toMatchObject({ state: 'ready' });
  });

  it('范围外的题打开后第一次失败，也会自动再试；进程重启过，再打开一次就接着排', async () => {
    const backdate = (item: string) => getDb().prepare("UPDATE item_insight SET created_at = '2020-01-01T00:00:00.000Z' WHERE item_id = ?").run(item);
    const old = seed(evidence([WORK]));
    getDb().prepare('UPDATE error_item SET created_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', old);
    stub.explainError = new AiError('provider_error', '模型服务暂时不可用');
    expect(requestInsight(old)).toEqual({ state: 'queued' });
    await drainInsightQueue();
    expect(insightState(old)).toEqual({ state: 'queued' });
    stub.explainError = null;
    backdate(old);
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(2);
    expect(insightState(old)).toMatchObject({ state: 'ready' });

    const other = seed(evidence([{ ...WORK, text: 'x = 12' }]));
    getDb().prepare('UPDATE error_item SET created_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', other);
    stub.explainError = new AiError('provider_error', '模型服务暂时不可用');
    requestInsight(other);
    await drainInsightQueue();
    stub.explainError = null;
    backdate(other);
    resetInsightQueueForTest();
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(3);
    expect(requestInsight(other)).toEqual({ state: 'queued' });
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(4);
    expect(insightState(other)).toMatchObject({ state: 'ready' });
  });

  it('移出错题本的题不做', async () => {
    const item = seed(evidence([WORK]));
    getDb().prepare("UPDATE error_item SET status = 'archived_not_worth_review', archived_reason = 'not_a_mistake' WHERE id = ?").run(item);
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(0);
  });

  it('题目识别结果改了，旧解答不再显示，后台按新内容重新生成', async () => {
    const item = seed(evidence([WORK]));
    await drainInsightQueue();
    getDb().prepare('UPDATE evidence_record SET content_json = ?, revision = 2 WHERE item_id = ?').run(JSON.stringify(evidence([{ ...WORK, text: 'x = 10' }])), item);
    expect(insightState(item)).toEqual({ state: 'none' });
    resetInsightQueueForTest();
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(2);
    expect(stub.explains[1]!.context.observations[0]!.text).toBe('x = 10');
  });

  it('详情接口不给 AI 推测的错因，哪怕缓存里是旧提示词留下的 mistake / cause', async () => {
    stub.insight = { ...INSIGHT, mistake: '你把两轮传染当成了一轮。', cause: '审题遗漏' } as unknown as Insight;
    const item = seed(evidence([WORK]));
    await drainInsightQueue();
    const view = toItemInsight(insightState(item), false);
    expect(view).toMatchObject({ state: 'ready', answer: INSIGHT.answer });
    expect(view).not.toHaveProperty('mistake');
    expect(view).not.toHaveProperty('cause');
  });

  it('失败先自动再试一次，还不行等学生点重试；一小时内最多 6 次', async () => {
    const item = seed(evidence([WORK]));
    stub.explainError = new AiError('invalid_json', '模型正文不符合 JSON 契约');
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(1);
    // 第一次失败后显示「排着」，过一会儿自动再试。
    expect(insightState(item)).toEqual({ state: 'queued' });
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(1);
    getDb().prepare("UPDATE item_insight SET created_at = '2020-01-01T00:00:00.000Z' WHERE item_id = ?").run(item);
    resetInsightQueueForTest();
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(2);
    expect(insightState(item)).toEqual({ state: 'failed', rateLimited: false });
    // 自动次数用完不再自己试；没点重试的打开详情页也不重试。
    resetInsightQueueForTest();
    await drainInsightQueue();
    expect(requestInsight(item)).toEqual({ state: 'failed', rateLimited: false });
    expect(stub.explains).toHaveLength(2);
    // 第一次的时间改到了很久以前，不算进这一小时：这一小时里已有 1 次，再点 5 次重试就到上限。
    for (let attempt = 2; attempt <= INSIGHT_RATE_LIMIT; attempt += 1) {
      expect(requestInsight(item, { retry: true })).toEqual({ state: 'queued' });
      await drainInsightQueue();
    }
    expect(stub.explains).toHaveLength(1 + INSIGHT_RATE_LIMIT);
    expect(requestInsight(item, { retry: true })).toEqual({ state: 'failed', rateLimited: true });
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(1 + INSIGHT_RATE_LIMIT);
    const errors = getDb().prepare('SELECT DISTINCT error FROM item_insight WHERE item_id = ?').all(item) as Array<{ error: string }>;
    expect(errors).toEqual([{ error: 'invalid_json' }]);
  });

  it('名额被前台请求要走：不算失败、不计次数，排回最前，下次空闲再做', async () => {
    const item = seed(evidence([WORK]));
    stub.explainError = new PreemptedError();
    busy = false;
    let calls = 0;
    const original = stub.explainItem.bind(stub);
    stub.explainItem = async request => { calls += 1; if (calls === 1) return original(request); stub.explainError = null; return original(request); };
    await drainInsightQueue();
    expect(calls).toBe(2);
    expect(insightState(item)).toMatchObject({ state: 'ready' });
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM item_insight WHERE item_id = ? AND content_json IS NULL').get(item)).toEqual({ n: 0 });
  });

  it('题干还没识别出来就不生成', async () => {
    const [item] = seedPracticeItems(1);
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(0);
    expect(insightState(item!)).toEqual({ state: 'unavailable' });
    expect(requestInsight(item!)).toEqual({ state: 'unavailable' });
  });

  it('mock 模式的内置实现给出带 Markdown、公式和交互图的解答', async () => {
    stop();
    stop = startInsightQueue({ busy: () => false, intervalMs: 0 });
    const item = seed(evidence([WORK]));
    await drainInsightQueue();
    const state = insightState(item);
    expect(state.state).toBe('ready');
    if (state.state !== 'ready') return;
    expect(state.insight.solution).toMatch(/\$\\frac\{x\}\{2\}/);
    expect(state.insight.solution).toContain('| 步骤 | 依据 |');
    expect(state.insight).not.toHaveProperty('mistake');
    expect(state.insight.figures).toHaveLength(1);
    expect(state.insight.figures[0]).toMatchObject({ part: '整题', kind: 'html', html: expect.stringContaining('<svg') });
    const solid = seed(evidence([WORK], '△ABC 中，AB = 3，求 BC。'));
    await drainInsightQueue();
    expect(insightState(solid)).toMatchObject({ state: 'ready', insight: { figures: [{ part: '整题', kind: 'solid', highlights: [{ from: 'B', to: 'D' }] }] } });
  });
});

describe('拍照录入答案', () => {
  it('后台先转写这道题的答案，再拿它当参考生成解答', async () => {
    const item = seed(evidence([WORK]));
    const added = await addAnswerPhoto(item, await jpeg());
    expect(added).toMatchObject({ status: 'reading', text: null });
    await drainInsightQueue();
    expect(stub.reads).toHaveLength(1);
    expect(stub.reads[0]!.context.questionNumber).toBe('1');
    expect(listAnswerPhotos(item)).toMatchObject([{ status: 'done', text: '答案：$x = 10$' }]);
    expect(stub.explains.at(-1)!.providedAnswers).toEqual(['答案：$x = 10$']);
  });

  it('没找到可以自己填；改了文字、删掉照片都会按新内容重新生成', async () => {
    const item = seed(evidence([WORK]));
    stub.reading = { found: false, text: null };
    const photo = await addAnswerPhoto(item, await jpeg());
    if (typeof photo === 'string') throw new Error(photo);
    await drainInsightQueue();
    expect(listAnswerPhotos(item)).toMatchObject([{ status: 'not_found', text: null }]);
    const before = stub.explains.length;
    expect(editAnswerPhoto(item, photo.id, '  x = 10  ')).toMatchObject({ status: 'done', text: 'x = 10' });
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(before + 1);
    expect(stub.explains.at(-1)!.providedAnswers).toEqual(['x = 10']);
    // 删掉照片就回到没录答案时的内容：那一版已经解过，直接用，不再调用模型。
    expect(deleteAnswerPhoto(item, photo.id)).toBe(true);
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(before + 1);
    expect(insightState(item)).toMatchObject({ state: 'ready' });
    expect(editAnswerPhoto(item, photo.id, 'x')).toBeNull();
  });

  it('没找到可以重新识别；每题最多 3 张；读不出的图拒收', async () => {
    const item = seed(evidence([WORK]));
    stub.reading = { found: false, text: null };
    const photo = await addAnswerPhoto(item, await jpeg());
    if (typeof photo === 'string') throw new Error(photo);
    await drainInsightQueue();
    stub.reading = { found: true, text: '10' };
    expect(retryAnswerPhoto(item, photo.id)).toBe(true);
    await drainInsightQueue();
    expect(listAnswerPhotos(item)[0]).toMatchObject({ status: 'done', text: '10' });
    expect(retryAnswerPhoto(item, photo.id)).toBe(false);
    await addAnswerPhoto(item, await jpeg());
    await addAnswerPhoto(item, await jpeg());
    expect(await addAnswerPhoto(item, await jpeg())).toMatch(/最多录 3 张/);
    const other = seed(evidence([WORK]));
    expect(await addAnswerPhoto(other, Buffer.from('not an image'))).toMatch(/读不出来/);
  });
});

describe('学生备注', () => {
  it('保存、覆盖、清空；超长拒绝', () => {
    const [item] = seedPracticeItems(1);
    expect(getItemNote(item!)).toEqual({ text: '', updatedAt: null });
    expect(saveItemNote(item!, '两轮是平方，不是乘 2')).toMatchObject({ text: '两轮是平方，不是乘 2' });
    expect(saveItemNote(item!, '下次先列式')?.text).toBe('下次先列式');
    expect(getItemNote(item!).text).toBe('下次先列式');
    expect(getItemNote(item!).updatedAt).not.toBeNull();
    expect(saveItemNote(item!, 'x'.repeat(NOTE_MAX_CHARS + 1))).toBeNull();
    expect(saveItemNote(item!, 42)).toBeNull();
    expect(getItemNote(item!).text).toBe('下次先列式');
    expect(saveItemNote(item!, '  ')).toEqual({ text: '', updatedAt: null });
    expect(getItemNote(item!)).toEqual({ text: '', updatedAt: null });
  });

  it('题目删除时备注、解答、答案照片一起删', async () => {
    const item = seed(evidence([WORK]));
    saveItemNote(item, '备注');
    await addAnswerPhoto(item, await jpeg());
    await drainInsightQueue();
    clearPracticeFixtures();
    for (const table of ['item_note', 'item_insight', 'item_answer_photo']) {
      expect((getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n).toBe(0);
    }
  });
});

describe('学段送进解答请求（#330）', () => {
  it('学生档案默认初中：explainItem 请求带 stage 初中', async () => {
    const item = seed(evidence([WORK]));
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(1);
    expect(stub.explains[0]!.stage).toBe('初中');
  });

  it('题目分类学段优先于学生档案：分类改成高中后请求带 stage 高中', async () => {
    const item = seed(evidence([WORK]));
    categoryForItem(item); // 首次读取落分类行（此时档案是初中）
    getDb().prepare("UPDATE item_category SET grade='高中' WHERE item_id=?").run(item);
    await drainInsightQueue();
    expect(stub.explains).toHaveLength(1);
    expect(stub.explains[0]!.stage).toBe('高中');
  });

  it('档案改成高中：新题带高中，已有题保留分类里的初中；改回初中后新题又是初中', async () => {
    const student = ensureStudentProfile();
    try {
      const old = seed(evidence([WORK], '旧题：一共 121 个人患了流感，每轮平均传染几个人？'));
      await drainInsightQueue();
      expect(stub.explains.find(r => r.context.questionText.startsWith('旧题'))!.stage).toBe('初中');
      updateStudentGrade(getDb(), student.id, '高中');
      seed(evidence([WORK], '新题：一共 256 个人患了流感，每轮平均传染几个人？'));
      await drainInsightQueue();
      expect(stub.explains.find(r => r.context.questionText.startsWith('新题'))!.stage).toBe('高中');
      // 旧题改了识别文字后重解：仍用分类里保留的初中，不跟着档案变。
      getDb().prepare('UPDATE evidence_record SET content_json=?, updated_at=? WHERE item_id=?')
        .run(JSON.stringify(evidence([WORK], '旧题改：一共 144 个人患了流感，每轮平均传染几个人？')), now(), old);
      requestInsight(old);
      await drainInsightQueue();
      expect(stub.explains.find(r => r.context.questionText.startsWith('旧题改'))!.stage).toBe('初中');
      updateStudentGrade(getDb(), student.id, '初中');
      seed(evidence([WORK], '改回题：一共 169 个人患了流感，每轮平均传染几个人？'));
      await drainInsightQueue();
      expect(stub.explains.find(r => r.context.questionText.startsWith('改回题'))!.stage).toBe('初中');
    } finally {
      updateStudentGrade(getDb(), student.id, '初中');
    }
  });
});

describe('学段变更与解答缓存（#330 审查）', () => {
  const changeGrade = (item: string, grade: '初中' | '高中'): string | null => {
    const category = categoryForItem(item);
    return editItemCategory(getDb(), ensureStudentProfile().id, item, { grade, subject: category.subject, chapter: category.chapter });
  };
  const rowCount = (table: string, item: string): number =>
    (getDb().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE item_id=?`).get(item) as { n: number }).n;

  it('分类改学段：解答缓存墓碑化（行保留、证据/备注不动），重新生成带新学段', async () => {
    const item = seed(evidence([WORK]));
    saveItemNote(item, '我的笔记');
    await drainInsightQueue();
    expect(insightState(item).state).toBe('ready');
    expect(changeGrade(item, '高中')).toBeNull();
    // 行保留但 basis_hash 墓碑化：按当前 hash 取不到 → 回到未生成，后台按新学段重做。
    const rows = getDb().prepare('SELECT basis_hash FROM item_insight WHERE item_id=?').all(item) as Array<{ basis_hash: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.basis_hash.endsWith(':stage')).toBe(true);
    expect(getItemNote(item).text).toBe('我的笔记');
    expect(rowCount('evidence_record', item)).toBe(1);
    await drainInsightQueue();
    expect(stub.explains.at(-1)!.stage).toBe('高中');
    expect(insightState(item).state).toBe('ready');
  });

  it('切换学段不清限流账本：6/小时仍生效，失败行保留（墓碑化不是删除）', async () => {
    const item = seed(evidence([WORK]));
    await drainInsightQueue();
    // 造满一小时内 6 行（含 2 行失败），模拟反复生成/失败。
    for (let i = 0; i < 5; i += 1) {
      getDb().prepare('INSERT INTO item_insight (id, item_id, basis_hash, content_json, error, created_at) VALUES (?,?,?,?,?,?)')
        .run(`ins_ledger_${i}`, item, `ledgerhash${i}`, i < 2 ? null : JSON.stringify(INSIGHT), i < 2 ? 'internal' : null, now());
    }
    expect(rowCount('item_insight', item)).toBe(6);
    expect(changeGrade(item, '高中')).toBeNull();
    // 行与失败会计保留（全部墓碑化），限流计数不清零。
    expect(rowCount('item_insight', item)).toBe(6);
    const hashes = getDb().prepare('SELECT basis_hash FROM item_insight WHERE item_id=?').all(item) as Array<{ basis_hash: string }>;
    expect(hashes.every(r => r.basis_hash.endsWith(':stage'))).toBe(true);
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM item_insight WHERE item_id=? AND error IS NOT NULL').get(item) as { n: number }).n).toBe(2);
    // GET 状态与 POST 重试一致（round 3）：限流期间不再返回 none。
    const getState = insightState(item);
    expect(getState.state).toBe('failed');
    expect(getState.state === 'failed' && getState.rateLimited).toBe(true);
    const calls = stub.explains.length;
    const state = requestInsight(item);
    expect(state.state).toBe('failed');
    expect(state.state === 'failed' && state.rateLimited).toBe(true);
    await drainInsightQueue();
    expect(stub.explains.length).toBe(calls); // 限流仍生效：没有绕过成本上限的新调用
  });

  it('生成期间改分类但本次已失败：保留 model_failed trace 与失败行，不覆盖成 blocked', async () => {
    const item = seed(evidence([WORK]));
    stub.explainItem = async () => {
      changeGrade(item, '高中');
      throw new AiError('timeout', '模型超时');
    };
    await drainInsightQueue();
    const traces = listTraces(process.env.SEL_DATA_DIR!, { kind: 'insight', q: item });
    expect(traces.some(t => t.outcome === 'model_failed')).toBe(true);
    expect(traces.some(t => t.ruleCode === 'insight.stage_changed')).toBe(false);
    // 失败行保留（按本次运行的 basis hash 记账），失败会计不被抹掉。
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM item_insight WHERE item_id=? AND error IS NOT NULL').get(item) as { n: number }).n).toBe(1);
  });

  it('生成期间改分类：初中那次以墓碑持久化进账本但不服务，同一轮按高中重生成（blocked: insight.stage_changed）', async () => {
    const item = seed(evidence([WORK]));
    let changed = false;
    const original = stub.explainItem.bind(stub);
    stub.explainItem = async request => {
      if (!changed) { changed = true; changeGrade(item, '高中'); }
      return original(request);
    };
    await drainInsightQueue();
    expect(stub.explains.map(r => r.stage)).toEqual(['初中', '高中']);
    // 丢弃的成功调用也写行（墓碑 hash，进 6/小时账本）；服务的是新学段那行。
    const rows = getDb().prepare('SELECT basis_hash, content_json FROM item_insight WHERE item_id=?').all(item) as Array<{ basis_hash: string; content_json: string | null }>;
    expect(rows).toHaveLength(2);
    const tomb = rows.filter(r => r.basis_hash.endsWith(':stage'));
    expect(tomb).toHaveLength(1);
    expect(tomb[0]!.content_json).not.toBeNull();
    expect(insightState(item).state).toBe('ready');
    // 墓碑行未服务，不进 ready 遥测：只有服务的高中那行发 item_insight_ready（round 4）。
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM audit_event WHERE name='item_insight_ready' AND entity_id=?").get(item) as { n: number }).n).toBe(1);
    const blocked = listTraces(process.env.SEL_DATA_DIR!, { kind: 'insight', outcome: 'blocked' }).find(t => t.entityId === item);
    expect(blocked?.ruleCode).toBe('insight.stage_changed');
  });

  it('丢弃的成功调用计入 6/小时账本：凑满 6 行后限流生效（墓碑不服务）', async () => {
    const item = seed(evidence([WORK]));
    let changed = false;
    const original = stub.explainItem.bind(stub);
    stub.explainItem = async request => {
      if (!changed) { changed = true; changeGrade(item, '高中'); }
      return original(request);
    };
    await drainInsightQueue();
    // 1 行丢弃墓碑（含内容）+ 1 行新学段成功。
    expect(rowCount('item_insight', item)).toBe(2);
    expect(insightState(item).state).toBe('ready');
    // 再补 4 行凑满 6：丢弃那次必须计数，否则只有 5 行、限流不生效。
    for (let i = 0; i < 4; i += 1) {
      getDb().prepare('INSERT INTO item_insight (id, item_id, basis_hash, content_json, error, created_at) VALUES (?,?,?,?,?,?)')
        .run(`ins_discard_${i}`, item, `discardhash${i}`, JSON.stringify(INSIGHT), null, now());
    }
    expect(rowCount('item_insight', item)).toBe(6);
    expect(changeGrade(item, '初中')).toBeNull(); // 当前成功行也墓碑化 → 无可用内容且限流
    const state = insightState(item);
    expect(state.state).toBe('failed');
    expect(state.state === 'failed' && state.rateLimited).toBe(true);
  });

  it('生成期间题目被删：不记失败、trace 跳过（不是 model_failed）', async () => {
    const item = seed(evidence([WORK]));
    const original = stub.explainItem.bind(stub);
    stub.explainItem = async request => {
      getDb().prepare('DELETE FROM error_item WHERE id=?').run(item);
      return original(request);
    };
    await drainInsightQueue();
    expect(listTraces(process.env.SEL_DATA_DIR!, { kind: 'insight', q: item })).toHaveLength(0);
  });
});

describe('按小问的交互图（#331）', () => {
  it('旧单图缓存（当前指纹）读时归一为 [{part:整题}]：旧库行不报错、正常显示', async () => {
    const item = seed(evidence([WORK]));
    await drainInsightQueue(); // 先按当前指纹生成一行
    // 把缓存行改回 #331 之前的单图格式（没有 figures 键）。
    getDb().prepare('UPDATE item_insight SET content_json = ? WHERE item_id = ?')
      .run(JSON.stringify({ answer: '$x = 4$', solution: '移项得 x = 4。', uncertain: null, figure: { kind: 'html', html: '<svg id="g"></svg>' }, images: 0 }), item);
    expect(insightState(item)).toMatchObject({ state: 'ready', insight: { answer: '$x = 4$', figures: [{ part: '整题', kind: 'html', html: '<svg id="g"></svg>', caption: null }] } });
    // 归一函数本身：没有图 / 结构不对的图 → 空数组。
    expect(legacyFigureToParts(null)).toEqual([]);
    expect(legacyFigureToParts({ kind: 'html', html: '不是图' })).toEqual([]);
  });

  it('toItemInsight + figureUrlFor：每小问各自的地址（序号与哈希不同），kind none 的地址为 null', async () => {
    const item = seed(evidence([WORK]));
    const html = { part: '(1)', kind: 'html' as const, html: '<svg id="a"></svg>', caption: '平面图' };
    const solid = { part: '(2)', kind: 'solid' as const, points: { A: [0, 0, 0], B: [1, 0, 0], C: [0, 1, 0] } as Record<string, [number, number, number]>, edges: [['A', 'B'], ['B', 'C'], ['C', 'A']] as Array<[string, string]>, highlights: [], faces: [], caption: '三角形' };
    const none = { part: '(3)', kind: 'none' as const, caption: '纯计算，看图无益' };
    stub.insight = { ...INSIGHT, figures: [html, solid, none] };
    await drainInsightQueue();
    const view = toItemInsight(insightState(item), false, figureUrlFor(item));
    if (view.state !== 'ready') throw new Error('expected ready');
    expect(view.figures.map(f => f.part)).toEqual(['(1)', '(2)', '(3)']);
    expect(view.figures.map(f => f.caption)).toEqual(['平面图', '三角形', '纯计算，看图无益']);
    expect(view.figures[2]).toEqual({ part: '(3)', kind: 'none', caption: '纯计算，看图无益', url: null });
    const url0 = view.figures[0]!.url!;
    const url1 = view.figures[1]!.url!;
    expect(url0).toMatch(new RegExp(`^/s/api/items/${item}/figure/0\\?v=[0-9a-f]{12}$`));
    expect(url1).toMatch(new RegExp(`^/s/api/items/${item}/figure/1\\?v=[0-9a-f]{12}$`));
    expect(url0.split('v=')[1]).not.toBe(url1.split('v=')[1]);
    // 兼容小程序的 figureUrl 指向第一张可渲染的图。
    expect(view.figureUrl).toBe(url0);
  });
});
