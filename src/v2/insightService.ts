/**
 * 学生端详情页：AI 参考答案、解题过程、交互图（不推测错因，#213），学生拍照录入的答案，以及学生自己记的备注。
 *
 * 全部在后台排队做（2026-10-24 用户要求）：题收进错题本后，等这个学生没有在上传 / 识别 / 整理材料 / 准备打印时，
 * 一次一道地生成；向父进程借模型名额时也排在所有学生的前台请求之后（permits.ts）。打开详情页只是把这道题排到最前，不会马上调用模型。
 * - 看题目照片（旧流程整题图、材料裁图）和识别出的文字，学生拍的答案转写作参考；
 * - 按题目内容指纹缓存：同一内容成功一次就不再调用模型；修改识别结果、录入答案后指纹变了，重新排队；
 * - 失败自动再试一次（答案栏和结论对不上时立即带说明重解，这次也算一次）；还不行就等学生点「重试」。
 *   每次模型调用都记一行，每题每小时最多 6 次讲解调用（成功、失败都计入）；
 * - 只自动处理最近 SEL_INSIGHT_BACKFILL_DAYS 天（缺省 30）录入的题，更早的题打开详情页时再排队。
 * 解答、答案照片、备注只存库、只给学生本人看：audit 只记 ID。
 */
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { getInsightProvider } from '../ai/index.js';
import { AiError } from '../ai/errors.js';
import { checkAnswerConsistency } from '../ai/answerConsistency.js';
import { legacyFigureToParts, type Insight } from '../ai/evidence.js';
import type { InsightProvider } from '../ai/provider.js';
import { getDb, newId, now } from '../db/connection.js';
import { stageForItem, type Stage } from '../classification/itemCategories.js';
import type { LearningContext } from '../learning/contracts.js';
import { getLearningContext, getLearningSource, learningImageFragments, learningIncluded, materialStoreForItem } from '../learning/sources.js';
import { readFragmentImage } from '../materials/media.js';
import { INTAKE_NOTE_PREFIX, intakeJudgmentView } from '../materials/learning.js';
import { withProcessImage } from '../mobile/admission.js';
import { PreemptedError } from '../studentHost/parentPermit.js';
import { audit } from '../services/eventLog.js';
import { ensureStudentProfile } from '../services/studentService.js';
import { getItemFullCrop } from './fullCrop.js';
import { readRateLimitReset, recordAiTrace, runWithTrace, setTraceErrorOutcome, setTraceOutcome, skipCurrentTrace } from '../observability/aiTrace.js';
import { isDebugStudent } from '../observability/debugMode.js';

export const INSIGHT_RATE_LIMIT = 6;
const INSIGHT_RATE_WINDOW_MS = 60 * 60 * 1000;
/** 后台自动尝试次数（每个内容版本）；用完了等学生点重试。 */
const AUTO_ATTEMPTS = 2;
const AUTO_RETRY_DELAY_MS = 2 * 60 * 1000;
export const NOTE_MAX_CHARS = 1000;
export const ANSWER_PHOTO_LIMIT = 3;
export const ANSWER_TEXT_MAX_CHARS = 8000;
const ANSWER_READ_ATTEMPTS = 2;
const IMAGE_EDGE = 1600;
const MAX_IMAGES = 6;
const SCAN_BATCH = 20;
const SCAN_PAUSE_MS = 10 * 60 * 1000;
const UNAVAILABLE_RECHECK_MS = 30 * 60 * 1000;
/**
 * 改了提示词或输入材料的形状就升版本，旧缓存随之失效。
 * 2026-12-04 提示词去掉了推测错因（#213），答案和解题过程不变，所以没升：旧缓存里多出的 mistake / cause 读出来也不用。
 * 2026-12-07 提示词改成先写解题过程再写答案、并核对两者一致（#232），也没升：升了会把线上已有的解答全部重新生成，
 * 改线上已有数据要维护者另外同意。讲解视频可使用已就绪的历史解答，生成讲解稿后再对照答案栏核对（#328）。
 * #331 单图改按小问数组（item-explain-v7）同样不升：旧单图缓存读时归一为 [{part:'整题', …}]（readStoredInsight），
 * 旧题照常显示；要不要让旧题重新生成按小问的图，单独问维护者。
 */
const BASIS_VERSION = 'item-explain-v2';

/**
 * none：还没轮到（后台会做）；queued：排在前面或等着自动再试；generating：正在生成；
 * failed：自动尝试用完了（rateLimited 为 true 时一小时内不能再试）。
 */
