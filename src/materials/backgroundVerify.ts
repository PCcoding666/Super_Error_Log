/**
 * Background verification lane (#215). Fast intake (#209) accepts a structurally valid single-page
 * result as final; this lane re-runs the legacy locate → read → verify pipeline on the same original
 * photo afterwards, at background priority, and silently corrects ONLY question stem text where the
 * legacy result is verified. Students never see a "checking" or "corrected" state: no material_job row
 * is created, nothing is added to the intake API, and a failed run changes nothing student-visible.
 *
 * Scheduling: rows live in their own table (material_background_verify), one per (asset, revision).
 * Work goes through the existing scheduler's enqueueExternalWork, never a new timer loop; a single
 * retry timer re-pumps when the student still has pending extract jobs. At most one verification runs
 * per student worker, and none starts while an extract job is queued/running. Model calls carry
 * ChatOptions.background, so the parent process hands permits to foreground work first and may preempt
 * a running call (PreemptedError): the row returns to queued without consuming an attempt.
 */
import fs from 'node:fs/promises';
import { newId, now } from '../db/connection.js';
import type { BeforeRequestInfo } from '../ai/chatClient.js';
import type { Subject } from '../domain/types.js';
import type { CorrectionChange } from '../ai/evidence.js';
import type { LearningContext } from '../learning/contracts.js';
import { PreemptedError } from '../studentHost/parentPermit.js';
import { audit } from '../services/eventLog.js';
import { questionExcerpt } from '../text/stemBlocks.js';
import { prioritizeInsight } from '../v2/insightService.js';
import type { MobileRecognitionService } from '../mobile/service.js';
import { assembledQuestionTexts } from './answerSheet.js';
import type { CaptureHints, Extraction, Fragment } from './contracts.js';
import { intakeBackgroundVerifyEnabled } from './fastExtract.js';
import { fullMarksOf } from './markText.js';
import type { MaterialExecution, MaterialJobs, MaterialStage } from './jobs.js';
import { createMaterialProvider, MATERIAL_VERSION, type MaterialProviderOptions } from './provider.js';
import { currentLink, readQuestion, resolveQuestionId } from './queries.js';
import type { MaterialStore } from './store.js';
import { applyMaterialTextCorrection } from './textCorrection.js';
import { runWithTrace, skipCurrentTrace } from '../observability/aiTrace.js';

type Row = { id: string; asset_id: string; revision: number; state: 'queued' | 'running' | 'succeeded' | 'failed' | 'superseded'; execution_json: string };
type Failure = { code: string; message: string; retryable: boolean };
/** Counts only; never question text. Per-correction before/after LENGTHS are the audit detail. */
export type BackgroundVerifySummary = {
  questions: number; corrected: number; skipped: number; regionsFailed: number;
  corrections: { questionId: string; fragmentId: string; itemId: string | null; beforeLength: number; afterLength: number }[];
};

function failure(error: unknown): Failure {
  const candidate = error as Partial<Failure> | null;
  const code = typeof candidate?.code === 'string' ? candidate.code : 'internal';
  return { code, message: typeof candidate?.message === 'string' ? candidate.message : 'background verification failed', retryable: candidate?.retryable === true && !['internal', 'storage_unavailable', 'invalid_image'].includes(code) };
}
/** Stem comparison ignores outer whitespace and collapses inner runs; the stored text keeps the legacy wording. */
function normalizedStem(text: string): string { return text.trim().replace(/\s+/g, ' '); }
function latestFragment(store: MaterialStore, fragmentId: string): Fragment | undefined {
  const row = store.db.prepare('SELECT content_json FROM material_fragment WHERE owner_id=? AND id=? ORDER BY revision DESC LIMIT 1').get(store.studentId, fragmentId) as { content_json: string } | undefined;
  return row ? JSON.parse(row.content_json) as Fragment : undefined;
}

/**
 * Apply the stem-only merge rule to a finished legacy extraction. Returns null when the photo moved to
 * a different revision (the row is superseded). Every question is decided independently; a question
 * that fails any condition is skipped, and an unexpected error on one question never fails the run.
 *
 * A correction requires ALL of:
 *  1. exactly one legacy question fragment with the same printed number AND subpart;
 *  2. that fragment check === 'passed' with no uncertainties;
 *  3. normalized texts differ (trim + collapse whitespace);
 *  4. the student has not edited the text: no questionText correction row on the linked error item,
 *     and the current stem fragment still equals what the fast result wrote;
 *  5. the photo revision is still the one the row was created for (checked here for the whole asset).
 * Filed items go through applyMaterialTextCorrection (the same material-layer path student edits use),
 * then error_item.text_excerpt is refreshed and the AI explanation is re-queued via prioritizeInsight.
 * No correction row is ever inserted; verdicts, marks, inclusion, boxes, figures and classification
 * are never touched, and no error item is created or deleted.
 */
