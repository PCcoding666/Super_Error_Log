/**
 * 学生端详情页：讲解短视频（浏览器里播放）。服务器只产「脚本 JSON + 每句一条配音」，不产视频文件、不跑 ffmpeg/无头浏览器。
 * 连续讲解与交互模式共用同一份脚本和配音。是否在提问后等待，由学生端决定。
 * 全部在后台排队做，一次一条；只在 AI 解答（item_insight）就绪后生成，脚本答案必须和解答一致。
 * 按「解答答案/过程 + 题干 + 逐问引导」指纹缓存。每个学生每个北京自然日最多 5 条（失败不计）。
 * 失败自动再试一次（共 2 次），还不行等学生点重试。脚本、音频只给学生本人看：audit 只记 ID。
 */
import { createHash } from 'node:crypto';
import { config } from '../config.js';
import { getExplainerProvider } from '../ai/index.js';
import { AiError } from '../ai/errors.js';
import type { ExplainerProvider } from '../ai/provider.js';
import type { NextStep } from '../ai/evidence.js';
import { originalWork } from '../ai/teaching.js';
import { synthesizeLine, type SynthesizedAudio } from '../ai/tts.js';
import { getDb, newId, now } from '../db/connection.js';
import { categoryForItem, stageForItem, type Stage } from '../classification/itemCategories.js';
import type { LearningContext } from '../learning/contracts.js';
import { getLearningContext, learningCard } from '../learning/sources.js';
import { PreemptedError } from '../studentHost/parentPermit.js';
import { audit } from '../services/eventLog.js';
import { ensureStudentProfile } from '../services/studentService.js';
import { insightState } from './insightService.js';
import { checkAnswerConsistency } from '../ai/answerConsistency.js';
import { answersMatch, estimateSeconds, normalizeExplainerScript, optionLetters, validateExplainerScript, type ExplainerLine, type ExplainerScript } from '../explainer/script.js';
import type { ItemExplainer } from '../web/apiTypes.js';
import { readRateLimitReset, recordAiTrace, runWithTrace, setTraceErrorOutcome, setTraceOutcome, skipCurrentTrace } from '../observability/aiTrace.js';
import { isDebugStudent } from '../observability/debugMode.js';

const BASIS_VERSION = 'explainer-v3';
/** 后台自动尝试次数（每个内容版本）；用完了等学生点重试。 */
const AUTO_ATTEMPTS = 2;
const TTS_RETRIES = 2;
/** 配音重试前等一会儿（限流时立刻重试只会再被拒）；测试里设成 0。 */
let ttsRetryDelayMs = 1000;
export function setTtsRetryDelayForTest(ms: number): void { ttsRetryDelayMs = ms; }
/** 实测（2026-12-02，新西兰到北京）：每句合成约 4 秒、下载 1.5–5 秒；生产机在国内，下载会快得多。 */
const TTS_CONCURRENCY = 6;
/** 讲得详细会比原来长：估算超过 3 分钟才算太长。 */
const MAX_SECONDS = 180;
const UNSUPPORTED_MODE_MESSAGE = '当前 AI 模式不支持讲解视频。';
const NEED_INSIGHT_MESSAGE = 'AI 解答好了才能生成讲解视频。';
/** 尝试次数上限由配置控制（0 = 不限制，测试阶段默认关闭）；开启时自动重试同样受限。 */
const ITEM_HOURLY_MESSAGE = '这道题这一小时试得太多了，过一会儿再试。';
const STUDENT_DAILY_MESSAGE = '今天生成得太多了，明天再来。';
const LOW_BADGE_WARNING = '识别出的题目文字可能有错，讲解以照片为准。';
/** 尝试次数被限的错误码：失败且不让学生点重试（等窗口过去）。 */
const CAP_ERRORS = new Set(['item_rate_limited', 'day_rate_limited']);

export interface ExplainerQueueOptions {
  /** 这个学生正忙（上传、识别、整理材料、准备打印）：先不做。 */
  busy: () => boolean;
  /** 定时检查间隔；0 表示不开定时器（测试里手动 drainExplainerQueue）。 */
  intervalMs?: number;
  provider?: ExplainerProvider;
  tts?: (text: string) => Promise<SynthesizedAudio>;
}