export type InsightState =
  | { state: 'unavailable' }
  | { state: 'none' }
  | { state: 'queued' }
  | { state: 'generating' }
  | { state: 'ready'; insight: Insight; requiresDiagram: boolean; images: number }
  | { state: 'failed'; rateLimited: boolean };

export interface ItemNoteRecord { text: string; updatedAt: string | null }
export type AnswerPhotoStatus = 'reading' | 'done' | 'not_found' | 'failed';
export interface AnswerPhotoRecord { id: string; status: AnswerPhotoStatus; text: string | null; createdAt: string }

interface Basis { hash: string; context: LearningContext; providedAnswers: string[] }
interface StoredInsight extends Insight { images: number }

export interface InsightQueueOptions {
  /** 这个学生正忙（上传、识别、整理材料、准备打印）：先不做。 */
  busy: () => boolean;
  /** 定时检查间隔；0 表示不开定时器（测试里手动 drainInsightQueue）。 */
  intervalMs?: number;
  provider?: InsightProvider;
  /** 只自动处理最近多少天录入的题；0 表示只处理学生打开过的题。 */
  backfillDays?: number;
  /** 后台回填先停一停（学生主动要的讲解视频在排队或生成）。只挡回填，学生打开 / 重试的题照常做。 */
  deferBackfill?: () => boolean;
}

const running = new Map<string, string>();
const priority: Array<{ itemId: string; manual: boolean }> = [];
/** 学生要过的题（打开过、改过、录过答案）：不管录入多久，都一直留着，直到解出来或自动次数用完。 */
const requested = new Set<string>();
const unavailableUntil = new Map<string, number>();
let queue: { options: InsightQueueOptions; timer: NodeJS.Timeout | null } | null = null;
let draining: Promise<void> | null = null;
let busyWith: string | null = null;
let scanCursor = 0;
let scanPausedUntil = 0;

function providedAnswers(itemId: string): string[] {
  return (getDb().prepare("SELECT text FROM item_answer_photo WHERE item_id = ? AND status = 'done' AND text IS NOT NULL ORDER BY created_at").all(itemId) as Array<{ text: string }>).map(row => row.text);
}

function basisOf(itemId: string): Basis | null {
  const current = getLearningContext(itemId);
  if (!current?.context.questionText.trim()) return null;
  const c = current.context;
  const answers = providedAnswers(itemId);
  const material = { revision: current.revision, questionText: c.questionText, subject: c.subject, requiresDiagram: c.requiresDiagram, observations: c.observations.map(o => [o.kind, o.text]), uncertainties: c.uncertainties, answers };
  return { hash: createHash('sha256').update(JSON.stringify([BASIS_VERSION, material])).digest('hex'), context: c, providedAnswers: answers };
}

function rateLimitStatus(itemId: string): { limited: boolean; count: number } {
  if (isDebugStudent()) return { limited: false, count: 0 };
  let cutoff = new Date(Date.now() - INSIGHT_RATE_WINDOW_MS).toISOString();
  const resetAt = readRateLimitReset('insight', itemId);
  if (resetAt && resetAt > cutoff) cutoff = resetAt;
  const count = (getDb().prepare('SELECT COUNT(*) AS n FROM item_insight WHERE item_id = ? AND created_at > ?').get(itemId, cutoff) as { n: number }).n;
  return { limited: count >= INSIGHT_RATE_LIMIT, count };
}

function rateLimited(itemId: string): boolean {
  return rateLimitStatus(itemId).limited;
}

function recordFor(itemId: string, hash: string): { content: StoredInsight | null; failures: number; lastFailureAt: string | null } {
  const rows = getDb().prepare('SELECT content_json, created_at FROM item_insight WHERE item_id = ? AND basis_hash = ? ORDER BY rowid DESC').all(itemId, hash) as Array<{ content_json: string | null; created_at: string }>;
  const ready = rows.find(row => row.content_json);
  const failures = rows.filter(row => !row.content_json);
  return { content: ready ? JSON.parse(ready.content_json!) as StoredInsight : null, failures: failures.length, lastFailureAt: failures[0]?.created_at ?? null };
}

/** 旧缓存直接 JSON.parse 出来用，不经过 validateInsight：旧单图 figure 在读时归一为按小问数组（#331）。 */
function readStoredInsight(content: StoredInsight): Insight {
  // #359：已核实无需引导的 [] 和历史记录缺少该字段不同。仅后者可复用旧版已生成视频。
  const figures = Array.isArray(content.figures) ? content.figures : legacyFigureToParts((content as { figure?: unknown }).figure);
  return { answer: content.answer, solution: content.solution, uncertain: content.uncertain ?? null, figures,
    ...(content.nextSteps !== undefined && { nextSteps: content.nextSteps }) };
}

