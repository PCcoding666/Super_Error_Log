import { canonicalQuestionNumber, contextQuestions, effectivePageKindOf, isContextQuestion, preferredQuestionStem, questionInPairedSet, questionSubpart, type PairingLookup } from '../materials/answerSheet.js';
import type { CaptureHints, Fragment, QuestionBundle } from '../materials/contracts.js';
import { assetImageUrl, fragmentCropUrl } from '../materials/displayDerivatives.js';
import { intakeVerdict, pendingIntakeQuestionIds, type IntakeEvalContext } from '../materials/grading.js';
import { inclusionIntents } from '../materials/learning.js';
import { assembledEffectiveStem } from '../materials/queries.js';
import type { MaterialStore } from '../materials/store.js';
import { stemFirstSentence } from './views/materials.js';
import type { IntakeCandidate, IntakeGroup, IntakeQuestion } from './apiTypes.js';
import { candidateDiagram } from './intakeProgressView.js';
import { questionSourceKey } from './intakeSourceKey.js';
import { questionLabel } from './questionLabel.js';

type AssetFace = {
  id: string;
  captureId: string;
  sourceHash: string;
  pageKind: 'paper' | 'answer_sheet' | null;
  pageIndex: number | null;
  printedPage: number | null;
};

function faces(store: MaterialStore, pairing?: PairingLookup): Map<string, AssetFace> {
  const rows = store.db.prepare(`SELECT a.id, a.capture_id, a.hints_json, a.extraction_json, s.content_hash FROM material_asset a JOIN source_asset s ON s.id=a.source_asset_id WHERE a.owner_id=?`).all(store.studentId) as { id: string; capture_id: string; hints_json: string; extraction_json: string | null; content_hash: string }[];
  const map = new Map<string, AssetFace>();
  for (const row of rows) {
    let hints: CaptureHints = {};
    try { hints = JSON.parse(row.hints_json) as CaptureHints; } catch { hints = {}; }
    let printed: number | null = null;
    if (row.extraction_json) {
      try {
        const page = (JSON.parse(row.extraction_json) as { document?: { page?: number | null } }).document?.page;
        if (typeof page === 'number' && Number.isSafeInteger(page) && page > 0) printed = page;
      } catch { printed = null; }
    }
    map.set(row.id, { id: row.id, captureId: row.capture_id, sourceHash: row.content_hash, pageKind: hints.pageKind ?? effectivePageKindOf(store, row.id, pairing), pageIndex: hints.pageIndex ?? null, printedPage: printed });
  }
  return map;
}

function assetIds(question: QuestionBundle): string[] {
  const ids = [
    ...question.stem.map(fragment => fragment.assetId),
    ...question.teacherMarks.map(fragment => fragment.assetId),
    ...question.attempts.flatMap(attempt => attempt.fragments.map(fragment => fragment.assetId)),
  ];
  return [...new Set(ids)];
}

function photoOf(store: MaterialStore, question: QuestionBundle, pairing?: PairingLookup): string | null {
  const stem = preferredQuestionStem(store, question, question.stem, question.stem, pairing);
  return stem.find(fragment => fragment.role === 'question')?.assetId
    ?? stem[0]?.assetId
    ?? question.teacherMarks[0]?.assetId
    ?? question.attempts.flatMap(attempt => attempt.fragments)[0]?.assetId
    ?? null;
}

function cropOf(store: MaterialStore, question: QuestionBundle, fallbackStem: readonly Fragment[] = [], pairing?: PairingLookup): string | null {
  const stem = preferredQuestionStem(store, question, question.stem, question.stem, pairing);
  const fragment = stem.find(item => item.role === 'question')
    ?? fallbackStem.find(item => item.role === 'question')
    ?? stem[0]
    ?? question.teacherMarks[0]
    ?? question.attempts.flatMap(attempt => attempt.fragments)[0];
  return fragment ? fragmentCropUrl(fragment, 'list') : null;
}

function statusLine(used: AssetFace[]): string {
  const sheet = used.some(face => face.pageKind === 'answer_sheet');
  const papers = used.filter(face => face.pageKind !== 'answer_sheet');
  const pages = [...new Set(papers.map(face => face.printedPage ?? face.pageIndex).filter((page): page is number => page !== null))].sort((a, b) => a - b);
  const paper = pages.length ? `试卷第 ${pages.join('、')} 页` : papers.length ? '试卷' : '';
  if (sheet && paper) return `答题卡 + ${paper}`;
  if (sheet) return '答题卡';
  return paper || '试卷';
}

/**
 * One card per printed question number for a paper + answer-sheet set.
 * Same-page worksheets are not grouped; their photo cards stay as they are.
 */
