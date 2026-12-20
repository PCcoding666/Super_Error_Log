import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { answerSubpartLabels, createMaterialActionProvider, materialReplayValidator } from '../../src/materials/provider.js';
import { generateAnswerForBasis } from '../../src/materials/answers.js';
import { answerBasis } from '../../src/materials/queries.js';
import { SCHEMA_SQL } from '../../src/db/schema.js';
import { migrateMaterials } from '../../src/materials/schema.js';
import { MaterialStore } from '../../src/materials/store.js';
import type { Fragment } from '../../src/materials/contracts.js';

/**
 * #365: a candidate material_answer must not silently skip a numbered subquestion. These tests drive the
 * real parser path (createMaterialActionProvider → answerOutput) with a fake provider, the replay validator,
 * and the detection helper directly. All material is synthetic; every fragment carries distinct values.
 */
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

let order = 0;
const fragment = (fields: Partial<Fragment> = {}): Fragment => ({
  assetId: 'asset-365', revision: 1, sourceHash: 'synthetic-hash', fragmentId: `mfr_${randomUUID()}`,
  role: 'question', text: '', box: { x: 0, y: 0, width: 1, height: 0.1 }, number: '1', subpart: null,
  page: 1, order: order++, requiresDiagram: false, check: 'passed', uncertainties: [], ...fields,
});
const numberedStem = () => [
  fragment({ text: '(1) 求 x 的值。', order: 0 }),
  fragment({ text: '(2) 求 y 的值。', order: 1 }),
  fragment({ text: '(3) 求 z 的值。', order: 2 }),
];