function stateFor(itemId: string, basis: Basis): InsightState {
  if (running.get(itemId) === basis.hash) return { state: 'generating' };
  const record = recordFor(itemId, basis.hash);
  if (record.content) {
    const { images = 0 } = record.content;
    return { state: 'ready', insight: readStoredInsight(record.content), requiresDiagram: basis.context.requiresDiagram, images };
  }
  if (priority.some(entry => entry.itemId === itemId && (entry.manual || record.failures < AUTO_ATTEMPTS))) return { state: 'queued' };
  if (requested.has(itemId) && record.failures < AUTO_ATTEMPTS) return { state: 'queued' };
  const limited = rateLimited(itemId);
  // 限流期间 GET 状态与 POST 重试一致（#330 审查 round 3）：返回 failed/rateLimited，不再说「none（会生成）」。
  // 已接受边缘（round 4，不改行为）：限流即 failed 的 UI 语义——学生短暂看到「失败/限流」而非「排队」，
  // 与 POST 重试一致、语义可辩护。
  if (limited) return { state: 'failed', rateLimited: true };
  if (record.failures >= AUTO_ATTEMPTS || (record.failures > 0 && limited)) return { state: 'failed', rateLimited: limited };
  return { state: record.failures > 0 ? 'queued' : 'none' };
}

/** 这道题现在要不要调用模型。manual：学生点了重试，不受自动次数限制（仍受每小时上限）。 */
function wantsWork(itemId: string, basis: Basis, manual: boolean): boolean {
  if (running.has(itemId) || rateLimited(itemId)) return false;
  const record = recordFor(itemId, basis.hash);
  if (record.content) return false;
  if (manual) return true;
  if (record.failures >= AUTO_ATTEMPTS) return false;
  return !record.lastFailureAt || Date.now() - Date.parse(record.lastFailureAt) >= AUTO_RETRY_DELAY_MS;
}

