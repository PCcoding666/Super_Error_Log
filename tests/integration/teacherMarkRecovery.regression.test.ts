import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import sharp from 'sharp';
import { MAX_RECOVERED_VERIFIES, READ_MARK_NOTE, createMaterialProvider, type MaterialRequestExecutor, type MaterialSource } from '../../src/materials/provider.js';
import { canonicalMarkText, markOutcome, teacherMarkMeansRight, teacherMarkMeansWrong } from '../../src/materials/markText.js';
import { decisiveTeacherMark, markedRight, questionIntakeVerdict } from '../../src/materials/learning.js';
import type { Fragment, QuestionBundle } from '../../src/materials/contracts.js';
import type { MaterialStore } from '../../src/materials/store.js';

// Independent regression tests for issues #171 / #176: a teacher mark seen while verifying
// another region must survive as evidence, earn its own check, and land on the right question.
// Everything is asserted from extract() output and the HTTP requests the stub model received.

const source: MaterialSource = { assetId: 'asset-regression', revision: 1, sourceHash: 'regression-upload-hash' };
const pageDocument = { title: 'Regression page', subject: '数学', date: null, printedCode: null, page: 1 };
type Box = { x: number; y: number; width: number; height: number };
type StubRequest = { model: string; messages: { role: string; content: string | { type: string; text?: string; image_url?: { url: string } }[] }[] };
type Payload = {
  operation: string; source: MaterialSource; markInstruction?: string;
  candidate?: { key: string; role: string; box: Box; number: string | null; subpart: string | null; page: number | null; order: number };
  fragment?: { text: string; uncertainties: string[] };
  submission?: { pageIndex?: number | null };
};
function payload(body: StubRequest): Payload {
  const content = body.messages.find(message => message.role === 'user')!.content as { type: string; text?: string }[];
  return JSON.parse(content.find(part => part.type === 'text')!.text!) as Payload;
}
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });
async function stubModel(respond: (body: StubRequest, res: http.ServerResponse) => void) {
  const requests: StubRequest[] = [];
  const server = http.createServer(async (req, res) => {
    expect(req.url).toBe('/v1/chat/completions');
    expect(req.headers.authorization).toBe('Bearer regression-key');
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as StubRequest; requests.push(body); respond(body, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  closers.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return {
    requests,
    chat: {
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      apiKey: 'regression-key', timeoutMs: 5000, bailianOnly: false,
      models: { material_extract: 'extract', material_verify: 'verify', material_answer: 'answer', material_grade: 'grade' },
    },
  };
}
type Stub = Awaited<ReturnType<typeof stubModel>>;
function reply(res: http.ServerResponse, value: unknown) {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }], usage: { prompt_tokens: 10, completion_tokens: 20 } }));
}
function region(key: string, role: string, box: Box, extra: { number?: string | null; page?: number | null; order?: number; subpart?: string | null } = {}) {
  return { key, role, box, number: extra.number ?? null, subpart: extra.subpart ?? null, page: extra.page ?? 1, order: extra.order ?? 0, requiresDiagram: false };
}
const pass = (key: string) => ({ candidateKey: key, check: 'passed', coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [] as string[] });
const seen = (text: string, box: Box, extra: Record<string, unknown> = {}) => ({ role: 'teacher_mark', text, box, ...extra });
function defaults(body: StubRequest, res: http.ServerResponse, candidates: ReturnType<typeof region>[]) {
  const c = payload(body);
  if (c.operation === 'locate') reply(res, { source: { ...source }, document: pageDocument, candidates, warnings: [] });
  else if (c.operation === 'read') reply(res, { candidateKey: c.candidate!.key, text: `visible ${c.candidate!.key}`, uncertainties: [] });
  else reply(res, pass(c.candidate!.key));
}
const photo = () => sharp({ create: { width: 120, height: 160, channels: 3, background: '#fff' } }).jpeg().toBuffer();
const direct: MaterialRequestExecutor = async (_key, invoke) => invoke(new AbortController().signal);
async function extractPage(f: Stub) {
  return createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct })
    .extract({ assetId: source.assetId, revision: source.revision, bytes: await photo(), hints: {} }, new AbortController().signal);
}
const recoveredCalls = (requests: StubRequest[]) =>
  requests.filter(request => { const c = payload(request); return c.operation === 'verify' && String(c.candidate?.key).startsWith('recovered_'); });
