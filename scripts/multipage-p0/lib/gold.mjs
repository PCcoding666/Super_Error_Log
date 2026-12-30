import { isDeepStrictEqual } from 'node:util';
import { check, uniq, validBox } from './common.mjs';

const types = ['stem', 'figure', 'work', 'drawing', 'draft', 'mark', 'correction', 'template', 'blank'];
export const formal = (k) => k === 'work' || k === 'drawing';
export const earnedRegion = (e, earned) =>
  e.kind === 'mark' &&
  !e.optional &&
  !e.part &&
  e.markValue != null &&
  !e.markValue.startsWith('-') &&
  Number(e.markValue) === earned;
export const partOf = (p, root) => !root || p === root || p.startsWith(root + '.');
export const sameSet = (x, y) => isDeepStrictEqual([...new Set(x)].sort(), [...new Set(y)].sort());
const positive = /^[1-9]\d*(?:\.[1-9]\d*)*$/;
const states = ['answered', 'partial', 'unanswered', 'uncertain'];

// Verify an independent page-by-page index. A missing question, missing
// continuation or deleted answer region cannot shrink both denominators.
function checkIndex(pages, questions) {
  for (const page of pages) {
    const numbers = page.questions;
    const tag = page.id + '.questions';
    check(
      Array.isArray(numbers) && numbers.length === uniq(numbers).length && numbers.every(Number.isSafeInteger),
      tag + '.invalid_index',
    );
    const relevant = page.side === 'paper' ? ['stem'] : ['work', 'drawing', 'blank'];
    const annotated = questions.filter((q) =>
      q.evidence.some((e) => e.page === page.id && !e.optional && relevant.includes(e.kind)),
    );
    check(
      sameSet(
        numbers,
        annotated.map((q) => q.n),
      ),
      tag + '.inventory_mismatch',
    );
  }
}

