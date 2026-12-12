import type { LearningCard } from '../learning/contracts.js';
import { learningImageFragments, materialStoreForItem } from '../learning/sources.js';
import { contextQuestions, questionInPairedSet } from '../materials/answerSheet.js';
import type { Fragment, QuestionBundle } from '../materials/contracts.js';
import { readQuestion } from '../materials/queries.js';
import { getEvidence } from '../services/evidenceService.js';
import { detailPhotos } from './detailPhotos.js';

function readableWithoutDiagram(question: QuestionBundle): boolean {
  return !question.missing.includes('stem') && !question.missing.includes('diagram')
    && question.unresolved.length === 0 && question.stem.length > 0
    && question.stem.every(fragment => fragment.role === 'question'
      && fragment.requiresDiagram === false && fragment.check === 'passed'
      && fragment.uncertainties.length === 0 && fragment.text.trim().length > 0);
}

/** #295 只据已有证据决定阅读顺序。摘要不能证明文字完整，未明确排除配图时保留整页。 */
export function detailDisplay(item: LearningCard, recognizedText: string | undefined) {
  const { id, source } = item;
  const reliable = item.badge === 'ok' && !!recognizedText?.trim();
  const own = learningImageFragments(id);
  let shared: Fragment[] = [];
  let textOnly = false;
  if (source.kind === 'legacy') {
    const evidence = reliable && getEvidence(id)?.content;
    textOnly = !!evidence && evidence.requiresDiagram === false && evidence.uncertainties.length === 0
      && !evidence.regions.some(region => region.kind === 'diagram')
      && !own.some(fragment => fragment.role === 'diagram' || fragment.requiresDiagram);
  } else {
    const store = materialStoreForItem(id);
    const question = store && readQuestion(store, source.questionId);
    if (store && question) {
      // 和 assembledQuestionTexts 一样检查共用题干。配图可能在另一页，只在详情补回这些原卷，不改变解答模型的输入。
      const context = questionInPairedSet(store, question) ? contextQuestions(question, store.listQuestions()) : [];
      textOnly = reliable && [question, ...context].every(readableWithoutDiagram);
      shared = context.flatMap(parent => parent.stem);
    }
  }
  return { textOnly, images: detailPhotos(id, source.kind, own, shared) };
}
