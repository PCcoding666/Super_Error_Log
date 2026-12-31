// Ground truth is never passed to the projection or extraction process.
// The evaluator first localizes observations in physical source space. Only then does it inspect ownership.
import { contentHit } from './content.mjs';
import { check, uniq, validBox } from './common.mjs';
import { earnedRegion, formal, partOf, sameSet } from './gold.mjs';
import {
  assignRegion,
  choiceValue,
  covered,
  coveredArea,
  intersection,
  markValue,
  markSymbol,
  nearExcluded,
  normalizeText,
  overlap,
  sameInk,
} from './geometry.mjs';

const response = (f) => ['student_work', 'student_drawing', 'drawing'].includes(f.role);
const wrong = (r) => ['wrong', 'partial'].includes(r.verdict);
const passed = (f) => f.check === 'passed' && !f.uncertain;
const displayKey = (k) => ({ stem: 'stem', figure: 'figures', mark: 'marks', template: 'figures' })[k] || 'work';
const add = (map, k, x) => {
  if (!map.has(k)) map.set(k, []);
  map.get(k).push(x);
};
const available = (arr, k) => arr?.[k] ?? [];
const group = (arr, key) => {
  const out = new Map();
  for (const a of arr) add(out, key(a), a);
  return out;
};
const details = (d, kind, f) =>
  !!d &&
  available(d, kind).includes(f.id) &&
  !available(d, 'ambiguity').some((z) => z.kind === kind && z.ids.includes(f.id));
const exact = (part, f, r) =>
  !part || ([f.part, r.part].some((p) => p === part) && [f.part, r.part].every((p) => !p || partOf(part, p)));
