import fs from 'node:fs/promises';
import { saveIntakeProgress, completeIntakeProgress } from './intakeProgress.js';
import { requestIntakeGrades } from './grading.js';
import { isDeepStrictEqual } from 'node:util';
import { SET_PAGE_MISSING } from './captureHints.js';
import { MAX_SET_PAGES } from './setLimits.js';
import type { CaptureHints, Extraction } from './contracts.js';
import type { MaterialPageImage } from './provider.js';
import { MaterialStore } from './store.js';
import { reconcileAsset } from './matching.js';
import { createPairingLookup } from './answerSheet.js';
import { syncMaterialLearning } from './learning.js';
import type { MaterialJobs } from './jobs.js';
import type { MaterialUploads } from './uploads.js';
import { persistFragmentCrops } from './displayDerivatives.js';
import { BackgroundVerify, fastStageSucceeded } from './backgroundVerify.js';
import { unsupportedSubject } from './subjects.js';
import { assertMaterialProviderConfigured, createMaterialProvider, MaterialProviderError, PartialMaterialExtractionError, validateMaterialExtraction, type ExtractedMaterial, type MaterialProvider, type MaterialProviderOptions } from './provider.js';
import { runWithTrace, setTraceOutcome, skipCurrentTrace } from '../observability/aiTrace.js';

type Input = { asset_id: string; revision: number; sourceHash: string; storage_path: string; hints_json: string };
function input(store: MaterialStore, jobId: string): Input {
  const row = store.db.prepare(`SELECT j.asset_id,a.revision,s.content_hash AS sourceHash,s.storage_path,a.hints_json
    FROM material_job j JOIN material_asset a ON a.owner_id=j.owner_id AND a.id=j.asset_id
    JOIN source_asset s ON s.id=a.source_asset_id WHERE j.owner_id=? AND j.id=? AND j.kind='extract'`)
    .get(store.studentId, jobId) as Input | undefined;
  if (!row) throw new Error('material extraction job not found'); return row;
}
/** At most MAX_SET_PAGES (15) pages, in the student's order. Callers read the bytes; this only names them. */
function setPageRows(store: MaterialStore, assetId: string): { id: string; revision: number; hints_json: string; content_hash: string; storage_path: string }[] {
  const owner = store.db.prepare('SELECT capture_id FROM material_asset WHERE owner_id=? AND id=?').get(store.studentId, assetId) as { capture_id: string } | undefined;
  if (!owner) return [];
  return store.db.prepare(`SELECT a.id, a.revision, a.hints_json, s.content_hash, s.storage_path FROM material_asset a
    JOIN source_asset s ON s.id=a.source_asset_id
    WHERE a.owner_id=? AND a.capture_id=?
    ORDER BY CAST(json_extract(a.hints_json,'$.pageIndex') AS INTEGER), a.rowid
    LIMIT ?`).all(store.studentId, owner.capture_id, MAX_SET_PAGES) as { id: string; revision: number; hints_json: string; content_hash: string; storage_path: string }[];
}
async function setPages(rows: ReturnType<typeof setPageRows>): Promise<MaterialPageImage[]> {
  const pages: MaterialPageImage[] = [];
  for (const row of rows) {
    let hints: CaptureHints = {};
    try { hints = JSON.parse(row.hints_json) as CaptureHints; } catch { hints = {}; }
    pages.push({ assetId: row.id, revision: row.revision, sourceHash: row.content_hash, pageIndex: hints.pageIndex ?? 0, pageKind: hints.pageKind ?? null, bytes: await fs.readFile(row.storage_path) });
  }
  return pages;
}
export type MaterialReconciler = (assetId: string, extraction: Extraction) => void | Promise<void>;

function jobRole(store: MaterialStore, jobId: string): string | undefined {
  const row = store.db.prepare('SELECT input_json FROM material_job WHERE owner_id=? AND id=?').get(store.studentId, jobId) as { input_json: string } | undefined;
  if (!row) return undefined;
  try {
    const value = JSON.parse(row.input_json) as { setRole?: unknown };
    return typeof value.setRole === 'string' ? value.setRole : undefined;
  } catch { return undefined; }
}

function jobInput(raw: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return {}; }
}

/**
 * A page the combined call did not write is queued for an isolated extract.
 * The job runner starts that extract on the admission queue. set_page_missing is
 * only for a page that already had its isolated attempt and is still uncovered.
 */
