import { describe, expect, it } from 'vitest';
import {
  LOCATE_JSON_SCHEMA, LOCATE_SET_JSON_SCHEMA, READ_JSON_SCHEMA, VERIFY_JSON_SCHEMA,
  MARK_ROLES, ROLES, VERIFY_CHECKS, VERIFY_COVERAGE, materialReplayValidator, type MaterialSource,
} from '../../src/materials/provider.js';
import { objectNodes, schemaValid, type SchemaNode } from '../helpers/miniJsonSchema.js';

/**
 * #220 phase 2: the legacy locate / locate-set / read / verify response schemas must mirror exactly the
 * validators those calls run. The validators are reached through materialReplayValidator — the same
 * functions the provider binds, rebuilt from a request payload — so nothing here re-implements them.
 * All samples are synthetic; the three incident shapes are rewritten without any real photo text.
 */
const source: MaterialSource = { assetId: 'asset-legacy', revision: 1, sourceHash: 'synthetic-legacy-hash' };
const locate = materialReplayValidator({ operation: 'locate', source })!;
const setRefs = [
  { assetId: 'asset-legacy', revision: 1, sourceHash: 'synthetic-legacy-hash', pageIndex: 1 },
  { assetId: 'asset-page2', revision: 1, sourceHash: 'synthetic-page2-hash', pageIndex: 2 },
];
const locateSet = materialReplayValidator({ operation: 'locate-set', pages: setRefs })!;
const readCandidate = { key: 'q-read', fragmentId: 'mfr_read', role: 'question', box: { x: 0, y: 0, width: 1, height: 0.5 }, number: '1', subpart: null, page: 1, order: 0, requiresDiagram: false };
const read = materialReplayValidator({ operation: 'read', source, candidate: readCandidate })!;
const verifyCandidate = { ...readCandidate, key: 'q-verify', fragmentId: 'mfr_verify' };
const verify = materialReplayValidator({ operation: 'verify', source, candidate: verifyCandidate, fragment: { uncertainties: [] } })!;

const locateRoot = LOCATE_JSON_SCHEMA as SchemaNode;
const locateSetRoot = LOCATE_SET_JSON_SCHEMA as SchemaNode;
const readRoot = READ_JSON_SCHEMA as SchemaNode;
const verifyRoot = VERIFY_JSON_SCHEMA as SchemaNode;
const candidateNode = locateRoot.properties!.candidates!.items!;
const setPageNode = locateSetRoot.properties!.pages!.items!;
const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const invalidOutput = expect.objectContaining({ code: 'invalid_output' }) as unknown as Error;

const nullDocument = { title: null, subject: null, date: null, printedCode: null, page: null };
/** Every nullable field null, every list empty. */
const locateMinimal = { document: nullDocument, candidates: [], warnings: [] };
/** Every role, non-null document clues, a subpart, and a candidate whose number/subpart/page are null. */
function locateMaximal() {
  return {
    document: { title: 'Synthetic legacy page', subject: '数学', date: '2026-12-07', printedCode: 'LEGACY-1', page: 1 },
    candidates: [
      ...ROLES.map((role, i) => ({ key: `c-${role}`, role, box: box(0.01, i / 10, 0.5, 0.08), number: String(i + 1), subpart: i === 0 ? '(1)' : null, page: 1, order: i, requiresDiagram: role === 'question' })),
      { key: 'c-nulls', role: 'unknown', box: box(0.01, 0.8, 0.5, 0.08), number: null, subpart: null, page: null, order: ROLES.length, requiresDiagram: false },
    ],
    warnings: ['synthetic_warning'],
  };
}
const locateSetMinimal = { pages: [{ assetId: 'asset-legacy', document: nullDocument, candidates: [], warnings: [] }] };
function locateSetMaximal() {
  return {
    pages: setRefs.map((ref, p) => ({
      assetId: ref.assetId,
      document: { title: `Synthetic page ${p + 1}`, subject: '数学', date: null, printedCode: null, page: p + 1 },
      candidates: ROLES.map((role, i) => ({ key: `p${p + 1}-${role}`, role, box: box(0.01, i / 10, 0.5, 0.08), number: String(i + 1), subpart: null, page: p + 1, order: i, requiresDiagram: false })),
      warnings: [],
    })),
  };
}
const readMinimal = { candidateKey: 'q-read', text: 'Synthetic read', uncertainties: [] };
const readMaximal = { candidateKey: 'q-read', text: 'Synthetic read: x² + H₂O', uncertainties: ['edge_touch', 'uncertain_glyph'] };
/** coverage null is the "not assessed" case interpretVerify treats as omitted. */
const verifyMinimal = { candidateKey: 'q-verify', check: 'passed', coverage: null, textMatches: true, roleMatches: true, uncertainties: [], regions: [] };
/** Every check × every coverage (incl. null) × both match booleans. */
function verifyMaximalSamples() {
  const samples: Record<string, unknown>[] = [];
  for (const check of VERIFY_CHECKS)
    for (const coverage of [...VERIFY_COVERAGE, null])
      for (const textMatches of [true, false])
        for (const roleMatches of [true, false])
          samples.push({ candidateKey: 'q-verify', check, coverage, textMatches, roleMatches, uncertainties: ['synthetic_uncertainty'], regions: [] });
  return samples;
}