/** A fake openai-compatible provider. Question-only fragments need no image, so no file is read. */
async function fakeAnswer(fragments: Fragment[], text: string, shape: (value: Record<string, unknown>) => unknown = value => value) {
  const requests: { system: string; payload: Record<string, unknown> }[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as { messages: { role: string; content: { type: string; text?: string }[] | string }[] };
    const system = body.messages.find(m => m.role === 'system')!.content as string;
    const content = body.messages.find(m => m.role === 'user')!.content as { type: string; text?: string }[];
    const payload = JSON.parse(content.find(p => p.type === 'text')!.text!) as Record<string, unknown> & { fragments: Fragment[]; questionId: string; basisKey: string };
    requests.push({ system, payload });
    const value = shape({ questionId: payload.questionId, basisKey: payload.basisKey, text, fragmentIds: payload.fragments.map(f => f.fragmentId) });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const provider = createMaterialActionProvider(
    { mode: 'openai', chat: { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, apiKey: 'synthetic', models: { material_extract: 'e', material_verify: 'v', material_answer: 'a', material_grade: 'g' }, timeoutMs: 2000, bailianOnly: false } },
    { source: () => ({ sourceHash: 'synthetic-hash', originalPath: '/nonexistent' }), request: async (_key, invoke) => invoke(new AbortController().signal) },
  );
  return { requests, run: () => provider.answer({ questionId: 'q-365', basisKey: 'basis-365', fragments }, new AbortController().signal) };
}
const invalidOutput = expect.objectContaining({ code: 'invalid_output' }) as unknown as Error;
const replayValue = (fragments: Fragment[], text: string) => ({ questionId: 'q-365', basisKey: 'basis-365', text, fragmentIds: fragments.map(f => f.fragmentId) });

describe('answerSubpartLabels detection (#365)', () => {
  it('detects a consecutive halfwidth run and a fullwidth run, in order', () => {
    expect(answerSubpartLabels([fragment({ text: '(1) 求 x。(2) 求 y。(3) 求 z。' })])).toEqual(['(1)', '(2)', '(3)']);
    expect(answerSubpartLabels([fragment({ text: '（1）求 x。（2）求 y。（3）求 z。' })])).toEqual(['(1)', '(2)', '(3)']);
    expect(answerSubpartLabels([fragment({ text: '(1) 求 x。（2）求 y。(3) 求 z。' })])).toEqual(['(1)', '(2)', '(3)']);
  });
  it('detects split question fragments by printed subpart identifiers', () => {
    const parts = [fragment({ text: '求 x。', subpart: '(1)', order: 0 }), fragment({ text: '求 y。', subpart: '（2）', order: 1 }), fragment({ text: '求 z。', subpart: '(3)', order: 2 })];
    expect(answerSubpartLabels(parts)).toEqual(['(1)', '(2)', '(3)']);
  });
  it('detects split question fragments by stem text across fragments', () => {
    expect(answerSubpartLabels(numberedStem())).toEqual(['(1)', '(2)', '(3)']);
  });
  it('keeps a back-reference after the run from breaking detection', () => {
    expect(answerSubpartLabels([fragment({ text: '(1) 求 x。(2) 求 y。(3) 利用(2)的结论求 z。' })])).toEqual(['(1)', '(2)', '(3)']);
  });
  it.each([
    ['ambiguous singleton', '（1）求 x。'],
    ['numbered choice list', '选项如下：\n（1）4\n（2）5\n（3）6'],
    ['ordinary coordinates', '已知点 A(1,2)、B(3,4)，求 AB。'],
    ['fullwidth coordinates', '已知点 A（1，2）、B（3，4），求 AB。'],
    ['short math expressions', '计算 (1+2)×(3-1) 与 (x+1)(x-1)。'],
    ['options', '选项 (A) (B) (C) (D)。'],
    ['a date', '（2026）年某月某日。'],
    ['adjacent product', '计算 (1)(2) 的积。'],
    ['reversed stem order', '(3) 求 z。(2) 求 y。(1) 求 x。'],
    ['a gap without (2)', '(1) 求 x。(3) 求 z。'],
    ['starting at (2)', '(2) 求 y。(3) 求 z。'],
  ])('does not require labels for %s', (_label, text) => {
    expect(answerSubpartLabels([fragment({ text })])).toEqual([]);
  });
  it('ignores nonquestion roles even when they carry numbers or subparts', () => {
    for (const role of ['student_work', 'reference_answer', 'teacher_mark', 'correction', 'diagram', 'unknown'] as const) {
      expect(answerSubpartLabels([fragment({ role, text: '(1) 求 x。(2) 求 y。(3) 求 z。', subpart: '(1)' })])).toEqual([]);
    }
    expect(answerSubpartLabels([fragment({ text: '1+1=?' }), fragment({ role: 'reference_answer', text: '(1)(2)(3)', subpart: '(2)' })])).toEqual([]);
  });
  it('does not require labels for an ordinary independent single question', () => {
    expect(answerSubpartLabels([fragment({ text: '解方程 x²-5x+6=0。' })])).toEqual([]);
  });
});

describe('material_answer real parser path enforces ordered labels (#365)', () => {
  it('accepts ordered labels, records the stage-only prompt version and asks for ordered labelled answers', async () => {
    const f = await fakeAnswer(numberedStem(), '(1) x=1。(2) y=2。(3) z=3。');
    const output = await f.run();
    expect(output.text).toBe('(1) x=1。(2) y=2。(3) z=3。');
    expect(output.run.promptVersion).toBe('material-answer-v1.2');
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]!.payload.subparts).toEqual(['(1)', '(2)', '(3)']);
    expect(String(f.requests[0]!.payload.schema && (f.requests[0]!.payload.schema as Record<string, unknown>).text)).toContain('(1)、(2)、(3)');
    expect(String((f.requests[0]!.payload.schema as Record<string, unknown>).text)).toContain('不确定');
    expect(f.requests[0]!.system).toContain('按小问编号顺序逐问标注作答');
  });
  it('fails closed when a required label is omitted, without an extra AI request', async () => {
    const f = await fakeAnswer(numberedStem(), '(1) x=1。(3) z=3。');
    await expect(f.run()).rejects.toThrowError(invalidOutput);
    expect(f.requests).toHaveLength(1);
  });
  it('fails closed when the labels are out of order', async () => {
    const f = await fakeAnswer(numberedStem(), '(3) z=3。(2) y=2。(1) x=1。');
    await expect(f.run()).rejects.toThrowError(invalidOutput);
    expect(f.requests).toHaveLength(1);
  });
  it('accepts an explicitly uncertain part that keeps its label', async () => {
    const f = await fakeAnswer(numberedStem(), '(1) x=1。(2) 条件不足，无法确定。(3) z=3。');
    await expect(f.run()).resolves.toMatchObject({ text: '(1) x=1。(2) 条件不足，无法确定。(3) z=3。' });
  });
  it('accepts fullwidth labels in the answer', async () => {
    const f = await fakeAnswer(numberedStem(), '（1）x=1（2）y=2（3）z=3');
    await expect(f.run()).resolves.toMatchObject({ run: { promptVersion: 'material-answer-v1.2' } });
  });
  it('enforces labels for split question fragments too', async () => {
    const parts = [fragment({ text: '求 x。', subpart: '(1)', order: 0 }), fragment({ text: '求 y。', subpart: '(2)', order: 1 }), fragment({ text: '求 z。', subpart: '(3)', order: 2 })];
    const ok = await fakeAnswer(parts, '(1) x=1。(2) y=2。(3) z=3。');
    await expect(ok.run()).resolves.toMatchObject({ text: '(1) x=1。(2) y=2。(3) z=3。' });
    const bad = await fakeAnswer(parts, '(1) x=1。(3) z=3。');
    await expect(bad.run()).rejects.toThrowError(invalidOutput);
  });
  it('leaves an ordinary single question and unrelated answer roles untouched', async () => {
    const single = await fakeAnswer([fragment({ text: '1+1=?' })], '2');
    const output = await single.run();
    expect(output.text).toBe('2');
    expect(single.requests[0]!.payload.subparts).toEqual([]);
    expect((single.requests[0]!.payload.schema as Record<string, unknown>).text).toBe('完整参考解答；不确定处明确说明');
    const unrelated = await fakeAnswer([fragment({ text: '1+1=?' }), fragment({ role: 'reference_answer', text: '(1) a。(2) b。(3) c。', subpart: '(1)' })], '2');
    await expect(unrelated.run()).resolves.toMatchObject({ text: '2' });
    expect(unrelated.requests[0]!.payload.subparts).toEqual([]);
  });
});

