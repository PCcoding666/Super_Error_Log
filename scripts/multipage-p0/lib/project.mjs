// Restore a frozen extraction and follow the same fragment IDs through intake and filing.
import path from 'node:path';
import { check, uniq, box, cleanN, cleanPart } from './common.mjs';

const time = '2025-01-01T00:00:00Z';
const refs = (q) => [...q.stem, ...q.teacherMarks, ...q.attempts.flatMap((a) => a.fragments)];
const splitId = (id) => id.slice(0, id.lastIndexOf(':'));
const numberPart = (s) => cleanPart(s);
function populate(x, api, store) {
  const { db, studentId: owner } = store;
  const captureId = store.createCapture('multipage-p0').id;
  db.prepare(
    'INSERT INTO source_batch(id,student_id,status,total_files,done_files,failed_files,created_at) VALUES (?,?,?,?,?,?,?)',
  ).run('batch', owner, 'done', x.pages.length, x.pages.length, 0, time);
  const ids = new Set();
  const progress = x.pages.filter(eligiblePreview);
  const lead = progress[0],
    jobId = lead ? 'job_' + lead.assetId : null;
  store.transaction(() => {
    for (const p of x.pages) {
      const e = p.extraction,
        src = 'src_' + p.assetId;
      const hints = {
        captureMode: 'multi',
        pageIndex: p.pageIndex,
        pageCount: x.pages.length,
        ...(p.tag ? { pageKind: p.tag } : {}),
      };
      db.prepare(
        'INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,status,storage_path,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      ).run(src, 'batch', src + '.jpg', 'image/jpeg', 1, p.sourceHash, 'done', path.resolve('unavailable', src), time);
      if (e) api.validateMaterialExtraction(e, p);
      const status = !e
        ? 'saved'
        : e.warnings.some((t) => t.startsWith('fragment_unavailable:'))
          ? 'partial'
          : 'extracted';
      db.prepare(
        'INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id,revision,hints_json,extraction_json,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      ).run(
        p.assetId,
        owner,
        captureId,
        src,
        p.revision,
        JSON.stringify(hints),
        e ? JSON.stringify(e) : null,
        status,
        time,
      );
      db.prepare(
        "INSERT INTO material_job(id,owner_id,request_id,kind,asset_id,state,error) VALUES (?,?,?,'extract',?,?,?)",
      ).run(
        'job_' + p.assetId,
        owner,
        'extract',
        p.assetId,
        p === lead ? 'running' : e ? 'succeeded' : 'failed',
        e ? null : JSON.stringify({ code: 'invalid_output', retryable: true }),
      );
      for (const f of e?.fragments ?? []) {
        check(!ids.has(f.fragmentId), 'duplicate_fragment_id');
        ids.add(f.fragmentId);
        store.putFragment(f);
      }
    }
  });
  // In provider.finishPage the final enriching snapshot is a clone of the full
  // fragment list AFTER recovery, option folding and the missing-diagram check.
  // Restore that snapshot only. We have no history of early clicks or timing.
  for (const p of progress)
    api.saveIntakeProgress(
      store,
      jobId,
      {
        phase: 'enriching',
        extraction: { ...p.extraction, runs: [] },
      },
      p.sourceHash,
    );
  // Mirror src/materials/extraction.ts, including the single deferred sync, exactly once per set.
  store.transaction(() => {
    const pairing = api.createPairingLookup(store);
    let any = false;
    for (const p of x.pages)
      if (p.extraction?.fragments.length) {
        api.reconcileAsset(store, p.assetId, { deferLearningSync: true, pairing });
        any = true;
      }
    if (any) api.syncMaterialLearning(store);
  });
  for (const p of progress) api.completeIntakeProgress(store, jobId, p.extraction, false);
  if (jobId) db.prepare("UPDATE material_job SET state='succeeded' WHERE id=? AND owner_id=?").run(jobId, owner);
  return captureId;
}

const eligiblePreview = (p) => p.extraction && !p.extraction.warnings.includes('unsupported_subject');
const text = (t) => (typeof t === 'string' ? t.trim() : '');
const isCorrection = (t) => t.label === '订正' || t.role === 'correction';
const workRole = (t) =>
  isCorrection(t)
    ? 'correction'
    : ['diagram', 'student_drawing', 'unknown'].includes(t.role)
      ? t.role
      : t.label === '看不出是谁写的'
        ? 'unknown'
        : 'student_work';
const problem = (out, kind, index, reason) => out.unmapped.push({ kind, index, reason });
const hasIssue = (out, kind) => out.ambiguity.some((a) => a.kind === kind) || out.unmapped.some((a) => a.kind === kind);
const titleOk = (title, n) => Number.isInteger(n) && cleanN(title) === n;
const newAudit = () => ({ ambiguity: [], unmapped: [] });

function labelMatches(label, n, part = '') {
  if (!part) return titleOk(label, n);
  return part !== '?' && text(label) !== '' && cleanPart(label) === part;
}
function sideOf(t) {
  const hints = new Set([t.pageKind, t.source].filter((v) => v === 'paper' || v === 'answer_sheet'));
  if (/草稿|试卷/u.test(t.label ?? '')) hints.add('paper');
  if (/答题卡|正式作答/u.test(t.label ?? '')) hints.add('answer_sheet');
  return hints.size === 1 ? [...hints][0] : null;
}
function labelled(entries, links, sideById, out) {
  const work = entries.filter((t) => !isCorrection(t));
  return (
    work.length > 0 &&
    !hasIssue(out, 'work') &&
    entries.length === links.length &&
    entries.every((t, i) => isCorrection(t) || (sideOf(t) !== null && sideOf(t) === sideById.get(links[i])))
  );
}

// Candidate detail has no work/mark IDs. Never resolve a tie by array order.
// An exact multiset proves the texts were present, not which occurrence came
// from which page. Preserve this distinction even when every copy is present.
function matchTextRows(entries, pool, kind, roleFor, out) {
  const buckets = new Map(),
    ids = [];
  entries.forEach((t, i) => {
    const role = roleFor(t);
    const explicit = t.fragmentId ?? t.id ?? null;
    const possible = pool
      .filter(
        (f) =>
          (!explicit || explicit === f.fragmentId || explicit === f.id) &&
          f.role === role &&
          f.text === t.text &&
          (kind !== 'stem' || !('number' in t) || cleanN(t.number) === f.number),
      )
      .map((f) => f.id);
    if (!possible.length) {
      problem(out, kind, i, 'no_matching_fragment');
      return;
    }
    const key = JSON.stringify(possible);
    if (!buckets.has(key)) buckets.set(key, { possible, indexes: [] });
    buckets.get(key).indexes.push(i);
  });
  for (const { possible, indexes } of buckets.values()) {
    if (possible.length > 1) out.ambiguity.push({ kind, ids: possible, count: indexes.length });
    if (indexes.length > possible.length)
      for (const i of indexes.slice(possible.length)) problem(out, kind, i, 'extra_occurrence');
    if (indexes.length >= possible.length) possible.forEach((id, i) => (ids[indexes[i]] = id));
  }
  return ids.filter(Boolean);
}

// The item endpoint does have trace IDs. Text is checked against its ID, never
// used in place of one. A wrong role or a foreign observation is still a failure.
function matchItemRows(entries, pool, kind, roleFor, out) {
  const seen = new Set(),
    ids = [];
  entries.forEach((t, index) => {
    const f = pool.get(t.id);
    if (!f) return problem(out, kind, index, 'unlinked_id');
    if (seen.has(f.id)) return problem(out, kind, index, 'repeated_id');
    seen.add(f.id);
    if (f.role !== roleFor(t)) return problem(out, kind, index, 'wrong_role');
    if (!text(t.text) || text(t.text) !== text(f.text)) return problem(out, kind, index, 'wrong_text');
    ids.push(f.id);
  });
  return ids;
}

// Match the actual /items questionText against the input stem fragments.
// A stem can itself contain blank lines, so splitting on \n\n is lossy.
function itemStem(value, pool, out) {
  const body = text(value);
  if (!body) {
    problem(out, 'stem', 0, 'empty_text');
    return [];
  }
  const candidates = new Map();
  for (const f of pool)
    if (f.role === 'question' && text(f.text)) {
      const s = text(f.text);
      if (!candidates.has(s)) candidates.set(s, []);
      candidates.get(s).push(f.id);
    }
  const memo = new Map();
  function parse(at) {
    if (memo.has(at)) return memo.get(at);
    const paths = [];
    for (const s of candidates.keys()) {
      if (!body.startsWith(s, at)) continue;
      const next = at + s.length;
      if (next === body.length) paths.push([s]);
      else if (body.startsWith('\n\n', next)) for (const tail of parse(next + 2)) paths.push([s, ...tail]);
      if (paths.length > 1) break;
    }
    memo.set(at, paths.slice(0, 2));
    return memo.get(at);
  }
  const paths = parse(0);
  if (!paths.length) {
    problem(out, 'stem', 0, 'unmatched_text');
    return [];
  }
  if (paths.length > 1) {
    out.ambiguity.push({ kind: 'stem', ids: uniq(paths.flat(1).flatMap((s) => candidates.get(s))), count: 1 });
    return [];
  }
  return matchTextRows(
    paths[0].map((text) => ({ text })),
    pool.map((f) => ({ ...f, text: text(f.text) })),
    'stem',
    () => 'question',
    out,
  );
}
const pageKey = (url) =>
  typeof url === 'string' ? /^\/s\/materials\/assets\/([a-zA-Z0-9_-]+)\/image(?:\?|$)/u.exec(url)?.[1] : null;
const fragmentKey = (url) =>
  typeof url === 'string'
    ? /^\/s\/(?:materials\/fragments|api\/intake\/candidates)\/([a-zA-Z0-9_-]+)\/crop(?:\?|$)/u.exec(url)?.[1]
    : null;
function linkedCrop(url, idMap, pool, kind, i, out) {
  if (!url && kind === 'crop') return null;
  const id = idMap.get(fragmentKey(url));
  const found = pool.find((f) => f.id === id);
  if (!found || (kind === 'figures' && found.role !== 'diagram')) {
    problem(out, kind, i, !found ? 'unlinked_crop' : 'wrong_role');
    return null;
  }
  return id;
}
function stemPresent(stem) {
  return stem.some((t) => t.role === 'question' && text(t.text));
}
const normalizeExcerpt = (s) =>
  text(s)
    .replace(/\s+/gu, '')
    .replace(/[.⋯…]+$/gu, '');
function verifyExcerpt(s, pool) {
  const excerpt = normalizeExcerpt(s);
  if (!excerpt || excerpt === '题干不在上传的页面里') return false;
  return pool.some((f) => f.role === 'question' && normalizeExcerpt(f.text).includes(excerpt));
}
// Validate every page, including a sheet with no printed text. Compare the
// returned side to the known input side, not the application's own inference.
export function validPaperPage(page, input, source, { unsupported = false, unknownSide = false } = {}) {
  const extraction = eligiblePreview(input) && !unsupported ? input.extraction : null;
  const status = !extraction ? 'unavailable'
    : extraction.warnings.some(w => w.startsWith('fragment_unavailable:')) ? 'partial' : 'ready';
  // An explicitly unresolved side is still a paper_warning in scoreStructure.
  // Never treat an invented side or a discarded explicit tag as unresolved.
  const unresolved = unknownSide && !input.tag && page.pageKind === null;
  return page.assetId === input.assetId && page.pageIndex === input.pageIndex && page.source === source
    && page.printedPage === (extraction?.document.page ?? null) && page.status === status
    && (unresolved || page.pageKind === (extraction ? input.pageKind : input.tag ?? null))
    && page.inferred === (!!extraction && !input.tag && !unresolved);
}

export async function observe(x, api, store, call) {
  const cid = populate(x, api, store),
    lookup = api.createPairingLookup(store),
    raw = store.listQuestions(lookup);
  const pageOf = new Map(x.pages.map((p) => [p.assetId, p.page]));
  const pageOfUrl = (url) => pageOf.get(pageKey(url)) || null;
  const num = (q) => cleanN(api.canonicalQuestionNumber(q.number));
  const existing = store.db.prepare('SELECT COUNT(*) n FROM error_item').get().n;
  const intake = await call('/intake');
  check(intake.mode === 'materials' && intake.photos.length === x.pages.length, 'incomplete_list');
  const pages = x.pages.map((p) => ({
    page: p.page,
    index: p.pageIndex,
    tag: p.tag,
    side: api.effectivePageKindOf(store, p.assetId, lookup),
    failed: !p.extraction,
    state: intake.photos.find((a) => a.id === p.assetId)?.state || null,
  }));
  check(
    new Set(intake.photos.map((a) => a.id)).size === x.pages.length && pages.every((p) => p.state),
    'inconsistent_photo_ids',
  );
  const progress = x.pages.filter(eligiblePreview);
  const observed = progress.filter((p) => {
    const v = intake.photos.find((a) => a.id === p.assetId)?.progress;
    return v?.stage === 'done' && v.total === p.extraction.fragments.length;
  }).length;
  const preview = {
    mode: 'final-progress',
    expected: progress.length,
    observed,
    complete: progress.length === x.pages.length && observed === progress.length,
    live: false,
  };
  const qById = new Map(raw.map((q) => [q.id, q]));
  const idMap = new Map(),
    sideById = new Map(),
    rawById = new Map();
  const fragments = x.pages.flatMap((p, i) =>
    (p.extraction?.fragments || []).map((f, j) => {
      const id = 'p' + (i + 1) + 'r' + (j + 1);
      idMap.set(f.fragmentId, id);
      sideById.set(id, p.pageKind);
      rawById.set(id, f);
      return {
        id,
        page: p.page,
        role: f.role,
        number: cleanN(f.number),
        part: numberPart(f.subpart),
        box: box(f.box),
        check: f.check,
        uncertain: !!f.uncertainties.length,
        illegible: x.illegible.has(f.fragmentId),
        text: f.role === 'unknown' ? '' : f.text,
        owners: [],
        stored: [],
        visibleIn: [],
      };
    }),
  );
  const fmap = new Map(fragments.map((f) => [f.id, f]));
  // Read the same endpoint as the student, before selection or filing. Never
  // fill in a missing ID, page kind or question from the expected inventory.
  const anchor = intake.photos.find(p => p.paperSet);
  check(anchor, 'missing_paper_entry');
  const paper = await call('/intake/photos/' + encodeURIComponent(anchor.id) + '/paper');
  function reference(region) {
    const id = idMap.get(region.fragmentId);
    const input = rawById.get(id);
    return input && input.assetId === region.assetId && input.role === region.role && input.text === region.text
      && input.check === region.check && input.subpart === region.subpart && input.number === region.number
      && input.revision === region.revision && region.crop === api.fragmentCropUrl(input, 'big')
      && region.uncertain === (input.check !== 'passed' || !!input.uncertainties.length) ? id : null;
  }
  const structure = {
    pagesValid: paper.pages.length === x.pages.length && x.pages.every(p => {
      const page = paper.pages.find(a => a.assetId === p.assetId);
      return page && validPaperPage(page, p, api.assetImageUrl(p.assetId, p.sourceHash, 'big'), {
        unsupported: !!api.unsupportedSubject(p.extraction?.document.subject),
        unknownSide: paper.issues.includes('unknown_side'),
      });
    }),
    questions: paper.questions.map(q => ({
      number: q.number,
      stems: q.stems.map(reference),
      diagrams: q.diagrams.map(reference),
      parts: q.parts.map(p => ({ key: p.key, fragmentIds: p.fragmentIds.map(id => idMap.get(id) ?? null) })),
      issues: q.issues,
    })),
    pending: paper.pending.map(p => ({ fragmentId: reference(p), reason: p.reason })),
    issues: paper.issues,
  };
  const answers = await call('/intake/photos/' + encodeURIComponent(anchor.id) + '/responses');
  const responses = {
    snapshotValid: typeof paper.snapshot === 'string' && !!paper.snapshot.trim() && paper.snapshot === answers.snapshot,
    questions: answers.questions.map(q => ({
      number: q.number,
      regions: q.regions.map(r => ({ id: reference(r), kind: r.kind, part: r.part })),
      missingParts: q.missingParts,
      issues: q.issues,
    })),
    pending: answers.pending.map(r => ({ id: reference(r), reason: r.reason })),
    issues: answers.issues,
  };
  // A read-only P2 projection can show a checked continuation or a child
  // that is not in the parent's stored bundle. Resolve only exact live links.
  // The P0 scorer still checks these against the independent human inventory.
  const verifyTrace = (line, row) => {
    const id = idMap.get(line.fragmentId), f = rawById.get(id);
    if (!f || !responses.snapshotValid) return null;
    const page = paper.pages.find(p => p.assetId === f.assetId);
    if (!page || page.source !== api.assetImageUrl(f.assetId, f.sourceHash, 'big')
      || line.crop !== api.fragmentCropUrl(f, 'big')) return null;
    return validTrace({ line, f, page, responses, row, id }) ? id : null;
  };
  const mapId = (f) => idMap.get(f.fragmentId);
  for (const q of raw)
    for (const f of refs(q)) {
      const rec = fmap.get(mapId(f));
      check(rec, 'record_refs_external_fragment');
      rec.stored.push({ n: num(q), hidden: api.unplacedMaterial(q), conflict: q.unresolved.includes('association') });
    }
  const candidates = new Map();
  const grouped = new Set(intake.groups?.flatMap((g) => g.photoIds) ?? []);
  // Same rule as IntakePage: render ungrouped photos only when their id is absent from every group.
  const source = [
    ...(intake.groups || []).map((g) => ({ ids: g.photoIds, kind: 'group', title: g.title, list: g.candidates })),
    ...intake.photos
      .filter((p) => !grouped.has(p.id))
      .flatMap((p) =>
        p.candidates.map((c) => ({ ids: [p.id], kind: 'photo', title: c.label, list: [{ ...c, photoId: p.id }] })),
      ),
  ];
  const cards = [];
  for (const c of source) {
    const rows = [];
    for (const cand of c.list) {
      const key = splitId(cand.id),
        revision = Number(cand.id.slice(key.length + 1)),
        isPreview = key.startsWith('mfr_');
      const fragment = isPreview ? rawById.get(idMap.get(key)) : null;
      const matches = isPreview ? raw.filter((q) => q.stem.some((f) => f.fragmentId === key)) : [];
      check(
        !isPreview || (fragment?.role === 'question' && fragment.assetId === cand.photoId),
        'bad_preview_reference',
      );
      const q = isPreview ? (matches.length === 1 ? matches[0] : null) : qById.get(key);
      check(q || isPreview, 'candidate_without_question');
      const rowId = 'c' + (cards.length + 1) + 'r' + (rows.length + 1);
      const context = q && api.questionInPairedSet(store, q, lookup) ? api.contextQuestions(q, raw) : [];
      const direct = q ? refs(q).map(mapId) : [idMap.get(key)];
      const links = uniq([
        ...direct,
        ...context
          .flatMap((parent) => api.preferredQuestionStem(store, parent, parent.stem, undefined, lookup))
          .map(mapId),
      ]);
      const pool = links.map((id) => fmap.get(id));
      check(pool.every(Boolean), 'external_candidate_fragment');
      const n = q ? num(q) : cleanN(fragment.number);
      const part = numberPart(q ? api.questionSubpart(q) : fragment.subpart);
      const list = {
        ...newAudit(),
        excerptPresent: !!text(cand.excerpt),
        excerptVerified: verifyExcerpt(cand.excerpt, pool),
      };
      list.crop = linkedCrop(cand.crop, idMap, pool, 'crop', 0, list);
      list.figure = cand.figureCrop ? linkedCrop(cand.figureCrop, idMap, pool, 'figures', 0, list) : null;
      const row = {
        id: rowId,
        n,
        part,
        verdict: cand.verdict,
        preselected: cand.preselected === true,
        unanswered: cand.unanswered === true,
        preview: isPreview,
        linked: !!q,
        labelOk: labelMatches(cand.label, n, c.kind === 'group' ? part : ''),
        list,
        unresolved: q ? q.unresolved.slice() : ['association'],
        refs: links,
        header: q ? api.questionFullMarks(q) : null,
        direct,
        detail: null,
        filed: null,
      };
      // owners is only the internal association. visibleIn is the actual detail response.
      for (const f of pool) f.owners.push(rowId);
      await inspectCandidate({ call, key, revision, row, pool, rawById, idMap, pageOf, pageOfUrl, n, sideById, fmap, verifyTrace });
      rows.push(row);
      check(!candidates.has(cand.id), 'repeated_candidate_ref');
      candidates.set(cand.id, { row, photo: cand.photoId, questionId: q?.id });
    }
    if (rows.length)
      cards.push({
        kind: c.kind,
        pages: c.ids.map((id) => pageOf.get(id)),
        n: rows[0].n,
        titleN: cleanN(c.title),
        titleOk: rows.every((r) => titleOk(c.title, r.n)),
        rows,
      });
  }
  const itemsById = new Map(),
    selected = { before: existing, requested: 0, included: 0, skipped: 0, pending: 0, after: null };
  const batches = new Map();
  for (const [id, v] of candidates) {
    check(pageOf.has(v.photo), 'missing_submission_photo');
    if (!batches.has(v.photo)) batches.set(v.photo, []);
    batches.get(v.photo).push(id);
  }
  for (const [photo, list] of batches) {
    for (let start = 0; start < list.length; start += 120) {
      const ids = list.slice(start, start + 120);
      const result = await call('/intake/photos/' + encodeURIComponent(photo) + '/select', { ids });
      check(result.ok, 'file_selection_rejected');
      selected.requested += ids.length;
      for (const k of ['included', 'skipped', 'pending']) selected[k] += result[k] ?? 0;
    }
  }
  const after = new Map(store.listQuestions().map((q) => [q.id, q]));
  for (const { row, questionId } of candidates.values()) {
    const q = after.get(questionId);
    if (!q?.itemId) continue;
    if (!itemsById.has(q.itemId)) {
      const item = { id: 'i' + (itemsById.size + 1), n: num(q), pages: null, work: null, marks: null };
      await inspectItem({ call, q, row, item, fmap, rawById, pageOfUrl, idMap, sideById });
      itemsById.set(q.itemId, item);
    }
    row.filed = itemsById.get(q.itemId).id;
  }
  selected.after = store.db.prepare('SELECT COUNT(*) n FROM error_item').get().n;
  const dbItems = new Set(
    store.db
      .prepare('SELECT id FROM error_item')
      .all()
      .map((i) => i.id),
  );
  check(
    [...itemsById.keys()].every((k) => dbItems.has(k)),
    'missing_filed_item',
  );
  return {
    caseId: x.caseId,
    scenario: x.name,
    changed: x.changed,
    removed: x.removed,
    duplicate: x.dup,
    paired: api.capturePairing(store, cid),
    structure,
    responses,
    pages,
    fragments,
    internal: raw.length,
    hidden: raw.filter(api.unplacedMaterial).length,
    visibleCandidates: candidates.size,
    groups: intake.groups?.length || 0,
    cards,
    items: [...itemsById.values()],
    selected,
    preview,
    inspected: { detail: true, filing: true, items: true },
    busy: intake.busy,
  };
}

export function validTrace({ line, f, page, responses, row, id }) {
  if (line.fragmentId !== f.fragmentId || line.role !== f.role || line.text !== f.text || line.revision !== f.revision
    || page.assetId !== f.assetId || page.source !== line.source || line.pageKind !== page.pageKind) return false;
  const held = responses.pending.some(p => p.id === id);
  if (line.pending) return held && row.direct.includes(id) && line.part === null;
  if (held || line.pending !== false || f.check !== 'passed' || f.uncertainties.length || !row.n
    || cleanN(f.number) !== row.n || (row.part && row.part !== cleanPart(line.part))) return false;
  const links = responses.questions.flatMap(q => q.regions.filter(r => r.id === id).map(r => ({ ...r, n: cleanN(q.number) })));
  return links.length === 1 && links[0].n === row.n && links[0].part === line.part;
}

async function inspectCandidate({
  call,
  key,
  revision,
  row,
  pool,
  rawById,
  idMap,
  pageOf,
  pageOfUrl,
  n,
  sideById,
  fmap,
  verifyTrace,
}) {
  const d = await call('/intake/candidates/' + encodeURIComponent(key) + '?revision=' + revision);
  check(d.id === key && d.revision === revision, 'candidate_detail_identity_mismatch');
  const audit = newAudit();
  // Keep the real ids in this transient map, never in the published report.
  const authored = pool.map((o) => ({ ...o, fragmentId: rawById.get(o.id)?.fragmentId }));
  const stem = matchTextRows(d.stem, authored, 'stem', (t) => t.role, audit);
  const figures = d.figures.map((t, i) => linkedCrop(t.crop, idMap, pool, 'figures', i, audit)).filter(Boolean);
  const traces = [...authored];
  const pending = [];
  function displayed(entries, kind) {
    return entries.filter((t, i) => {
      if (!('pending' in t || 'revision' in t || 'fragmentId' in t)) return true;
      const id = verifyTrace(t, row);
      if (!id || (kind === 'marks') !== (t.role === 'teacher_mark')) {
        problem(audit, kind, i, 'unverified_source');
        return false;
      }
      if (t.pending) {
        pending.push(id);
        return false;
      }
      if (!row.refs.includes(id)) {
        row.refs.push(id);
        fmap.get(id).owners.push(row.id);
        traces.push({ ...fmap.get(id), fragmentId: t.fragmentId });
      }
      return true;
    });
  }
  const workRows = displayed(d.work, 'work'), markRows = displayed(d.marks, 'marks');
  const work = matchTextRows(workRows, traces, 'work', workRole, audit);
  const marks = matchTextRows(markRows, traces, 'marks', () => 'teacher_mark', audit);
  const crop = linkedCrop(d.crop, idMap, pool, 'crop', 0, audit);
  const origin = pageOfUrl(d.source);
  if (d.source && (!origin || (crop && rawById.get(crop).assetId !== pageKey(d.source))))
    problem(audit, 'source', 0, 'wrong_asset');
  if (new Set(figures).size !== figures.length) problem(audit, 'figures', 0, 'repeated_id');
  const grade = d.grades?.find((g) => !g.stale && g.score);
  row.detail = {
    ...audit,
    stem,
    figures,
    work,
    marks,
    crop,
    origin,
    labelOk: labelMatches(d.label, n),
    stemPresent: stemPresent(d.stem),
    stemVerified: stemPresent(d.stem) && !hasIssue(audit, 'stem') && stem.length === d.stem.length,
    labelled: labelled(workRows, work, sideById, audit),
    workCount: workRows.length,
    markCount: markRows.length,
    pending,
    verdict: d.verdict,
    unanswered: d.unanswered === true,
    preselected: d.preselected === true,
    wrongParts: (d.wrongParts ?? []).map(numberPart),
    missingPages: (d.missingPages ?? []).map((t) => pageOf.get(t) ?? String(t)),
    answerCount: d.answers?.length ?? 0,
    gradeCount: d.grades?.length ?? 0,
    score: d.score ?? null,
    gradeScore: grade?.score ?? null,
    partStates: d.partStates ?? {},
    state: d.answerState ?? (d.unanswered ? 'unanswered' : null),
  };
  for (const id of uniq([...stem, ...figures, ...work, ...marks])) fmap.get(id).visibleIn.push(row.id);
}

async function inspectItem({ call, q, row, item, fmap, rawById, pageOfUrl, idMap, sideById }) {
  const d = await call('/items/' + q.itemId);
  check(d.item.id === q.itemId, 'item_identity_mismatch');
  const audit = newAudit(),
    pool = row.refs.map((id) => fmap.get(id));
  const sourceById = new Map(pool.map((f) => [rawById.get(f.id).fragmentId, f]));
  const work = matchItemRows(d.work, sourceById, 'work', workRole, audit);
  const marks = matchItemRows(d.marking, sourceById, 'marks', () => 'teacher_mark', audit);
  const stem = itemStem(d.questionText, pool, audit);
  const displayed = row.detail?.stem.filter((id) => fmap.get(id).role === 'question' && text(fmap.get(id).text));
  if (displayed && stem.length && JSON.stringify(displayed) !== JSON.stringify(stem))
    problem(audit, 'stem', 0, 'different_from_candidate');
  const sources = [];
  d.images.forEach((t, i) => {
    const source = pageOfUrl(t.fullUrl || t.url);
    if (!source) return problem(audit, 'images', i, 'unknown_page');
    if (t.fullUrl && t.url && pageKey(t.fullUrl) !== pageKey(t.url)) problem(audit, 'images', i, 'different_thumbnail');
    if (sources.includes(source)) problem(audit, 'images', i, 'repeated_page');
    sources.push(source);
  });
  const figures = (d.figures ?? []).map((t, i) => linkedCrop(t.crop, idMap, pool, 'figures', i, audit)).filter(Boolean);
  Object.assign(item, {
    ...audit,
    pages: uniq(sources),
    work,
    marks,
    stem,
    figures,
    imageCount: d.images.length,
    badge: d.badge,
    judgmentPresent: !!text(d.intakeJudgment),
    sourceAnswerCount: d.sourceAnswers?.length ?? 0,
    score: d.score ?? null,
    partStates: d.partStates ?? {},
    stemPresent: !!text(d.questionText),
    stemVerified: stem.length > 0 && !hasIssue(audit, 'stem'),
    excerptVerified: verifyExcerpt(d.item.excerpt, pool),
    fallbackExcerpt: !d.editable && text(d.questionText) === text(d.item.excerpt),
    editable: d.editable === true,
    labelled: labelled(d.work, work, sideById, audit),
    workCount: d.work.length,
    markCount: d.marking.length,
    textOnly: d.textOnly === true,
  });
}