describe('legacy schemas and their validators agree on synthetic data (#220)', () => {
  it('locate: minimal and maximal schema-valid samples pass inventory', () => {
    for (const sample of [locateMinimal, locateMaximal()]) {
      expect(schemaValid(locateRoot, sample)).toBe(true);
      expect(() => locate(sample)).not.toThrow();
    }
    expect(locate(locateMinimal)).toMatchObject({ document: nullDocument, candidates: [], warnings: [] });
    expect((locate(locateMaximal()) as { candidates: unknown[] }).candidates).toHaveLength(ROLES.length + 1);
  });

  it('locate-set: minimal and maximal schema-valid samples pass inventorySet', () => {
    for (const sample of [locateSetMinimal, locateSetMaximal()]) {
      expect(schemaValid(locateSetRoot, sample)).toBe(true);
      expect(() => locateSet(sample)).not.toThrow();
    }
    expect(Object.keys(locateSet(locateSetMaximal()) as Record<string, unknown>)).toEqual(['asset-legacy', 'asset-page2']);
  });

  it('read: minimal and maximal schema-valid samples pass readFragment', () => {
    for (const sample of [readMinimal, readMaximal]) {
      expect(schemaValid(readRoot, sample)).toBe(true);
      expect(() => read(sample)).not.toThrow();
    }
    expect(read(readMinimal)).toEqual({ text: 'Synthetic read', uncertainties: [] });
  });

  it('verify: every check/coverage/matches combination is schema-valid and accepted; the clean minimal passes', () => {
    const samples = [verifyMinimal, ...verifyMaximalSamples()];
    expect(samples).toHaveLength(1 + VERIFY_CHECKS.length * (VERIFY_COVERAGE.length + 1) * 4);
    for (const sample of samples) {
      expect(schemaValid(verifyRoot, sample)).toBe(true);
      expect(() => verify(sample)).not.toThrow();
    }
    expect(verify(verifyMinimal)).toMatchObject({ check: 'passed', uncertainties: [] });
  });

  it('the three incident locate shapes are schema-invalid and still rejected by the validators', () => {
    // 2026-12-07, rewritten as synthetic data: the model returned the right boxes but the wrong structure.
    const incidentBbox = [{ bbox: [10, 20, 300, 400], label: 'question' }];
    const incidentKeyedCandidates = [{ key: 'q1', role: 'question', box: box(0.01, 0.02, 0.3, 0.4), number: '1', subpart: null, page: 1, order: 0, requiresDiagram: false }];
    const incidentBox2d = [{ box_2d: [20, 10, 400, 300], label: 'question', text_content: 'Synthetic stem' }];
    for (const shape of [incidentBbox, incidentKeyedCandidates, incidentBox2d]) {
      expect(schemaValid(locateRoot, shape)).toBe(false);
      expect(schemaValid(locateSetRoot, shape)).toBe(false);
      expect(() => locate(shape)).toThrowError(invalidOutput);
      expect(() => locateSet(shape)).toThrowError(invalidOutput);
    }
  });

  it('each call shape is invalid under the other calls schemas (a swap cannot pass)', () => {
    expect(schemaValid(readRoot, verifyMinimal)).toBe(false);
    expect(schemaValid(verifyRoot, readMinimal)).toBe(false);
    expect(schemaValid(locateRoot, readMinimal)).toBe(false);
    expect(schemaValid(locateRoot, verifyMinimal)).toBe(false);
    expect(schemaValid(readRoot, locateMinimal)).toBe(false);
    expect(schemaValid(verifyRoot, locateMinimal)).toBe(false);
    expect(schemaValid(locateSetRoot, locateMinimal)).toBe(false);
    expect(schemaValid(locateRoot, locateSetMinimal)).toBe(false);
  });
});