const marksOf = (fragments: Fragment[]) => fragments.filter(fragment => fragment.role === 'teacher_mark');

// documentId null keeps these helpers away from the database, so a bare object is a safe store stand-in.
const noDatabase = {} as MaterialStore;
function bundle(stem: Fragment[], teacherMarks: Fragment[]): QuestionBundle {
  return {
    id: 'q-regression', documentId: null, revision: 1, basisKey: 'regression-basis',
    number: stem[0]?.number ?? null, subject: '数学', tags: [],
    stem, attempts: [], teacherMarks, answers: [], grades: [],
    missing: [], unresolved: [], answerConflict: false, itemId: null,
  };
}
const bundleOf = (fragments: Fragment[], number: string) =>
  bundle(fragments.filter(f => f.role === 'question' && f.number === number), marksOf(fragments).filter(f => f.number === number));

describe('requirement 1: a recovered decisive mark is trusted only after its own verify', () => {
  it('gives an unchecked recovered cross exactly one verify of its own and stores it passed once that passes', async () => {
    const q1 = region('q1', 'question', { x: 0.02, y: 0.10, width: 0.80, height: 0.05 }, { number: '1' });
    const crossBox = { x: 0.85, y: 0.10, width: 0.08, height: 0.06 };
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q1') { reply(res, [pass('q1'), seen('✗', crossBox)]); return; }
      defaults(body, res, [q1]);
    });
    const result = await extractPage(f);
    const checks = recoveredCalls(f.requests);
    expect(checks).toHaveLength(1);
    const asked = payload(checks[0]!);
    expect(asked.candidate).toMatchObject({ role: 'teacher_mark', box: crossBox });
    expect(asked.fragment).toMatchObject({ text: '✗' });
    expect((checks[0]!.messages[1]!.content as { type: string }[]).filter(part => part.type === 'image_url')).toHaveLength(1);
    const marks = marksOf(result.fragments);
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ text: '✗', check: 'passed', number: '1', uncertainties: [] });
    expect(markOutcome(marks[0]!.text)).toBe('wrong');
    const q = bundle(result.fragments.filter(fr => fr.role === 'question'), marks);
    expect(decisiveTeacherMark(q)).toBe('wrong');
    expect(questionIntakeVerdict(noDatabase, q)).toEqual({ verdict: 'wrong', preselected: true });
  });

  it.each([
    { name: 'failed', verdict: { check: 'failed' }, stored: 'failed' },
    { name: 'low', verdict: { check: 'low' }, stored: 'low' },
    { name: 'passed with incomplete coverage', verdict: { check: 'passed', coverage: 'incomplete' }, stored: 'low' },
    { name: 'passed with a text mismatch', verdict: { check: 'passed', textMatches: false }, stored: 'low' },
  ])('never stores the cross passed when its own verify comes back $name', async ({ verdict, stored }) => {
    const q1 = region('q1', 'question', { x: 0.02, y: 0.10, width: 0.80, height: 0.05 }, { number: '1' });
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q1') { reply(res, [pass('q1'), seen('✗', { x: 0.85, y: 0.10, width: 0.08, height: 0.06 })]); return; }
      if (c.operation === 'verify' && String(c.candidate?.key).startsWith('recovered_')) {
        reply(res, { candidateKey: c.candidate!.key, coverage: 'complete', textMatches: true, roleMatches: true, uncertainties: [], ...verdict });
        return;
      }
      defaults(body, res, [q1]);
    });
    const result = await extractPage(f);
    expect(recoveredCalls(f.requests)).toHaveLength(1);
    const marks = marksOf(result.fragments);
    expect(marks).toHaveLength(1);
    expect(marks[0]!.check).toBe(stored);
    const q = bundle(result.fragments.filter(fr => fr.role === 'question'), marks);
    expect(decisiveTeacherMark(q)).toBeNull();
    expect(questionIntakeVerdict(noDatabase, q)).toEqual({ verdict: 'confirm', preselected: false });
  });

  it('re-checks a recovered mark the model called passed while listing uncertainties', async () => {
    const q1 = region('q1', 'question', { x: 0.02, y: 0.10, width: 0.80, height: 0.05 }, { number: '1' });
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q1') {
        reply(res, [pass('q1'), seen('×', { x: 0.85, y: 0.10, width: 0.08, height: 0.06 }, { check: 'passed', uncertainties: ['红笔颜色淡'] })]);
        return;
      }
      defaults(body, res, [q1]);
    });
    const result = await extractPage(f);
    expect(recoveredCalls(f.requests)).toHaveLength(1);
    expect(marksOf(result.fragments)).toEqual([expect.objectContaining({ text: '×', check: 'passed', uncertainties: [] })]);
  });

  it('keeps a clean model-passed recovered cross without spending another call', async () => {
    const q1 = region('q1', 'question', { x: 0.02, y: 0.10, width: 0.80, height: 0.05 }, { number: '1' });
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q1') {
        reply(res, [pass('q1'), seen('×', { x: 0.85, y: 0.10, width: 0.08, height: 0.06 }, { check: 'passed', uncertainties: [] })]);
        return;
      }
      defaults(body, res, [q1]);
    });
    const result = await extractPage(f);
    expect(recoveredCalls(f.requests)).toHaveLength(0);
    expect(f.requests).toHaveLength(3);
    expect(marksOf(result.fragments)).toEqual([expect.objectContaining({ text: '×', check: 'passed', number: '1' })]);
  });

  it('spends no extra call when a passed located mark of the same reading already sits there', async () => {
    const q1 = region('q1', 'question', { x: 0.02, y: 0.10, width: 0.80, height: 0.05 }, { number: '1' });
    const m1 = region('m1', 'teacher_mark', { x: 0.85, y: 0.10, width: 0.08, height: 0.06 }, { number: '1', order: 1 });
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'read' && c.candidate?.key === 'm1') { reply(res, { candidateKey: 'm1', text: '×', uncertainties: [] }); return; }
      if (c.operation === 'verify' && c.candidate?.key === 'q1') {
        reply(res, [pass('q1'), seen('✗', { x: 0.85, y: 0.10, width: 0.09, height: 0.06 })]);
        return;
      }
      defaults(body, res, [q1, m1]);
    });
    const result = await extractPage(f);
    expect(recoveredCalls(f.requests)).toHaveLength(0);
    expect(marksOf(result.fragments)).toEqual([expect.objectContaining({ text: '×', check: 'passed', number: '1' })]);
  });
});

