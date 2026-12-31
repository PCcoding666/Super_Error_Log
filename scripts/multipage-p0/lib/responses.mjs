// P2 scores only links exposed before selection. The inventory, including deleted
// pages and missing extractions, always comes from the independent annotation.
import { cleanN, cleanPart, uniq } from './common.mjs';
import { contentHit } from './content.mjs';
import { assignRegion, choiceValue, covered, coveredArea, intersection, nearExcluded, overlap, sameInk } from './geometry.mjs';
import { formal, partOf } from './gold.mjs';

const kinds = ['formal', 'drawing', 'draft', 'mark', 'correction'];
// Never copy arbitrary provider messages or source text to a report.
const codes = new Set([
  'missing_sheet', 'missing_work', 'missing_page', 'unavailable_page', 'partial_page', 'unknown_side',
  'missing_number', 'unknown_number', 'number_conflict', 'part_conflict', 'uncertain_region', 'unconfirmed_drawing',
  'competing_work', 'duplicate_page', 'page_conflict', 'subject_conflict', 'stale_region', 'unknown_role', 'unscoped_work',
]);
const safeCode = code => codes.has(code) ? code : 'unknown_issue';
const isAnswer = (r) => r.kind === 'formal' || r.kind === 'drawing';
const required = (a) => !a.optional && formal(a.kind);
const trusted = (f) => f.check === 'passed' && !f.uncertain && !f.illegible;
const ratio = (rows, ok = r => r.verified) => [rows.filter(ok).length, rows.length];
const has = (code) => (r) => r.flags.includes(code);

// A single reference region can be covered by several lines of reasoning.
// Two different atomic results for the same variable are not such a split.
// Keep this independent of the product's matching code.
function competingValues(links, source) {
  const values = new Map();
  for (const link of links) {
    if (link.kind !== 'formal') continue;
    const answer = source.get(link.id).text.normalize('NFKC').replace(/\s+/gu, '').replace(/−/gu, '-');
    const literal = /^(?:\(\d+\))?(?:(?:答|答案|结果)[:为是]?)?(?:([a-z]\d?)=)?([A-H]|[-+]?√?\d+(?:[./]\d+)?[%π°]?(?:\p{Letter}{1,6}[23]?(?:\/[a-z]+)?)?)[。.]?$/iu.exec(answer);
    if (!literal) continue;
    const key = literal[1] || '';
    if (values.has(key) && values.get(key) !== literal[2]) return true;
    values.set(key, literal[2]);
  }
  return false;
}

// Recall counts annotated regions. Precision counts every visible attachment,
// including claims under unknown numbers, duplicates and unverifiable references.
export function responseCounts({ questions, claims }) {
  const areas = questions.flatMap(q => q.area.filter(a => !a.optional));
  const work = areas.filter(required);
  const links = claims.filter(isAnswer);
  const byKind = (kind) => ratio(areas.filter(a => a.kind === kind));
  const precision = (kind) => ratio(claims.filter(r => r.kind === kind));
  const withWork = questions.filter(q => q.area.some(required));
  return {
    recall: ratio(work), precision: ratio(links),
    formalRecall: byKind('work'), formalPrecision: precision('formal'),
    drawingRecall: byKind('drawing'), drawingPrecision: precision('drawing'),
    allWork: ratio(withWork, q => q.complete),
    wrongWork: ratio(withWork.filter(q => q.expectedWrong), q => q.complete),
    continued: ratio(withWork.filter(q => uniq(q.area.filter(required).map(a => a.page)).length > 1), q => q.complete),
    parts: ratio(questions.flatMap(q => q.parts)),
    drafts: byKind('draft'), draftPrecision: precision('draft'),
    marks: byKind('mark'), markPrecision: precision('mark'),
    corrections: byKind('correction'), correctionPrecision: precision('correction'),
    wrongOwner: ratio(links, has('wrong_owner')), wrongPart: ratio(links, has('wrong_part')),
    draftLeak: ratio(links, has('draft_leak')), duplicate: ratio(links, has('duplicate')),
    pending: ratio(work, a => a.pending.length > 0),
    unavailable: ratio(work, a => ['missing_page', 'page_failed', 'missing_photo', 'missing_paper'].includes(a.status)),
    notDetected: ratio(work, a => a.status === 'not_detected'),
    notExposed: ratio(work, a => a.status === 'not_exposed'),
  };
}

export const responsesPass = (s) => s.snapshotValid && !s.pending.length && !s.issues.length
  && s.questions.every(q => !q.flags.length) && s.claims.every(r => r.verified);