describe('material_answer replay keeps deliberate legacy compatibility (#365)', () => {
  const newPayload = (fragments: Fragment[]) => ({ operation: 'answer', questionId: 'q-365', basisKey: 'basis-365', fragments, subparts: answerSubpartLabels(fragments) });
  const legacyPayload = (fragments: Fragment[]) => ({ operation: 'answer', questionId: 'q-365', basisKey: 'basis-365', fragments });
  it('replays a new-request answer through the same ordered-label rule', () => {
    const fragments = numberedStem();
    const validate = materialReplayValidator(newPayload(fragments))!;
    expect(() => validate(replayValue(fragments, '(1) x=1。(2) y=2。(3) z=3。'))).not.toThrow();
    expect(() => validate(replayValue(fragments, '(1) x=1。(3) z=3。'))).toThrowError(invalidOutput);
    expect(() => validate(replayValue(fragments, '(3) z=3。(2) y=2。(1) x=1。'))).toThrowError(invalidOutput);
  });
  it('does not flip a pre-prompt stored answer that has no labels', () => {
    const fragments = numberedStem();
    const legacy = materialReplayValidator(legacyPayload(fragments))!;
    expect(() => legacy(replayValue(fragments, 'x=1, y=2, z=3'))).not.toThrow();
    // The same output under the new prompt is rejected: the rule is gated on the request marker, not the text.
    const current = materialReplayValidator(newPayload(fragments))!;
    expect(() => current(replayValue(fragments, 'x=1, y=2, z=3'))).toThrowError(invalidOutput);
  });
  it('still replays an ordinary single question without a label requirement', () => {
    const fragments = [fragment({ text: '1+1=?' })];
    for (const payload of [newPayload(fragments), legacyPayload(fragments)]) {
      expect(() => materialReplayValidator(payload)!(replayValue(fragments, '2'))).not.toThrow();
    }
  });
});