describe('requirement 2: repeated reports of one mark become one fragment', () => {
  it('collapses overlapping reports in different glyphs and described form into one checked fragment', async () => {
    const q1 = region('q1', 'question', { x: 0.02, y: 0.10, width: 0.80, height: 0.05 }, { number: '1' });
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q1') {
        reply(res, [pass('q1'),
          seen('✗', { x: 0.85, y: 0.10, width: 0.08, height: 0.06 }),
          seen('×', { x: 0.86, y: 0.11, width: 0.08, height: 0.06 }),
          seen('红色叉号(判错)', { x: 0.85, y: 0.10, width: 0.09, height: 0.07 })]);
        return;
      }
      defaults(body, res, [q1]);
    });
    const result = await extractPage(f);
    const marks = marksOf(result.fragments);
    expect(marks).toHaveLength(1);
    expect(canonicalMarkText(marks[0]!.text)).toBe('×');
    expect(marks[0]).toMatchObject({ check: 'passed', number: '1', uncertainties: [] });
    expect(recoveredCalls(f.requests)).toHaveLength(1);
    expect(markOutcome(marks[0]!.text)).toBe('wrong');
  });

  it('collapses reports of the same mark arriving from two different verify calls', async () => {
    const q1 = region('q1', 'question', { x: 0.02, y: 0.10, width: 0.80, height: 0.05 }, { number: '1' });
    const q2 = region('q2', 'question', { x: 0.02, y: 0.50, width: 0.80, height: 0.05 }, { number: '2', order: 1 });
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q1') {
        reply(res, [pass('q1'), seen('红色叉号(判错)', { x: 0.85, y: 0.50, width: 0.08, height: 0.06 })]);
        return;
      }
      if (c.operation === 'verify' && c.candidate?.key === 'q2') {
        reply(res, [pass('q2'), seen('✗', { x: 0.86, y: 0.51, width: 0.08, height: 0.06 })]);
        return;
      }
      defaults(body, res, [q1, q2]);
    });
    const result = await extractPage(f);
    const marks = marksOf(result.fragments);
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ check: 'passed', number: '2' });
    expect(recoveredCalls(f.requests)).toHaveLength(1);
  });
});