export function scoreResponses(c, x, photos) {
  const { questions: nodes, snapshotValid, issues: warnings } = x.responses;
  const issues = new Set();
  if (!snapshotValid) issues.add('stale_snapshot');
  for (const code of warnings) if (code !== 'duplicate_page') issues.add(safeCode(code));
  if (x.structure.pagesValid === false) issues.add('invalid_page');
  const missing = new Map(x.removed.map(page => [page, 'missing_page']));
  for (const { page, failed } of x.pages) {
    if (failed) missing.set(page, 'page_failed');
    else if (photos && (!photos[page] || photos[page].error)) missing.set(page, 'missing_photo');
  }
  const source = new Map(x.fragments.map(f => [f.id, f]));
  const inventory = c.questions.flatMap(q => q.evidence.map(a => ({ ...a, n: q.n, type: q.type })));
  // A single crop can straddle a written answer and a drawing. Treat them
  // alike only for the geometric check, then restore the annotated type.
  const byId = new Map(inventory.map(a => [a.id, a]));
  const byPage = Map.groupBy(inventory.map(a => a.kind === 'drawing' ? { ...a, kind: 'work' } : a), a => a.page);
  const byNumber = Map.groupBy(nodes, q => cleanN(q.number));
  const printed = Map.groupBy(x.structure.questions, q => cleanN(q.number));
  const expected = new Set(c.questions.map(q => q.n));
  const extra = [...byNumber.keys()].filter(n => !expected.has(n));
  if (extra.length) issues.add('extra_question');

  // Localize first, without consulting the number, part or kind of a claim.
  // A diagram crop matching the preprinted template more closely cannot prove ink.
  const mapped = new Map();
  for (const f of x.fragments) {
    const page = byPage.get(f.page) ?? [];
    const drawing = f.role === 'diagram' && c.side[f.page] === 'answer_sheet';
    const hit = assignRegion(drawing ? { ...f, role: 'student_work' } : f, page, { imageOnly: f.role !== 'question' });
    if (hit.mergedParts) {
      hit.status = 'merged_parts';
      hit.targets = page.filter(a => a.kind === hit.gold.kind && overlap(a.box, f.box).ofGold >= 0.5).map(a => a.id);
    }
    if (hit.gold) hit.gold = byId.get(hit.gold.id);
    if (hit.status === 'assigned' && (drawing && hit.gold.kind !== 'drawing' ||
        hit.gold.kind === 'drawing' && assignRegion({ ...f, role: 'diagram' }, page).quality > hit.quality))
      hit.status = 'template';
    mapped.set(f.id, hit);
  }
  const refs = Map.groupBy([...mapped].flatMap(([id, hit]) => hit.targets.map(target => ({ id, target }))), r => r.target);

  // Require a real printed stem, without inheriting P1's whole-question verdict.
  const anchors = new Set();
  const disputed = new Set(x.structure.pending?.map(r => r.fragmentId));
  for (const [n, qs] of printed) {
    if (qs.length !== 1) continue;
    if (qs[0].stems.some(id => {
      const f = source.get(id), hit = mapped.get(id);
      return f && trusted(f) && !disputed.has(id) && !missing.has(f.page) && hit.status === 'assigned'
        && hit.gold.kind === 'stem' && hit.gold.n === n && f.number === n;
    })) anchors.add(n);
  }
  // A question whose paper evidence is entirely missing/unavailable can never
  // host a verified region. Stem doubt alone (paper present) is what #399 decouples.
  const noPaper = new Set();
  for (const { n, evidence } of c.questions) {
    if (anchors.has(n)) continue;
    if (evidence.filter(a => a.kind === 'stem' && !a.optional).every(a => missing.has(a.page))) noPaper.add(n);
  }
  const pending = x.responses.pending.map(({ id, reason }) => ({
    id, reason: safeCode(reason), targets: mapped.get(id)?.targets ?? [],
  }));
  const held = new Set(pending.map(r => r.id));
  if (pending.length) issues.add('pending_region');
  if (pending.some(r => !source.has(r.id))) issues.add('invalid_reference');
  if (held.size !== pending.length) issues.add('duplicate');

  const claims = nodes.flatMap(q => q.regions.map(r => ({
    n: cleanN(q.number), part: cleanPart(r.part), kind: kinds.includes(r.kind) ? r.kind : 'unknown',
    id: r.id, targets: mapped.get(r.id)?.targets ?? [], flags: [],
  })));
  const uses = Map.groupBy(claims, r => r.id);
  const byTarget = Map.groupBy(claims.flatMap(r => r.targets.map(target => ({ r, target }))), v => v.target);
  for (const r of claims) {
    const f = source.get(r.id), hit = mapped.get(r.id), g = hit?.gold;
    const reject = code => r.flags.push(code);
    if (!snapshotValid) reject('stale_snapshot');
    if (byNumber.get(r.n).length !== 1) reject('duplicate_question');
    // A checked answer that independently carries the right number and part is
    // not vetoed just because the printed stem is low-confidence (#399). Missing
    // paper still blocks verification; unsound claims still fail their own checks.
    if (!anchors.has(r.n) && !(trusted(f) && hit?.status === 'assigned' && g && g.n === r.n && g.part === r.part && !noPaper.has(r.n))) reject('unanchored');
    if (!f) { reject('invalid_reference'); continue; }
    if (missing.has(f.page)) reject(missing.get(f.page));
    if (!trusted(f)) reject('uncertain');
    if (held.has(f.id) || uses.get(f.id).length > 1) reject('duplicate');
    if (isAnswer(r) && c.side[f.page] === 'paper') reject('draft_leak');
    if (c.exclusions?.some(e => e.page === f.page && nearExcluded(f, e.box))) reject('excluded');
    if (hit.status !== 'assigned') { reject(hit.status); continue; }
    if (g.n !== r.n) reject('wrong_owner');
    if (g.part !== r.part) reject('wrong_part');
    if (r.kind !== (g.kind === 'work' ? 'formal' : g.kind)) reject('wrong_kind');
    if (g.value && choiceValue(f.text) !== g.value) reject('wrong_value');
    if (g.kind === 'work' && !f.text.trim()) reject('empty');
  }

  const questions = c.questions.map(({ n, evidence, parts: states, wrong, knownRight }) => {
    const flags = new Set();
    const predictions = byNumber.get(n) ?? [];
    if (predictions.length !== 1) flags.add(predictions.length ? 'duplicate_question' : 'missing_question');
    const noPaper = !anchors.has(n) && evidence.filter(a => a.kind === 'stem' && !a.optional).every(a => missing.has(a.page));
    if (!anchors.has(n)) flags.add(noPaper ? 'missing_paper' : 'unanchored');
    const missingParts = predictions.flatMap(q => q.missingParts.map(cleanPart));
    const area = evidence.filter(a => formal(a.kind) || ['draft', 'mark', 'correction'].includes(a.kind)).map(g => {
      const ids = (refs.get(g.id) ?? []).map(v => v.id);
      const waiting = ids.filter(id => held.has(id));
      const attached = (byTarget.get(g.id) ?? []).map(v => v.r);
      const unique = attached.filter(r => mapped.get(r.id).status === 'assigned');
      if (g.kind === 'work' && unique.length > 1 && competingValues(unique, source))
        for (const r of unique) r.flags.push('competing_work');
      // Never pick a "first" copy of contradictory or duplicated ink.
      for (const r of unique) {
        const f = source.get(r.id);
        if (unique.some(other => {
          if (other === r) return false;
          const h = source.get(other.id);
          return g.value || sameInk(f, h) || overlap(f.box, h.box).iou > 0.9;
        }) && !r.flags.includes('duplicate')) r.flags.push('duplicate');
      }
      const usable = unique.filter(r => !r.flags.length);
      const pieces = usable.map(r => source.get(r.id));
      // Do not lose a distinct, already detected piece just because the rest
      // covers 45% of the area. A second copy of the same page adds no ink.
      const lost = formal(g.kind) && !g.value && pieces.length && ids.some(id => {
        const f = source.get(id);
        return !pieces.includes(f) && trusted(f) && mapped.get(id).status === 'assigned'
          && coveredArea(intersection(g.box, f.box), pieces.map(p => p.box)) <= 0.25;
      });
      // P2 checks the source of handwriting and marks, not the grader's reading
      // of a handwritten symbol. Only transcribed answers have text anchors.
      const failure = lost ? 'lost_segment' : !covered(g, pieces) ? 'poor_coverage'
        : g.kind === 'work' && contentHit(g, pieces) === false ? 'content_mismatch' : null;
      if (failure) for (const r of usable) r.flags.push(failure);
      const matched = usable.filter(r => !r.flags.length).map(r => r.id);
      const status = missing.get(g.page) ?? (noPaper ? 'missing_paper' : matched.length ? 'ok' : waiting.length ? 'pending'
        : attached[0]?.flags[0] ?? (ids.length ? 'not_exposed' : 'not_detected'));
      if (!g.optional && status !== 'ok') flags.add(status);
      return {
        id: g.id, page: g.page, kind: g.kind, part: g.part, optional: !!g.optional, box: g.box,
        refs: ids, matched, pending: waiting, status, verified: status === 'ok',
      };
    });
    const work = area.filter(required);
    // A reported lack of work is appropriate on a manually reviewed blank.
    for (const q of predictions) for (const code of q.issues) {
      if (code === 'missing_work' && Object.values(states).every(s => s === 'unanswered')) continue;
      if (code === 'unscoped_work' && missingParts.length && missingParts.every(p => states[p] === 'unanswered')) continue;
      flags.add(safeCode(code));
    }
    const parts = Object.keys(states).filter(p => p && states[p] !== 'unanswered'
      && work.some(a => partOf(p, a.part))).map(part => {
      const own = work.filter(a => a.part === part);
      const verified = own.length > 0 && own.every(a => a.verified) && !missingParts.includes(part);
      if (!verified) flags.add(own.length ? 'incomplete_part' : 'unassessed_part');
      return { part, regions: own.map(a => a.id), verified };
    });
    const ownClaims = claims.filter(r => r.n === n);
    for (const r of ownClaims) for (const code of r.flags) flags.add(code);
    const complete = work.length > 0 && work.every(a => a.verified) && parts.every(p => p.verified)
      && !ownClaims.some(r => isAnswer(r) && r.flags.length);
    return { n, expectedWrong: wrong ? true : knownRight ? false : null, area, parts, missingParts, complete, flags: [...flags] };
  });
  for (const r of claims) r.verified = r.flags.length === 0;
  const result = { snapshotValid, questions, claims, pending, extra, issues: [...issues] };
  return { ...result, counts: responseCounts(result), pass: responsesPass(result) };
}
