import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { getDb, newId, now } from '../../src/db/connection.js';
import { ensureStudentProfile } from '../../src/services/studentService.js';
import { MaterialStore } from '../../src/materials/store.js';
import { applyBackgroundCorrections, fastStageSucceeded } from '../../src/materials/backgroundVerify.js';
import { syncMaterialLearning, setQuestionIncluded } from '../../src/materials/learning.js';
import { readQuestion } from '../../src/materials/queries.js';
import { insightState } from '../../src/v2/insightService.js';
import type { Extraction, Fragment } from '../../src/materials/contracts.js';

/**
 * Merge rule (#215): the background lane may overwrite ONLY the question stem text, and only when
 * every condition holds. These tests drive applyBackgroundCorrections directly with crafted legacy
 * results on the shared test database, so each condition can be isolated.
 */
const FAST_TEXT = '快速录入题干：计算 1+1';
const LEGACY_TEXT = '核对后题干：计算 1+1';

function fixture(options: { filed?: boolean; fastText?: string } = {}) {
  const db = getDb(); const owner = ensureStudentProfile().id; const store = new MaterialStore(db, owner);
  const batch = newId('bat'); const asset = newId('ast');
  db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES (?,?,?)').run(batch, owner, now());
  db.prepare('INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at) VALUES (?,?,?,?,?,?,?,?)').run(asset, batch, 'synthetic.jpg', 'image/jpeg', 1, 'hash', '/synthetic.jpg', now());
  const capture = store.createCapture(randomUUID());
  db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id) VALUES (?,?,?,?)').run(asset, owner, capture.id, asset);
  const question = store.createQuestion({ number: '1', subject: '数学' }).id;
  const add = (role: Fragment['role'], text: string, extra: Partial<Fragment> = {}) => {
    const fragment: Fragment = { assetId: asset, fragmentId: newId('mfr'), revision: 1, box: { x: 0, y: 0, width: 1, height: 0.4 }, sourceHash: 'hash', role, text, number: '1', subpart: null, page: null, order: 0, requiresDiagram: false, check: 'passed', uncertainties: [], ...extra };
    store.putFragment(fragment); store.linkFragment(fragment.fragmentId, 1, { questionId: question, attemptId: null });
    return fragment;
  };
  const stem = add('question', options.fastText ?? FAST_TEXT, { chapter: '第一章 有理数', knowledgePoints: ['正数和负数'] });
  add('student_work', '1+1=3');
  // A cross mark files the question; a tick leaves it unfiled.
  add('teacher_mark', options.filed === false ? '√' : '×');
  const fast: Extraction = { assetId: asset, revision: 1, document: { title: null, subject: '数学', date: null, printedCode: null, page: null }, fragments: [stem], warnings: [], runs: [] };
  db.prepare('UPDATE material_asset SET extraction_json=?, status=? WHERE owner_id=? AND id=?').run(JSON.stringify(fast), 'extracted', owner, asset);
  // #216: filing is an explicit student pick; a filed fixture records it, an unfiled one does not.
  if (options.filed !== false) setQuestionIncluded(store, question, true, store.getQuestion(question)!.revision);
  const itemId = store.getQuestion(question)!.itemId;
  const legacyFragment = (extra: Partial<Fragment> = {}): Fragment => ({ assetId: asset, fragmentId: newId('mfr'), revision: 1, box: { x: 0, y: 0, width: 1, height: 0.4 }, sourceHash: 'hash', role: 'question', text: LEGACY_TEXT, number: '1', subpart: null, page: null, order: 0, requiresDiagram: false, check: 'passed', uncertainties: [], ...extra });
  const legacy = (fragments: Fragment[], warnings: string[] = []): Extraction => ({ assetId: asset, revision: 1, document: fast.document, fragments, warnings, runs: [] });
  return { db, store, question, asset, owner, stem, itemId, fast, legacyFragment, legacy };
}
const stemText = (store: MaterialStore, question: string) => readQuestion(store, question)!.stem.find(f => f.role === 'question')!.text;