export function applyBackgroundCorrections(store: MaterialStore, assetId: string, revision: number, legacy: Extraction): BackgroundVerifySummary | null {
  const asset = store.db.prepare('SELECT revision, extraction_json FROM material_asset WHERE owner_id=? AND id=?').get(store.studentId, assetId) as { revision: number; extraction_json: string | null } | undefined;
  if (!asset || asset.revision !== revision || !asset.extraction_json) return null;
  const fast = JSON.parse(asset.extraction_json) as Extraction;
  if (fast.revision !== revision) return null;
  const summary: BackgroundVerifySummary = { questions: 0, corrected: 0, skipped: 0, regionsFailed: legacy.warnings.filter(w => w.startsWith('fragment_unavailable:')).length, corrections: [] };
  for (const fastQuestion of fast.fragments.filter(f => f.role === 'question')) {
    summary.questions += 1;
    try {
      const matches = legacy.fragments.filter(f => f.role === 'question' && f.number === fastQuestion.number && f.subpart === fastQuestion.subpart);
      if (matches.length !== 1) { summary.skipped += 1; continue; }
      const verified = matches[0]!;
      if (verified.check !== 'passed' || verified.uncertainties.length > 0) { summary.skipped += 1; continue; }
      // A blank read can still verify as passed when the model omits coverage/textMatches: never blank a stem.
      if (!verified.text.trim()) { summary.skipped += 1; continue; }
      if (normalizedStem(verified.text) === normalizedStem(fastQuestion.text)) { summary.skipped += 1; continue; }
      // The printed full marks feed the verdict (a bare teacher score is judged against them) and, through it,
      // automatic filing. A correction that changes them is not text-only: leave it to the student.
      if (fullMarksOf(verified.text) !== fullMarksOf(fastQuestion.text)) { summary.skipped += 1; continue; }
      const current = latestFragment(store, fastQuestion.fragmentId);
      if (!current || current.text !== fastQuestion.text) { summary.skipped += 1; continue; }
      const link = currentLink(store, fastQuestion.fragmentId);
      const questionId = link?.question_id ? resolveQuestionId(store, link.question_id) : null;
      const question = questionId ? readQuestion(store, questionId) : null;
      const itemId = question?.itemId ?? null;
      if (itemId && store.db.prepare("SELECT 1 FROM correction WHERE item_id=? AND field='questionText'").get(itemId)) { summary.skipped += 1; continue; }
      const beforeLength = current.text.length;
      if (question && questionId) {
        const target = question.stem.find(f => f.fragmentId === fastQuestion.fragmentId);
        if (!target || target.text !== fastQuestion.text) { summary.skipped += 1; continue; }
        // Build the edit inside the one source fragment: raw stem texts joined exactly the way
        // applyMaterialTextCorrection walks them, so the diff can never cross a fragment boundary.
        const own = question.stem.filter(f => f.role === 'question');
        const beforeText = own.map(f => f.text).join('\n\n');
        const afterText = own.map(f => f.fragmentId === target.fragmentId ? verified.text : f.text).join('\n\n');
        const context: LearningContext = { questionNumber: question.number ?? '未标号', questionText: beforeText, subject: (question.subject ?? '数学') as Subject, chapter: '', knowledgeTags: question.tags, questionType: '', requiresDiagram: own.some(f => f.requiresDiagram), observations: [], uncertainties: [] };
        const changes: CorrectionChange[] = [{ field: 'questionText', before: target.text, after: verified.text }];
        store.transaction(() => {
          applyMaterialTextCorrection(store, questionId, context, { ...context, questionText: afterText }, changes, 'background_verify');
          if (itemId) {
            const updated = readQuestion(store, questionId)!;
            store.db.prepare('UPDATE error_item SET text_excerpt=?, updated_at=? WHERE id=? AND student_id=?')
              .run(questionExcerpt(assembledQuestionTexts(store, updated).join('\n\n')), now(), itemId, store.studentId);
          }
        });
        if (itemId) { prioritizeInsight(itemId); audit('material_background_correction', 'item', itemId); }
        else audit('material_background_correction', 'material_question', questionId);
      } else {
        // Not reconciled into a question yet: correct the fragment so a later filing uses the verified text.
        store.transaction(() => {
          const next = (store.db.prepare('SELECT MAX(revision) n FROM material_fragment WHERE owner_id=? AND id=?').get(store.studentId, fastQuestion.fragmentId) as { n: number }).n + 1;
          store.putFragment({ ...current, text: verified.text, revision: next });
        });
        audit('material_background_correction', 'material_fragment', fastQuestion.fragmentId);
      }
      summary.corrected += 1;
      summary.corrections.push({ questionId: questionId ?? fastQuestion.fragmentId, fragmentId: fastQuestion.fragmentId, itemId, beforeLength, afterLength: verified.text.length });
    } catch { summary.skipped += 1; }
  }
  return summary;
}