describe('verify regions keep the #162 mark recovery reachable (#220)', () => {
  const regionNode = verifyRoot.properties!.regions!.items!;
  const marks = MARK_ROLES.map((role, i) => ({ candidateKey: null as string | null, role, box: box(0.6, 0.1 + i / 10, 0.08, 0.05), text: `mark-${role}`, number: i === 0 ? '7' : null, subpart: null, check: i === 0 ? 'passed' : null, uncertainties: [] }));

  it('marks seen elsewhere are schema-valid inside regions and are harvested as recovered regions', () => {
    const sample = { ...verifyMinimal, regions: marks };
    expect(schemaValid(verifyRoot, sample)).toBe(true);
    const result = verify(sample) as { check: string; recovered: Array<{ role: string; text: string; number: string | null; check: string }> };
    expect(result.check).toBe('passed');
    expect(result.recovered.map(item => [item.role, item.text, item.number, item.check])).toEqual([
      ['teacher_mark', 'mark-teacher_mark', '7', 'passed'],
      ['student_work', 'mark-student_work', null, 'unchecked'],
      ['correction', 'mark-correction', null, 'unchecked'],
    ]);
  });

  it('echoing the same candidateKey inside regions stays schema-valid and is skipped by recoverMarks', () => {
    const markCandidate = { ...verifyCandidate, role: 'teacher_mark' as const };
    const verifyMark = materialReplayValidator({ operation: 'verify', source, candidate: markCandidate, fragment: { uncertainties: [] } })!;
    const echoed = { ...verifyMinimal, regions: [{ ...marks[0]!, candidateKey: markCandidate.key }] };
    expect(schemaValid(verifyRoot, echoed)).toBe(true);
    const result = verifyMark(echoed) as { recovered: unknown[] };
    expect(result.recovered).toEqual([]);
  });

  it('regions is required, its role enum is MARK_ROLES and its items are closed', () => {
    const { regions: _regions, ...withoutRegions } = verifyMinimal;
    expect(schemaValid(verifyRoot, withoutRegions)).toBe(false);
    expect(regionNode.properties!.role!.enum).toEqual([...MARK_ROLES]);
    expect(regionNode.properties!.check!.enum).toEqual([...VERIFY_CHECKS, null]);
    expect(schemaValid(verifyRoot, { ...verifyMinimal, regions: [{ ...marks[0]!, role: 'question' }] })).toBe(false);
    expect(schemaValid(verifyRoot, { ...verifyMinimal, regions: [{ ...marks[0]!, bbox: [0, 0, 1, 1] }] })).toBe(false);
  });
});

describe('legacy schema enums equal the validator constants (#220)', () => {
  it('role, check and coverage enums come from the shared lists', () => {
    expect(candidateNode.properties!.role!.enum).toEqual([...ROLES]);
    expect(setPageNode.properties!.candidates!.items!.properties!.role!.enum).toEqual([...ROLES]);
    expect(verifyRoot.properties!.check!.enum).toEqual([...VERIFY_CHECKS]);
    expect(verifyRoot.properties!.coverage!.enum).toEqual([...VERIFY_COVERAGE, null]);
  });

  it('values outside the enums are schema-invalid and validator-rejected', () => {
    const badRole = { ...locateMinimal, candidates: [{ ...locateMaximal().candidates[0]!, role: 'ai_correct_answer' }] };
    expect(schemaValid(locateRoot, badRole)).toBe(false);
    expect(() => locate(badRole)).toThrowError(invalidOutput);
    // 'unchecked' is a fragment state, never a verify answer.
    const badCheck = { ...verifyMinimal, check: 'unchecked' };
    expect(schemaValid(verifyRoot, badCheck)).toBe(false);
    expect(() => verify(badCheck)).toThrowError(invalidOutput);
    const badCoverage = { ...verifyMinimal, coverage: 'partial' };
    expect(schemaValid(verifyRoot, badCoverage)).toBe(false);
    expect(() => verify(badCoverage)).toThrowError(invalidOutput);
  });

  it('textMatches/roleMatches are required booleans: null is neither offered nor accepted', () => {
    for (const field of ['textMatches', 'roleMatches']) {
      const sample = { ...verifyMinimal, [field]: null };
      expect(schemaValid(verifyRoot, sample)).toBe(false);
      expect(() => verify(sample)).toThrowError(invalidOutput);
    }
  });
});