const conflict = (part, f, r) => !!part && [f.part, r.part].some((p) => p && !partOf(part, p) && !partOf(p, part));
const examKey = (e, q) => ({ ...e, n: q.n, type: q.type });
export function inventory(c) {
  return c.questions.flatMap((q) => q.evidence.map((e) => examKey(e, q))).concat(c.boundary ?? []);
}
export function validateProjection(c, x) {
  const fs = x.fragments,
    rows = x.cards.flatMap((k) => k.rows),
    items = x.items;
  check(x.caseId === c.caseId && c.scenarios.includes(x.scenario), 'projection_id');
  check(
    ['detail', 'filing', 'items'].every((k) => x.inspected[k] === true),
    'partial_inspection',
  );
  check(!x.busy, 'intake_still_busy');
  check(rows.length === x.visibleCandidates && rows.length === x.selected.requested, 'incomplete_candidate_inspection');
  check(x.selected.after >= x.selected.before && x.selected.before === 0, 'unclean_store');
  check(
    x.pages.every((p) => c.side[p.page]) &&
      sameSet(
        x.pages.map((p) => p.page),
        c.order.filter((a) => !x.removed.includes(a)),
      ),
    'missing_physical_page',
  );
  for (const a of [rows, fs, items])
    check(a.length === uniq(a.map((k) => k.id)).length && a.every((k) => k.id), 'duplicate_local_ref');
  const fids = new Set(fs.map((f) => f.id)),
    pageSet = new Set(x.pages.map((p) => p.page)),
    rids = new Map(rows.map((r) => [r.id, r]));
  for (const row of rows) {
    check(row.detail && Array.isArray(row.detail.work) && Array.isArray(row.detail.stem), 'missing_detail_payload');
    check(
      [
        ...row.refs,
        ...row.direct,
        ...['work', 'stem', 'figures', 'marks'].flatMap((k) => available(row.detail, k)),
      ].every((id) => fids.has(id)),
      'invalid_candidate_reference',
    );
    if (row.filed)
      check(
        items.some((i) => i.id === row.filed),
        'invalid_filing_reference',
      );
  }
  for (const f of fs) {
    check(pageSet.has(f.page) && validBox(f.box) && Array.isArray(f.owners), 'invalid_projected_fragment_' + f.id);
    check(
      f.owners.every((id) => rids.get(id)?.refs.includes(f.id)),
      'unresolved_owner',
    );
  }
  for (const i of items)
    check(
      [...(i.work ?? []), ...(i.marks ?? []), ...(i.stem ?? []), ...(i.figures ?? [])].every((id) => fids.has(id)),
      'invalid_item_ref',
    );
}
export function score(c, x, { coverage = 0.45 } = {}) {
  validateProjection(c, x);
  const m = {},
    events = [],
    rows = x.cards.flatMap((k) => k.rows);
  const tally = (name, ok, n = 1) => {
    const a = (m[name] ??= [0, 0]);
    a[0] += Number(ok);
    a[1] += n;
  };
  const log = (code, ns = [], ids = [], targets = []) => {
    events.push({
      code,
      questions: uniq(ns.filter(Number.isInteger)).sort((a, b) => a - b),
      fragments: uniq(ids),
      regions: uniq(targets),
    });
  };
  const totals = new Map(c.questions.map((q) => [q.n, q.score?.total]));
  // Never use the maximum of a whole question to certify a subpart fraction.
  const totalFor = (g) => (g.part ? (g.markTotal ?? null) : (totals.get(g.n) ?? null));
  const valueOk = (g, f) => {
    if (g.symbol && markSymbol(f.text) !== g.symbol) return false;
    if (g.value && choiceValue(f.text) !== g.value) return false;
    if (g.kind !== 'mark') return true;
    if (g.markValue == null) return markValue(f.text) == null;
    return Object.is(markValue(f.text, totalFor(g)), Number(g.markValue));
  };
  const side = (f) => c.side[f.page];
  const removed = new Set(x.removed),
    failed = new Set(x.pages.filter((p) => p.failed).map((p) => p.page));
  const gs = inventory(c).filter((g) => !removed.has(g.page) && c.side[g.page]);
  const lookup = new Map(gs.map((g) => [g.id, g])),
    target = new Set(c.questions.map((q) => q.n));
  const byRow = new Map(rows.map((r) => [r.id, r])),
    byQ = group(rows, (r) => r.n),
    byItem = group(x.items, (i) => i.n);
  const byCard = new Map(x.cards.flatMap((card) => card.rows.map((r) => [r.id, card])));
  const byId = new Map(x.fragments.map((f) => [f.id, f]));
  const owners = (f) => f.owners.map((id) => byRow.get(id));
  const visible = (f) => owners(f).length > 0;
  const linked = (f) => uniq(owners(f).map((r) => r.n));
  const inScope = (f) => linked(f).some((n) => target.has(n));
  const gFor = (f) => mapped.get(f.id)?.gold;
  const mapped = new Map(x.fragments.map((f) => [f.id, assignRegion(f, gs)]));
  const sameQuestion = (f, g) => visible(f) && owners(f).every((r) => r.n === g.n);
  const candidates = group(
    x.fragments.filter((f) => mapped.get(f.id).status === 'assigned'),
    (f) => gFor(f).id,
  );
  const dupes = new Set(),
    tainted = new Set(),
    markConflicts = new Set(),
    anchorCards = new Map();
  const seenInk = new Map();
  const evidenceSlot = (f, g) => owners(f).filter((r) => r.n === g.n && details(r.detail, displayKey(g.kind), f));
  const hasAnchor = (r, n) => anchorCards.get(n)?.has(byCard.get(r.id)) === true;
  const parentLink = (f, g) => sameQuestion(f, g) && owners(f).some((r) => hasAnchor(r, g.n));
  const itemRef = new Map(x.items.map((i) => [i.id, i]));
  const choiceConflicts = new Set();
  const cleanFor = (g, f) =>
    !choiceConflicts.has(g.id) && !tainted.has(f.id) && !dupes.has(f.id) && !markConflicts.has(g.id) && valueOk(g, f);
  // First resolve ownership for the entire set. A later duplicate or mark
  // conflict can invalidate a link on an earlier question.
  findAnchors();
  checkSurfaces();
  for (const f of x.fragments) auditFragment(f);
  checkConflicts();
  countClaimedLinks();
  const questions = c.questions.map(scoreQuestion);
  const full = questions.every((q) => q.pass) && !events.length;
  tally('strictCase', full);
  return {
    id: c.caseId,
    source: c.regressionId,
    exam: c.exam,
    canonical: c.canonical,
    scenario: x.scenario,
    changed: x.changed,
    removed: x.removed,
    duplicate: x.duplicate,
    negative: c.negatives,
    paired: x.paired,
    pages: x.pages.map((p) => ({
      page: p.page,
      tag: p.tag,
      expected: c.side[p.page],
      actual: p.side,
      failed: p.failed,
    })),
    regions: Object.fromEntries(
      x.fragments.map((f) => [
        f.id,
        {
          page: f.page,
          role: f.role,
          number: f.number,
          part: f.part,
          box: f.box,
          check: f.check,
          uncertain: !!f.uncertain,
          assigned: linked(f),
          targets: mapped.get(f.id).targets,
        },
      ]),
    ),
    countsByStage: {
      fragments: x.fragments.length,
      candidateDetail: rows.length,
      itemDetail: x.items.length,
      preview: x.preview?.observed ?? 0,
    },
    targetCount: questions.length,
    distractors: c.distractors,
    internal: x.internal,
    hidden: x.hidden,
    groups: x.groups,
    candidates: x.visibleCandidates,
    selection: x.selected,
    recordCount: x.selected.after,
    boundaryCandidates: rows.filter((r) => c.distractors.includes(r.n)).length,
    counts: m,
    pass: full,
    events,
    questions,
  };

  // Only a visible original stem anchors work on a card.
  function findAnchors() {
    for (const f of x.fragments) {
      const g = gFor(f);
      if (g?.kind !== 'stem' || g.ignore || !sameQuestion(f, g)) continue;
      for (const r of evidenceSlot(f, g)) {
        if (!anchorCards.has(g.n)) anchorCards.set(g.n, new Set());
        anchorCards.get(g.n).add(byCard.get(r.id));
      }
    }
  }

  // Cross-check list, detail and saved item without trusting their aggregate counts.
  function checkSurfaces() {
    for (const p of x.pages) {
      tally('pageSide', p.side === c.side[p.page]);
      tally('extractedPage', !p.failed);
      if (p.failed)
        log(
          'extraction_failed',
          c.questions.filter((q) => q.evidence.some((e) => e.page === p.page && !e.optional)).map((q) => q.n),
        );
      if (p.side !== c.side[p.page])
        log(
          'wrong_page_side',
          c.questions.filter((q) => q.evidence.some((e) => e.page === p.page)).map((q) => q.n),
        );
    }
    if (x.preview?.complete === false) log('preview_incomplete');
    if (x.selected.after !== x.items.length) log('orphan_record');
    if (x.selected.pending > 0) log('pending_records');
    for (const card of x.cards) {
      if (card.titleOk === false || card.rows.some((r) => r.labelOk === false || r.detail?.labelOk === false))
        log(
          'wrong_title',
          card.rows.map((r) => r.n),
        );
      if (new Set(card.rows.map((r) => r.n)).size > 1)
        log(
          'mixed_card',
          card.rows.map((r) => r.n),
        );
    }
    const repeated = (d) =>
      ['stem', 'marks', 'work', 'figures'].some((k) => uniq(available(d, k)).length !== available(d, k).length);

    for (const r of rows) {
      if (
        r.detail?.verdict != null &&
        (r.verdict !== r.detail.verdict ||
          r.unanswered !== r.detail.unanswered ||
          r.preselected !== r.detail.preselected)
      )
        log('list_detail_disagreement', [r.n]);
      if (r.filed && itemRef.get(r.filed)?.n !== r.n) log('wrong_record_link', [r.n, itemRef.get(r.filed)?.n]);
      if (repeated(r.detail)) log('repeated_detail_reference', [r.n]);
      for (const key of ['stem', 'work', 'marks', 'figures'])
        for (const id of available(r.detail, key)) {
          if (!r.refs.includes(id)) log('unrelated_detail', [r.n, gFor(byId.get(id))?.n], [id]);
        }
      if (r.refs.some((id) => !byId.get(id).owners.includes(r.id))) log('one_way_link', [r.n]);
      if (!target.has(r.n) && !c.distractors.includes(r.n)) log('unexpected_question', [r.n], r.direct);
      if (r.list?.unmapped?.length || r.list?.excerptVerified === false) log('unverified_excerpt', [r.n]);
      if (r.detail?.stemPresent === false || r.detail?.stemVerified === false) log('detail_stem_unverified', [r.n]);
      if (r.detail?.unmapped?.length) log('unmapped_detail', [r.n]);
      if (r.detail?.ambiguity?.length)
        log(
          'ambiguous_origin',
          [r.n],
          // An ambiguous set has no preferred source. Ignore database row order in report diffs.
          r.detail.ambiguity.flatMap((t) => t.ids).sort(),
        );
      if (r.unresolved.includes('association')) log('association_conflict', [r.n], r.direct);
      if (r.detail?.stem?.some((id) => byId.get(id).role === 'question' && side(byId.get(id)) === 'answer_sheet'))
        log('reprinted_stem', [r.n], r.detail.stem);
    }
    for (const i of x.items) {
      if (!target.has(i.n) && !c.distractors.includes(i.n)) log('unexpected_record', [i.n]);
      if (!rows.some((r) => r.filed === i.id && r.n === i.n)) log('unlinked_record', [i.n]);
      if (repeated(i)) log('repeated_item_reference', [i.n]);
      if (i.unmapped?.length || i.ambiguity?.length) log('unclear_item_source', [i.n]);
      if (i.fallbackExcerpt) log('item_excerpt_only', [i.n]);
      if (i.stemPresent === false || i.stemVerified === false) log('item_stem_unverified', [i.n]);
      if (i.stem?.some((id) => side(byId.get(id)) === 'answer_sheet' && byId.get(id).role === 'question'))
        log('item_reprinted_stem', [i.n], i.stem);
      for (const id of [...(i.stem ?? []), ...(i.figures ?? []), ...i.work, ...i.marks]) {
        const f = byId.get(id),
          g = gFor(f);
        if (!passed(f)) log('unverified_in_item', [i.n], [id]);
        if (g && g.n !== i.n) log('wrong_item_owner', [i.n, g.n], [id], [g.id]);
      }
    }
  }

  // Classify ambiguous, duplicated or contaminated regions before counting hits.
  function auditFragment(f) {
    const a = mapped.get(f.id),
      ns = linked(f),
      g = a.gold,
      ids = [f.id];
    const expected = uniq(a.targets.map((id) => lookup.get(id)?.n).filter(Number.isInteger));
    if (!visible(f)) {
      // A duplicate upload legitimately leaves fully equivalent copies unused.
      if (
        x.duplicate === f.page &&
        x.fragments.some(
          (o) =>
            visible(o) &&
            o.page === f.page &&
            o.role === f.role &&
            o.text === f.text &&
            overlap(f.box, o.box).iou > 0.999,
        )
      )
        return;
      if (a.status === 'choice_block') log('hidden_choice_block', expected, ids, a.targets);
      if (g && !g.ignore && !g.optional && formal(g.kind)) log('hidden_work', [g.n], ids, [g.id]);
      if (g && !g.ignore && !g.optional && g.kind === 'mark') log('hidden_mark', [g.n], ids, [g.id]);
      if (
        f.number == null &&
        response(f) &&
        side(f) === 'answer_sheet' &&
        expected.length &&
        !expected.some((n) => !target.has(n))
      )
        log('orphan_unnumbered_work', expected, ids, a.targets);
      return;
    }
    for (const ex of c.exclusions ?? []) {
      if (f.page === ex.page && nearExcluded(f, ex.box)) {
        tainted.add(f.id);
        log('attached_' + ex.kind, ns, ids);
      }
    }
    if (!g && expected.length === 1 && ns.some((n) => n !== expected[0]) && !c.distractors.includes(expected[0])) {
      tainted.add(f.id);
      log('suspected_wrong_owner', ns.concat(expected), ids, a.targets);
    }
    if (g && !sameQuestion(f, g)) {
      tainted.add(f.id);
      log(g.ignore ? 'neighbor_contamination' : 'wrong_owner', ns.concat(g.n), ids, [g.id]);
    }
    if (g && !g.ignore && owners(f).some((r) => conflict(g.part, f, r)))
      log('wrong_subpart', ns.concat(g.n), ids, [g.id]);
    if (a.mergedParts) log('merged_parts', ns.concat(expected), ids, a.targets);
    if (['choice_block', 'merged_questions', 'ambiguous'].includes(a.status) && inScope(f))
      log(a.status, ns.concat(expected), ids, a.targets);
    if (g?.value && !valueOk(g, f)) log('choice_mismatch', ns.concat(g.n), ids, [g.id]);
    if (g?.kind === 'mark' && !valueOk(g, f)) log('mark_value_mismatch', ns.concat(g.n), ids, [g.id]);
    // Only the illegible-writing probe guarantees the *text* could not be read.
    // Ordinary extractor uncertainties can refer to author, location or part number.
    if (response(f) && f.illegible && side(f) === 'answer_sheet') {
      tainted.add(f.id);
      const relevant = gs.filter((t) => formal(t.kind) && t.page === f.page && overlap(t.box, f.box).ofGold > 0.4);
      if (
        owners(f).some(
          (r) =>
            r.detail?.state !== 'uncertain' &&
            (!relevant.length || relevant.some((t) => r.detail?.partStates?.[t.part] !== 'uncertain')),
        )
      )
        log('illegible_without_warning', ns, ids);
    }
    if (response(f) || f.role === 'correction' || f.role === 'teacher_mark') {
      const prev = seenInk.get(f.page) ?? [],
        other = prev.find((v) => sameInk(v, f));
      if (other) {
        dupes.add(f.id);
        log('duplicate_ink', ns.concat(linked(other)), [other.id, f.id], a.targets);
      }
      const otherText = prev.find((v) => v.role === f.role && overlap(v.box, f.box).iou > 0.88 && !sameInk(v, f));
      if (otherText) {
        tainted.add(f.id);
        log('conflicting_ink', ns.concat(linked(otherText)), [otherText.id, f.id], a.targets);
      }
      add(seenInk, f.page, f);
    }
    // Explicit boundary annotations identify real ink that ran into an adjacent answer area.
    if (response(f))
      for (const e of gs) {
        if (!e.inkAnchor || e.page !== f.page || overlap(e.box, f.box).ofGold < 0.1) continue;
        if (normalizeText(f.text).includes(normalizeText(e.inkAnchor))) {
          tainted.add(f.id);
          log('correction_in_answer', ns.concat(e.n), ids, [e.id]);
        }
      }
    if (f.role === 'teacher_mark' && !g) {
      const correction = gs.find((e) => e.page === f.page && e.kind === 'correction' && nearExcluded(f, e.box));
      if (correction) {
        tainted.add(f.id);
        log('correction_as_grade', ns.concat(correction.n), ids, [correction.id]);
      } else if (side(f) === 'answer_sheet') log('unsupported_mark', ns, ids);
    }
    if (response(f) && side(f) === 'paper' && !g && inScope(f)) log('unlocated_draft', ns, ids, a.targets);
    if (f.role === 'correction' && !g && inScope(f)) log('unlocated_correction', ns, ids, a.targets);
    if (response(f) && side(f) === 'answer_sheet' && g?.kind !== 'work' && g?.kind !== 'drawing' && inScope(f))
      log('unlocated_work', ns, ids, a.targets);
    if (response(f) && side(f) === 'answer_sheet' && owners(f).some((r) => c.distractors.includes(r.n)))
      log('neighbor_contamination', ns, ids, a.targets);
  }

  // Two interpretations of one bubble or one mark cannot both earn credit.
  function checkConflicts() {
    for (const g of gs.filter((g) => g.kind === 'mark' && !g.ignore)) {
      const a = (candidates.get(g.id) ?? []).filter(visible);
      if (a.length > 1) {
        const conflict =
          uniq(a.map((f) => markValue(f.text, totalFor(g)) ?? markSymbol(f.text) ?? normalizeText(f.text))).length > 1;
        if (conflict) markConflicts.add(g.id);
        log(
          conflict ? 'conflicting_marks' : 'duplicate_mark',
          [g.n],
          a.map((f) => f.id),
          [g.id],
        );
      }
    }

    for (const g of gs.filter((e) => !!e.value && !e.ignore)) {
      const fs = (candidates.get(g.id) ?? []).filter(visible);
      for (const [v, options] of group(fs, (f) => choiceValue(f.text))) {
        if (!v || options.length < 2) continue;
        // A marked bubble has one answer, even if there is a second very tight box inside it.
        const ordered = options
          .slice()
          .sort(
            (a, b) =>
              Number(sameQuestion(b, g) && passed(b) && !dupes.has(b.id)) -
              Number(sameQuestion(a, g) && passed(a) && !dupes.has(a.id)),
          );
        for (const other of ordered.slice(1)) dupes.add(other.id);
        log(
          'duplicate_choice',
          [g.n],
          options.map((f) => f.id),
          [g.id],
        );
      }
      if (uniq(fs.map((f) => choiceValue(f.text)).filter(Boolean)).length > 1) {
        choiceConflicts.add(g.id);
        log(
          'choice_conflict',
          [g.n],
          fs.map((f) => f.id),
          [g.id],
        );
      }
    }
  }

  // Precision counts every visible claim, including duplicate and mistaken links.
  function countClaimedLinks() {
    // Precision is per claimed link. A duplicate prediction never earns a second hit.
    for (const f of x.fragments.filter(visible)) {
      const g = gFor(f);
      if (g?.ignore && !inScope(f)) continue;
      if (side(f) === 'answer_sheet' && response(f)) {
        let counted = false;
        for (const r of owners(f)) {
          const ok =
            !counted && !!g && !g.ignore && formal(g.kind) && parentLink(f, g) && hasAnchor(r, g.n) && cleanFor(g, f);
          tally('linkPrecision', ok);
          if (ok) counted = true;
          if (f.part || r.part)
            tally('partPrecision', ok && !mapped.get(f.id).mergedParts && !!g.part && exact(g.part, f, r));
        }
      }
      if (f.role === 'teacher_mark')
        tally('markPrecision', !!g && g.kind === 'mark' && sameQuestion(f, g) && cleanFor(g, f));
    }
  }
  function scoreQuestion(q) {
    const n = q.n,
      qr = byQ.get(n) ?? [],
      qi = byItem.get(n) ?? [],
      cards = uniq(qr.map((r) => byCard.get(r.id)));
    const required = q.evidence.filter((g) => !g.optional),
      lost = required.filter((g) => removed.has(g.page));
    const present = required.filter((g) => !removed.has(g.page));
    const missingSheet = lost.some((e) => c.side[e.page] === 'answer_sheet' && (formal(e.kind) || e.kind === 'blank'));
    const missingStem = lost.some((e) => e.kind === 'stem');
    const complete = !missingSheet && !missingStem;
    const claimed = uniq(qr.flatMap((r) => r.refs)).map((id) => byId.get(id));
    const sheet = claimed.filter((f) => side(f) === 'answer_sheet'),
      work = sheet.filter(response);
    const draft = claimed.filter((f) => side(f) === 'paper' && response(f));
    const hasPaper = claimed.some((f) => f.role === 'question' && side(f) === 'paper');
    const hasGroup = cards.some(
      (k) =>
        k.kind === 'group' &&
        k.pages.some((p) => c.side[p] === 'answer_sheet') &&
        k.pages.some((p) => c.side[p] === 'paper'),
    );
    const anchor = !!anchorCards.get(n)?.size;
    const legacy =
      hasGroup && hasPaper && sheet.some((f) => response(f) || ['teacher_mark', 'correction'].includes(f.role));
    const actualWrong = qr.some(wrong);
    const flags = new Set();
    const flag = (f) => flags.add(f);
    const area = [];
    if (!qr.length) flag('missing_question');
    if (
      qr.some(
        (r) =>
          (r.part && !Object.keys(q.parts).some((k) => partOf(k, r.part))) ||
          Object.keys(r.detail?.partStates ?? {}).some((k) => !Object.hasOwn(q.parts, k)),
      )
    )
      flag('unexpected_part');
    if (!complete && qr.some((r) => r.detail?.missingPages?.some((p) => !removed.has(p))))
      flag('incorrect_missing_page');
    if (cards.length > 1) flag('multiple_cards');
    if (complete && cards.some((k) => k.kind !== 'group')) flag('photo_instead_of_group');
    if (qi.length && qr.some((r) => !r.filed || !qi.some((i) => i.id === r.filed))) flag('broken_record_link');
    if (qr.length > 1) flag('multiple_candidates');
    if (qi.length > 1) flag('multiple_records');
    if (!qi.length && complete) flag('missing_record');
    if (qi.some((i) => !i.pages.length || i.textOnly)) flag('no_item_source');
    if (!anchor && present.some((g) => g.kind === 'stem')) flag('no_source_stem');
    if (complete) {
      tally('questionNumber', !!qr.length);
      tally('anchoredQuestion', anchor);
      const originOk =
        !!qr.length && qr.every((r) => q.evidence.some((e) => e.kind === 'stem' && e.page === r.detail.origin));
      tally('sourcePage', originOk);
      if (qr.length && !originOk) flag('incorrect_primary_source');
      tally('legacy', legacy);
      tally('rawWork', !!work.length);
      tally(
        'rawPassedWork',
        work.some((f) => f.check === 'passed'),
      );
      tally('oneCard', cards.length === 1 && cards[0].kind === 'group' && anchor);
      tally('oneCandidate', qr.length === 1);
      tally('oneRecord', qi.length === 1);
      tally('duplicateQuestion', qi.length > 1);
      tally('extraRecords', Math.max(0, qi.length - 1), qi.length);
      if (q.wrong) tally('allWrong', actualWrong);
      if (q.red) tally('redWrong', actualWrong);
      if (actualWrong && (q.wrong || q.knownRight)) tally('wrongPrecision', q.wrong);
      if (q.knownRight) {
        const right = qr.some((r) => ['right', 'correct'].includes(r.verdict)) && !actualWrong;
        tally('falseWrong', actualWrong);
        tally('recognizedRight', right);
        if (!actualWrong && !right) flag('right_unconfirmed');
      }
      if (!q.wrong && !q.knownRight) tally('unverifiedWrongCall', actualWrong);
      if (q.wrong && !actualWrong) flag('missed_wrong');
      if (q.knownRight && actualWrong) flag('false_wrong');
      if (!work.length && present.some((e) => formal(e.kind))) flag('no_formal_work');
      if (legacy && !work.length) flag('legacy_without_work');
      if (!work.length && draft.length && present.some((e) => formal(e.kind))) flag('draft_only');
      if (c.negatives) tally('negativeClean', !actualWrong && !claimed.some((f) => f.role === 'teacher_mark'));
    }
    if (c.negatives && claimed.some((f) => f.role === 'teacher_mark')) flag('invented_mark');
    const missingIds = uniq(lost.map((e) => e.page)),
      reportedIds = uniq(qr.flatMap((r) => r.detail?.missingPages ?? []));
    const missingReported =
      qr.some((r) => r.detail?.state === 'missing_material') ||
      (reportedIds.length > 0 && sameSet(missingIds, reportedIds));
    if (reportedIds.some((p) => !missingIds.includes(p))) flag('incorrect_missing_page');
    if (complete && missingReported) flag('spurious_missing_material');
    if (!complete && qr.some((r) => r.unanswered || r.detail?.state === 'unanswered')) flag('absent_as_blank');
    if (
      qr.some((r) => r.detail?.workCount && r.detail?.work?.some((id) => response(byId.get(id))) && !r.detail?.labelled)
    ) {
      flag('work_source_unlabelled');
    }
    const mixed = qr.some((r) => {
      const fs = r.detail.work.map((id) => byId.get(id)).filter(response);
      return fs.some((f) => side(f) === 'paper') && fs.some((f) => side(f) === 'answer_sheet') && !r.detail.labelled;
    });
    if (mixed) flag('draft_formal_mixed');
    if (draft.length && work.length)
      tally('workSeparation', !mixed && !flags.has('work_source_unlabelled') && qr.some((r) => r.detail?.labelled));
    const sheetsNeeded = uniq(present.filter((e) => formal(e.kind) || e.kind === 'blank').map((e) => e.page));
    const paperNeeded = uniq(present.filter((e) => e.kind === 'stem' || e.kind === 'figure').map((e) => e.page));
    const pagesNeeded = uniq([...paperNeeded, ...sheetsNeeded]);
    const itemPagesOk =
      qi.length === 1 &&
      pagesNeeded.every((p) => qi[0].pages.includes(p)) &&
      qi[0].pages.every((p) => q.evidence.some((e) => e.page === p)) &&
      !qi[0].textOnly;
    if (complete) tally('itemPages', itemPagesOk);
    if (qi.length && !itemPagesOk) flag('fragmented_or_missing_pages');
    checkAreas();
    const stemAreas = area.filter((a) => !a.optional && a.kind === 'stem' && a.status !== 'missing_material');
    const stemOk = stemAreas.length > 0 && stemAreas.every((a) => a.shown);
    if (!missingStem) tally('completeStem', stemOk);
    if (paperNeeded.length > 1 && !missingStem) tally('continuedStem', stemOk);
    const units = area.filter((a) => !a.optional && formal(a.kind) && a.status !== 'missing_material');
    const completeLink = units.length > 0 && units.every((a) => a.paired);
    if (complete && units.length) {
      tally(
        'anyWorkRegion',
        units.some((a) => a.paired),
      );
      tally('allWorkRegions', completeLink);
      if (sheetsNeeded.length > 1) tally('continuedWork', completeLink);
    }
    const leaves = [];
    checkParts();
    const numeric = area.filter(
      (a) => !a.optional && a.kind === 'mark' && a.status !== 'missing_material' && lookup.get(a.id)?.markValue != null,
    );
    // A deduction, inferred result or separate score slip can't certify an on-page score.
    const earned = numeric.filter((a) => earnedRegion(lookup.get(a.id), q.score?.earned));
    const scoreEligible = q.score?.basis === 'written' && complete && earned.length > 0;
    const scores = qr.map((r) => r.detail.score).filter((t) => t != null);
    const structured =
      !!scores.length && scores.every((t) => q.score && t.earned === q.score.earned && t.total === q.score.total);
    const earnedWithHeader = (a) =>
      qr.some(
        (r) =>
          r.header === q.score.total &&
          hasAnchor(r, n) &&
          a.displayed.some((id) => details(r.detail, 'marks', byId.get(id))),
      );
    const scoreVerified = scoreEligible && numeric.every((a) => a.safe) && earned.some(earnedWithHeader);
    if (scoreEligible) {
      tally('scoreEvidence', scoreVerified);
      tally('structuredScore', structured && scoreVerified);
      if (!scoreVerified) flag('score_evidence_missing');
      if (!structured) flag(scores.length ? 'wrong_score' : 'score_not_exposed');
    }
    if (scores.length && !scoreEligible) flag('unsubstantiated_score');
    if (qi.some((i) => i.work.some((id) => response(byId.get(id))) && !i.labelled)) flag('item_source_unlabelled');
    if (
      qi.some(
        (i) =>
          i.work.some((id) => side(byId.get(id)) === 'paper') &&
          i.work.some((id) => side(byId.get(id)) === 'answer_sheet') &&
          !i.labelled,
      )
    )
      flag('item_mixed_work');
    if (qi.some((i) => i.work.some((id) => tainted.has(id)) || i.marks.some((id) => tainted.has(id))))
      flag('filed_contamination');
    for (const e of events) if (e.questions.includes(n)) flag(e.code);
    const summary = {
      n,
      type: q.type,
      expectedWrong: q.wrong ? true : q.knownRight ? false : null,
      expectedRed: q.red,
      wrongParts: q.wrongParts,
      predictedWrong: actualWrong,
      paired: anchor,
      stemOk,
      legacy,
      completeLink,
      rawWork: work.length,
      passedWork: work.filter((f) => f.check === 'passed').length,
      drafts: draft.length,
      marks: sheet.filter((f) => f.role === 'teacher_mark').length,
      cards: cards.length,
      candidates: qr.length,
      records: qi.length,
      preselected: qr.filter((r) => r.preselected).length,
      filingSkipped: qr.filter((r) => !r.filed).length,
      trace: qr.map((r) => ({
        id: r.id,
        part: r.part,
        verdict: r.verdict,
        unanswered: r.unanswered,
        conflict: r.unresolved.includes('association'),
        item: r.filed,
        direct: r.direct.slice().sort(),
        crop: r.detail.crop ?? null,
        listCrop: r.list?.crop ?? null,
        context: byCard.get(r.id).kind,
        excerpt: r.list?.excerptVerified ?? null,
        title: r.labelOk ?? null,
        source: r.detail.origin ?? null,
        sourceOk: q.evidence.some((e) => e.kind === 'stem' && e.page === r.detail.origin),
        fullStem: r.detail.stemVerified ?? null,
        labelled: r.detail.labelled,
        paper: r.detail.work.filter((id) => response(byId.get(id)) && side(byId.get(id)) === 'paper'),
        formal: r.detail.work.filter((id) => response(byId.get(id)) && side(byId.get(id)) === 'answer_sheet'),
        pending: r.detail.pending ?? [],
        marks: r.detail.marks,
        corrections: r.detail.work.filter((id) => byId.get(id).role === 'correction'),
        figures: r.detail.figures,
      })),
      saved: qi.map((i) => ({
        id: i.id,
        pages: i.pages,
        marked: i.marks,
        formal: i.work.filter((id) => response(byId.get(id)) && side(byId.get(id)) === 'answer_sheet'),
        draft: i.work.filter((id) => response(byId.get(id)) && side(byId.get(id)) === 'paper'),
        figures: i.figures ?? [],
        labelled: i.labelled,
        images: i.imageCount ?? i.pages.length,
        excerpt: !!i.fallbackExcerpt,
        stem: !!i.stemVerified,
        judgment: i.judgmentPresent ?? null,
      })),
      area,
      leaves,
      score: scoreEligible
        ? { basis: q.score.basis, exposed: !!scores.length, verified: scoreVerified, correct: structured }
        : null,
      flags: [...flags].sort(),
      pass: !flags.size,
    };
    tally('strictQuestion', summary.pass);
    return summary;

    // Track each required rectangle through the same candidate and its filed item.
    function checkAreas() {
      for (const g of q.evidence.filter((e) => c.side[e.page])) {
        const a = { id: g.id, page: g.page, kind: g.kind, part: g.part, optional: !!g.optional, box: g.box };
        if (removed.has(g.page) || g.kind === 'blank') {
          area.push({ ...a, status: removed.has(g.page) ? 'missing_material' : 'reviewed_blank' });
          continue;
        }
        const located = candidates.get(g.id) ?? [];
        const owned = located.filter((f) => sameQuestion(f, g) && !tainted.has(f.id));
        const correct = owned.filter((f) => valueOk(g, f));
        const paired = correct.filter((f) => g.kind === 'stem' || parentLink(f, g));
        const shown = paired.filter((f) => evidenceSlot(f, g).some((r) => g.kind === 'stem' || hasAnchor(r, g.n)));
        const stored = (i, f) => !!i && i.n === n && details(i, displayKey(g.kind), f);
        const filed = paired.filter((f) => qi.some((i) => stored(i, f)));
        const exacts = paired.filter(
          (f) => !mapped.get(f.id).mergedParts && owners(f).some((r) => exact(g.part, f, r) && hasAnchor(r, g.n)),
        );
        const safe = shown.filter((f) => passed(f) && cleanFor(g, f) && (!g.part || exacts.includes(f)));
        // A deliberately loose localization threshold must not excuse losing a
        // second, independently recognized part of a solution in a later stage.
        const segments =
          located.length > 1 && !g.value && ['stem', 'work', 'drawing', 'draft'].includes(g.kind)
            ? located.filter(
                (f) =>
                  !dupes.has(f.id) &&
                  !tainted.has(f.id) &&
                  passed(f) &&
                  coveredArea(
                    intersection(g.box, f.box),
                    located.filter((t) => t !== f && !dupes.has(t.id)).map((t) => t.box),
                  ) <= 0.25,
              )
            : [];
        const ok = (arr) => covered(g, arr, coverage) && segments.every((f) => arr.includes(f));
        if (segments.length && segments.some((f) => !shown.includes(f) || !filed.includes(f)) && !g.optional)
          flag('lost_segment');
        const hits = {
          extracted: ok(located),
          owned: ok(owned),
          paired: ok(paired),
          shown: ok(shown),
          filed: ok(filed),
          exact: ok(exacts),
          safe: ok(safe),
        };
        const content = contentHit(g, shown),
          safeContent = contentHit(g, safe),
          fileContent = contentHit(g, filed);
        // Evidence must travel through the same candidate and its own linked item.
        const safeToFile = safe.filter((f) =>
          evidenceSlot(f, g).some(
            (r) => hasAnchor(r, g.n) && stored(itemRef.get(r.filed), f) && (!g.part || exact(g.part, f, r)),
          ),
        );
        if (content != null && !g.optional) {
          tally('content_' + g.kind, content);
          if (hits.shown) tally('contentGivenRegion_' + g.kind, content);
          if (!content && hits.shown) flag('content_mismatch');
          if (!safeContent) hits.safe = false;
          if (!fileContent) hits.filed = false;
        }
        const endToEnd = ok(safeToFile) && contentHit(g, safeToFile) !== false;
        let status = 'ok';
        if (failed.has(g.page)) status = 'page_failed';
        else if (!located.length) status = 'not_localized';
        else if (!hits.extracted) status = 'poor_coverage';
        else if (!hits.owned) status = located.some(visible) ? 'wrong_or_mixed_owner' : 'not_visible';
        else if (!ok(correct)) status = 'wrong_value';
        else if (!hits.paired) status = 'not_paired';
        else if (!hits.shown) status = 'not_displayed';
        else if (content === false) status = 'content_unconfirmed';
        else if (!hits.exact && g.part) status = 'part_unproven';
        else if (!hits.safe) status = 'not_verified';
        else if (!hits.filed) status = ['figure', 'template'].includes(g.kind) ? 'image_link_unproven' : 'not_in_item';
        else if (!endToEnd) status = 'verified_path_incomplete';
        area.push({
          ...a,
          ...hits,
          content,
          endToEnd,
          status,
          refs: located.map((f) => f.id),
          displayed: shown.map((f) => f.id),
          owners: uniq(located.flatMap(linked)),
          coverage:
            Math.round(
              coveredArea(
                g.box,
                paired.map((f) => f.box),
              ) * 1000,
            ) / 1000,
        });
        if (g.optional) continue;
        tally('area_' + g.kind, hits.paired);
        tally('display_' + g.kind, hits.shown);
        tally('verified_' + g.kind, hits.safe);
        if (status !== 'ok') flag('incomplete_' + g.kind);
        if (g.kind === 'work' && g.value) {
          tally('choiceRead', hits.paired);
          tally('choiceDisplayed', hits.shown && !choiceConflicts.has(g.id));
        }
        if (g.kind === 'drawing') {
          const crop = claimed.some(
            (f) =>
              f.page === g.page &&
              f.role === 'diagram' &&
              overlap(g.box, f.box).ofGold >= 0.75 &&
              owners(f).some((r) => r.n === n && r.detail.figures.includes(f.id)),
          );
          tally('drawingCrop', crop || hits.shown);
          if (crop && !hits.shown) flag('drawing_crop_only');
        }
        if (g.kind === 'correction' && g.ink === 'blue') tally('blueCorrection', hits.paired);
        if (g.symbol) tally('symbolMatch', hits.shown && !markConflicts.has(g.id));
        if (g.kind === 'mark' && g.markValue != null) {
          tally('numericMark', hits.shown && !markConflicts.has(g.id));
          tally('verifiedNumericMark', hits.safe);
          if (!hits.safe) flag('unverified_score');
        }
        if (formal(g.kind) && !missingStem) {
          tally('locatedWork', hits.extracted);
          tally('linkRecall', hits.paired);
          tally('visibleWork', hits.shown);
          tally('filedWork', hits.filed);
          tally('safeWork', hits.safe);
          tally('completeWorkPath', endToEnd);
          if (g.part) {
            tally('partRecall', hits.exact);
            if (!hits.exact) flag('missing_subpart_link');
          }
        }
      }
    }

    // Distinguish an absent sheet, an observed blank and an answer with no exposed state.
    function checkParts() {
      for (const [part, expected] of Object.entries(q.parts)) {
        const leaf = units.filter((g) => partOf(part, g.part)),
          absent = lost.some((g) => (formal(g.kind) || g.kind === 'blank') && partOf(part, g.part));
        const matches = qr.filter((r) => !r.part || partOf(part, r.part));
        const stateVotes = uniq(
          matches.flatMap((r) => {
            const explicit = r.detail?.partStates?.[part];
            return [
              explicit,
              part === r.part ? r.detail?.state : null,
              r.unanswered && part === r.part ? 'unanswered' : null,
            ].filter(Boolean);
          }),
        );
        const want = absent ? 'missing_material' : expected;
        const observed = stateVotes.length > 1 ? 'conflict' : (stateVotes[0] ?? null);
        const binding = !!leaf.length && leaf.every((g) => g.exact && g.shown);
        const hasBlank =
          matches.some((r) => r.unanswered || r.detail?.state === 'unanswered') || stateVotes.includes('unanswered');
        const labelled = want === observed;
        if (absent) {
          if (hasBlank) flag('absent_as_blank');
          if (observed && observed !== 'missing_material') flag('wrong_missing_state');
        } else {
          tally('stateExposed', stateVotes.length > 0);
          tally('stateCorrect', labelled);
          tally('state_' + expected, labelled);
          if (part && leaf.length && !missingStem) tally('leafAssociation', binding);
          if (!labelled) flag(!stateVotes.length ? 'state_not_exposed' : 'state_mismatch');
          if (hasBlank && expected !== 'unanswered') flag('false_blank');
          if (
            expected === 'unanswered' &&
            sheet.some(
              (f) => response(f) && owners(f).some((r) => r.n === n && part && (r.part === part || f.part === part)),
            )
          )
            flag('invented_work');
        }
        leaves.push({ part, expected: want, observed, associated: binding, regions: leaf.map((g) => g.id) });
      }
      if (!complete) {
        const affected = leaves.filter((t) => t.expected === 'missing_material');
        const correct =
          (!missingStem || missingReported) &&
          affected.every((t) => t.observed === 'missing_material' || (!t.observed && missingReported)) &&
          !flags.has('absent_as_blank') &&
          !flags.has('incorrect_missing_page');
        tally('missingReported', correct);
        if (!correct) flag('missing_not_reported');
      }
      if (complete) {
        const expectedParts = q.wrongParts.filter(Boolean);
        for (const p of expectedParts) {
          const found = qr.some((r) => wrong(r) && (r.part === p || r.detail?.wrongParts?.includes(p)));
          tally('wrongPart', found);
          if (!found) flag('missed_wrong_part');
        }
        for (const r of qr) {
          const given = uniq([...(r.detail?.wrongParts ?? []), ...(wrong(r) && r.part ? [r.part] : [])]);
          if (
            given.some(
              (t) =>
                !Object.keys(q.parts).some((k) => partOf(k, t)) ||
                !q.wrongParts.some((p) => p === t || (p && partOf(t, p))),
            )
          )
            flag('unexpected_wrong_part');
        }
      }
    }
  }
}