describe('answerSubpartLabels avoids positional false positives (#365 review)', () => {
  it.each([
    ['function values f(1)+f(2)', '已知 f(1)+f(2) 的值，求 f(3)。'],
    ['arithmetic (1) + (2)', '计算 (1) + (2) 的和。'],
    ['inline Chinese reference 由（1）和（2）可知', '由（1）和（2）可知结论成立。'],
    ['a forward gap (1)(2)(4) with text', '(1) 求 x。(2) 求 y。(4) 求 z。'],
    ['inline numbered answer options', '方程的解是（ ）(1) 2 (2) 3 (3) 4 (4) 5'],
    ['adjacent product with a gap', '计算 (1)(2)(4) 的积。'],
  ])('does not require labels for %s', (_label, text) => {
    expect(answerSubpartLabels([fragment({ text })])).toEqual([]);
  });
  it('still detects real subquestions after a preamble and keeps a line-start back-reference from breaking the run', () => {
    expect(answerSubpartLabels([fragment({ text: '已知函数 f(x)。(1) 求定义域。(2) 求值域。' })])).toEqual(['(1)', '(2)']);
    expect(answerSubpartLabels([fragment({ text: '(1) 求 x。(2) 求 y。\n参考（2）的结论。' })])).toEqual(['(1)', '(2)']);
  });
  it('reads fragments page-then-order, keeping the actual stem order', () => {
    const later = fragment({ text: '(1) 求 x。', page: 1, order: 9 });
    const earlier = fragment({ text: '(2) 求 y。', page: 2, order: 0 });
    expect(answerSubpartLabels([later, earlier])).toEqual(['(1)', '(2)']);
  });
  it('canonicalizes bare-digit and mixed/fullwidth stored subparts', () => {
    const bare = [fragment({ text: '求 x。', subpart: '1', order: 0 }), fragment({ text: '求 y。', subpart: '2', order: 1 }), fragment({ text: '求 z。', subpart: '3', order: 2 })];
    expect(answerSubpartLabels(bare)).toEqual(['(1)', '(2)', '(3)']);
    const mixed = [fragment({ text: '求 x。', subpart: '（1）', order: 0 }), fragment({ text: '求 y。', subpart: '(2）', order: 1 }), fragment({ text: '求 z。', subpart: '3', order: 2 })];
    expect(answerSubpartLabels(mixed)).toEqual(['(1)', '(2)', '(3)']);
  });
  it('counts only the question own fragments when parent context names siblings', () => {
    const parent = fragment({ text: '（1）求 x。（2）求 y。（3）求 z。', subpart: null, order: 0 });
    const child = fragment({ text: '求 y。', subpart: '(2)', order: 1 });
    expect(answerSubpartLabels([parent, child])).toEqual(['(1)', '(2)', '(3)']);
    expect(answerSubpartLabels([parent, child], [child.fragmentId])).toEqual([]);
  });
});

describe('material_answer rejects reference-only and empty labelled parts (#365 review)', () => {
  it.each([
    ['substituting a referenced result', '（1）将 （2） 代入得 x=1。\n（3）z=3。'],
    ['equation reference', '（1）由式 （2） 可得 x=1。\n（3）z=3。'],
    ['out-of-order label followed by a duplicate', '（2）5 箱\n（1）4 箱\n（2）5 箱\n（3）9 箱'],
    ['fullwidth function is not a label', '（1）由f（2）得到 x=1。（3）z=3。'],
    ['spaced reference is not a label', '(1) x=1，参见 （2） 的结果。(3) z=3。'],
    ['f(2) is not an answer to part 2', '(1) x=1。f(2)=5。(3) z=3。'],
    ['参见（3）的结果 is not an answer to part 3', '(1) x=1。（2）y=2。参见（3）的结果。'],
    ['见（3） is not an answer to part 3', '(1) x=1。（2）y=2。见（3）。'],
    ['a required label with blank content', '(1) x=1。(2) (3) z=3'],
    ['a trailing required label with no content', '(1) x=1。(2) y=2。(3)'],
    ['a required label with punctuation-only content', '(1) x=1。(2) 。(3) z=3'],
  ])('fails closed for %s', async (_label, text) => {
    const f = await fakeAnswer(numberedStem(), text);
    await expect(f.run()).rejects.toThrowError(invalidOutput);
    expect(f.requests).toHaveLength(1);
  });
  it.each([
    ['indented sections and a spaced reference', '  （1）x=1。\n  （2）y=2。\n  （3）将 （2） 代入得到 z=3。'],
    ['a real answer that mentions a reference', '(1) x=1。(2) y=2，参见（1）的结果。(3) z=3'],
    ['math preserved inside a labelled part', '(1) 由f(1)+f(2)得 x=1。(2) y=2。(3) z=3'],
    ['a fullwidth answer with an inner reference', '（1）x=1。（2）由（1）的结论得 y=2。（3）z=3'],
  ])('accepts %s', async (_label, text) => {
    const f = await fakeAnswer(numberedStem(), text);
    await expect(f.run()).resolves.toMatchObject({ text });
  });
});

