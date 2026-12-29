import { isDeepStrictEqual } from 'node:util';

// These variants conserve the expected inventory. A dropped page or deliberately
// damaged observation is evaluated on its own, never as a stability regression.
const comparable = new Set([
  'sheet_first_order',
  'paper_first_order',
  'missing_first_paper_tag',
  'missing_last_sheet_tag',
  'untagged_all',
  'shuffle_17',
  'shuffle_73_untagged',
  'duplicate_sheet',
]);

// Drop run-local IDs and ordering. Keep per-region coverage, ownership and
// the separate signals from the intake list, candidate detail and saved item.
function signal(q) {
  return [
    q.n,
    q.stemOk,
    q.legacy,
    q.rawWork,
    q.passedWork,
    q.preselected,
    q.candidates,
    q.records,
    q.predictedWrong,
    q.flags,
    q.score,
    q.trace
      .map((t) => [
        t.part,
        t.verdict,
        t.unanswered,
        t.conflict,
        !!t.item,
        t.context,
        t.excerpt,
        t.title,
        t.source,
        t.fullStem,
        t.labelled,
        t.formal.length,
        t.paper.length,
        t.marks.length,
        t.figures.length,
      ])
      .sort(),
    q.saved
      .map((t) => [
        t.pages.slice().sort(),
        t.formal.length,
        t.draft.length,
        t.marked.length,
        t.labelled,
        t.images,
        t.excerpt,
        t.stem,
        t.judgment,
      ])
      .sort(),
    q.area.map((a) => [
      a.id,
      a.status,
      a.owners?.slice().sort(),
      a.paired,
      a.shown,
      a.filed,
      a.exact,
      a.content,
      a.safe,
      a.endToEnd,
      a.coverage,
    ]),
    q.leaves,
  ];
}

export function compareScenarios(results) {
  const base = results.find((r) => r.scenario === 'tagged_all');
  if (!base) return;
  const baseline = new Map(base.questions.map((q) => [q.n, signal(q)]));
  const metrics = ['rawWork', 'linkRecall', 'visibleWork', 'filedWork', 'redWrong', 'extraRecords'];
  for (const result of results) {
    if (!comparable.has(result.scenario)) continue;
    result.changedQuestions = result.questions
      .filter((q) => !isDeepStrictEqual(baseline.get(q.n), signal(q)))
      .map((q) => q.n);
    result.deltas = Object.fromEntries(
      metrics.map((key) => [key, (result.counts[key]?.[0] ?? 0) - (base.counts[key]?.[0] ?? 0)]),
    );
  }
}