/** #374: two distinct pages — different assetId, printed page number, candidate key and question number. */
function distinctSetPages() {
  return setRefs.map((ref, p) => ({
    assetId: ref.assetId,
    document: { title: null, subject: null, date: null, printedCode: null, page: p + 1 },
    candidates: [{ key: `wrap-p${p + 1}-q`, role: 'question', box: box(0.05, 0.1 + p / 10, 0.6, 0.08), number: String(p + 1), subpart: null, page: p + 1, order: 0, requiresDiagram: false }],
    warnings: [],
  }));
}
type SetInventory = Record<string, { document: { page: number | null }; candidates: Array<{ key: string; number: string | null; page: number | null }> }>;

describe('locate-set unwraps a one-item array around {pages} before validating (#374)', () => {
  it('a single-element array wrapping {pages:[…]} passes and maps each page to its own assetId and candidate', () => {
    const found = locateSet([{ pages: distinctSetPages() }]) as SetInventory;
    expect(Object.keys(found)).toEqual(['asset-legacy', 'asset-page2']);
    expect(found['asset-legacy']!.document.page).toBe(1);
    expect(found['asset-legacy']!.candidates.map(c => [c.key, c.number, c.page])).toEqual([['wrap-p1-q', '1', 1]]);
    expect(found['asset-page2']!.document.page).toBe(2);
    expect(found['asset-page2']!.candidates.map(c => [c.key, c.number, c.page])).toEqual([['wrap-p2-q', '2', 2]]);
  });

  it('bare page lists (two pages and a single page) still pass with their distinct values', () => {
    const pages = distinctSetPages();
    const both = locateSet(pages) as SetInventory;
    expect(Object.keys(both)).toEqual(['asset-legacy', 'asset-page2']);
    expect(both['asset-legacy']!.candidates.map(c => [c.key, c.number, c.page])).toEqual([['wrap-p1-q', '1', 1]]);
    expect(both['asset-page2']!.candidates.map(c => [c.key, c.number, c.page])).toEqual([['wrap-p2-q', '2', 2]]);
    const one = locateSet([pages[0]!]) as SetInventory;
    expect(Object.keys(one)).toEqual(['asset-legacy']);
    expect(one['asset-legacy']!.candidates.map(c => [c.key, c.number, c.page])).toEqual([['wrap-p1-q', '1', 1]]);
  });

  it('a multi-element outer wrapper array is still rejected', () => {
    const pages = distinctSetPages();
    expect(() => locateSet([{ pages: [pages[0]!] }, { pages: [pages[1]!] }])).toThrowError(invalidOutput);
  });

  it('a one-item wrapper with an unknown, missing or duplicate assetId is still rejected', () => {
    const pages = distinctSetPages();
    const unknown = [{ ...pages[0]!, assetId: 'asset-not-submitted' }];
    const missing = [{ ...pages[0]!, assetId: undefined }];
    const duplicate = [pages[0]!, { ...pages[1]!, assetId: pages[0]!.assetId }];
    for (const bad of [unknown, missing, duplicate]) {
      expect(() => locateSet([{ pages: bad }])).toThrowError(invalidOutput);
    }
  });
});