function armUncoveredFollowers(store: MaterialStore, leadAssetId: string, covered: ReadonlySet<string>): void {
  const owner = store.db.prepare('SELECT capture_id FROM material_asset WHERE owner_id=? AND id=?').get(store.studentId, leadAssetId) as { capture_id: string } | undefined;
  if (!owner) return;
  const rows = store.db.prepare(`SELECT j.id, j.state, j.input_json, j.asset_id AS assetId FROM material_job j
    JOIN material_asset a ON a.owner_id=j.owner_id AND a.id=j.asset_id
    WHERE j.owner_id=? AND j.kind='extract' AND a.capture_id=? AND j.state IN ('queued','running','interrupted')`).all(store.studentId, owner.capture_id) as { id: string; state: string; input_json: string; assetId: string }[];
  for (const row of rows) {
    if (covered.has(row.assetId)) continue;
    const input = jobInput(row.input_json);
    if (row.assetId === leadAssetId) {
      if (input.isolatedAttempted === true) continue;
      input.isolateLead = true;
      store.db.prepare('UPDATE material_job SET input_json=?, updated_at=CURRENT_TIMESTAMP WHERE owner_id=? AND id=? AND state IN (\'queued\',\'running\',\'interrupted\')')
        .run(JSON.stringify(input), store.studentId, row.id);
      continue;
    }
    if (row.state === 'running') continue;
    if (input.deferred === true) continue;
    if (input.setRole !== 'follow' && input.isolatedFallback !== 'pending') continue;
    if (input.isolatedAttempted === true) {
      delete input.deferred;
      delete input.setRole;
      delete input.isolateLead;
      store.db.prepare(`UPDATE material_job SET state='failed', error=?, input_json=?, updated_at=CURRENT_TIMESTAMP WHERE owner_id=? AND id=? AND state IN ('queued','interrupted')`)
        .run(JSON.stringify(SET_PAGE_MISSING), JSON.stringify(input), store.studentId, row.id);
      continue;
    }
    delete input.deferred;
    delete input.setRole;
    delete input.isolateLead;
    input.isolatedFallback = 'pending';
    store.db.prepare(`UPDATE material_job SET input_json=?, updated_at=CURRENT_TIMESTAMP WHERE owner_id=? AND id=? AND state IN ('queued','interrupted')`)
      .run(JSON.stringify(input), store.studentId, row.id);
  }
}