describe('built-in mock answers numbered questions through the same rule (#365 review)', () => {
  const mockProvider = () => createMaterialActionProvider({ mode: 'mock' }, {
    source: () => ({ sourceHash: 'synthetic-hash', originalPath: '/nonexistent' }),
    request: async (_key, invoke) => invoke(new AbortController().signal),
  });
  it('produces a synthetic labelled answer per subquestion and records the current prompt version', async () => {
    const fragments = numberedStem();
    const output = await mockProvider().answer({ questionId: 'q-365', basisKey: 'basis-365', fragments }, new AbortController().signal);
    expect(output.text).toBe(fragments.map((_, i) => `(${i + 1}) Synthetic AI reference answer: 2`).join('\n'));
    expect(output.fragmentIds).toEqual(fragments.map(f => f.fragmentId));
    expect(output.run.promptVersion).toBe('material-answer-v1.2');
  });
  it('keeps the exact plain mock text for a non-numbered question', async () => {
    const output = await mockProvider().answer({ questionId: 'q-365', basisKey: 'basis-365', fragments: [fragment({ text: '1+1=?' })] }, new AbortController().signal);
    expect(output.text).toBe('Synthetic AI reference answer: 2');
    expect(output.run.promptVersion).toBe('material-answer-v1.2');
  });
  it('does not label siblings for a paired child restricted to its own fragment', async () => {
    const parent = fragment({ text: '（1）求 x。（2）求 y。（3）求 z。', subpart: null, order: 0 });
    const child = fragment({ text: '求 y。', subpart: '(2)', order: 1 });
    const output = await mockProvider().answer({ questionId: 'q-365', basisKey: 'basis-365', fragments: [parent, child], ownFragmentIds: [child.fragmentId] }, new AbortController().signal);
    expect(output.text).toBe('Synthetic AI reference answer: 2');
  });
});

describe('materialReplayValidator trusts stored subparts and guards malformed payloads (#365 review)', () => {
  it('returns null instead of throwing for missing/null fragments or malformed subparts', () => {
    const base = { operation: 'answer', questionId: 'q-365', basisKey: 'basis-365' };
    expect(materialReplayValidator({ ...base })).toBeNull();
    expect(materialReplayValidator({ ...base, fragments: null })).toBeNull();
    expect(materialReplayValidator({ ...base, fragments: numberedStem(), subparts: 'nope' })).toBeNull();
    expect(materialReplayValidator({ ...base, fragments: numberedStem(), subparts: ['(1)', 'a'] })).toBeNull();
    expect(materialReplayValidator({ ...base, fragments: numberedStem(), subparts: [1, 2] })).toBeNull();
  });
  it('passes explicit subparts through without recomputing from fragments', () => {
    const fragments = numberedStem(); // detection would require (1)(2)(3)
    const validate = materialReplayValidator({ operation: 'answer', questionId: 'q-365', basisKey: 'basis-365', fragments, subparts: ['(1)', '(2)'] })!;
    expect(() => validate(replayValue(fragments, '(1) x=1。(2) y=2。'))).not.toThrow();
    expect(() => validate(replayValue(fragments, '(1) x=1。'))).toThrowError(invalidOutput);
    // A plain question whose payload still carries labels enforces them (stored request wins over fragments).
    const plain = [fragment({ text: '1+1=?' })];
    const strict = materialReplayValidator({ operation: 'answer', questionId: 'q-365', basisKey: 'basis-365', fragments: plain, subparts: ['(1)', '(2)'] })!;
    expect(() => strict(replayValue(plain, '2'))).toThrowError(invalidOutput);
  });
  it('keeps the legacy prompt version for pre-#365 payloads and the current one for new requests', () => {
    const fragments = numberedStem();
    const legacy = materialReplayValidator({ operation: 'answer', questionId: 'q-365', basisKey: 'basis-365', fragments })!;
    expect((legacy(replayValue(fragments, 'x=1, y=2, z=3')) as { run: { promptVersion: string } }).run.promptVersion).toBe('material-answer-v1.1');
    const current = materialReplayValidator({ operation: 'answer', questionId: 'q-365', basisKey: 'basis-365', fragments, subparts: ['(1)', '(2)', '(3)'] })!;
    expect((current(replayValue(fragments, '(1) x=1。(2) y=2。(3) z=3。')) as { run: { promptVersion: string } }).run.promptVersion).toBe('material-answer-v1.2');
  });
});