describe('background verification merge rule', () => {
  it('corrects a filed item through the material text path: revision bumps, excerpt updates, insight re-queues, no correction row', () => {
    const f = fixture();
    expect(f.itemId).toBeTruthy();
    const before = readQuestion(f.store, f.question)!;
    const markBefore = f.db.prepare("SELECT content_json FROM material_fragment WHERE owner_id=? AND id=?").get(f.owner, before.teacherMarks[0]!.fragmentId);
    const summary = applyBackgroundCorrections(f.store, f.asset, 1, f.legacy([f.legacyFragment()]));
    expect(summary).toMatchObject({ questions: 1, corrected: 1, skipped: 0, regionsFailed: 0 });
    expect(stemText(f.store, f.question)).toBe(LEGACY_TEXT);
    const after = readQuestion(f.store, f.question)!;
    expect(after.revision).toBeGreaterThan(before.revision);
    // The student-visible excerpt follows the corrected stem.
    expect(f.db.prepare('SELECT text_excerpt FROM error_item WHERE id=?').get(f.itemId)).toEqual({ text_excerpt: LEGACY_TEXT });
    // The AI explanation is re-queued exactly like after a student edit.
    expect(insightState(f.itemId!).state).toBe('queued');
    // No student-correction history is fabricated; verdict, marks, inclusion, boxes and classification stay.
    expect(f.db.prepare('SELECT count(*) n FROM correction WHERE item_id=?').get(f.itemId)).toEqual({ n: 0 });
    // The student's one explicit pick stays the only inclusion record; the lane never adds one.
    expect(f.db.prepare('SELECT count(*) n FROM material_inclusion WHERE owner_id=? AND question_id=?').get(f.owner, f.question)).toEqual({ n: 1 });
    expect(f.store.getQuestion(f.question)!.itemId).toBe(f.itemId);
    expect(f.db.prepare("SELECT content_json FROM material_fragment WHERE owner_id=? AND id=?").get(f.owner, after.teacherMarks[0]!.fragmentId)).toEqual(markBefore);
    const stemAfter = after.stem.find(fr => fr.role === 'question')!;
    expect(stemAfter.box).toEqual(before.stem.find(fr => fr.role === 'question')!.box);
    expect(stemAfter.chapter).toBe('第一章 有理数');
    expect(stemAfter.knowledgePoints).toEqual(['正数和负数']);
    expect(f.db.prepare('SELECT chapter,knowledge_tags FROM error_item WHERE id=?').get(f.itemId)).toEqual({ chapter: '第一章 有理数', knowledge_tags: '["正数和负数"]' });
    // The link event records the background origin, never a student edit.
    const link = f.db.prepare("SELECT basis_json FROM material_link_event WHERE owner_id=? AND fragment_id=? ORDER BY revision DESC LIMIT 1").get(f.owner, f.stem.fragmentId) as { basis_json: string };
    expect(JSON.parse(link.basis_json).reason).toBe('background_verify');
    // One audit event per corrected question; the summary carries ids and lengths only, never text.
    expect(f.db.prepare("SELECT entity_type,entity_id FROM audit_event WHERE name='material_background_correction'").all()).toContainEqual({ entity_type: 'item', entity_id: f.itemId });
    expect(summary!.corrections).toEqual([{ questionId: f.question, fragmentId: f.stem.fragmentId, itemId: f.itemId, beforeLength: FAST_TEXT.length, afterLength: LEGACY_TEXT.length }]);
    expect(JSON.stringify(summary)).not.toContain('题干');
  });

  it('skips when more than one legacy fragment matches the same number and subpart', () => {
    const f = fixture();
    const summary = applyBackgroundCorrections(f.store, f.asset, 1, f.legacy([f.legacyFragment(), f.legacyFragment({ text: '另一个核对结果' })]));
    expect(summary).toMatchObject({ corrected: 0, skipped: 1 });
    expect(stemText(f.store, f.question)).toBe(FAST_TEXT);
  });

  it.each(['low', 'failed', 'unchecked'] as const)('skips a legacy fragment whose check is %s', check => {
    const f = fixture();
    const summary = applyBackgroundCorrections(f.store, f.asset, 1, f.legacy([f.legacyFragment({ check })]));
    expect(summary).toMatchObject({ corrected: 0, skipped: 1 });
    expect(stemText(f.store, f.question)).toBe(FAST_TEXT);
  });

  it('skips a passed legacy fragment that still carries uncertainties', () => {
    const f = fixture();
    const summary = applyBackgroundCorrections(f.store, f.asset, 1, f.legacy([f.legacyFragment({ uncertainties: ['missing_diagram'] })]));
    expect(summary).toMatchObject({ corrected: 0, skipped: 1 });
    expect(stemText(f.store, f.question)).toBe(FAST_TEXT);
  });

  it.each(['', '   \n '])('never blanks a stem: a passed legacy read with empty text %j is skipped (review #215)', text => {
    const f = fixture();
    const summary = applyBackgroundCorrections(f.store, f.asset, 1, f.legacy([f.legacyFragment({ text })]));
    expect(summary).toMatchObject({ corrected: 0, skipped: 1 });
    expect(stemText(f.store, f.question)).toBe(FAST_TEXT);
  });

  it('a stored result is fast only while no legacy locate succeeded on the same revision (flag flip retry, review #215)', () => {
    const done = { round: 1, attempts: 1, state: 'succeeded' as const, result: {} };
    expect(fastStageSucceeded({ stages: { 'material-v1:1:fast': done }, retryRequestIds: [] } as never, 1)).toBe(true);
    expect(fastStageSucceeded({ stages: { 'material-v1:1:fast:2': done }, retryRequestIds: [] } as never, 1)).toBe(true);
    expect(fastStageSucceeded({ stages: { 'material-v1:1:fast': done, 'material-v1:1:locate': done }, retryRequestIds: [] } as never, 1)).toBe(false);
    expect(fastStageSucceeded({ stages: { 'material-v1:1:fast': done }, retryRequestIds: [] } as never, 2)).toBe(false);
  });

  it.each([
    ['计算 1+1（5分）', '核对后：计算 1+1（6分）'],
    ['计算 1+1', '核对后：计算 1+1（6分）'],
    ['计算 1+1（5分）', '核对后：计算 1+1'],
  ])('never changes the printed full marks, which decide the verdict: %s -> %s (Codex review #221)', (fastText, legacyText) => {
    const f = fixture({ filed: false, fastText });
    const itemsBefore = f.db.prepare('SELECT count(*) n FROM error_item').get();
    const summary = applyBackgroundCorrections(f.store, f.asset, 1, f.legacy([f.legacyFragment({ text: legacyText })]));
    expect(summary).toMatchObject({ corrected: 0, skipped: 1 });
    expect(stemText(f.store, f.question)).toBe(fastText);
    expect(f.store.getQuestion(f.question)!.itemId).toBeNull();
    expect(f.db.prepare('SELECT count(*) n FROM error_item').get()).toEqual(itemsBefore);
  });

  it('still corrects a stem whose full marks stay the same', () => {
    const f = fixture({ fastText: '计算 1+l（5分）' });
    const summary = applyBackgroundCorrections(f.store, f.asset, 1, f.legacy([f.legacyFragment({ text: '计算 1+1（5分）' })]));
    expect(summary).toMatchObject({ corrected: 1 });
    expect(stemText(f.store, f.question)).toBe('计算 1+1（5分）');
  });

  it('skips when the texts differ only in whitespace (normalization compares trim + collapsed runs)', () => {
    const f = fixture({ fastText: '计算  1+1\n' });
    const summary = applyBackgroundCorrections(f.store, f.asset, 1, f.legacy([f.legacyFragment({ text: ' 计算 1+1 ' })]));
    expect(summary).toMatchObject({ corrected: 0, skipped: 1 });
    expect(stemText(f.store, f.question)).toBe('计算  1+1\n');
  });

  it('skips when number or subpart does not match exactly', () => {
    for (const extra of [{ number: '2' }, { subpart: '(1)' }]) {
      const f = fixture();
      const summary = applyBackgroundCorrections(f.store, f.asset, 1, f.legacy([f.legacyFragment(extra)]));
      expect(summary).toMatchObject({ corrected: 0, skipped: 1 });
      expect(stemText(f.store, f.question)).toBe(FAST_TEXT);
    }
  });

  it('skips a question the student already corrected through the correction flow', () => {
    const f = fixture();
    f.db.prepare('INSERT INTO correction(id,item_id,field,method,created_at) VALUES (?,?,?,?,?)').run(newId('cor'), f.itemId, 'questionText', 'keyboard', now());
    const summary = applyBackgroundCorrections(f.store, f.asset, 1, f.legacy([f.legacyFragment()]));
    expect(summary).toMatchObject({ corrected: 0, skipped: 1 });
    expect(stemText(f.store, f.question)).toBe(FAST_TEXT);
  });

  it('skips a stem fragment whose current text no longer equals what the fast result wrote', () => {
    const f = fixture();
    // A material-layer edit without a correction row (e.g. a legacy transcript sync) still wins.
    f.store.putFragment({ ...f.stem, revision: 2, text: '学生已经改过的题干' });
    f.store.linkFragment(f.stem.fragmentId, 2, { questionId: f.question, attemptId: null });
    const summary = applyBackgroundCorrections(f.store, f.asset, 1, f.legacy([f.legacyFragment()]));
    expect(summary).toMatchObject({ corrected: 0, skipped: 1 });
    expect(stemText(f.store, f.question)).toBe('学生已经改过的题干');
  });

  it('returns null (superseded) when the photo moved to a different revision', () => {
    const f = fixture();
    f.db.prepare('UPDATE material_asset SET revision=2 WHERE owner_id=? AND id=?').run(f.owner, f.asset);
    expect(applyBackgroundCorrections(f.store, f.asset, 1, f.legacy([f.legacyFragment()]))).toBeNull();
    expect(stemText(f.store, f.question)).toBe(FAST_TEXT);
  });

  it('corrects an unfiled question without creating an error item; later filing uses the corrected text', () => {
    const f = fixture({ filed: false });
    expect(f.itemId).toBeNull();
    const itemsBefore = f.db.prepare('SELECT count(*) n FROM error_item').get();
    const summary = applyBackgroundCorrections(f.store, f.asset, 1, f.legacy([f.legacyFragment()]));
    expect(summary).toMatchObject({ corrected: 1, skipped: 0 });
    expect(stemText(f.store, f.question)).toBe(LEGACY_TEXT);
    expect(f.store.getQuestion(f.question)!.itemId).toBeNull();
    expect(f.db.prepare('SELECT count(*) n FROM error_item').get()).toEqual(itemsBefore);
    // The student files it later: the item is born from the corrected stem.
    setQuestionIncluded(f.store, f.question, true, readQuestion(f.store, f.question)!.revision);
    const item = f.store.getQuestion(f.question)!.itemId!;
    expect(item).toBeTruthy();
    expect(f.db.prepare('SELECT text_excerpt FROM error_item WHERE id=?').get(item)).toEqual({ text_excerpt: LEGACY_TEXT });
  });

  it('decides each question independently: one corrected, one skipped, counts only in the summary', () => {
    const f = fixture();
    const second = f.store.createQuestion({ number: '2', subject: '数学' }).id;
    const stem2: Fragment = { ...f.stem, fragmentId: newId('mfr'), number: '2', text: '快速录入题干二' };
    f.store.putFragment(stem2); f.store.linkFragment(stem2.fragmentId, 1, { questionId: second, attemptId: null });
    const fast: Extraction = { ...f.fast, fragments: [f.stem, stem2] };
    f.db.prepare('UPDATE material_asset SET extraction_json=? WHERE owner_id=? AND id=?').run(JSON.stringify(fast), f.owner, f.asset);
    // Question 2 has a low-confidence legacy match: it must stay untouched.
    const summary = applyBackgroundCorrections(f.store, f.asset, 1, f.legacy([f.legacyFragment(), f.legacyFragment({ number: '2', text: '核对后题干二', check: 'low' })], ['fragment_unavailable:q9:retry_budget_exhausted']));
    expect(summary).toMatchObject({ questions: 2, corrected: 1, skipped: 1, regionsFailed: 1 });
    expect(stemText(f.store, f.question)).toBe(LEGACY_TEXT);
    expect(stemText(f.store, second)).toBe('快速录入题干二');
    expect(JSON.stringify(summary)).not.toContain('题干');
  });

  it('a legacy result with no matching question fragment changes nothing', () => {
    const f = fixture();
    const summary = applyBackgroundCorrections(f.store, f.asset, 1, f.legacy([f.legacyFragment({ role: 'student_work' })]));
    expect(summary).toMatchObject({ questions: 1, corrected: 0, skipped: 1 });
    expect(stemText(f.store, f.question)).toBe(FAST_TEXT);
    syncMaterialLearning(f.store);
    expect(f.db.prepare('SELECT text_excerpt FROM error_item WHERE id=?').get(f.itemId)).toEqual({ text_excerpt: FAST_TEXT });
  });
});