describe('requirement 3: recoveries that decide nothing stay unchecked and free', () => {
  it('never verifies a recovered circle or student work and keeps them unchecked', async () => {
    const q1 = region('q1', 'question', { x: 0.02, y: 0.10, width: 0.80, height: 0.05 }, { number: '1' });
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q1') {
        reply(res, [pass('q1'),
          seen('圈', { x: 0.85, y: 0.10, width: 0.06, height: 0.05 }),
          { role: 'student_work', text: '草稿', box: { x: 0.40, y: 0.60, width: 0.10, height: 0.05 } }]);
        return;
      }
      defaults(body, res, [q1]);
    });
    const result = await extractPage(f);
    expect(f.requests).toHaveLength(3);
    expect(recoveredCalls(f.requests)).toHaveLength(0);
    expect(result.fragments.find(fr => fr.text === '圈')).toMatchObject({ role: 'teacher_mark', check: 'unchecked' });
    expect(result.fragments.find(fr => fr.text === '草稿')).toMatchObject({ role: 'student_work', check: 'unchecked' });
    const q = bundle(result.fragments.filter(fr => fr.role === 'question'), marksOf(result.fragments));
    expect(decisiveTeacherMark(q)).toBeNull();
    expect(questionIntakeVerdict(noDatabase, q)).toEqual({ verdict: 'confirm', preselected: false });
  });
});

describe('requirement 4: the recovered-verify budget', () => {
  const gridMarks = (count: number) => Array.from({ length: count }, (_, index) =>
    seen('×', { x: 0.02 + (index % 5) * 0.19, y: 0.30 + Math.floor(index / 5) * 0.20, width: 0.05, height: 0.05 }));

  it('verifies at most MAX_RECOVERED_VERIFIES marks on a page and leaves the rest unchecked', async () => {
    const extra = MAX_RECOVERED_VERIFIES + 2;
    const q1 = region('q1', 'question', { x: 0.02, y: 0.10, width: 0.80, height: 0.05 }, { number: '1' });
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q1') { reply(res, [pass('q1'), ...gridMarks(extra)]); return; }
      defaults(body, res, [q1]);
    });
    const result = await extractPage(f);
    const crosses = marksOf(result.fragments);
    expect(crosses).toHaveLength(extra);
    expect(crosses.filter(fr => fr.check === 'passed')).toHaveLength(MAX_RECOVERED_VERIFIES);
    expect(crosses.filter(fr => fr.check === 'unchecked')).toHaveLength(2);
    expect(recoveredCalls(f.requests)).toHaveLength(MAX_RECOVERED_VERIFIES);
  });

  it('grants the budget per page, not per submission', async () => {
    const paperId = 'paper-regression';
    const perPage = MAX_RECOVERED_VERIFIES + 1;
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'locate-set') {
        const index = c.submission!.pageIndex!;
        reply(res, { pages: [{
          assetId: index === 1 ? paperId : source.assetId,
          document: { ...pageDocument, page: index },
          candidates: [region(`q${index}`, 'question', { x: 0.02, y: 0.10, width: 0.80, height: 0.05 }, { number: '1', page: index })],
          warnings: [],
        }] });
        return;
      }
      if (c.operation === 'read') { reply(res, { source: c.source, candidateKey: c.candidate!.key, text: `visible ${c.candidate!.key}`, uncertainties: [] }); return; }
      if (c.operation === 'verify') {
        const key = c.candidate!.key;
        reply(res, key.startsWith('recovered_')
          ? { ...pass(key), source: c.source }
          : [{ ...pass(key), source: c.source }, ...gridMarks(perPage)]);
        return;
      }
      reply(res, pass('unexpected'));
    });
    const sheet = await photo();
    const result = await createMaterialProvider({ mode: 'openai', chat: f.chat }, { source, request: direct }).extract({
      assetId: source.assetId, revision: source.revision, bytes: sheet,
      hints: { captureMode: 'multi', pageIndex: 2, pageCount: 2 },
      pages: [
        { assetId: paperId, pageIndex: 1, pageKind: 'paper', bytes: await photo(), revision: 1, sourceHash: 'paper-regression-hash' },
        { assetId: source.assetId, pageIndex: 2, pageKind: null, bytes: sheet },
      ],
    }, new AbortController().signal);
    expect(result.set).toHaveLength(2);
    for (const page of result.set!) {
      const crosses = marksOf(page.fragments);
      expect(crosses).toHaveLength(perPage);
      expect(crosses.filter(fr => fr.check === 'passed')).toHaveLength(MAX_RECOVERED_VERIFIES);
      expect(crosses.filter(fr => fr.check === 'unchecked')).toHaveLength(1);
    }
    expect(recoveredCalls(f.requests)).toHaveLength(2 * MAX_RECOVERED_VERIFIES);
  });
});

