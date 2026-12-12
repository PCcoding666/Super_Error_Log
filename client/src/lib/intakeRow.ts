import type { IntakeCandidate, IntakeResponse } from '../../../src/web/apiTypes.js';

/** #292: which candidate rows need a visual check beyond the stem text.
 * The excerpt is the row's primary content. Only rows whose text is missing, that explicitly
 * reference a figure, or whose recognition is flagged for review (判断不明) get a readable crop
 * on its own line. A plain text row stays compact even while its verdict is still confirm.
 * A missing crop is never fabricated — the row points to the detail sheet instead. */

const FIGURE_HINT = /如图|见图|图中|图形|下图|上图|右图|左图/;

export interface RowVisual {
  /** Show the list crop on its own line below the excerpt. */
  crop: boolean;
  /** A visual is needed but no crop exists: point to the detail, do not invent an image. */
  missing: boolean;
}

export function rowVisual(candidate: { excerpt: string; status?: string; crop: string | null; figureCrop?: string; requiresDiagram?: boolean }): RowVisual {
  const stem = candidate.excerpt.trim();
  const needed = !stem || FIGURE_HINT.test(stem) || candidate.status === 'needs_review'
    || !!candidate.figureCrop || !!candidate.requiresDiagram;
  const source = candidate.figureCrop ?? candidate.crop;
  return { crop: needed && !!source, missing: needed && !source };
}

// Filtered pages can contain the answer sheet but not its paper. A group still owns the
// full candidate ID (including revision) and the source photo ID needed for dismissal.
export function listedCandidate(data: IntakeResponse | null, photoId: string, candidateId: string): IntakeCandidate | undefined {
  const direct = data?.photos.find(photo => photo.id === photoId)?.candidates.find(row => row.id === candidateId);
  if (direct) return direct;
  for (const group of data?.groups ?? []) {
    const linked = group.candidates.find(row => row.photoId === photoId && row.id === candidateId);
    if (linked) return linked;
  }
  return undefined;
}
