import { isDeepStrictEqual } from 'node:util';
import { canonicalQuestionNumber, inferCrossPageSides, isBareHeaderShell, pageLooksLikePaper, pageLooksLikeSheet } from './answerSheet.js';
import { readCaptureSet } from './captureHints.js';
import type { Extraction, Fragment } from './contracts.js';
import type { PaperPage } from './paperStructure.js';
import { isResponseGuide } from './paperParts.js';
import { validateMaterialExtraction } from './provider.js';
import { isOptionOnlyText, isRejectedQuestion } from './regionPolicy.js';
import { MAX_SET_PAGES } from './setLimits.js';
import type { MaterialStore } from './store.js';
import { unsupportedSubject } from './subjects.js';

type AssetRow = {
  assetId: string; sourceHash: string; revision: number; hints: string; extraction: string | null;
  documentId: string | null; status: string; jobState: string | null;
};
type LinkedRow = {
  id: string; revision: number; content: string; number: string | null; documentId: string | null;
};

/** Only links to the current fragment version. Extraction membership is checked separately. */
function linkedRegions(store: MaterialStore, assets: readonly AssetRow[]): Map<string, LinkedRow> {
  // Start with the (at most 15) authorized assets, not a scan of every link
  // this student has made. CROSS JOIN preserves that loop order in SQLite.
  const rows = store.db.prepare(`
    SELECT f.id, f.revision, f.content_json AS content, q.number, q.document_id AS documentId
    FROM material_fragment f
    CROSS JOIN material_link_event l ON l.owner_id=f.owner_id AND l.fragment_id=f.id AND l.fragment_revision=f.revision
    JOIN material_question q ON q.owner_id=l.owner_id AND q.id=l.question_id
    WHERE f.owner_id=? AND f.asset_id IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (SELECT 1 FROM material_link_event n
      WHERE n.owner_id=l.owner_id AND n.fragment_id=l.fragment_id AND n.revision>l.revision)
    AND NOT EXISTS (SELECT 1 FROM material_fragment n
      WHERE n.owner_id=f.owner_id AND n.id=f.id AND n.revision>f.revision)`
  ).all(store.studentId, JSON.stringify(assets.map(a => a.assetId))) as LinkedRow[];
  return new Map(rows.map(row => [row.id, row]));
}

// An edit of the transcription can advance the linked version without rewriting
// extraction_json. A move, changed crop, stale source or detached link cannot.
function currentRegion(asset: AssetRow, original: Fragment, row?: LinkedRow): Fragment | null {
  if (!row || row.revision < original.revision || row.documentId !== asset.documentId
    || canonicalQuestionNumber(row.number) !== canonicalQuestionNumber(original.number)) return null;
  const current = JSON.parse(row.content) as Fragment;
  const keys = ['assetId', 'fragmentId', 'sourceHash', 'role', 'box', 'number', 'subpart', 'page', 'order', 'requiresDiagram'] as const;
  if (current.revision !== row.revision || !keys.every(k => isDeepStrictEqual(original[k], current[k]))) return null;
  return current;
}

function pageFrom(asset: AssetRow, links: Map<string, LinkedRow>): PaperPage {
  const page: PaperPage = {
    assetId: asset.assetId, sourceHash: asset.sourceHash, pageKind: null,
    pageIndex: 0, printedPage: null, fragments: [],
  };
  try {
    const hints = readCaptureSet(JSON.parse(asset.hints));
    page.pageKind = hints.pageKind ?? null;
    page.pageIndex = hints.pageIndex!;
    page.pageCount = hints.pageCount;
    if (!asset.extraction || !['extracted', 'partial'].includes(asset.status)
      || (asset.jobState && asset.jobState !== 'succeeded')) return { ...page, unavailable: true };
    const extraction = validateMaterialExtraction(JSON.parse(asset.extraction) as Extraction, asset);
    if (unsupportedSubject(extraction.document.subject) || extraction.warnings.includes('unsupported_subject'))
      return { ...page, unavailable: true };
    const fragments: Fragment[] = [];
    let partial = asset.status === 'partial';
    for (const f of extraction.fragments) {
      if (isRejectedQuestion(f)) continue;
      // Other roles inform page classification only. Never project them as printed evidence.
      if (f.role !== 'question' && f.role !== 'diagram') { fragments.push(f); continue; }
      const current = currentRegion(asset, f, links.get(f.fragmentId));
      if (current) fragments.push(current);
      else partial = true;
    }
    validateMaterialExtraction({ ...extraction, fragments }, asset);
    return { ...page, printedPage: extraction.document.page, fragments, partial };
  } catch {
    // A broken or superseded snapshot has no trusted text. The photo stays accessible.
    return { ...page, unavailable: true };
  }
}