/** Persists source evidence only. Question/document association belongs to the reconciler. */
export async function extractMaterial(store: MaterialStore, provider: MaterialProvider, jobId: string, signal: AbortSignal, reconcile?: MaterialReconciler, jobs?: MaterialJobs, backgroundVerify?: BackgroundVerify): Promise<void> {
  const row = input(store, jobId); const source = { assetId: row.asset_id, revision: row.revision, sourceHash: row.sourceHash };
  return runWithTrace({
    kind: 'material_extract',
    entityType: 'asset',
    entityId: row.asset_id,
    jobId,
    dataDir: jobs?.dataDir ?? process.env.SEL_STUDENT_DATA_DIR,
  }, async () => {
    const hints = JSON.parse(row.hints_json) as CaptureHints;
    const pages = hints.captureMode === 'multi' ? setPageRows(store, row.asset_id) : [];
    // The chosen lead reads the set, even if a later page sorts first. Other pages are filled in by that read.
    const leadRun = jobRole(store, jobId) === 'lead' && pages.length > 1;
    if (pages.length > 1 && !leadRun) {
      const saved = store.db.prepare('SELECT extraction_json FROM material_asset WHERE owner_id=? AND id=?').get(store.studentId, row.asset_id) as { extraction_json: string | null } | undefined;
      if (saved?.extraction_json) { skipCurrentTrace(); return; }
    }
    // Only the lead loads the set's bytes; saved-page skips and single-page fallbacks never read sibling photos.
    const sent = leadRun ? await setPages(pages) : undefined;
    const covered = new Set<string>();
    try {
      let result: ExtractedMaterial; let partial: PartialMaterialExtractionError | undefined;
      try { result = await provider.extract({ assetId: row.asset_id, revision: row.revision, bytes: sent?.find(page => page.assetId === row.asset_id)?.bytes ?? await fs.readFile(row.storage_path), hints, pages: sent, onProgress: async update => {
        signal.throwIfAborted();
        const target = update.extraction.assetId === source.assetId ? source : sent?.find(page => page.assetId === update.extraction.assetId);
        if (!target?.sourceHash) throw new Error('Progress named a page outside this extraction');
        const current = input(store, jobId);
        if (current.revision !== row.revision || current.sourceHash !== row.sourceHash) throw new Error('Extraction source changed');
        saveIntakeProgress(store, jobId, update, target.sourceHash);
        await persistFragmentCrops(store, update.extraction.fragments);
      } }, signal); }
      catch (error) { if (!(error instanceof PartialMaterialExtractionError)) throw error; partial = error; result = error.extraction; }
      signal.throwIfAborted();
      const bundle = leadRun && result.set?.length ? result.set : [result];
      const persisted = store.transaction(() => {
        const current = input(store, jobId);
        if (current.revision !== row.revision || current.sourceHash !== row.sourceHash) {
          store.db.prepare("UPDATE material_job SET state='stale' WHERE owner_id=? AND id=?").run(store.studentId, jobId); return null;
        }
        const job = store.db.prepare('SELECT state FROM material_job WHERE owner_id=? AND id=?').get(store.studentId, jobId) as { state: string } | undefined;
        // Abandon (or another terminal write) can land while the model call is in flight. Do not publish over it.
        if (!job || !['queued', 'running', 'interrupted'].includes(job.state)) return null;
        const wrote: string[] = [];
        for (const extraction of bundle) {
          const page = pages.find(item => item.id === extraction.assetId);
          const pageSource = page ? { assetId: page.id, revision: page.revision ?? row.revision, sourceHash: page.content_hash ?? row.sourceHash } : source;
          try { validateMaterialExtraction(extraction, pageSource); }
          catch (error) {
            // One page that fails structure checks must not roll back the pages that passed.
            if (error instanceof MaterialProviderError) continue;
            throw error;
          }
          // A recovered sibling (for example a diagram) can improve completeness. Preserve
          // historical fragment evidence and append only an actual content change.
          extraction.fragments = extraction.fragments.map(fragment => {
            const previous = store.db.prepare('SELECT content_json FROM material_fragment WHERE owner_id=? AND id=? ORDER BY revision DESC LIMIT 1').get(store.studentId, fragment.fragmentId) as { content_json: string } | undefined;
            const old = previous ? JSON.parse(previous.content_json) as typeof fragment : undefined;
            const next = old && isDeepStrictEqual({ ...fragment, revision: old.revision }, old) ? old : { ...fragment, revision: old ? old.revision + 1 : fragment.revision };
            store.putFragment(next); return next;
          });
          const { set: _set, ...stored } = extraction as ExtractedMaterial;
          // A fragment the model could not verify stays on the page. The asset is partial,
          // and the job still finishes so the student list can show the questions that were boxed.
          const fragmentGaps = extraction.warnings.some(warning => warning.startsWith('fragment_unavailable:'));
          store.db.prepare('UPDATE material_asset SET extraction_json=?,status=? WHERE owner_id=? AND id=?').run(JSON.stringify(stored), partial || fragmentGaps ? 'partial' : 'extracted', store.studentId, extraction.assetId);
          const summary = JSON.stringify({ assetId: extraction.assetId, revision: pageSource.revision, sourceHash: pageSource.sourceHash, partial: !!partial });
          if (extraction.assetId === row.asset_id) store.db.prepare('UPDATE material_job SET result_json=? WHERE owner_id=? AND id=?').run(summary, store.studentId, jobId);
          else store.db.prepare(`UPDATE material_job SET state='succeeded', error=NULL, result_json=?, updated_at=CURRENT_TIMESTAMP WHERE owner_id=? AND asset_id=? AND kind='extract' AND id!=? AND state IN ('queued','interrupted')`).run(summary, store.studentId, extraction.assetId, jobId);
          wrote.push(extraction.assetId);
        }
        return wrote;
      });
      if (!persisted) { skipCurrentTrace(); return; }
      if (persisted.length === 0) throw new MaterialProviderError('invalid_output', '材料提取结果未通过来源或结构校验。', false, 'extract.no_valid_pages');
      for (const assetId of persisted) covered.add(assetId);
      for (const extraction of bundle) {
        if (persisted.includes(extraction.assetId)) await persistFragmentCrops(store, extraction.fragments);
      }
      const storedBundle = bundle.filter(extraction => persisted.includes(extraction.assetId)).map(extraction => {
        const stored = { ...extraction }; delete (stored as ExtractedMaterial).set;
        return stored;
      });
      // #388: run default multi-page reconciliation and its single learning sync in one transaction
      // so a mid-bundle or sync failure never leaves earlier pages linked without learning projections.
      // A custom reconciler keeps its own async contract.
      if (reconcile) {
        for (const extraction of storedBundle) {
          if (extraction.fragments.length) await reconcile(extraction.assetId, extraction);
        }
      } else {
        store.transaction(() => {
          const pairing = createPairingLookup(store);
          let reconciledAny = false;
          for (const extraction of storedBundle) {
            if (extraction.fragments.length) {
              reconcileAsset(store, extraction.assetId, { deferLearningSync: true, pairing });
              reconciledAny = true;
            }
          }
          if (reconciledAny) syncMaterialLearning(store);
        });
      }
      // A later page may attach a same-question diagram or continuation. Evaluate
      // saved selections only after every page in this result has been reconciled.
      for (const extraction of storedBundle) completeIntakeProgress(store, jobId, extraction, !!partial);
      // #215: a persisted single-page FAST result gets one background verification. Legacy-mode and
      // multi-page jobs never enqueue; the lane itself is a no-op unless both flags are on.
      if (backgroundVerify && jobs && !signal.aborted && hints.captureMode !== 'multi' && persisted.includes(row.asset_id) && fastStageSucceeded(jobs.execution(jobId), row.revision)) {
        backgroundVerify.enqueue(row.asset_id, row.revision);
      }
      // Questions exist now. Grade readable work in the background. A full queue must not fail extract.
      if (jobs && !signal.aborted) for (const extraction of storedBundle) requestIntakeGrades(store, jobs, extraction.assetId);
      if (partial) {
        setTraceOutcome({
          outcome: 'degraded',
          ruleCode: partial.failure.ruleCode ?? 'extract.partial_failure',
          errorCode: partial.failure.code,
          ruleDetail: partial.failure.message,
        });
        throw partial.failure;
      }
      const unsupported = storedBundle.find(ex => ex.warnings.includes('unsupported_subject') || unsupportedSubject(ex.document.subject));
      if (unsupported) {
        setTraceOutcome({ outcome: 'blocked', ruleCode: 'intake.unsupported_subject', ruleDetail: unsupported.document.subject ?? undefined });
      } else {
        const missingDiagram = storedBundle.some(ex => ex.fragments.some(f => f.uncertainties.includes('missing_diagram')));
        const fragmentGap = storedBundle.some(ex => ex.warnings.some(w => w.startsWith('fragment_unavailable:')));
        const lowCheck = storedBundle.some(ex => ex.fragments.some(f => f.check === 'low' || f.check === 'failed'));
        if (missingDiagram) setTraceOutcome({ outcome: 'degraded', ruleCode: 'extract.missing_diagram' });
        else if (fragmentGap) setTraceOutcome({ outcome: 'degraded', ruleCode: 'extract.fragment_unavailable' });
        else if (lowCheck) setTraceOutcome({ outcome: 'degraded', ruleCode: 'extract.low_confidence' });
      }
    } finally {
      if (leadRun && !signal.aborted) armUncoveredFollowers(store, row.asset_id, covered);
    }
  });
}

/** Configure before jobs.resume(): a fresh closure binds each job's source and durable request executor. */
export function registerMaterialExtraction(store: MaterialStore, jobs: MaterialJobs, uploads: MaterialUploads, options: MaterialProviderOptions, reconcile?: MaterialReconciler): void {
  assertMaterialProviderConfigured(options);
  const backgroundVerify = new BackgroundVerify(store, jobs, jobs.scheduler, options);
  jobs.register('extract', async (jobId, signal) => {
    const row = input(store, jobId); const source = uploads.source(row.asset_id);
    const provider = createMaterialProvider(options, { source: { assetId: row.asset_id, revision: row.revision, sourceHash: source.sourceHash }, request: (key, invoke) => jobs.request(jobId, key, invoke), hasStageResult: key => jobs.execution(jobId).stages[key]?.state === 'succeeded' });
    await extractMaterial(store, provider, jobId, signal, reconcile, jobs, backgroundVerify);
  });
}