interface Row { id: string; item_id: string; basis_hash: string; status: 'queued' | 'generating' | 'ready' | 'failed' | 'superseded'; stage: string | null; script_json: string | null; error: string | null; attempts: number; ready_day: string | null; created_at: string; updated_at: string }
interface Basis { hash: string; answer: string; solution: string; nextSteps?: NextStep[]; context: LearningContext }

let queue: { options: ExplainerQueueOptions; timer: NodeJS.Timeout | null } | null = null;
let draining: Promise<void> | null = null;
let busyWith: string | null = null;

/** 北京自然日 YYYY-MM-DD：固定 +08:00 偏移（无夏令时），不用 UTC 日期。 */
function beijingDay(at: number = Date.now()): string {
  return new Date(at + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 读题目学段（#330）；题目已删除返回 null，走删除路径：不记失败、不耗尝试。 */
function readStage(itemId: string): Stage | null {
  try { return stageForItem(itemId); } catch (error) {
    if (error instanceof Error && error.message === '题目不存在') return null;
    throw error;
  }
}

/** 分类行的 updated_at（毫秒 ISO，editItemCategory 写入）：识别生成期间「改走又改回」——学段回到原值但分类被动过。 */
function categoryUpdatedAt(itemId: string): string | null {
  const row = getDb().prepare('SELECT updated_at FROM item_category WHERE item_id=?').get(itemId) as { updated_at: string } | undefined;
  return row?.updated_at ?? null;
}

/** 现在还能不能开始一次尝试：配置 > 0 时，每题最近一小时或本学生今天（北京日）达到上限即拒绝；配置为 0 则不限制。 */
function attemptCap(itemId: string): 'item_rate_limited' | 'day_rate_limited' | null {
  if (isDebugStudent()) return null;
  const hourlyLimit = config.explainerItemHourlyLimit;
  const dailyLimit = config.explainerStudentDailyAttemptLimit;
  if (hourlyLimit <= 0 && dailyLimit <= 0) return null;
  const db = getDb();
  if (hourlyLimit > 0) {
    let cutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const resetAt = readRateLimitReset('explainer', itemId);
    if (resetAt && resetAt > cutoff) cutoff = resetAt;
    const hourly = (db.prepare('SELECT COUNT(*) AS n FROM item_explainer_attempt WHERE item_id = ? AND created_at > ?').get(itemId, cutoff) as { n: number }).n;
    if (hourly >= hourlyLimit) return 'item_rate_limited';
  }
  if (dailyLimit > 0) {
    const daily = (db.prepare('SELECT COUNT(*) AS n FROM item_explainer_attempt a JOIN error_item i ON i.id = a.item_id WHERE i.student_id = ? AND a.day = ?')
      .get(ensureStudentProfile().id, beijingDay()) as { n: number }).n;
    if (daily >= dailyLimit) return 'day_rate_limited';
  }
  return null;
}

/** 一次后台任务开始调用模型：记一行尝试（失败也计，防反复重试刷模型）。返回这行的 id。 */
function recordAttempt(itemId: string): string {
  const id = newId('exa');
  getDb().prepare('INSERT INTO item_explainer_attempt (id, item_id, day, created_at) VALUES (?,?,?,?)').run(id, itemId, beijingDay(), now());
  return id;
}

/** 纯单数值（不含单位、多小问、复杂表达式）：只在两边都是纯数值且不相等时判为明确冲突。 */
function plainNumber(raw: string): number | null {
  const t = raw.replace(/\$/g, '').replace(/[−–—]/g, '-').trim().replace(/[。.]+$/, '').trim();
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/**
 * 讲解稿与 AI 解答的答案一致性门禁（#240）：只拦明确矛盾，不拦格式差异；无法精确解析格式时默认放行。
 * - 选择题：解答可明确识别出选项字母时，若脚本答案的选项字母不同（如 A vs B）或口播最终结论的选项字母不同，拦截；
 *   格式差异（括号补充值、单位写法、只写数值等）不拦截。
 * - 非选择题：answersMatch 通过则放行；若两边都是纯单数值且数值不同（如 13 vs 1），拦截；其余复杂写法默认放行。
 * 最终画面答案条由程序直接透传 basis.answer，不依赖第二个模型重抄格式。
 */
function answerAgrees(script: ExplainerScript, basis: Basis): boolean {
  const basisChoice = optionLetters(basis.answer);
  if (basisChoice) {
    const scriptChoice = optionLetters(script.answer);
    if (scriptChoice) {
      const sa = new Set([...scriptChoice]), sb = new Set([...basisChoice]);
      if (sa.size !== sb.size || ![...sa].every(ch => sb.has(ch))) return false;
    }
    return checkAnswerConsistency(basisChoice.toUpperCase(), script.lines.map(line => line.say).join('\n')).ok;
  }
  if (answersMatch(script.answer, basis.answer)) return true;
  const aNum = plainNumber(script.answer);
  const bNum = plainNumber(basis.answer);
  if (aNum !== null && bNum !== null) return aNum === bNum;
  return true;
}

function basisOf(itemId: string): Basis | null {
  const insight = insightState(itemId);
  if (insight.state !== 'ready') return null;
  const current = getLearningContext(itemId);
  if (!current?.context.questionText.trim()) return null;
  const { answer, solution, nextSteps } = insight.insight;
  const content = [answer, solution, current.context.questionText];
  const digest = (inputs: unknown[]) => createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
  let hash = digest([BASIS_VERSION, ...content, nextSteps ?? originalWork(current.context)]);
  // 旧版视频从未引用原作。题干和解答未改时继续播放已付费成片，不触发重新生成。
  if (nextSteps === undefined) {
    const legacy = digest(['explainer-v2', ...content]);
    if (latestRow(itemId, legacy)?.status === 'ready') hash = legacy;
  }
  return { hash, answer, solution, nextSteps, context: current.context };
}

function latestRow(itemId: string, hash: string): Row | null {
  return (getDb().prepare('SELECT * FROM item_explainer WHERE item_id = ? AND basis_hash = ? ORDER BY rowid DESC LIMIT 1').get(itemId, hash) as Row | undefined) ?? null;
}

/** 今天还能生成几条：上限 − 今天就绪的 − 正在排队/生成的（都按本学生计），失败不计，最小 0。 */
function remainingToday(): number {
  const studentId = ensureStudentProfile().id;
  const db = getDb();
  // 今天生成好的（后来被新版本替换掉的也算，花费已经发生）。
  const ready = (db.prepare("SELECT COUNT(*) AS n FROM item_explainer e JOIN error_item i ON i.id = e.item_id WHERE i.student_id = ? AND e.status IN ('ready','superseded') AND e.ready_day = ?").get(studentId, beijingDay()) as { n: number }).n;
  // 还在路上的（见 liveActiveRows）。漏算等自动再试的会让当天超过上限；多算过期的会永久占一个名额（两次独立审查发现）。
  const active = liveActiveRows().length;
  return Math.max(0, config.explainerDailyLimit - ready - active);
}

/**
 * 还在路上的讲解：排队、生成中，以及失败后等自动再试的（学生端显示成「排着」），并且是当前内容版本的最新一条、解答还是这个版本。
 * 改题后解答重新生成又失败了的那条不算（Qoder 独立审查发现：它会一直排着，每天永久占掉一个名额，学生又看不到）。
 */
function liveActiveRows(): Row[] {
  const studentId = ensureStudentProfile().id;
  const rows = getDb().prepare("SELECT e.* FROM item_explainer e JOIN error_item i ON i.id = e.item_id WHERE i.student_id = ? AND (e.status IN ('queued','generating') OR (e.status = 'failed' AND e.attempts < ?))")
    .all(studentId, AUTO_ATTEMPTS) as unknown as Row[];
  return rows.filter(row => {
    const latest = latestRow(row.item_id, row.basis_hash);
    if (!latest || latest.id !== row.id) return false;
    const basis = basisOf(row.item_id);
    return !!basis && basis.hash === row.basis_hash;
  });
}

function failureMessage(error: string | null): string {
  switch (error) {
    case 'answer_mismatch': return '讲解的答案和 AI 解答对不上，没有生成。';
    case 'invalid_script': return 'AI 写的脚本没通过校验，没有生成。';
    case 'too_long': return '脚本太长了，没有生成。';
    case 'rate_limited': return '生成讲解视频太频繁了，过一会儿再试。';
    case 'item_rate_limited': return ITEM_HOURLY_MESSAGE;
    case 'day_rate_limited': return STUDENT_DAILY_MESSAGE;
    default: return '生成讲解视频时出错了，稍后再试。';
  }
}

/** 当前讲解状态；不调用模型、不写库。 */
export function explainerState(itemId: string): ItemExplainer {
  if (config.aiMode === 'openai') return { state: 'unavailable', message: UNSUPPORTED_MODE_MESSAGE };
  const basis = basisOf(itemId);
  if (!basis) return { state: 'unavailable', message: NEED_INSIGHT_MESSAGE };
  const row = latestRow(itemId, basis.hash);
  const remaining = remainingToday();
  if (row?.status === 'ready' && row.script_json) {
    const script = JSON.parse(row.script_json) as ExplainerScript;
    const warnings = learningCard(itemId)?.badge === 'low' ? [LOW_BADGE_WARNING] : [];
    return { state: 'ready', script, audio: script.lines.map(line => ({ lineId: line.id, url: `/s/api/items/${itemId}/explainer/audio/${line.id}?v=${row.id}` })), remainingToday: remaining, warnings };
  }
  if (row?.status === 'queued' || row?.status === 'generating') return { state: row.status, stage: (row.stage as 'script' | 'voice' | null) ?? null, remainingToday: remaining };
  // 失败但自动次数没用完：还在后台自动再试，按「排着」显示。
  if (row?.status === 'failed' && row.attempts < AUTO_ATTEMPTS) return { state: 'queued', stage: null, remainingToday: remaining };
  if (remaining === 0) return { state: 'limit', remainingToday: 0, message: `今天的 ${config.explainerDailyLimit} 条讲解视频用完了，明天再来。` };
  if (row?.status === 'failed') {
    // 因为「试得太多」失败的：等待时间过了就恢复成可以生成（Codex 审查发现原先永远不能重试）。
    if (CAP_ERRORS.has(row.error ?? '')) {
      if (!attemptCap(itemId)) return { state: 'none', remainingToday: remaining };
      return { state: 'failed', message: failureMessage(row.error), retryable: false, remainingToday: remaining };
    }
    return { state: 'failed', message: failureMessage(row.error), retryable: true, remainingToday: remaining };
  }
  return { state: 'none', remainingToday: remaining };
}

/** 学生点「生成讲解视频」；retry：失败后点了重试。返回最新状态。 */
export function requestExplainer(itemId: string, options: { retry?: boolean } = {}): ItemExplainer {
  if (config.aiMode === 'openai') return { state: 'unavailable', message: UNSUPPORTED_MODE_MESSAGE };
  const basis = basisOf(itemId);
  if (!basis) return { state: 'unavailable', message: NEED_INSIGHT_MESSAGE };
  const current = explainerState(itemId);
  if (current.state === 'ready' || current.state === 'queued' || current.state === 'generating') return current;
  if (current.state === 'limit') {
    recordAiTrace({
      startedAt: new Date().toISOString(),
      durationMs: 0,
      kind: 'explainer',
      outcome: 'blocked',
      entityType: 'item',
      entityId: itemId,
      ruleCode: 'explainer.daily_ready_limit',
      ruleDetail: current.message,
      errorCode: 'rate_limited',
    });
    return current;
  }
  if (current.state === 'failed' && options.retry !== true) return current;
  // 尝试次数被限：不排队、不落行，直接告诉学生等一会儿 / 明天再来。
  const capped = attemptCap(itemId);
  if (capped) {
    recordAiTrace({
      startedAt: new Date().toISOString(),
      durationMs: 0,
      kind: 'explainer',
      outcome: 'blocked',
      entityType: 'item',
      entityId: itemId,
      ruleCode: `explainer.${capped}`,
      ruleDetail: failureMessage(capped),
      errorCode: capped,
    });
    return { state: 'failed', message: failureMessage(capped), retryable: false, remainingToday: remainingToday() };
  }
  const at = now();
  getDb().prepare("INSERT INTO item_explainer (id, item_id, basis_hash, status, attempts, created_at, updated_at) VALUES (?,?,?,'queued',0,?,?)").run(newId('exp'), itemId, basis.hash, at, at);
  if (queue?.timer) setImmediate(() => { void drainExplainerQueue(); });
  return explainerState(itemId);
}

function failRow(row: Row, error: string, exhaustAuto = false): void {
  try {
    // exhaustAuto：尝试次数被限这类失败不再自动重试（直接把自动次数用满），学生端显示 failed 且不可重试。
    const changed = getDb().prepare("UPDATE item_explainer SET status = 'failed', stage = NULL, error = ?, attempts = CASE WHEN ? THEN MAX(attempts, ?) ELSE attempts + 1 END, updated_at = ? WHERE id = ?")
      .run(error, exhaustAuto ? 1 : 0, AUTO_ATTEMPTS, now(), row.id).changes;
    if (changed) audit('item_explainer_failed', 'item', row.item_id);
  } catch { /* 题目已不在 */ }
}

/**
 * 逐句配音：最多 TTS_CONCURRENCY 句并行，每句最多再重试 2 次；按句子顺序返回。
 * 有一句重试完还失败，其他并行的不再开始新的配音请求，等手上的做完再报错（Qoder 独立审查发现：原先其余几路会把剩下的句子
 * 全配完，白花钱，还和下一条讲解的配音叠在一起超并发）。
 */
async function synthesizeAll(lines: ExplainerLine[], tts: (text: string) => Promise<SynthesizedAudio>): Promise<Array<{ lineId: string; mime: string; audio: Buffer }>> {
  const results: Array<{ lineId: string; mime: string; audio: Buffer }> = new Array(lines.length);
  const state: { next: number; failed: boolean; error: unknown } = { next: 0, failed: false, error: null };
  const worker = async (): Promise<void> => {
    while (!state.failed && state.next < lines.length) {
      const i = state.next; state.next += 1;
      const line = lines[i]!;
      let lastError: unknown = null;
      for (let attempt = 0; attempt <= TTS_RETRIES; attempt += 1) {
        if (attempt > 0) await new Promise(resolve => setTimeout(resolve, ttsRetryDelayMs * attempt));
        if (state.failed) return;
        try { const { mime, audio } = await tts(line.say); results[i] = { lineId: line.id, mime, audio }; lastError = null; break; }
        catch (error) { lastError = error; }
      }
      if (lastError !== null && !state.failed) { state.failed = true; state.error = lastError; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(TTS_CONCURRENCY, lines.length) }, () => worker()));
  if (state.failed) throw state.error;
  return results;
}

async function runExplainer(row: Row, provider: ExplainerProvider, tts: (text: string) => Promise<SynthesizedAudio>): Promise<void> {
  const itemId = row.item_id;
  const db = getDb();
  return runWithTrace({ kind: 'explainer', entityType: 'item', entityId: itemId, jobId: row.id }, async () => {
    // 自动重试和学生请求一样受尝试次数限制：被限就失败（不自动再试），不开始调用模型。
    const capped = attemptCap(itemId);
    if (capped) {
      setTraceOutcome({ outcome: 'blocked', ruleCode: `explainer.${capped}`, errorCode: capped, ruleDetail: failureMessage(capped) });
      failRow(row, capped, true);
      return;
    }
    db.prepare("UPDATE item_explainer SET status = 'generating', stage = 'script', updated_at = ? WHERE id = ?").run(now(), row.id);
    const insightInput = ({ answer, solution, nextSteps }: Basis) => ({ answer, solution, ...(nextSteps && { nextSteps }) });
    let attemptId: string | null = null;
    try {
      const basis = basisOf(itemId);
      // 生成期间解答变了 / 题目没了：这条已过期，删掉，不算失败。
      if (!basis || basis.hash !== row.basis_hash) {
        skipCurrentTrace();
        db.prepare('DELETE FROM item_explainer WHERE id = ?').run(row.id);
        return;
      }

      // 学段（#330）：与解答请求同源（题目分类 grade），讲解按 insight 的学段解法讲。
      // 在记尝试之前读：题目已删除走过期路径，不消耗尝试、不记失败。
      const stage = readStage(itemId);
      if (stage === null) {
        skipCurrentTrace();
        db.prepare('DELETE FROM item_explainer WHERE id = ?').run(row.id);
        return;
      }
      const categoryUpdatedAt0 = categoryUpdatedAt(itemId);
      const subjectStart = categoryForItem(itemId).subject;
      attemptId = recordAttempt(itemId);
      let result = await provider.writeExplainerScript({ context: basis.context, insight: insightInput(basis), background: true, stage });
      const checkScript = (raw: unknown) => validateExplainerScript(normalizeExplainerScript(raw), basis.nextSteps?.length);
      let validated = checkScript(result.value);
      if (!validated.ok) {
        result = await provider.writeExplainerScript({ context: basis.context, insight: insightInput(basis), fixErrors: validated.errors, background: true, stage });
        validated = checkScript(result.value);
        if (!validated.ok) {
          setTraceOutcome({ outcome: 'rule_failed', ruleCode: 'explainer.invalid_script', errorCode: 'invalid_script', ruleDetail: validated.errors.slice(0, 3).join('; ') });
          failRow(row, 'invalid_script');
          return;
        }
      }
      let script = validated.script;
      if (!answerAgrees(script, basis)) {
        setTraceOutcome({ outcome: 'blocked', ruleCode: 'explainer.answer_gate_rejected', errorCode: 'answer_mismatch', ruleDetail: failureMessage('answer_mismatch') });
        failRow(row, 'answer_mismatch');
        return;
      }
      if (estimateSeconds(script) > MAX_SECONDS) {
        result = await provider.writeExplainerScript({ context: basis.context, insight: insightInput(basis), fixErrors: ['脚本太长了，估算超过 180 秒。请合并重复的话，保留各问起点、关键提问、提示和选这一步的理由，精简到 180 秒以内后重新输出完整 JSON。'], background: true, stage });
        validated = checkScript(result.value);
        if (!validated.ok) {
          setTraceOutcome({ outcome: 'rule_failed', ruleCode: 'explainer.invalid_script', errorCode: 'invalid_script', ruleDetail: validated.errors.slice(0, 3).join('; ') });
          failRow(row, 'invalid_script');
          return;
        }
        script = validated.script;
        if (!answerAgrees(script, basis)) {
          setTraceOutcome({ outcome: 'blocked', ruleCode: 'explainer.answer_gate_rejected', errorCode: 'answer_mismatch', ruleDetail: failureMessage('answer_mismatch') });
          failRow(row, 'answer_mismatch');
          return;
        }
        if (estimateSeconds(script) > MAX_SECONDS) {
          setTraceOutcome({ outcome: 'rule_failed', ruleCode: 'explainer.too_long', errorCode: 'too_long', ruleDetail: failureMessage('too_long') });
          failRow(row, 'too_long');
          return;
        }
      }
      // 画面答案条直接透传权威的 AI 解答答案（#240），不依赖第二个模型重抄格式。
      script = { ...script, answer: basis.answer };
      db.prepare("UPDATE item_explainer SET stage = 'voice', updated_at = ? WHERE id = ?").run(now(), row.id);
      const audio = await synthesizeAll(script.lines, tts);
      const day = beijingDay();
      // 生成期间学生改了分类学段（#330 审查）：不持久化、不消耗这次尝试，排回去按新学段重生成。
      // 放在过期检查之前：改学段会连解答缓存一起清掉，先按学段变化处理才能退掉尝试计数。
      const stageNow = readStage(itemId);
      if (stageNow === null) {
        skipCurrentTrace(); // 题目已删除：不记失败
        try {
          if (attemptId) db.prepare('DELETE FROM item_explainer_attempt WHERE id = ?').run(attemptId);
          db.prepare('DELETE FROM item_explainer WHERE id = ?').run(row.id);
        } catch { /* 题目已不在 */ }
        return;
      }
      if (stageNow !== stage) {
        setTraceOutcome({ outcome: 'blocked', ruleCode: 'explainer.stage_changed', ruleDetail: `${stage} → ${stageNow}` });
        if (attemptId) db.prepare('DELETE FROM item_explainer_attempt WHERE id = ?').run(attemptId);
        // 这条按旧学段生成：墓碑化并转 superseded，ready_day 记今天——模型花费已发生，计入 5/天配额（round 4）；
        // 尝试仍退（attempt 与配额是两本账）。再按既有语义重新发起：insight 未就绪（缓存随学段变更一起墓碑化）时
        // requestExplainer 按既有语义返回提示，等解答按新学段重生成后再请求；insight 仍就绪时同一轮队列就会按新学段重做。
        db.prepare("UPDATE item_explainer SET basis_hash = basis_hash || ':stage', status = 'superseded', ready_day = ?, stage = NULL, updated_at = ? WHERE id = ?").run(beijingDay(), now(), row.id);
        requestExplainer(itemId);
        return;
      }
      // 生成期间学生改了题、解答变了：这条已经过期，删掉自己就走，不动同题后来排上的新请求（Codex 审查发现原先会把新请求一起删掉）。
      // 墓碑化后行还在：按库里的最新 basis_hash 比对，行被墓碑化/删除也算过期，避免把成果写进失效行。
      const current = basisOf(itemId);
      const fresh = db.prepare('SELECT basis_hash FROM item_explainer WHERE id = ?').get(row.id) as { basis_hash: string } | undefined;
      if (!current || !fresh || fresh.basis_hash !== row.basis_hash || current.hash !== fresh.basis_hash) {
        // 过期原因判定（#330 审查 round 3）：学段变化已在上面的守卫处理（退尝试+blocked）；这里学段必然没变——
        // 只改学科（updated_at 也会变）不算学段变化，保持既有 expired 语义：不退尝试、不记 stage_changed；
        // 学科没变但分类被动过 → 学段改走又改回，退尝试并记 blocked；分类完全没动（改题文字等）保持既有语义。
        // 已接受边缘（round 4，不改行为）：chapter-only 编辑与改题干并发时，updated_at 变化会被标成 stage_changed——
        // 窄并发窗口、退尝试对学生无害，语义可辩护。
        if (categoryForItem(itemId).subject !== subjectStart) {
          skipCurrentTrace();
        } else if (categoryUpdatedAt(itemId) !== categoryUpdatedAt0) {
          setTraceOutcome({ outcome: 'blocked', ruleCode: 'explainer.stage_changed', ruleDetail: '分类在生成期间被改过（学段改走又改回），basis 已失效' });
          if (attemptId) db.prepare('DELETE FROM item_explainer_attempt WHERE id = ?').run(attemptId);
        } else {
          skipCurrentTrace();
        }
        db.prepare('DELETE FROM item_explainer WHERE id = ?').run(row.id);
        return;
      }
      db.exec('BEGIN');
      try {
        const insert = db.prepare('INSERT INTO item_explainer_audio (explainer_id, line_id, mime, audio) VALUES (?,?,?,?)');
        for (const clip of audio) insert.run(row.id, clip.lineId, clip.mime, clip.audio);
        const changed = db.prepare("UPDATE item_explainer SET status = 'ready', stage = NULL, script_json = ?, error = NULL, ready_day = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(script), day, now(), row.id).changes;
        // 同一道题更早的讲解（只动比这条早建的）：配音删掉（不再有地方播放，免得库越来越大），就绪过的留脚本标成 superseded
        // 给额度计数，其余的删掉。比这条晚建的新请求一律不动。
        const older = 'SELECT id FROM item_explainer WHERE item_id = ? AND rowid < (SELECT rowid FROM item_explainer WHERE id = ?)';
        db.prepare(`DELETE FROM item_explainer_audio WHERE explainer_id IN (${older})`).run(itemId, row.id);
        db.prepare(`UPDATE item_explainer SET status = 'superseded', updated_at = ? WHERE status = 'ready' AND id IN (${older})`).run(now(), itemId, row.id);
        db.prepare(`DELETE FROM item_explainer WHERE status IN ('queued','failed') AND id IN (${older})`).run(itemId, row.id);
        db.exec('COMMIT');
        if (changed) audit('item_explainer_ready', 'item', itemId);
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    } catch (caught) {
      // 名额让给了前台请求：不算失败、不计次数（删掉这次记的尝试，Qoder 独立审查发现原先会计入每小时 3 次），排回去等下次空闲再做。
      if (caught instanceof PreemptedError) {
        skipCurrentTrace();
        try {
          if (attemptId) db.prepare('DELETE FROM item_explainer_attempt WHERE id = ?').run(attemptId);
          db.prepare("UPDATE item_explainer SET status = 'queued', stage = NULL, updated_at = ? WHERE id = ?").run(now(), row.id);
        } catch { /* 题目已不在 */ }
        return;
      }
      const code = caught instanceof AiError ? caught.kind : 'internal';
      const isRule = caught instanceof AiError && caught.kind === 'invalid_json';
      setTraceErrorOutcome(caught, {
        outcome: isRule ? 'rule_failed' : 'model_failed',
        errorCode: code,
        ruleCode: isRule ? 'explainer.invalid_json' : null,
        ruleDetail: caught instanceof Error ? caught.message : undefined,
      });
      failRow(row, code);
    }
  });
}

/** 找下一条要做的：排队中的，或失败但自动次数没用完的；只处理当前指纹的最新一条，过期的清掉。 */
function nextJob(): { label: string; run: (provider: ExplainerProvider, tts: (text: string) => Promise<SynthesizedAudio>) => Promise<void> } | null {
  const studentId = ensureStudentProfile().id;
  const db = getDb();
  const rows = db.prepare("SELECT e.* FROM item_explainer e JOIN error_item i ON i.id = e.item_id WHERE i.student_id = ? AND (e.status = 'queued' OR (e.status = 'failed' AND e.attempts < ?)) ORDER BY e.created_at, e.rowid").all(studentId, AUTO_ATTEMPTS) as unknown as Row[];
  for (const row of rows) {
    const latest = latestRow(row.item_id, row.basis_hash);
    if (!latest || latest.id !== row.id) continue;
    const basis = basisOf(row.item_id);
    if (!basis) continue; // 解答还没就绪：留着，等就绪再做。
    if (basis.hash !== row.basis_hash) { db.prepare('DELETE FROM item_explainer WHERE id = ?').run(row.id); continue; }
    return { label: `explainer:${row.item_id}`, run: (provider, tts) => runExplainer(row, provider, tts) };
  }
  return null;
}

/** 有事就一条一条做，直到没事或者忙起来。同一时间只有一个在跑。 */
export function drainExplainerQueue(): Promise<void> {
  if (draining) return draining;
  if (!queue) return Promise.resolve();
  const options = queue.options;
  draining = (async () => {
    while (queue && !options.busy()) {
      const job = nextJob();
      if (!job) break;
      busyWith = job.label;
      try { await job.run(options.provider ?? getExplainerProvider(), options.tts ?? synthesizeLine); } finally { busyWith = null; }
    }
  })().catch(() => undefined).finally(() => { draining = null; });
  return draining;
}

/** 启动后台队列（每个学生进程一个）；返回停止函数。再次调用只更新参数。崩溃遗留的 generating 排回 queued。 */
export function startExplainerQueue(options: ExplainerQueueOptions): () => void {
  try { getDb().prepare("UPDATE item_explainer SET status = 'queued', stage = NULL WHERE status = 'generating'").run(); } catch { /* 库还没建好 */ }
  if (queue?.timer) clearInterval(queue.timer);
  const intervalMs = options.intervalMs ?? 15_000;
  const timer = intervalMs > 0 ? setInterval(() => { void drainExplainerQueue(); }, intervalMs) : null;
  timer?.unref();
  queue = { options, timer };
  if (timer) setImmediate(() => { void drainExplainerQueue(); });
  return () => { if (queue?.timer === timer) { if (timer) clearInterval(timer); queue = null; } };
}

/** 测试用：清掉进程内的排队状态。 */
export function resetExplainerQueueForTest(): void {
  busyWith = null;
}

/** 正在跑一件后台任务：worker 不因空闲退出。 */
export function explainerWorkPending(): boolean {
  return busyWith !== null;
}

/**
 * 这个学生有没有讲解任务在跑或排着（含失败后等自动再试的）：学生主动要的讲解排在后台解答回填之前，
 * insight 队列的 busy 用它让路。只算真会被 nextJob 选中的行（指纹过期 / 解答没就绪的不算），避免一直挡着解答。
 */
export function explainerQueueBusy(): boolean {
  if (busyWith !== null) return true;
  try {
    return liveActiveRows().length > 0;
  } catch { return false; /* 库还没建好 */ }
}

/** 当前就绪讲解的某句配音；没有（未就绪 / 指纹变了 / 没这句）返回 null。 */
export function explainerAudio(itemId: string, lineId: string): SynthesizedAudio | null {
  const basis = basisOf(itemId);
  if (!basis) return null;
  const row = latestRow(itemId, basis.hash);
  if (!row || row.status !== 'ready') return null;
  const clip = getDb().prepare('SELECT mime, audio FROM item_explainer_audio WHERE explainer_id = ? AND line_id = ?').get(row.id, lineId) as { mime: string; audio: Uint8Array } | undefined;
  return clip ? { mime: clip.mime, audio: Buffer.from(clip.audio) } : null;
}