// Marked exam pages can carry both handwriting and detailed printed prompts.
// Count only independent instructions in the print, never answers or red marks.
function hasPrintedPrompts(page: PaperPage): boolean {
  const instructions = page.fragments.filter(f => f.role === 'question' && canonicalQuestionNumber(f.number)
    && !isOptionOnlyText(f.text) && !isResponseGuide(f.text) && f.text.trim().length >= 15
    && /[？?]|求[\s0-9出下该它证]|计算|下列|如图|已知|证明|解方程|解释|回答|探究|根据|填[入“”"'字母符]/u.test(f.text));
  return instructions.length >= 2 && (new Set(instructions.map(f => f.number)).size > 1
    || new Set(instructions.map(f => f.subpart).filter(Boolean)).size > 1);
}

export function resolvePaperSides(pages: PaperPage[]): PaperPage[] {
  // Infer only from this snapshot. A previous extraction may have left
  // additional IDs in material_fragment and must not influence page roles.
  const signals = pages.map(p => {
    const fragments = p.fragments.filter(f => f.role !== 'question' || !isResponseGuide(f.text));
    return { ...p, fragments, roles: fragments.map(f => f.role) };
  });
  const sides = inferCrossPageSides(signals);
  return pages.map((page, i) => {
    const roles = signals[i]!.roles;
    if (page.pageKind || page.unavailable) return page;
    const tagged = pages.find(p => p.sourceHash === page.sourceHash && p.pageKind)?.pageKind;
    const printed = signals[i]!.fragments.some(f => f.role === 'question' && !isBareHeaderShell(f.text));
    const pageKind = tagged ?? sides[i] ?? (pageLooksLikeSheet(roles) ? 'answer_sheet'
      : (pageLooksLikePaper(roles) && printed) || hasPrintedPrompts(page) ? 'paper' : null);
    return { ...page, pageKind, inferred: pageKind !== null };
  });
}

/** Read just one student's full set, independent of list pagination and answer ownership. */
export function readPaperCapture(store: MaterialStore, photoId: string): PaperPage[] | null {
  const anchor = store.db.prepare(`
    SELECT capture_id FROM material_asset WHERE owner_id=? AND id=?
    AND CASE WHEN json_valid(hints_json) THEN json_extract(hints_json,'$.captureMode') END='multi'`
  ).get(store.studentId, photoId) as { capture_id: string } | undefined;
  if (!anchor) return null;
  const assets = store.db.prepare(`
    WITH pages AS (
      SELECT a.id AS assetId, a.revision, a.hints_json AS hints, a.extraction_json AS extraction,
        a.document_id AS documentId, a.status, s.content_hash AS sourceHash
      FROM material_asset a JOIN source_asset s ON s.id=a.source_asset_id
      JOIN source_batch b ON b.id=s.batch_id AND b.student_id=a.owner_id
      WHERE a.owner_id=? AND a.capture_id=?
      AND CASE WHEN json_valid(a.hints_json) THEN json_extract(a.hints_json,'$.captureMode') END='multi'
      LIMIT ?
    ), latest AS (
      SELECT asset_id, MAX(rowid) AS lastId FROM material_job
      WHERE owner_id=? AND kind='extract' AND asset_id IN (SELECT assetId FROM pages) GROUP BY asset_id
    )
    SELECT pages.*, j.state AS jobState FROM pages
    LEFT JOIN latest ON latest.asset_id=pages.assetId LEFT JOIN material_job j ON j.rowid=latest.lastId`
  ).all(store.studentId, anchor.capture_id, MAX_SET_PAGES + 1, store.studentId) as AssetRow[];
  if (assets.length > MAX_SET_PAGES || !assets.some(a => a.assetId === photoId)) return null;
  const links = linkedRegions(store, assets);
  return resolvePaperSides(assets.map(asset => pageFrom(asset, links)).sort((a, b) => a.pageIndex - b.pageIndex));
}