// Never derive the expected inventory from what the extractor happened to find.
export function goldFor(doc, scenarios) {
  const order = doc.pages.map((p) => p.id);
  const side = Object.fromEntries(doc.pages.map((p) => [p.id, p.side]));
  check(doc.unmarked === undefined || typeof doc.unmarked === 'boolean', 'bad_unmarked');
  const exclusions = doc.exclusions ?? [];
  check(
    Array.isArray(exclusions) &&
      exclusions.length <= 512 &&
      exclusions.every(
        (e) => order.includes(e.page) && validBox(e.box) && ['aggregate', 'identity', 'margin'].includes(e.kind),
      ),
    'bad_exclusion',
  );
  const qs = doc.questions;
  check(
    Array.isArray(qs) && qs.length > 0 && qs.length <= 300 && uniq(qs.map((q) => q.n)).length === qs.length,
    'invalid_question_inventory',
  );
  const questions = qs.map((q, i) => {
    const tag = 'questions[' + i + ']';
    check(
      Number.isSafeInteger(q.n) && q.n > 0 && q.n <= 9999 && ['long', 'choice', 'fill'].includes(q.type),
      tag + '.n/type',
    );
    check(
      q.parts &&
        typeof q.parts === 'object' &&
        !Array.isArray(q.parts) &&
        Array.isArray(q.evidence) &&
        q.evidence.length <= 512,
      tag + '.parts/evidence',
    );
    const keys = Object.keys(q.parts);
    check(keys.length > 0, tag + '.empty_parts');
    for (const [part, state] of Object.entries(q.parts)) {
      check(
        ((part === '' && keys.length === 1) || positive.test(part)) && !keys.some((k) => k !== part && partOf(k, part)),
        tag + '.non_leaf_part',
      );
      check(states.includes(state), tag + '.state');
    }
    const wrongParts = q.wrongParts ?? [];
    check(
      ['wrong', 'red', 'knownRight'].every((k) => q[k] === undefined || typeof q[k] === 'boolean') &&
        !(q.wrong && q.knownRight) &&
        (!q.red || q.wrong),
      tag + '.verdict',
    );
    check(
      Array.isArray(wrongParts) &&
        uniq(wrongParts).length === wrongParts.length &&
        (!wrongParts.length || q.wrong) &&
        wrongParts.every((p) => typeof p === 'string' && keys.some((k) => partOf(k, p))),
      tag + '.wrongParts',
    );
    if (q.score != null) {
      const { earned, total, basis } = q.score;
      check(
        Number.isFinite(earned) &&
          Number.isFinite(total) &&
          earned >= 0 &&
          total > 0 &&
          earned <= total &&
          ['written', 'slip', 'deduction', 'tick', 'inferred'].includes(basis),
        tag + '.score',
      );
    }
    const seen = new Set();
    const evidence = q.evidence.map((e, j) => {
      const id = 'q' + q.n + 'e' + (j + 1);
      check(
        types.includes(e.kind) &&
          order.includes(e.page) &&
          validBox(e.box) &&
          typeof e.part === 'string' &&
          keys.some((k) => partOf(k, e.part)),
        id + '.invalid_evidence',
      );
      check(e.optional === undefined || typeof e.optional === 'boolean', id + '.optional');
      if (['work', 'drawing', 'blank', 'template'].includes(e.kind))
        check(side[e.page] === 'answer_sheet', id + '.expected_sheet');
      if (['stem', 'draft', 'figure'].includes(e.kind)) check(side[e.page] === 'paper', id + '.expected_paper');
      if (e.kind === 'correction' || e.ink !== undefined)
        check(['red', 'blue', 'unknown'].includes(e.ink), id + '.ink');
      if (e.value != null)
        check(
          e.kind === 'work' && q.type === 'choice' && typeof e.value === 'string' && /^[A-D]$/.test(e.value),
          id + '.choice_value',
        );
      if (e.symbol != null)
        check(
          e.markValue == null && e.kind === 'mark' && ['tick', 'circle', 'cross'].includes(e.symbol),
          id + '.mark_symbol',
        );
      if (e.markValue != null)
        check(
          e.kind === 'mark' && typeof e.markValue === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(e.markValue),
          id + '.mark_value',
        );
      if (e.markTotal !== undefined)
        check(
          e.part &&
            e.markValue != null &&
            !e.markValue.startsWith('-') &&
            Number.isFinite(e.markTotal) &&
            e.markTotal > 0 &&
            Number(e.markValue) <= e.markTotal &&
            (q.score == null || e.markTotal <= q.score.total),
          id + '.invalid_part_total',
        );
      if (e.tokens !== undefined)
        check(
          Array.isArray(e.tokens) && e.tokens.length > 0 && e.tokens.every((t) => typeof t === 'string' && t.trim()),
          id + '.tokens',
        );
      if (e.inkAnchor !== undefined) check(typeof e.inkAnchor === 'string' && e.inkAnchor.trim(), id + '.inkAnchor');
      const signature = [e.page, e.kind, e.part, ...e.box].join('/');
      check(!seen.has(signature), id + '.repeated_evidence');
      seen.add(signature);
      // Explicit allowlist: an input cannot set internal ids, ignore, or ownership.
      const { page, kind, part, box, optional, value, symbol, markValue, markTotal, tokens, ink, inkAnchor } = e;
      return {
        id,
        n: q.n,
        page,
        kind,
        part,
        box,
        optional,
        value,
        symbol,
        markValue,
        markTotal,
        tokens,
        ink,
        inkAnchor,
      };
    });
    const required = evidence.filter((e) => !e.optional);
    check(
      required.some((e) => e.kind === 'stem'),
      tag + '.missing_stem',
    );
    check(!q.red || required.some((e) => e.kind === 'mark' && side[e.page] === 'answer_sheet'), tag + '.missing_mark');
    for (const [p, state] of Object.entries(q.parts)) {
      const leaf = required.filter((e) => partOf(p, e.part));
      if (state === 'answered' || state === 'partial')
        check(
          leaf.some((e) => formal(e.kind)),
          tag + '.work_required',
        );
      if (state === 'unanswered')
        check(
          leaf.some((e) => e.kind === 'blank' && e.part === p) && !leaf.some((e) => formal(e.kind) && e.part === p),
          tag + '.blank_requires_review',
        );
    }
    if (q.type === 'choice')
      check(
        required.every((e) => e.kind !== 'work' || e.value),
        tag + '.missing_choice_value',
      );
    if (q.score?.basis === 'written')
      check(
        required.some((e) => earnedRegion(e, q.score.earned)),
        tag + '.written_score_without_area',
      );
    const score = q.score ? { earned: q.score.earned, total: q.score.total, basis: q.score.basis } : undefined;
    return {
      n: q.n,
      type: q.type,
      wrong: !!q.wrong,
      knownRight: !!q.knownRight,
      red: !!q.red,
      wrongParts,
      score,
      parts: q.parts,
      evidence,
    };
  });
  checkIndex(doc.pages, questions);
  if (doc.unmarked)
    check(
      questions.every((q) => !q.red && !q.evidence.some((e) => e.kind === 'mark' && !e.optional)),
      'unmarked_with_mark',
    );
  return {
    caseId: 'local',
    exam: 'local',
    canonical: true,
    order,
    printedPage: Object.fromEntries(doc.pages.map((p) => [p.id, p.printedPage ?? null])),
    side,
    scenarios,
    questions,
    exclusions,
    distractors: [],
    boundary: [],
    negatives: doc.unmarked === true,
  };
}