describe('requirement 5: placement of unnumbered recoveries', () => {
  it('places a mark beside the question it sits on, never on the region being verified, and keeps an explicit number', async () => {
    const q7 = region('q7', 'question', { x: 0.02, y: 0.10, width: 0.80, height: 0.05 }, { number: '7' });
    const q2 = region('q2', 'question', { x: 0.02, y: 0.50, width: 0.80, height: 0.05 }, { number: '2', order: 1 });
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q7') {
        reply(res, [pass('q7'),
          seen('×', { x: 0.85, y: 0.50, width: 0.08, height: 0.06 }),
          seen('×', { x: 0.85, y: 0.70, width: 0.08, height: 0.06 }, { number: '9' })]);
        return;
      }
      defaults(body, res, [q7, q2]);
    });
    const result = await extractPage(f);
    const crosses = marksOf(result.fragments);
    expect(crosses).toHaveLength(2);
    const beside = crosses.find(fr => fr.box.y === 0.50)!;
    expect(beside.number).toBe('2');
    expect(beside.number).not.toBe('7');
    expect(beside.check).toBe('passed');
    expect(crosses.find(fr => fr.box.y === 0.70)).toMatchObject({ number: '9', check: 'passed' });
  });

  it('gives a mark in the gutter between two columns no number', async () => {
    const q3 = region('q3', 'question', { x: 0.02, y: 0.40, width: 0.43, height: 0.05 }, { number: '3' });
    const q8 = region('q8', 'question', { x: 0.55, y: 0.40, width: 0.43, height: 0.05 }, { number: '8', order: 1 });
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q3') {
        reply(res, [pass('q3'), seen('×', { x: 0.48, y: 0.40, width: 0.04, height: 0.04 })]);
        return;
      }
      defaults(body, res, [q3, q8]);
    });
    const result = await extractPage(f);
    const cross = marksOf(result.fragments)[0]!;
    expect(cross.number).toBeNull();
    expect(cross.check).toBe('passed');
  });

  it('gives a mark far below or far beside every question no number, but still checks it', async () => {
    const q1 = region('q1', 'question', { x: 0.02, y: 0.10, width: 0.43, height: 0.05 }, { number: '1' });
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q1') {
        reply(res, [pass('q1'),
          seen('×', { x: 0.88, y: 0.10, width: 0.05, height: 0.05 }),
          seen('✗', { x: 0.40, y: 0.88, width: 0.06, height: 0.06 })]);
        return;
      }
      defaults(body, res, [q1]);
    });
    const result = await extractPage(f);
    const crosses = marksOf(result.fragments);
    expect(crosses).toHaveLength(2);
    expect(crosses.every(fr => fr.number === null)).toBe(true);
    expect(crosses.every(fr => fr.check === 'passed')).toBe(true);
    expect(recoveredCalls(f.requests)).toHaveLength(2);
  });
});

