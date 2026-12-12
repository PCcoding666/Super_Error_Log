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

/** The primary question stem fragment identifies the row; fall back to the first stem fragment. */
export function questionSourceKey(question: Pick<QuestionBundle, 'stem'>): string | null {
  const fragment = question.stem.find(item => item.role === 'question') ?? question.stem[0];
  return fragment ? fragmentSourceKey(fragment) : null;
}

/** The fragment part of a source key, used to relate a vanished preview id to its formal row. */
export function sourceKeyFragment(sourceKey: string): string | null {
  const index = sourceKey.indexOf('\u0000');
  return index >= 0 ? sourceKey.slice(index + 1) : null;
}
