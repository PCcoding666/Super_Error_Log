// Score the production paper index directly. No candidate, answer, grade or saved item
// can supply a missing printed region. Physical localization precedes all label checks.
import { cleanN, uniq } from './common.mjs';
import { contentHit } from './content.mjs';
import { assignRegion, covered, overlap, sameInk } from './geometry.mjs';
import { partOf } from './gold.mjs';

const metric = (verified, expected) => ({ verified, expected });
const count = (xs, predicate) => xs.filter(predicate).length;
const printed = (e) => e.kind === 'stem' || e.kind === 'figure';

export function scoreStructure(c, x) {
  const { questions: nodes, pending, issues } = x.structure;
  const regions = c.questions.flatMap((q) => q.evidence.filter(printed).map((e) => ({ ...e, n: q.n })));
  const byId = new Map(x.fragments.map((f) => [f.id, f]));
  const missing = new Set([...x.removed, ...x.pages.filter((p) => p.failed).map((p) => p.page)]);
  const problems = new Map(c.questions.map((q) => [q.n, new Set()]));
  const alerts = new Set();
  if (x.structure.pagesValid === false) alerts.add('invalid_page');
  const extra = [];
  const byNumber = new Map();
  const claimed = new Set();
  const repeated = new Set();
  const mapped = new Map();
  const held = new Set(pending.map((p) => p.fragmentId));
  // Resolve ownership across the entire run first. An extra node must not be
  // able to reuse the evidence of an otherwise correct earlier question.
  for (const node of nodes) {
    const n = cleanN(node.number);
    if (!problems.has(n)) extra.push(n);
    if (!byNumber.has(n)) byNumber.set(n, []);
    byNumber.get(n).push(node);
    for (const id of [...node.stems, ...node.diagrams]) {
      if (claimed.has(id)) repeated.add(id);
      claimed.add(id);
    }
  }
  for (const id of new Set([...held, ...claimed])) {
    const f = byId.get(id);
    if (!f || !id) {
      alerts.add('invalid_reference');
      continue;
    }
    const hit = assignRegion(f, regions);
    mapped.set(id, hit);
    if (held.has(id) && hit.gold) problems.get(hit.gold.n).add('pending_region');
  }
  if (extra.length) alerts.add('extra_question');
  if (pending.length) alerts.add('pending_region');
  // A repeated upload is harmless when the index kept only one copy.
  if (issues.some((code) => code !== 'duplicate_page')) alerts.add('paper_warning');

  const questions = c.questions.map(({ n, evidence, parts }) => {
    const flags = problems.get(n);
    const predictions = byNumber.get(n) ?? [];
    const matched = predictions.length === 1;
    const node = matched ? predictions[0] : null;
    if (!matched) flags.add(predictions.length ? 'duplicate_question' : 'missing_question');
    if (node?.issues.length) flags.add('question_warning');
    const required = evidence.filter((e) => printed(e) && !e.optional);
    if (required.some((g) => missing.has(g.page))) flags.add('missing_paper');
    const leaves = Object.keys(parts).filter(Boolean);
    const stemPaths = new Set(required.filter((g) => g.kind === 'stem').map((g) => g.part));
    const paths = new Map();
    const invalidPaths = new Set();
    // Upload order can be shuffled. Only annotated printed pages constrain
    // the order of a split stem. Parts follow numeric paths (2 before 10).
    const pageOrder = (node?.stems ?? []).map(id => c.printedPage?.[byId.get(id)?.page]).filter(Number.isInteger);
    const partOrder = (node?.parts ?? []).map(p => p.key);
    if (pageOrder.some((p, i) => i > 0 && p < pageOrder[i - 1]) ||
        partOrder.some((p, i) => i > 0 && String(p).localeCompare(partOrder[i - 1], 'en', { numeric: true }) < 0))
      flags.add('wrong_order');
    for (const { key, fragmentIds } of node?.parts ?? []) {
      const reject = (code) => {
        flags.add(code);
        invalidPaths.add(key);
      };
      if (!key || !leaves.some((p) => partOf(p, key))) flags.add('unexpected_part');
      if (paths.has(key) || uniq(fragmentIds).length !== fragmentIds.length) reject('duplicate_part');
      for (const id of fragmentIds) {
        if (!node.stems.includes(id) || !mapped.has(id)) reject('invalid_reference');
        const g = mapped.get(id)?.gold;
        // A shared parent box alone can neither prove nor disprove its children.
        if (!g || g.n !== n || !partOf(key, g.part) || (stemPaths.has(key) && g.part !== key)) reject('wrong_part');
      }
      paths.set(key, new Set(fragmentIds));
    }

    // Only the same unique predicted question may join split boxes on a page.
    const accepted = new Map();
    const duplicates = new Set();
    function collect(id, kind) {
      const f = byId.get(id);
      const hit = mapped.get(id);
      if (!hit) return flags.add('invalid_reference');
      if (c.side[f.page] !== 'paper') return flags.add('sheet_reference');
      if (missing.has(f.page)) return flags.add('missing_paper');
      if (repeated.has(id)) return flags.add('duplicate_reference');
      const g = hit.gold;
      if (hit.status !== 'assigned' || hit.mergedParts || g.kind !== kind) return flags.add('unassigned_region');
      if (g.n !== n || cleanN(f.number) !== n) return flags.add('wrong_number');
      if (held.has(id) || f.check !== 'passed' || f.uncertain || f.illegible) return flags.add('uncertain_region');
      if (kind === 'stem' && g.part) {
        if (!paths.get(g.part)?.has(id)) return flags.add('wrong_part');
        // The raw label ② can be resolved to 1.2 by its parent on the previous page.
        const scoped = /^\d+$/.test(f.part) && g.part.endsWith('.' + f.part);
        if (f.part && f.part !== '?' && f.part !== g.part && !scoped) return flags.add('wrong_part');
      }
      if (kind === 'figure' && (f.part === '?' ? '' : f.part) !== g.part) return flags.add('wrong_part');
      const entries = accepted.get(g.id) ?? [];
      if (entries.some((a) => sameInk(a, f) || overlap(a.box, f.box).iou > 0.9)) {
        flags.add('duplicate_region');
        duplicates.add(g.id);
      }
      entries.push(f);
      accepted.set(g.id, entries);
    }
    for (const id of node?.stems ?? []) collect(id, 'stem');
    for (const id of node?.diagrams ?? []) collect(id, 'figure');
    const failed = required.filter((g) => {
      const refs = accepted.get(g.id) ?? [];
      return duplicates.has(g.id) || !covered(g, refs) || contentHit(g, refs) === false;
    });
    function areas(kind) {
      const expected = count(required, (g) => g.kind === kind);
      const lost = count(failed, (g) => g.kind === kind);
      if (lost) flags.add(kind === 'stem' ? 'incomplete_stem' : 'incomplete_diagram');
      return metric(expected - lost, expected);
    }
    // Some old manifests have leaf-level labels only on the answer sheet.
    // They remain in the denominator, separately from missing product evidence.
    const detected = partOrder.filter(key => !partOrder.some(child => child.startsWith(key + '.')));
    const labelHits = new Set(leaves.filter(key => {
      if (detected.filter(p => p === key).length !== 1) return false;
      const ids = [...paths.get(key)];
      return ids.length && ids.every(id => {
        const f = byId.get(id);
        return node.stems.includes(id) && f?.role === 'question' && c.side[f.page] === 'paper'
          && cleanN(f.number) === n && !missing.has(f.page) && !held.has(id);
      });
    }));
    const unassessedParts = leaves.filter((key) => !stemPaths.has(key));
    const failedParts = leaves.filter((key) => {
      if (unassessedParts.includes(key)) return false;
      if (!labelHits.has(key)) return true;
      const path = key.split('.');
      const prefixes = path.map((_, i) => path.slice(0, i + 1).join('.'));
      return prefixes.some((p) => !paths.has(p) || invalidPaths.has(p)) ||
        failed.some((g) => g.kind === 'stem' && g.part && partOf(key, g.part));
    });
    if (unassessedParts.length) flags.add('unassessed_part');
    if (failedParts.length) flags.add('incomplete_part');
    const stems = areas('stem');
    const diagrams = areas('figure');
    return {
      n, matched, verified: !flags.size, flags: [...flags], stems, diagrams,
      continued: uniq(required.map((g) => g.page)).length > 1,
      parts: {
        ...metric(leaves.length - failedParts.length - unassessedParts.length, leaves.length),
        matched: labelHits.size, detected: detected.length,
        unassessed: unassessedParts.length,
      },
      failedParts, unassessedParts, failedRegions: failed.map((g) => g.id),
    };
  });
  const sum = (group, key) => questions.reduce((total, q) => total + q[group][key], 0);
  const totals = (group) => metric(sum(group, 'verified'), sum(group, 'expected'));
  const continued = questions.filter((q) => q.continued);
  const verified = count(questions, (q) => q.verified);
  return {
    detected: nodes.length, expected: questions.length, matched: count(questions, (q) => q.matched), verified,
    pass: verified === questions.length && !alerts.size,
    stems: totals('stems'), diagrams: totals('diagrams'),
    parts: {
      ...totals('parts'), matched: sum('parts', 'matched'), detected: sum('parts', 'detected'),
      unassessed: sum('parts', 'unassessed'),
    },
    continued: metric(count(continued, (q) => q.verified), continued.length),
    questions, extra, pending: pending.length, issues: [...alerts],
  };
}
