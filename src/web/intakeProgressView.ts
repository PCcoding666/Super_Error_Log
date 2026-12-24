import { canonicalQuestionNumber, type PairingLookup } from '../materials/answerSheet.js';
import type { Fragment, QuestionBundle } from '../materials/contracts.js';
import { fragmentCropUrl } from '../materials/displayDerivatives.js';
import { intakeVerdict, type IntakeEvalContext } from '../materials/grading.js';
import type { SavedIntakeProgress } from '../materials/intakeProgress.js';
import type { MaterialStore } from '../materials/store.js';
import { verifiedMaterialStem } from '../materials/learning.js';
import { coveredOptionRow, selectableQuestion } from '../materials/regionPolicy.js';
import { unsupportedSubject } from '../materials/subjects.js';
import type { IntakeCandidate, IntakePhoto } from './apiTypes.js';
import type { DisplaySize } from './images.js';
import { fragmentSourceKey } from './intakeSourceKey.js';
import { questionLabel } from './questionLabel.js';

export function previewCrop(fragment: Fragment, size: DisplaySize): string {
  return fragmentCropUrl(fragment, size, 'preview');
}
// A preview spans the whole sheet. Only match diagrams with the same printed number and subpart.
export function previewDiagrams(question: Fragment, fragments: readonly Fragment[]): Fragment[] {
  const number = canonicalQuestionNumber(question.number);
  return number === null ? [] : fragments.filter(f => f.role === 'diagram' && f.fragmentId !== question.fragmentId
    && canonicalQuestionNumber(f.number) === number && f.subpart === question.subpart);
}

/** Only project an existing linked crop. Don't enlarge the stem box or guess a neighboring diagram. */
export function candidateDiagram(stem: readonly Fragment[], preview?: Fragment): Pick<IntakeCandidate, 'figureCrop' | 'requiresDiagram'> {
  const figure = preview ? previewDiagrams(preview, stem)[0] : stem.find(f => f.role === 'diagram');
  if (figure) return { figureCrop: fragmentCropUrl(figure, 'list', preview ? 'preview' : 'materials') };
  if (preview ? preview.requiresDiagram : stem.some(f => f.requiresDiagram)) return { requiresDiagram: true };
  return {};
}

export function previewStatus(progress: SavedIntakeProgress, fragment: Fragment, question?: QuestionBundle, store?: MaterialStore, lookup?: PairingLookup): NonNullable<IntakeCandidate['status']> {
  if (question && verifiedMaterialStem(question, progress.extraction.fragments.filter(f => (f.role === 'question' || f.role === 'diagram') && (f.fragmentId === fragment.fragmentId || (canonicalQuestionNumber(f.number) !== null && canonicalQuestionNumber(f.number) === canonicalQuestionNumber(fragment.number)))), store, lookup)) return 'verified';
  if (['failed', 'interrupted'].includes(progress.jobState) || fragment.check === 'failed' || fragment.check === 'low' || progress.phase === 'done') return 'needs_review';
  return fragment.text || progress.phase === 'enriching' ? 'verifying' : 'preliminary';
}
export function previewCandidates(progress: SavedIntakeProgress, questions: QuestionBundle[], intents: Map<string, boolean>, store?: MaterialStore, context?: IntakeEvalContext): IntakeCandidate[] {
  if (unsupportedSubject(progress.extraction.document.subject)) return [];
  const dismissed = new Set(progress.dismissed ?? []);
  return progress.extraction.fragments.filter(f => selectableQuestion(f) && !dismissed.has(f.fragmentId) && !coveredOptionRow(f, progress.extraction.fragments)).flatMap(fragment => {
    const q = questions.find(q => q.stem.some(f => f.fragmentId === fragment.fragmentId));
    // #216: a teacher tick no longer hides the row; right questions stay offered until filed or removed.
    if (q && (q.itemId || intents.get(q.id) === false)) return [];
    return [{ id: `${fragment.fragmentId}:${progress.extraction.revision}`, label: questionLabel(fragment.number),
      excerpt: fragment.text.slice(0, 60), crop: previewCrop(fragment, 'list'),
      ...candidateDiagram(progress.extraction.fragments, fragment),
      status: previewStatus(progress, fragment, q, store, context?.pairing), submitted: progress.selected.includes(fragment.fragmentId),
      sourceKey: fragmentSourceKey(fragment), ...intakeVerdict(q, store, context) }];
  });
}
export function photoProgress(progress: SavedIntakeProgress): NonNullable<IntakePhoto['progress']> {
  const start = Date.parse(progress.createdAt.includes('T') ? progress.createdAt : progress.createdAt.replace(' ', 'T') + 'Z');
  const elapsed = (time: number | null) => time === null ? null : Math.max(0, time - start);
  return { stage: progress.phase, total: progress.extraction.fragments.length,
    verified: progress.extraction.fragments.filter(f => f.check === 'passed').length,
    firstBatchCount: progress.extraction.fragments.filter(f => f.role === 'question').length,
    tLocateDoneMs: elapsed(progress.locatedAt)!, tFirstSelectableMs: elapsed(progress.firstSelectableAt), tFullExtractMs: elapsed(progress.completedAt) };
}