describe('generateAnswerForBasis counts only the question own stem (#365 review)', () => {
  it('sends all fragments for context but restricts counting to own IDs, so a child is not asked to answer siblings', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys=ON'); db.exec(SCHEMA_SQL); migrateMaterials(db);
    db.exec("INSERT INTO student_profile(id,nickname,created_at) VALUES ('a','Synthetic','2026-10-20')");
    cleanup.push(async () => { db.close(); });
    const store = new MaterialStore(db, 'a');
    const q = store.createQuestion({ number: '16' });
    const assetId = randomUUID();
    store.db.prepare('INSERT INTO source_batch(id,student_id,created_at) VALUES (?,?,?)').run(assetId, store.studentId, '2026-10-20');
    store.db.prepare('INSERT INTO source_asset(id,batch_id,filename,mime,size,content_hash,storage_path,created_at) VALUES (?,?,?,?,?,?,?,?)').run(assetId, assetId, 'synthetic.jpg', 'image/jpeg', 1, assetId, '/synthetic.jpg', '2026-10-20');
    const cap = store.createCapture(randomUUID());
    store.db.prepare('INSERT INTO material_asset(id,owner_id,capture_id,source_asset_id) VALUES (?,?,?,?)').run(assetId, store.studentId, cap.id, assetId);
    const own = fragment({ assetId, sourceHash: assetId, text: '求 y。', subpart: '(2)', number: '16', order: 1 });
    store.putFragment(own); store.linkFragment(own.fragmentId, 1, { questionId: q.id, attemptId: null });
    const parentContext = fragment({ assetId, sourceHash: assetId, text: '（1）求 x。（2）求 y。（3）求 z。', subpart: null, number: '16', order: 0 });
    const stem = [parentContext, own];
    const real = createMaterialActionProvider({ mode: 'mock' }, { source: () => ({ sourceHash: assetId, originalPath: '/nonexistent' }), request: async (_key, invoke) => invoke(new AbortController().signal) });
    let seen: { fragments: Fragment[]; ownFragmentIds?: string[] } | undefined;
    const provider = { answer: async (input: { fragments: Fragment[]; ownFragmentIds?: string[] }, signal: AbortSignal) => { seen = input; return real.answer(input as never, signal); } };
    const answer = await generateAnswerForBasis(store, provider, { operationId: randomUUID(), questionId: q.id, stem, basis: answerBasis(store, q.id) }, new AbortController().signal);
    expect(seen!.ownFragmentIds).toEqual([own.fragmentId]);
    expect(seen!.fragments.map(f => f.fragmentId)).toEqual([parentContext.fragmentId, own.fragmentId]);
    // Restricted counting finds no run, so the mock keeps its plain text instead of labelling siblings.
    expect(answer.text).toBe('Synthetic AI reference answer: 2');
    expect(answerSubpartLabels(stem)).toEqual(['(1)', '(2)', '(3)']);
    expect(answerSubpartLabels(stem, seen!.ownFragmentIds)).toEqual([]);
  });
});