describe('requirement 6: a failed or differing located mark must not hide the cross', () => {
  const located = () => [
    region('q1', 'question', { x: 0.02, y: 0.10, width: 0.80, height: 0.05 }, { number: '1' }),
    region('m1', 'teacher_mark', { x: 0.85, y: 0.10, width: 0.08, height: 0.06 }, { number: '1', order: 1 }),
  ];
  const failedMark = (key: string) => ({ candidateKey: key, check: 'failed', coverage: 'incomplete', textMatches: true, roleMatches: true, uncertainties: ['框只框到半个叉'] });

  it('keeps a checkable recovered cross where a located mark with the same reading failed', async () => {
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'read' && c.candidate?.key === 'm1') { reply(res, { candidateKey: 'm1', text: '×', uncertainties: [] }); return; }
      if (c.operation === 'verify' && c.candidate?.key === 'm1') { reply(res, failedMark('m1')); return; }
      if (c.operation === 'verify' && c.candidate?.key === 'q1') {
        reply(res, [pass('q1'), seen('×', { x: 0.85, y: 0.10, width: 0.09, height: 0.06 })]);
        return;
      }
      defaults(body, res, located());
    });
    const result = await extractPage(f);
    const marks = marksOf(result.fragments);
    expect(marks.filter(fr => fr.check === 'failed')).toEqual([expect.objectContaining({ text: '×', number: '1' })]);
    expect(marks.filter(fr => fr.check === 'passed')).toEqual([expect.objectContaining({ text: '×', number: '1', uncertainties: [] })]);
    expect(recoveredCalls(f.requests)).toHaveLength(1);
    const q = bundle(result.fragments.filter(fr => fr.role === 'question'), marks);
    expect(decisiveTeacherMark(q)).toBe('wrong');
    expect(questionIntakeVerdict(noDatabase, q)).toEqual({ verdict: 'wrong', preselected: true });
  });

  it('keeps a model-passed recovered cross where the same-reading located mark failed, without another call', async () => {
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'read' && c.candidate?.key === 'm1') { reply(res, { candidateKey: 'm1', text: '×', uncertainties: [] }); return; }
      if (c.operation === 'verify' && c.candidate?.key === 'm1') { reply(res, failedMark('m1')); return; }
      if (c.operation === 'verify' && c.candidate?.key === 'q1') {
        reply(res, [pass('q1'), seen('✗', { x: 0.85, y: 0.10, width: 0.09, height: 0.06 }, { check: 'passed', uncertainties: [] })]);
        return;
      }
      defaults(body, res, located());
    });
    const result = await extractPage(f);
    const marks = marksOf(result.fragments);
    expect(marks.filter(fr => fr.check === 'failed')).toHaveLength(1);
    expect(marks.filter(fr => fr.check === 'passed')).toEqual([expect.objectContaining({ text: '✗', number: '1' })]);
    expect(recoveredCalls(f.requests)).toHaveLength(0);
    expect(decisiveTeacherMark(bundle(result.fragments.filter(fr => fr.role === 'question'), marks))).toBe('wrong');
  });

  it('keeps a recovered cross that contradicts a passed tick at the same place', async () => {
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'read' && c.candidate?.key === 'm1') { reply(res, { candidateKey: 'm1', text: '√', uncertainties: [] }); return; }
      if (c.operation === 'verify' && c.candidate?.key === 'q1') {
        reply(res, [pass('q1'), seen('×', { x: 0.85, y: 0.10, width: 0.09, height: 0.06 }, { check: 'passed', uncertainties: [] })]);
        return;
      }
      defaults(body, res, located());
    });
    const result = await extractPage(f);
    const marks = marksOf(result.fragments);
    expect(marks.map(fr => [fr.text, fr.check]).sort()).toEqual([['×', 'passed'], ['√', 'passed']]);
    expect(recoveredCalls(f.requests)).toHaveLength(0);
    const q = bundle(result.fragments.filter(fr => fr.role === 'question'), marks);
    expect(decisiveTeacherMark(q)).toBe('wrong');
    expect(markedRight(q)).toBe(false);
    expect(questionIntakeVerdict(noDatabase, q)).toEqual({ verdict: 'wrong', preselected: true });
  });
});

describe('requirement 7: one loose box must not merge two separate marks', () => {
  it('keeps two small crosses apart with their own numbers despite a large overlapping box', async () => {
    const q1 = region('q1', 'question', { x: 0.02, y: 0.05, width: 0.80, height: 0.05 }, { number: '1' });
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q1') {
        reply(res, [pass('q1'),
          seen('×', { x: 0.55, y: 0.20, width: 0.30, height: 0.10 }),
          seen('×', { x: 0.55, y: 0.20, width: 0.10, height: 0.10 }, { number: '2' }),
          seen('×', { x: 0.75, y: 0.20, width: 0.10, height: 0.10 }, { number: '3' })]);
        return;
      }
      defaults(body, res, [q1]);
    });
    const result = await extractPage(f);
    const crosses = marksOf(result.fragments);
    expect(crosses).toHaveLength(2);
    expect(crosses.every(fr => fr.box.width === 0.10)).toBe(true);
    expect(crosses.find(fr => fr.box.x === 0.55)).toMatchObject({ number: '2', check: 'passed' });
    expect(crosses.find(fr => fr.box.x === 0.75)).toMatchObject({ number: '3', check: 'passed' });
    expect(recoveredCalls(f.requests)).toHaveLength(2);
  });
});