/** 题目照片：旧流程整题图（含作答和批改）加上材料裁图，缩到长边 1600；读不到就只给文字。 */
async function questionImages(itemId: string): Promise<Buffer[]> {
  try {
    return await withProcessImage(async () => {
      const raw: Buffer[] = [];
      if (getLearningSource(itemId)?.kind === 'legacy') raw.push(await getItemFullCrop(itemId));
      const store = materialStoreForItem(itemId);
      if (store) for (const fragment of learningImageFragments(itemId).slice(0, MAX_IMAGES - raw.length)) raw.push(await readFragmentImage(store, fragment.fragmentId, fragment.revision));
      return Promise.all(raw.map(bytes => sharp(bytes, { limitInputPixels: 40_000_000 }).resize({ width: IMAGE_EDGE, height: IMAGE_EDGE, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer()));
    }, { background: true });
  } catch { return []; }
}

/** 记一次模型调用的结果（一次调用一行：每小时上限、自动尝试次数都按行数算）。 */
function recordInsight(itemId: string, hash: string, content: StoredInsight | null, error: string | null): void {
  // 生成期间题目可能被删（外键写不进去）：后台任务吞掉，不能拖垮 worker。
  try {
    getDb().prepare('INSERT INTO item_insight (id, item_id, basis_hash, content_json, error, created_at) VALUES (?,?,?,?,?,?)')
      .run(newId('ins'), itemId, hash, content ? JSON.stringify(content) : null, error, now());
    if (content) {
      // 墓碑行（学段变更丢弃的成功，hash 以 ':stage' 结尾）未服务，不进 ready 遥测（#330 审查 round 4）；正常行不变。
      if (!hash.endsWith(':stage')) audit('item_insight_ready', 'item', itemId);
    } else {
      audit('item_insight_failed', 'item', itemId);
    }
  } catch { /* 题目已不在 */ }
}

/** 读题目学段（#330）；题目已删除返回 null，走删除路径：不记失败、不耗尝试。 */
function readStage(itemId: string): Stage | null {
  try { return stageForItem(itemId); } catch (error) {
    if (error instanceof Error && error.message === '题目不存在') return null;
    throw error;
  }
}

/** manual：学生点了重试；名额被前台抢走时原样排回去，不把学生的重试降成自动的。 */
async function runInsight(itemId: string, basis: Basis, explainer: InsightProvider, manual = false): Promise<void> {
  running.set(itemId, basis.hash);
  try {
    await runWithTrace({ kind: 'insight', entityType: 'item', entityId: itemId }, async () => {
      // 学段（#330）：题目分类 grade 优先，落库时已从学生档案 grade 取值；解法须落在该学段工具范围内。
      const stage = readStage(itemId);
      if (stage === null) { skipCurrentTrace(); return; } // 题目已删除：不记失败
      let content: StoredInsight | null = null;
      let error: string | null = null;
      try {
        const images = await questionImages(itemId);
        const request = { context: basis.context, images, providedAnswers: basis.providedAnswers, background: true, stage };
        let value = (await explainer.explainItem(request)).value;
        // 答案栏和解题过程的结论对不上（#232）：这次记成失败（inconsistent），带上哪里不一致立即重解一次；
        // 还对不上也记失败，不给学生看、也不拿去做讲解视频。两次调用各记一行，自动尝试就此用完，不会再从头重来。
        let check = checkAnswerConsistency(value.answer, value.solution);
        if (!check.ok) {
          recordInsight(itemId, basis.hash, null, 'inconsistent');
          value = (await explainer.explainItem({ ...request, fixErrors: [check.message] })).value;
          check = checkAnswerConsistency(value.answer, value.solution);
        }
        if (check.ok) {
          content = { ...value, images: images.length };
          setTraceOutcome({ outcome: 'succeeded' });
        } else {
          error = 'inconsistent';
          setTraceOutcome({
            outcome: 'rule_failed',
            errorCode: 'inconsistent',
            ruleCode: 'insight.answer_inconsistent',
            ruleDetail: check.message,
          });
        }
      } catch (caught) {
        // 名额让给了前台请求：不算失败，排回最前，等下次空闲再做。
        if (caught instanceof PreemptedError) {
          skipCurrentTrace();
          priority.unshift({ itemId, manual });
          return;
        }
        error = caught instanceof AiError ? caught.kind : 'internal';
        const isRule = caught instanceof AiError && caught.kind === 'invalid_json';
        setTraceErrorOutcome(caught, {
          outcome: isRule ? 'rule_failed' : 'model_failed',
          errorCode: error,
          ruleCode: isRule ? 'explain.invalid_output' : null,
          ruleDetail: caught instanceof Error ? caught.message : undefined,
        });
      }
      // 生成期间学生改了分类学段（#330 审查）：只拦「成功结果的持久化」，排回去按新学段重生成；
      // 本次已失败（model_failed/rule_failed）则保留原失败 trace 与失败行会计，不覆盖成 blocked。#232 重解与重试路径不受影响。
      const stageNow = readStage(itemId);
      if (stageNow === null) { skipCurrentTrace(); return; } // 题目已删除：不记失败
      if (stageNow !== stage && content) {
        setTraceOutcome({ outcome: 'blocked', ruleCode: 'insight.stage_changed', ruleDetail: `${stage} → ${stageNow}` });
        // 丢弃的成功调用也进 6/小时账本（#330 审查 round 3）：以墓碑 hash 持久化——created_at 计数，
        // 但永不匹配当前 hash、不会 served；失败路径保持原样（失败行按本次 basis hash 记账）。
        recordInsight(itemId, `${basis.hash}:stage`, content, null);
        prioritizeInsight(itemId);
        return;
      }
      recordInsight(itemId, basis.hash, content, error);
    });
  } finally { running.delete(itemId); }
}

async function runAnswerPhoto(photoId: string, itemId: string, reader: InsightProvider): Promise<void> {
  const db = getDb();
  const row = db.prepare("SELECT image, attempts FROM item_answer_photo WHERE id = ? AND item_id = ? AND status = 'reading'").get(photoId, itemId) as { image: Uint8Array; attempts: number } | undefined;
  if (!row) return;
  await runWithTrace({ kind: 'answer_read', entityType: 'item', entityId: itemId, jobId: photoId }, async () => {
    let status: AnswerPhotoStatus; let text: string | null = null; let error: string | null = null;
    try {
      const context = getLearningContext(itemId)?.context;
      if (!context?.questionText.trim()) throw new AiError('unsupported', '题目文字还不完整');
      const reading = (await reader.readAnswerPhoto({ context, photo: Buffer.from(row.image), background: true })).value;
      status = reading.found ? 'done' : 'not_found';
      text = reading.text;
      if (!reading.found) setTraceOutcome({ outcome: 'degraded', ruleCode: 'answer_read.not_found' });
    } catch (caught) {
      // 名额让给了前台请求：照片还在「转写中」，不计次数，下次空闲再做。
      if (caught instanceof PreemptedError) { skipCurrentTrace(); return; }
      error = caught instanceof AiError ? caught.kind : 'internal';
      status = row.attempts + 1 >= ANSWER_READ_ATTEMPTS ? 'failed' : 'reading';
      setTraceErrorOutcome(caught, {
        outcome: caught instanceof AiError && caught.kind === 'invalid_json' ? 'rule_failed' : 'model_failed',
        errorCode: error,
        ruleDetail: caught instanceof Error ? caught.message : undefined,
      });
    }
    try {
      // 学生在转写期间自己改了文字（status 已不是 reading）就不覆盖。
      const changed = db.prepare("UPDATE item_answer_photo SET status = ?, text = ?, attempts = attempts + 1, error = ?, updated_at = ? WHERE id = ? AND status = 'reading'")
        .run(status, text, error, now(), photoId).changes;
      if (changed && status !== 'reading') audit(`item_answer_photo_${status}`, 'item', itemId);
    } catch { /* 题目已不在 */ }
    if (status === 'done') prioritizeInsight(itemId);
  });
}

function eligibleItems(options: InsightQueueOptions, onlyWithoutInsight: boolean): string[] {
  const days = options.backfillDays ?? 30;
  if (days <= 0) return [];
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  // 墓碑行（basis_hash 以 ':stage' 结尾，学段变更失效）不算「已有解答」：快速补生成仍要按新学段重做（#330 审查 round 2）。
  return (getDb().prepare(`SELECT id FROM error_item WHERE student_id = ? AND created_at >= ?
    AND NOT (status = 'archived_not_worth_review' AND archived_reason = 'not_a_mistake')
    ${onlyWithoutInsight ? "AND NOT EXISTS (SELECT 1 FROM item_insight s WHERE s.item_id = error_item.id AND s.basis_hash NOT LIKE '%:stage')" : ''}
    ORDER BY created_at DESC, id`).all(ensureStudentProfile().id, since) as Array<{ id: string }>).map(row => row.id);
}

/** 自动处理的题：在错题本里、文字够、要做。题干还没识别完整的过半小时再看。 */
function autoCandidate(itemId: string): Basis | null {
  if ((unavailableUntil.get(itemId) ?? 0) > Date.now() || !getLearningSource(itemId) || !learningIncluded(itemId)) return null;
  const basis = basisOf(itemId);
  if (!basis) { unavailableUntil.set(itemId, Date.now() + UNAVAILABLE_RECHECK_MS); return null; }
  return wantsWork(itemId, basis, false) ? basis : null;
}

/** 找下一件事：先转写拍的答案（讲解要用），再做学生打开过的题，再做新收的题，最后慢慢扫一遍内容改过的题。 */
function nextJob(options: InsightQueueOptions): { label: string; run: (provider: InsightProvider) => Promise<void> } | null {
  const photo = getDb().prepare("SELECT p.id, p.item_id FROM item_answer_photo p JOIN error_item i ON i.id = p.item_id WHERE p.status = 'reading' AND i.student_id = ? ORDER BY p.created_at LIMIT 1")
    .get(ensureStudentProfile().id) as { id: string; item_id: string } | undefined;
  if (photo) return { label: `answer:${photo.item_id}`, run: provider => runAnswerPhoto(photo.id, photo.item_id, provider) };
  while (priority.length) {
    const entry = priority.shift()!;
    const basis = getLearningSource(entry.itemId) ? basisOf(entry.itemId) : null;
    if (basis && wantsWork(entry.itemId, basis, entry.manual)) return { label: `insight:${entry.itemId}`, run: provider => runInsight(entry.itemId, basis, provider, entry.manual) };
  }
  // 学生要过的题：失败后的自动再试不受录入时间范围限制；解出来、自动次数用完或题目没了就不再留着。
  for (const itemId of [...requested]) {
    const basis = getLearningSource(itemId) ? basisOf(itemId) : null;
    const record = basis && recordFor(itemId, basis.hash);
    if (!basis || !record || record.content || record.failures >= AUTO_ATTEMPTS) { requested.delete(itemId); continue; }
    if (wantsWork(itemId, basis, false)) return { label: `insight:${itemId}`, run: provider => runInsight(itemId, basis, provider) };
  }
  if (options.deferBackfill?.()) return null;
  for (const itemId of eligibleItems(options, true)) {
    const basis = autoCandidate(itemId);
    if (basis) return { label: `insight:${itemId}`, run: provider => runInsight(itemId, basis, provider) };
  }
  if (Date.now() < scanPausedUntil) return null;
  const all = eligibleItems(options, false);
  for (const itemId of all.slice(scanCursor, scanCursor + SCAN_BATCH)) {
    scanCursor += 1;
    const basis = autoCandidate(itemId);
    if (basis) return { label: `insight:${itemId}`, run: provider => runInsight(itemId, basis, provider) };
  }
  if (scanCursor >= all.length) { scanCursor = 0; scanPausedUntil = Date.now() + SCAN_PAUSE_MS; }
  return null;
}

/** 有事就一件一件做，直到没事或者忙起来。同一时间只有一个在跑。 */
export function drainInsightQueue(): Promise<void> {
  if (draining) return draining;
  if (!queue) return Promise.resolve();
  const options = queue.options;
  draining = (async () => {
    while (queue && !options.busy()) {
      const job = nextJob(options);
      if (!job) break;
      busyWith = job.label;
      try { await job.run(options.provider ?? getInsightProvider()); } finally { busyWith = null; }
    }
  })().catch(() => undefined).finally(() => { draining = null; });
  return draining;
}

/** 启动后台队列（每个学生进程一个）；返回停止函数。再次调用只更新参数。 */
export function startInsightQueue(options: InsightQueueOptions): () => void {
  if (queue?.timer) clearInterval(queue.timer);
  const intervalMs = options.intervalMs ?? 15_000;
  const timer = intervalMs > 0 ? setInterval(() => { void drainInsightQueue(); }, intervalMs) : null;
  timer?.unref();
  queue = { options, timer };
  if (timer) setImmediate(() => { void drainInsightQueue(); });
  return () => { if (queue?.timer === timer) { if (timer) clearInterval(timer); queue = null; } };
}

/** 把这道题排到最前（打开详情页、修改识别结果、录入答案之后）；manual：学生点了重试。 */
export function prioritizeInsight(itemId: string, manual = false): void {
  const index = priority.findIndex(entry => entry.itemId === itemId);
  const entry = { itemId, manual: manual || (index >= 0 && priority[index]!.manual) };
  if (index >= 0) priority.splice(index, 1);
  priority.unshift(entry);
  requested.add(itemId);
  unavailableUntil.delete(itemId);
  if (queue?.timer) setImmediate(() => { void drainInsightQueue(); });
}

/** 当前内容的解答状态；不调用模型。 */
export function insightState(itemId: string): InsightState {
  const basis = basisOf(itemId);
  return basis ? stateFor(itemId, basis) : { state: 'unavailable' };
}

/** 打开详情页：还没有就排到最前（不马上调用模型）；retry：失败后学生点了重试。 */
export function requestInsight(itemId: string, options: { retry?: boolean } = {}): InsightState {
  const basis = basisOf(itemId);
  if (!basis) return { state: 'unavailable' };
  const current = stateFor(itemId, basis);
  if (current.state === 'ready' || current.state === 'generating') return current;
  // 排着（含失败后等自动再试）：记下来，录入再早的题也会再试（进程重启后靠这次打开补回来）。
  if (current.state === 'queued') { requested.add(itemId); return current; }
  if (current.state === 'failed' && (!options.retry || current.rateLimited)) {
    if (options.retry && current.rateLimited) {
      const status = rateLimitStatus(itemId);
      recordAiTrace({
        startedAt: new Date().toISOString(),
        durationMs: 0,
        kind: 'insight',
        outcome: 'blocked',
        entityType: 'item',
        entityId: itemId,
        ruleCode: 'insight.hourly_rate_limited',
        ruleDetail: `${status.count}/${INSIGHT_RATE_LIMIT} in 60m`,
        errorCode: 'rate_limited',
      });
    }
    return current;
  }
  const status = rateLimitStatus(itemId);
  if (status.limited) {
    recordAiTrace({
      startedAt: new Date().toISOString(),
      durationMs: 0,
      kind: 'insight',
      outcome: 'blocked',
      entityType: 'item',
      entityId: itemId,
      ruleCode: 'insight.hourly_rate_limited',
      ruleDetail: `${status.count}/${INSIGHT_RATE_LIMIT} in 60m`,
      errorCode: 'rate_limited',
    });
    return { state: 'failed', rateLimited: true };
  }
  prioritizeInsight(itemId, options.retry === true);
  return { state: 'queued' };
}

/** 测试用：清掉进程内的排队状态（同一测试文件里的用例共用这个模块）。 */
export function resetInsightQueueForTest(): void {
  priority.length = 0;
  requested.clear();
  unavailableUntil.clear();
  scanCursor = 0;
  scanPausedUntil = 0;
}

/** 正在跑一件后台任务：worker 不因空闲退出。 */
export function insightWorkPending(): boolean {
  return busyWith !== null;
}

export function getItemNote(itemId: string): ItemNoteRecord {
  const row = getDb().prepare('SELECT text, updated_at FROM item_note WHERE item_id = ?').get(itemId) as { text: string; updated_at: string } | undefined;
  return row ? { text: row.text, updatedAt: row.updated_at } : { text: '', updatedAt: null };
}

interface NoteOrigin { entity_type: string; entity_id: string }

const noteOriginId = (itemId: string): string => `item-note-personal:${itemId}`;
function noteOrigin(itemId: string): NoteOrigin | undefined {
  return getDb().prepare('SELECT entity_type, entity_id FROM audit_event WHERE id=?').get(noteOriginId(itemId)) as NoteOrigin | undefined;
}

function readItemNotes(itemId: string, raw: ItemNoteRecord, origin: NoteOrigin | undefined, source: ReturnType<typeof getLearningSource>) {
  const empty = { remark: raw, intakeJudgment: null, intakeJudgmentHistory: [], matchedGrade: null };
  if (source?.kind !== 'material') return empty;
  const store = materialStoreForItem(itemId);
  if (!store) return empty;

  let oldNote;
  if (!origin && raw.text.startsWith(INTAKE_NOTE_PREFIX)) {
    // Old student saves were audited immediately after the row was written. Intake could later replace the same row.
    const studentSaved = !!getDb().prepare(`SELECT 1 FROM audit_event WHERE name='item_note_saved'
      AND entity_type='item' AND entity_id=? AND created_at>=? LIMIT 1`).get(itemId, raw.updatedAt);
    oldNote = { ...raw, studentSaved };
  }
  const remembered = origin?.entity_type === 'material_grade' ? origin.entity_id : null;
  const { current, history, matched } = intakeJudgmentView(store, source.questionId, oldNote, remembered);
  // Consume just the one line separator. Additional spaces and line breaks belong to the student's text.
  const suffix = matched ? raw.text.slice(matched.block.length + 1) : raw.text;
  const remark = matched ? { text: suffix, updatedAt: suffix ? raw.updatedAt : null } : raw;
  return { remark, intakeJudgment: current, intakeJudgmentHistory: history, matchedGrade: matched?.key ?? null };
}

export function getItemRemarkView(itemId: string, source: ReturnType<typeof getLearningSource>) {
  return readItemNotes(itemId, getItemNote(itemId), noteOrigin(itemId), source);
}

/** #346 错题本搜索用的笔记文本：一次索引查询。只有旧「AI 判断：」开头的行可能藏机器判断，
 * 才走 readItemNotes 拆分；结果与 getItemRemarkView(...).remark.text 完全一致，不加载判断历史给调用方。 */
export function getItemNoteSearchText(itemId: string, source: ReturnType<typeof getLearningSource>): string {
  const raw = getItemNote(itemId);
  if (!raw.text.startsWith(INTAKE_NOTE_PREFIX)) return raw.text;
  return readItemNotes(itemId, raw, noteOrigin(itemId), source).remark.text;
}

/** Explicit saves keep all student text verbatim. Persist only an entity ID when an old machine block was confirmed. */
export function saveItemNote(itemId: string, text: unknown): ItemNoteRecord | null {
  if (typeof text !== 'string' || text.length > NOTE_MAX_CHARS) return null;
  const db = getDb();
  const clear = !text.trim();
  const updatedAt = clear ? null : now();
  const savepoint = newId('note_tx');
  db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const raw = getItemNote(itemId);
    if ((raw.text.startsWith(INTAKE_NOTE_PREFIX) || text.startsWith(INTAKE_NOTE_PREFIX)) && !noteOrigin(itemId)) {
      const matched = raw.text.startsWith(INTAKE_NOTE_PREFIX)
        ? readItemNotes(itemId, raw, undefined, getLearningSource(itemId)).matchedGrade : null;
      // A stable primary key records the first explicit save of a note resembling the old format.
      // If it replaces a confirmed old judgment, retain the reference to that exact grade revision.
      db.prepare('INSERT INTO audit_event(id,name,entity_type,entity_id,created_at) VALUES(?,?,?,?,?)')
        .run(noteOriginId(itemId), 'item_note_personal_saved', matched ? 'material_grade' : 'item', matched ?? itemId, now());
    }
    if (clear) {
      db.prepare('DELETE FROM item_note WHERE item_id=?').run(itemId);
    } else {
      db.prepare('INSERT INTO item_note(item_id,text,updated_at) VALUES(?,?,?) ON CONFLICT(item_id) DO UPDATE SET text=excluded.text, updated_at=excluded.updated_at')
        .run(itemId, text, updatedAt);
    }
    audit(clear ? 'item_note_cleared' : 'item_note_saved', 'item', itemId);
    db.exec(`RELEASE ${savepoint}`);
  } catch (error) {
    db.exec(`ROLLBACK TO ${savepoint}`);
    db.exec(`RELEASE ${savepoint}`);
    throw error;
  }
  return clear ? { text: '', updatedAt: null } : { text, updatedAt };
}

// ---------- 拍照录入答案 ----------

export function listAnswerPhotos(itemId: string): AnswerPhotoRecord[] {
  return (getDb().prepare('SELECT id, status, text, created_at FROM item_answer_photo WHERE item_id = ? ORDER BY created_at').all(itemId) as Array<{ id: string; status: AnswerPhotoStatus; text: string | null; created_at: string }>)
    .map(row => ({ id: row.id, status: row.status, text: row.text, createdAt: row.created_at }));
}

/** 存一张答案照片（缩到长边 2048 的 JPEG），排队转写。超过每题上限或读不出图返回错误文字。 */
export async function addAnswerPhoto(itemId: string, bytes: Buffer): Promise<AnswerPhotoRecord | string> {
  if ((getDb().prepare('SELECT COUNT(*) AS n FROM item_answer_photo WHERE item_id = ?').get(itemId) as { n: number }).n >= ANSWER_PHOTO_LIMIT) return `每道题最多录 ${ANSWER_PHOTO_LIMIT} 张答案照片，先删掉一张。`;
  let image: Buffer;
  try {
    image = await withProcessImage(() => sharp(bytes, { limitInputPixels: 40_000_000 }).rotate().resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer());
  } catch { return '这张照片读不出来，换一张试试。'; }
  const id = newId('ans'), at = now();
  getDb().prepare("INSERT INTO item_answer_photo (id, item_id, image, status, created_at, updated_at) VALUES (?,?,?,'reading',?,?)").run(id, itemId, image, at, at);
  audit('item_answer_photo_added', 'item', itemId);
  if (queue?.timer) setImmediate(() => { void drainInsightQueue(); });
  return { id, status: 'reading', text: null, createdAt: at };
}

export function answerPhotoImage(itemId: string, photoId: string): Buffer | null {
  const row = getDb().prepare('SELECT image FROM item_answer_photo WHERE id = ? AND item_id = ?').get(photoId, itemId) as { image: Uint8Array } | undefined;
  return row ? Buffer.from(row.image) : null;
}

/** 学生改转写文字（没找到 / 转写失败时也可以自己填）。返回 null 表示没有这张照片或文字不合法。 */
export function editAnswerPhoto(itemId: string, photoId: string, text: unknown): AnswerPhotoRecord | null {
  if (typeof text !== 'string' || !text.trim() || text.length > ANSWER_TEXT_MAX_CHARS) return null;
  const db = getDb();
  if (!db.prepare("UPDATE item_answer_photo SET status = 'done', text = ?, error = NULL, updated_at = ? WHERE id = ? AND item_id = ?").run(text.trim(), now(), photoId, itemId).changes) return null;
  audit('item_answer_photo_edited', 'item', itemId);
  prioritizeInsight(itemId);
  return listAnswerPhotos(itemId).find(photo => photo.id === photoId) ?? null;
}

/** 转写失败或没找到时重新转写一次。 */
export function retryAnswerPhoto(itemId: string, photoId: string): boolean {
  const changed = getDb().prepare("UPDATE item_answer_photo SET status = 'reading', attempts = 0, error = NULL, updated_at = ? WHERE id = ? AND item_id = ? AND status IN ('failed','not_found')").run(now(), photoId, itemId).changes;
  if (changed && queue?.timer) setImmediate(() => { void drainInsightQueue(); });
  return changed > 0;
}

export function deleteAnswerPhoto(itemId: string, photoId: string): boolean {
  const removed = getDb().prepare('DELETE FROM item_answer_photo WHERE id = ? AND item_id = ?').run(photoId, itemId).changes > 0;
  if (removed) { audit('item_answer_photo_deleted', 'item', itemId); prioritizeInsight(itemId); }
  return removed;
}