/** One student's background verification lane. Constructed by registerMaterialExtraction; the scheduler
 * drives resume/stop through the same external lifecycle material jobs use. */
export class BackgroundVerify {
  /** Same per-stage backoff as material jobs; tests may shorten them. */
  retryDelaysMs = [2_000, 8_000];
  /** A preempted row waits at least this long before retrying (foreground work owns the permits). */
  preemptRetryDelayMs = 30_000;
  /** Re-pump delay while the student still has pending extract jobs. */
  gateRetryDelayMs = 15_000;
  private runningId: string | null = null;
  private active: Promise<void> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private readonly shutdown = new AbortController();

  constructor(readonly store: MaterialStore, private readonly jobs: MaterialJobs, private readonly scheduler: MobileRecognitionService, private readonly options: MaterialProviderOptions) {
    scheduler.registerExternalLifecycle({ resume: () => this.resume(), stop: () => this.stop() });
  }

  /** Enqueue one verification for a persisted fast result. Idempotent per (asset, revision); a newer
   * revision supersedes older pending rows. No-op unless both flags are on. */
  enqueue(assetId: string, revision: number): void {
    if (!intakeBackgroundVerifyEnabled()) return;
    this.store.transaction(() => {
      this.store.db.prepare(`UPDATE material_background_verify SET state='superseded', updated_at=CURRENT_TIMESTAMP
        WHERE owner_id=? AND asset_id=? AND revision<? AND state IN ('queued','running')`).run(this.store.studentId, assetId, revision);
      this.store.db.prepare(`INSERT OR IGNORE INTO material_background_verify(id,owner_id,asset_id,revision,state) VALUES (?,?,?,?,'queued')`)
        .run(newId('mbv'), this.store.studentId, assetId, revision);
    });
    this.pump();
  }

  row(id: string): Row | undefined {
    return this.store.db.prepare('SELECT id,asset_id,revision,state,execution_json FROM material_background_verify WHERE owner_id=? AND id=?').get(this.store.studentId, id) as Row | undefined;
  }
  execution(id: string): MaterialExecution { return JSON.parse(this.row(id)!.execution_json) as MaterialExecution; }

  async resume(): Promise<void> {
    if (this.stopped || !intakeBackgroundVerifyEnabled()) return;
    // A crash left rows 'running'; the next start takes them back to queued. The row this process is
    // actively running (or has scheduled) must not be reset by the periodic watchdog resume.
    const rows = this.store.db.prepare(`SELECT id FROM material_background_verify WHERE owner_id=? AND state='running'`).all(this.store.studentId) as { id: string }[];
    for (const row of rows) if (row.id !== this.runningId) this.transition(row.id, 'queued');
    this.pump();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this.shutdown.abort(new Error('background verification stopped'));
    if (this.active) await Promise.allSettled([this.active]);
  }

  /** True while this student still has extract work pending: the lane must not start ahead of it. */
  private extractPending(): boolean {
    return !!this.store.db.prepare(`SELECT 1 FROM material_job WHERE owner_id=? AND kind='extract' AND state IN ('queued','running','interrupted') LIMIT 1`).get(this.store.studentId);
  }