export function buildIntakeGroups(
  store: MaterialStore,
  questions: readonly QuestionBundle[],
  filed: IntakeQuestion[],
  filedByQuestion: Map<string, string>,
  pendingIntake?: { grading: ReadonlySet<string>; answering: ReadonlySet<string> },
  context?: IntakeEvalContext,
): IntakeGroup[] {
  const known = faces(store, context?.pairing);
  const intents = inclusionIntents(store);
  const paired = questions.filter(question => questionInPairedSet(store, question, context?.pairing));
  const pending = pendingIntake ?? pendingIntakeQuestionIds(store, new Set(paired.map(question => question.id)));
  const byKey = new Map<string, QuestionBundle[]>();
  for (const question of paired) {
    const key = `${question.documentId ?? ''}\0${canonicalQuestionNumber(question.number) ?? question.number ?? ''}`;
    byKey.set(key, [...(byKey.get(key) ?? []), question]);
  }
  const groups: IntakeGroup[] = [];
  for (const [key, members] of byKey) {
    const rows = members.filter(question => !isContextQuestion(question, paired));
    if (!rows.length) continue;
    const number = rows[0]!.number;
    const related = new Set<string>();
    for (const question of rows) {
      for (const id of assetIds(question)) related.add(id);
      for (const parent of contextQuestions(question, paired)) for (const id of assetIds(parent)) related.add(id);
    }
    const used = [...related].map(id => known.get(id)).filter((face): face is AssetFace => !!face)
      .sort((a, b) => Number(b.pageKind === 'answer_sheet') - Number(a.pageKind === 'answer_sheet')
        || (a.printedPage ?? a.pageIndex ?? 0) - (b.printedPage ?? b.pageIndex ?? 0)
        || (a.pageIndex ?? 0) - (b.pageIndex ?? 0)
        || a.id.localeCompare(b.id));
    const candidates: IntakeCandidate[] = [];
    const questionsInGroup: IntakeQuestion[] = [];
    // Verdicts use the full unfiltered list (context.allQuestions === store.listQuestions()),
    // exactly like the uncached intakeVerdict(question, store) baseline.
    const ordered = rows.map(question => ({ question, verdict: intakeVerdict(question, store, context) }))
      .sort((a, b) => {
        const focus = (verdict: string) => verdict === 'wrong' || verdict === 'partial';
        return Number(focus(b.verdict.verdict)) - Number(focus(a.verdict.verdict))
          || (questionSubpart(a.question) ?? '').localeCompare(questionSubpart(b.question) ?? '', 'zh-CN', { numeric: true })
          || a.question.id.localeCompare(b.question.id);
      });
    for (const row of ordered) {
      const question = row.question;
      if (question.itemId && intents.get(question.id) !== false) {
        const filedQuestion = filed.find(item => item.id === filedByQuestion.get(question.id));
        if (filedQuestion) questionsInGroup.push(filedQuestion);
        continue;
      }
      if (intents.get(question.id) === false) continue;
      const photoId = photoOf(store, question, context?.pairing);
      if (!photoId) continue;
      const subpart = questionSubpart(question);
      // Keep the filtered `paired` list here (NOT context.allQuestions): excerpts/crops must
      // match the existing day-filtered behavior byte-for-byte.
      const assembled = assembledEffectiveStem(store, question, paired, context?.pairing, context?.stemMemo);
      const preferred = preferredQuestionStem(store, question, question.stem, question.stem, context?.pairing);
      const ownStem = preferred.some(fragment => fragment.role === 'question' && fragment.text.trim());
      const hasStem = ownStem || assembled.some(fragment => fragment.role === 'question' && fragment.text.trim());
      const excerpt = !hasStem
        ? '题干不在上传的页面里'
        : ownStem ? stemFirstSentence({ ...question, stem: preferred }, 60) : stemFirstSentence({ ...question, stem: assembled }, 60);
      candidates.push({
        id: `${question.id}:${question.revision}`,
        label: subpart ? subpart : (questionLabel(number)),
        excerpt,
        crop: cropOf(store, question, assembled, context?.pairing),
        ...candidateDiagram(preferred.length ? preferred : assembled),
        photoId,
        verdict: row.verdict.verdict,
        preselected: row.verdict.preselected,
        ...(row.verdict.unanswered ? { unanswered: true } : {}),
        sourceKey: questionSourceKey(question),
      });
    }
    if (!candidates.length && !questionsInGroup.length) continue;
    const photoIds = [...new Set(used.map(face => face.id))];
    const groupGrading = rows.some(question => !question.itemId && intents.get(question.id) !== false
      && (pending.grading.has(question.id) || pending.answering.has(question.id)));
    groups.push({
      id: key,
      title: questionLabel(number),
      status: statusLine(used),
      thumbs: used.map(face => ({ src: assetImageUrl(face.id, face.sourceHash, 'thumb'), pageKind: face.pageKind === 'answer_sheet' ? 'answer_sheet' : 'paper' })),
      photoIds,
      ...(groupGrading ? { grading: true } : {}),
      questions: questionsInGroup,
      candidates,
    });
  }
  const numbered = new Intl.Collator('zh-CN', { numeric: true });
  return groups.sort((a, b) => numbered.compare(a.title, b.title) || a.id.localeCompare(b.id));
}
