import type { Fragment, QuestionBundle } from '../materials/contracts.js';

/**
 * #288: a stable association for the same printed question across candidate id changes.
 * The candidate id itself is versioned (`questionId:revision` for a formal question,
 * `fragmentId:sourceRevision` for a preview row), so it changes when extraction is retried or a
 * preview becomes a formal question. The source photo plus the primary stem fragment does not:
 * the preview fragment is the very fragment the formal question's stem keeps. This key lets the
 * client carry a student's own pick / uncheck decision across those transitions without ever
 * submitting a stale id. It is an association only — never a submission id.
 */
export function fragmentSourceKey(fragment: Pick<Fragment, 'assetId' | 'fragmentId'>): string {
  return `${fragment.assetId}\u0000${fragment.fragmentId}`;
}

/** An empty source means no unambiguous stem. Never treat such a row as a new suggestion. */
export function questionSourceKey(question: Pick<QuestionBundle, 'stem'>): string {
  const stems = question.stem.filter(item => item.role === 'question');
  return stems.length === 1 ? fragmentSourceKey(stems[0]!) : '';
}