  private pump(): void {
    if (this.stopped || this.runningId || !intakeBackgroundVerifyEnabled()) return;
    if (this.extractPending()) { this.scheduleRetry(this.gateRetryDelayMs); return; }
    const row = this.store.db.prepare(`SELECT id FROM material_background_verify WHERE owner_id=? AND state='queued' ORDER BY created_at, rowid LIMIT 1`).get(this.store.studentId) as { id: string } | undefined;
    if (!row) return;
    const queued = this.scheduler.enqueueExternalWork(`material-bgverify:${this.store.studentId}:${row.id}`, signal => {
      const work = this.run(row.id, AbortSignal.any([signal, this.shutdown.signal]));
      this.active = work;
      return work.finally(() => { if (this.active === work) this.active = null; });
    });
    if (queued === 'queued') this.runningId = row.id;
    // The scheduler is paused (admission/RSS): try again on our own clock instead of waiting for the watchdog.
    else if (queued === 'stopped') this.scheduleRetry(this.gateRetryDelayMs);
  }

  private scheduleRetry(delayMs: number): void {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.pump(); }, delayMs);
    this.retryTimer.unref?.();
  }

  private transition(id: string, state: Row['state']): void {
    this.store.db.prepare(`UPDATE material_background_verify SET state=?, updated_at=CURRENT_TIMESTAMP WHERE owner_id=? AND id=? AND state IN ('queued','running')`).run(state, this.store.studentId, id);
  }
  private finish(id: string, state: 'succeeded' | 'failed', summary?: BackgroundVerifySummary, error?: Failure): void {
    this.store.db.prepare(`UPDATE material_background_verify SET state=?, summary_json=?, error=?, updated_at=CURRENT_TIMESTAMP WHERE owner_id=? AND id=? AND state IN ('queued','running')`)
      .run(state, summary ? JSON.stringify(summary) : null, error ? JSON.stringify(error) : null, this.store.studentId, id);
  }
  private saveExecution(id: string, execution: MaterialExecution): void {
    this.store.db.prepare('UPDATE material_background_verify SET execution_json=?, updated_at=CURRENT_TIMESTAMP WHERE owner_id=? AND id=?').run(JSON.stringify(execution), this.store.studentId, id);
  }

  private async run(id: string, signal: AbortSignal): Promise<void> {
    let preempted = false;
    try {
      const row = this.row(id);
      if (!row || row.state !== 'queued') return;
      if (this.extractPending()) { this.scheduleRetry(this.gateRetryDelayMs); return; }
      const asset = this.store.db.prepare(`SELECT a.revision, a.hints_json, s.content_hash, s.storage_path FROM material_asset a
        JOIN source_asset s ON s.id=a.source_asset_id WHERE a.owner_id=? AND a.id=?`).get(this.store.studentId, row.asset_id) as
        { revision: number; hints_json: string; content_hash: string; storage_path: string } | undefined;
      if (!asset || asset.revision !== row.revision) { this.transition(id, 'superseded'); return; }
      this.transition(id, 'running');
      await runWithTrace({
        kind: 'material_extract',
        entityType: 'asset',
        entityId: row.asset_id,
        jobId: id,
        dataDir: this.jobs.dataDir,
      }, async () => {
        try {
          const provider = createMaterialProvider({ ...this.options, chat: this.options.chat ? { ...this.options.chat, background: true } : undefined }, {
            source: { assetId: row.asset_id, revision: row.revision, sourceHash: asset.content_hash },
            request: (key, invoke) => this.requestStage(id, key, invoke, signal),
            hasStageResult: key => this.execution(id).stages[key]?.state === 'succeeded',
            forceLegacy: true,
          });
          let hints: CaptureHints = {};
          try { hints = JSON.parse(asset.hints_json) as CaptureHints; } catch { hints = {}; }
          const bytes = await fs.readFile(asset.storage_path);
          const legacy = await provider.extract({ assetId: row.asset_id, revision: row.revision, bytes, hints }, signal);
          signal.throwIfAborted();
          const summary = applyBackgroundCorrections(this.store, row.asset_id, row.revision, legacy);
          if (!summary) { this.transition(id, 'superseded'); skipCurrentTrace(); return; }
          this.finish(id, 'succeeded', summary);
        } catch (error) {
          if (error instanceof PreemptedError || signal.aborted) skipCurrentTrace();
          throw error;
        }
      });
    } catch (error) {
      if (error instanceof PreemptedError) {
        // The parent took the permit back for foreground work: not a failure, not an attempt.
        preempted = true;
        this.transition(id, 'queued');
        this.scheduleRetry(this.preemptRetryDelayMs);
        return;
      }
      if (signal.aborted) return; // worker shutdown: the next start's resume takes the row back to queued
      this.finish(id, 'failed', undefined, failure(error));
    } finally {
      if (this.runningId === id) this.runningId = null;
      if (!preempted) this.pump();
    }
  }

  /** Same checkpoint semantics as MaterialJobs.requestStage, persisted on the lane's own row:
   * succeeded stages replay without a call, retryable failures get at most 3 attempts with backoff,
   * and the Token Plan failover inside one call does not consume an extra attempt (#215). */
  private async requestStage<T>(id: string, stageKey: string, invoke: (signal: AbortSignal, beforeRequest?: (info?: BeforeRequestInfo) => Promise<void>) => Promise<T>, signal: AbortSignal): Promise<T> {
    for (;;) {
      signal.throwIfAborted();
      if (this.row(id)?.state !== 'running') throw { code: 'stale_basis', message: 'background verification row is no longer running', retryable: false };
      const execution = this.execution(id);
      const stage = execution.stages[stageKey] ?? { round: 1, attempts: 0, state: 'running' as const };
      if (stage.state === 'succeeded') return stage.result as T;
      if (stage.error && !stage.error.retryable) throw stage.error;
      if (stage.attempts >= 3) throw stage.error ?? { code: 'retry_budget_exhausted', message: '本轮请求次数已用完，请重试。', retryable: true };
      const waitMs = (stage.nextAttemptAt ?? 0) - Date.now();
      if (waitMs > 0) { await this.delay(waitMs, signal); continue; }
      signal.throwIfAborted();
      const attemptsBefore = stage.attempts;
      stage.attempts++; stage.state = 'running'; delete stage.nextAttemptAt;
      execution.stages[stageKey] = stage; this.saveExecution(id, execution);
      try {
        let firstRequest = true;
        const beforeRequest = async (info?: BeforeRequestInfo): Promise<void> => {
          signal.throwIfAborted();
          if (this.row(id)?.state !== 'running') throw { code: 'stale_basis', message: 'background verification row is no longer running', retryable: false };
          if (info?.failover) return;
          if (firstRequest) { firstRequest = false; return; }
          if (stage.attempts >= 3) throw { code: 'retry_budget_exhausted', message: '本轮请求次数已用完，请重试。', retryable: true };
          stage.attempts++;
          const updated = this.execution(id); updated.stages[stageKey] = { ...stage }; this.saveExecution(id, updated);
        };
        const result = await invoke(signal, beforeRequest);
        signal.throwIfAborted();
        const updated = this.execution(id);
        updated.stages[stageKey] = { ...stage, state: 'succeeded', result }; delete updated.stages[stageKey]!.error;
        this.saveExecution(id, updated); return result;
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (error instanceof PreemptedError) {
          // Roll the attempt back: the call never spent its budget, it yielded the permit.
          const updated = this.execution(id);
          const rolled: MaterialStage = { ...stage, attempts: attemptsBefore, state: 'running' };
          delete rolled.error; delete rolled.nextAttemptAt;
          updated.stages[stageKey] = rolled; this.saveExecution(id, updated);
          throw error;
        }
        const updated = this.execution(id); const problem = failure(error);
        const failed: MaterialStage = { ...stage, state: 'failed', error: problem };
        if (problem.retryable && stage.attempts < 3) failed.nextAttemptAt = Date.now() + (this.retryDelaysMs[stage.attempts - 1] ?? this.retryDelaysMs.at(-1) ?? 8_000);
        updated.stages[stageKey] = failed; this.saveExecution(id, updated);
        if (!problem.retryable || stage.attempts >= 3) throw problem;
      }
    }
  }

  private delay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const finish = () => { signal.removeEventListener('abort', abort); resolve(); };
      const timer = setTimeout(finish, ms);
      const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(signal.reason); };
      signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
    });
  }
}

/** Stage key prefix helper shared with the extract trigger. */
export function fastStageSucceeded(execution: MaterialExecution, revision: number): boolean {
  const prefix = `${MATERIAL_VERSION}:${revision}`;
  // A retry after the fast flag was turned off reruns the legacy flow on the same revision and overwrites the
  // stored result, while the old fast checkpoint stays: a succeeded locate means the persisted result is legacy.
  if (execution.stages[`${prefix}:locate`]?.state === 'succeeded') return false;
  return execution.stages[`${prefix}:fast`]?.state === 'succeeded' || execution.stages[`${prefix}:fast:2`]?.state === 'succeeded';
}
