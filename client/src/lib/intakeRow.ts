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
