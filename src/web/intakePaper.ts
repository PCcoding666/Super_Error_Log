import type { Fragment } from '../materials/contracts.js';
import { assetImageUrl, fragmentCropUrl } from '../materials/displayDerivatives.js';
import { captureSnapshot, readPaperCapture } from '../materials/paperCapture.js';
import { buildPaperStructure } from '../materials/paperStructure.js';
import type { MaterialStore } from '../materials/store.js';
import type { IntakePaper, PaperRegion } from './apiTypes.js';

function region(f: Fragment): PaperRegion {
  return {
    assetId: f.assetId, fragmentId: f.fragmentId, role: f.role === 'diagram' ? 'diagram' : 'question',
    number: f.number, revision: f.revision, subpart: f.subpart, check: f.check,
    uncertain: f.check !== 'passed' || f.uncertainties.length !== 0,
    text: f.text, crop: fragmentCropUrl(f, 'big'),
  };
}

/** Read-only. Keep raw model traces, marks, answers and diagnostic messages out of this response. */
export function readIntakePaper(store: MaterialStore, photoId: string): IntakePaper | null {
  const pages = readPaperCapture(store, photoId);
  if (!pages) return null;
  const paper = buildPaperStructure(pages);
  return {
    snapshot: captureSnapshot(pages),
    pages: pages.map(p => ({
      assetId: p.assetId, pageIndex: p.pageIndex, printedPage: p.printedPage, pageKind: p.pageKind,
      inferred: p.inferred ?? false, source: assetImageUrl(p.assetId, p.sourceHash, 'big'),
      status: p.unavailable ? 'unavailable' : p.partial ? 'partial' : 'ready',
    })),
    issues: paper.issues,
    pending: paper.pending.map(f => ({ ...region(f), reason: f.reason })),
    questions: paper.questions.map(q => ({ ...q, stems: q.stems.map(region), diagrams: q.diagrams.map(region) })),
  };
}