describe('legacy schemas are strict-mode shaped and encode no value rules (#220)', () => {
  const roots: Array<[string, SchemaNode]> = [['locate', locateRoot], ['locate-set', locateSetRoot], ['read', readRoot], ['verify', verifyRoot]];

  it('every object node closes properties and requires all of them', () => {
    for (const [name, root] of roots) {
      const nodes = objectNodes(root);
      expect(nodes.length, `${name} object nodes`).toBeGreaterThanOrEqual(1);
      for (const node of nodes) {
        expect(node.additionalProperties, `${name} closed`).toBe(false);
        expect([...(node.required ?? [])].sort(), `${name} required`).toEqual(Object.keys(node.properties ?? {}).sort());
      }
    }
  });

  it('no ranges, lengths, counts or patterns: those stay with the validators', () => {
    const banned = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'pattern'];
    for (const [name, root] of roots) {
      const walk = (node: SchemaNode): void => {
        for (const key of banned) expect(Object.hasOwn(node, key), `${name} must not encode ${key}`).toBe(false);
        for (const child of Object.values(node.properties ?? {})) walk(child);
        if (node.items) walk(node.items);
      };
      walk(root);
    }
    for (const node of [candidateNode.properties!.box!, setPageNode.properties!.candidates!.items!.properties!.box!]) {
      for (const edge of ['x', 'y', 'width', 'height']) expect(node.properties![edge]).toEqual({ type: 'number' });
    }
  });

  it('boxes are only box {x,y,width,height}; no bbox or box_2d is offered, and no source echo is required', () => {
    for (const [name, root] of roots) {
      const walk = (node: SchemaNode): void => {
        for (const key of Object.keys(node.properties ?? {})) expect(['bbox', 'box_2d', 'source'], `${name} property`).not.toContain(key);
        for (const child of Object.values(node.properties ?? {})) walk(child);
        if (node.items) walk(node.items);
      };
      walk(root);
    }
    expect(Object.keys(locateRoot.properties!).sort()).toEqual(['candidates', 'document', 'warnings']);
    expect(Object.keys(locateSetRoot.properties!)).toEqual(['pages']);
  });

  it('candidate and set-page keys equal the model-facing validator keys', () => {
    expect(Object.keys(candidateNode.properties!).sort()).toEqual(['box', 'key', 'number', 'order', 'page', 'requiresDiagram', 'role', 'subpart']);
    expect(Object.keys(setPageNode.properties!).sort()).toEqual(['assetId', 'candidates', 'document', 'warnings']);
    expect(Object.keys(readRoot.properties!).sort()).toEqual(['candidateKey', 'text', 'uncertainties']);
    expect(Object.keys(verifyRoot.properties!).sort()).toEqual(['candidateKey', 'check', 'coverage', 'regions', 'roleMatches', 'textMatches', 'uncertainties']);
  });
});

/**
 * #377: uncertainties descriptions tell the model that only substantive obstacles belong there and a
 * clear / fully passed region must answer []. The shared STRING_LIST_JSON_SCHEMA (locate warnings)
 * stays untouched, and no description may name a school stage.
 */
describe('uncertainties descriptions carry substantive-only semantics (#377)', () => {
  const readUncertainties = readRoot.properties!.uncertainties!;
  const verifyUncertainties = verifyRoot.properties!.uncertainties!;
  const recoveredUncertainties = verifyRoot.properties!.regions!.items!.properties!.uncertainties!;

  it('read, verify and recovered uncertainties descriptions are non-empty, substantive-only, [] when clear/passed, and stage-free', () => {
    for (const [name, node] of [['read', readUncertainties], ['verify', verifyUncertainties], ['recovered', recoveredUncertainties]] as const) {
      expect(typeof node.description, `${name} description`).toBe('string');
      expect(node.description!.length, `${name} description non-empty`).toBeGreaterThan(0);
      expect(node.description, `${name} substantive-only`).toMatch(/substantive/i);
      expect(node.description, `${name} empty when clear`).toContain('[]');
      expect(node.description, `${name} no harmless remarks`).toMatch(/never harmless/i);
      expect(node.description, `${name} stage-free`).not.toMatch(/初中|高中|小学/);
    }
    // read keeps the READ_MARK_NOTE exception: a teacher_mark crop without a visible mark is substantive.
    expect(readUncertainties.description).toMatch(/clear and completely readable/i);
    expect(readUncertainties.description).toContain('teacher_mark');
    expect(readUncertainties.description).toContain('区域里没有老师批改');
    // verify ties the mandatory [] to the fully passed combination.
    expect(verifyUncertainties.description).toMatch(/passed/i);
    expect(verifyUncertainties.description).toMatch(/complete/i);
    expect(verifyUncertainties.description).toMatch(/textMatches/i);
    expect(verifyUncertainties.description).toMatch(/roleMatches/i);
    // recovered regions judge only themselves.
    expect(recoveredUncertainties.description).toMatch(/this recovered region only/i);
    expect(recoveredUncertainties.description).toMatch(/clear and unambiguous/i);
  });

  it('descriptions do not change the uncertainties shapes: still plain string arrays', () => {
    for (const node of [readUncertainties, verifyUncertainties, recoveredUncertainties]) {
      expect(node.type).toBe('array');
      expect(node.items).toEqual({ type: 'string' });
    }
  });

  it('locate and locate-set warnings keep the shared STRING_LIST_JSON_SCHEMA without a description', () => {
    const shared = { type: 'array', items: { type: 'string' } };
    expect(locateRoot.properties!.warnings).toEqual(shared);
    expect(setPageNode.properties!.warnings).toEqual(shared);
    expect(Object.hasOwn(locateRoot.properties!.warnings!, 'description')).toBe(false);
    expect(Object.hasOwn(setPageNode.properties!.warnings!, 'description')).toBe(false);
  });
});