describe('requirement 8: described marks read as verdicts', () => {
  it.each([
    { text: '红色叉号(判错)', outcome: 'wrong' },
    { text: '红叉', outcome: 'wrong' },
    { text: '打叉', outcome: 'wrong' },
    { text: '✗', outcome: 'wrong' },
    { text: '✘', outcome: 'wrong' },
    { text: '红色对勾', outcome: 'right' },
    { text: '打勾', outcome: 'right' },
    { text: '✓', outcome: 'right' },
    { text: '✔', outcome: 'right' },
    { text: '没有错误', outcome: null },
    { text: '不错', outcome: null },
    { text: '勾股定理', outcome: null },
    { text: '叉乘', outcome: null },
  ])('reads $text as $outcome', ({ text, outcome }) => {
    expect(markOutcome(text)).toBe(outcome);
    expect(teacherMarkMeansWrong(text)).toBe(outcome === 'wrong');
    expect(teacherMarkMeansRight(text)).toBe(outcome === 'right');
  });

  it('checks described recoveries end to end and leaves non-verdict descriptions unchecked', async () => {
    const q1 = region('q1', 'question', { x: 0.02, y: 0.10, width: 0.80, height: 0.05 }, { number: '1' });
    const q2 = region('q2', 'question', { x: 0.02, y: 0.50, width: 0.80, height: 0.05 }, { number: '2', order: 1 });
    const f = await stubModel((body, res) => {
      const c = payload(body);
      if (c.operation === 'verify' && c.candidate?.key === 'q1') {
        reply(res, [pass('q1'),
          seen('打叉', { x: 0.85, y: 0.10, width: 0.08, height: 0.06 }),
          seen('没有错误', { x: 0.40, y: 0.88, width: 0.10, height: 0.05 })]);
        return;
      }
      if (c.operation === 'verify' && c.candidate?.key === 'q2') {
        reply(res, [pass('q2'), seen('红色对勾', { x: 0.85, y: 0.50, width: 0.08, height: 0.06 })]);
        return;
      }
      defaults(body, res, [q1, q2]);
    });
    const result = await extractPage(f);
    expect(recoveredCalls(f.requests)).toHaveLength(2);
    const cross = result.fragments.find(fr => fr.text === '打叉')!;
    expect(cross).toMatchObject({ role: 'teacher_mark', check: 'passed', number: '1' });
    expect(markOutcome(cross.text)).toBe('wrong');
    expect(questionIntakeVerdict(noDatabase, bundleOf(result.fragments, '1'))).toEqual({ verdict: 'wrong', preselected: true });
    const tick = result.fragments.find(fr => fr.text === '红色对勾')!;
    expect(tick).toMatchObject({ role: 'teacher_mark', check: 'passed', number: '2' });
    expect(markOutcome(tick.text)).toBe('right');
    const ticked = bundleOf(result.fragments, '2');
    expect(markedRight(ticked)).toBe(true);
    expect(questionIntakeVerdict(noDatabase, ticked)).toEqual({ verdict: 'right', preselected: false });
    expect(result.fragments.find(fr => fr.text === '没有错误')).toMatchObject({ role: 'teacher_mark', check: 'unchecked', number: null });
  });
});

describe('requirement 9: READ_MARK_NOTE belongs to teacher-mark reads only', () => {
  it('sends the mark instruction with every teacher-mark read and with no other read or verify', async () => {
    const candidates = [
      region('q', 'question', { x: 0.02, y: 0.05, width: 0.80, height: 0.05 }, { number: '1' }),
      region('m', 'teacher_mark', { x: 0.85, y: 0.05, width: 0.08, height: 0.05 }, { number: '1', order: 1 }),
      region('w', 'student_work', { x: 0.02, y: 0.30, width: 0.80, height: 0.05 }, { number: '1', order: 2 }),
      region('c', 'correction', { x: 0.02, y: 0.55, width: 0.80, height: 0.05 }, { number: '1', order: 3 }),
    ];
    const f = await stubModel((body, res) => defaults(body, res, candidates));
    await extractPage(f);
    const reads = f.requests.filter(request => payload(request).operation === 'read');
    expect(reads).toHaveLength(4);
    for (const request of reads) {
      const c = payload(request);
      expect(c.markInstruction === READ_MARK_NOTE).toBe(c.candidate!.role === 'teacher_mark');
    }
    for (const request of f.requests.filter(request => payload(request).operation === 'verify')) {
      expect(payload(request).markInstruction).toBeUndefined();
    }
  });
});