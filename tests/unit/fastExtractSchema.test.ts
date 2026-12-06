import { describe, expect, it } from 'vitest';
import { FAST_JSON_SCHEMA, FAST_SCHEMA, mockFastPage, validateFastPage } from '../../src/materials/fastExtract.js';
import { TEACHER_MARK_KINDS } from '../../src/materials/markText.js';

/**
 * A minimal JSON-Schema checker for the subset FAST_JSON_SCHEMA uses (types incl. nullable unions, required,
 * additionalProperties: false, enum, arrays/items). Deliberately dependency-free; it only needs to tell the
 * schema's own shapes right from wrong, not to be a general validator.
 */
type SchemaNode = {
  type?: string | string[];
  properties?: Record<string, SchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
  items?: SchemaNode;
  enum?: unknown[];
};
function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case 'null': return value === null;
    case 'array': return Array.isArray(value);
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    default: throw new Error(`mini checker: unsupported type ${type}`);
  }
}
function schemaValid(schema: SchemaNode, value: unknown): boolean {
  if (schema.enum && !schema.enum.some(entry => JSON.stringify(entry) === JSON.stringify(value))) return false;
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some(type => typeMatches(type, value))) return false;
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!Object.hasOwn(record, key)) return false;
    for (const [key, item] of Object.entries(record)) {
      const property = schema.properties?.[key];
      if (property) { if (!schemaValid(property, item)) return false; }
      else if (schema.additionalProperties === false) return false;
    }
  }
  if (Array.isArray(value) && schema.items && !value.every(item => schemaValid(schema.items!, item))) return false;
  return true;
}
/** Every object node in the schema, for the strict-mode and no-value-rules checks. */
function objectNodes(schema: SchemaNode): SchemaNode[] {
  const found: SchemaNode[] = [];
  const walk = (node: SchemaNode): void => {
    const types = node.type === undefined ? [] : Array.isArray(node.type) ? node.type : [node.type];
    if (types.includes('object') && node.properties) found.push(node);
    for (const child of Object.values(node.properties ?? {})) walk(child);
    if (node.items) walk(node.items);
  };
  walk(schema);
  return found;
}

const root = FAST_JSON_SCHEMA as SchemaNode;
const page = root.properties!.page!;
const question = root.properties!.questions!.items!;
const figure = question.properties!.figures!.items!;
const work = question.properties!.work!.items!;
const redMark = question.properties!.redMarks!.items!;
const box = question.properties!.box!;

const boxValue = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
/** Every nullable field null, every list empty or holding only null-valued optional fields. */
function minimalPage() {
  return {
    page: { subject: null, title: null, printedPage: null, printedCode: null },
    questions: [{
      number: '1', continuesFromPrevious: null, box: boxValue(0, 0, 1, 0.5), text: 'Synthetic stem',
      figures: [], chapter: null, knowledgePoints: [],
      work: [{ subpart: null, kind: 'answer', text: 'Synthetic work', box: null }],
      redMarks: [{ subpart: null, kind: 'tick', text: null, box: null }],
      printedAnswer: null,
    }],
    warnings: [],
  };
}
function emptyQuestionsPage() {
  return { page: { subject: null, title: null, printedPage: null, printedCode: null }, questions: [], warnings: [] };
}
/** Every mark kind, both work kinds, figures, non-null page fields, null optional boxes. */
function fullPage() {
  return {
    page: { subject: '数学', title: 'Synthetic full page', printedPage: 3, printedCode: 'FAST-3' },
    questions: [{
      number: '7', continuesFromPrevious: true, box: boxValue(0.05, 0.1, 0.6, 0.3), text: '计算 7×8',
      figures: [{ box: boxValue(0.7, 0.12, 0.2, 0.15) }],
      chapter: '第一章 有理数', knowledgePoints: ['正数和负数'],
      work: [
        { subpart: '(1)', kind: 'answer', text: '7×8=54', box: boxValue(0.1, 0.25, 0.3, 0.05) },
        { subpart: null, kind: 'correction', text: '7×8=56', box: null },
      ],
      redMarks: [
        { subpart: null, kind: 'tick', text: null, box: boxValue(0.5, 0.2, 0.04, 0.04) },
        { subpart: null, kind: 'cross', text: null, box: null },
        { subpart: '(1)', kind: 'slash', text: null, box: boxValue(0.55, 0.2, 0.04, 0.04) },
        { subpart: null, kind: 'half', text: null, box: boxValue(0.6, 0.2, 0.04, 0.04) },
        { subpart: null, kind: 'circle', text: null, box: boxValue(0.65, 0.2, 0.04, 0.04) },
        { subpart: null, kind: 'score', text: '-2', box: boxValue(0.7, 0.2, 0.04, 0.04) },
        { subpart: null, kind: 'writing', text: '漏了负号', box: null },
      ],
      printedAnswer: '56',
    }],
    warnings: ['synthetic_warning'],
  };
}

describe('FAST_JSON_SCHEMA mirrors the keys FAST_SCHEMA describes (#220)', () => {
  it('property names and required keys equal the described keys at every level', () => {
    const levels: Array<[string, SchemaNode, Record<string, unknown>]> = [
      ['root', root, FAST_SCHEMA],
      ['page', page, FAST_SCHEMA.page],
      ['question', question, FAST_SCHEMA.questions[0]!],
      ['figure', figure, FAST_SCHEMA.questions[0]!.figures[0]!],
      ['work', work, FAST_SCHEMA.questions[0]!.work[0]!],
      ['redMark', redMark, FAST_SCHEMA.questions[0]!.redMarks[0]!],
      ['box', box, FAST_SCHEMA.questions[0]!.box],
    ];
    for (const [name, node, described] of levels) {
      const keys = Object.keys(described).sort();
      expect(Object.keys(node.properties ?? {}).sort(), `${name} properties`).toEqual(keys);
      expect([...(node.required ?? [])].sort(), `${name} required`).toEqual(keys);
    }
  });

  it('work.kind and redMarks.kind enums equal the validator lists', () => {
    expect(work.properties!.kind!.enum).toEqual(['answer', 'correction']);
    expect(redMark.properties!.kind!.enum).toEqual([...TEACHER_MARK_KINDS]);
  });

  it('is strict-mode shaped: every object node closes properties and requires all of them', () => {
    const nodes = objectNodes(root);
    expect(nodes.length).toBeGreaterThanOrEqual(7);
    for (const node of nodes) {
      expect(node.additionalProperties).toBe(false);
      expect([...(node.required ?? [])].sort()).toEqual(Object.keys(node.properties ?? {}).sort());
    }
  });

  it('encodes no value rules: ranges, lengths and counts stay with validateFastPage', () => {
    const banned = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'pattern'];
    const walk = (node: SchemaNode): void => {
      for (const key of banned) expect(Object.hasOwn(node, key), `schema must not encode ${key}`).toBe(false);
      for (const child of Object.values(node.properties ?? {})) walk(child);
      if (node.items) walk(node.items);
    };
    walk(root);
    // Box edges are plain numbers; the 0..1 / positive-area rules are the validator's job.
    for (const edge of ['x', 'y', 'width', 'height']) expect(box.properties![edge]).toEqual({ type: 'number' });
  });
});

describe('schema and validateFastPage agree on synthetic data (#220)', () => {
  it('several distinct schema-valid samples all pass validateFastPage', () => {
    for (const sample of [minimalPage(), emptyQuestionsPage(), fullPage(), mockFastPage()]) {
      expect(schemaValid(root, sample)).toBe(true);
      expect(() => validateFastPage(sample)).not.toThrow();
    }
  });

  it('the checker itself tells right from wrong (missing key, unknown key, bad enum, wrong type)', () => {
    const missing = minimalPage() as { questions: Array<Record<string, unknown>> };
    delete missing.questions[0]!.printedAnswer;
    expect(schemaValid(root, missing)).toBe(false);
    expect(schemaValid(root, { ...minimalPage(), extra: 1 })).toBe(false);
    const badKind = minimalPage();
    (badKind.questions[0]!.work[0] as Record<string, unknown>).kind = 'grade';
    expect(schemaValid(root, badKind)).toBe(false);
    const badBox = minimalPage();
    (badBox.questions[0]!.box as Record<string, unknown>).width = '0.5';
    expect(schemaValid(root, badBox)).toBe(false);
    expect(schemaValid(root, null)).toBe(false);
  });

  it('the two incident shapes are schema-invalid: a bare question array and a one-element page wrapper', () => {
    // The model once answered with a bare array of questions under different key names.
    const bareQuestions = [{ question: '计算 1+1', region: boxValue(0, 0, 1, 0.5) }];
    expect(schemaValid(root, bareQuestions)).toBe(false);
    // #218: the whole page wrapped in a one-element array.
    expect(schemaValid(root, [fullPage()])).toBe(false);
  });

  it('the validator keeps the #218 unwrap and still rejects the bare question array', () => {
    expect(validateFastPage([fullPage()])).toEqual(validateFastPage(fullPage()));
    expect(() => validateFastPage([{ question: '计算 1+1', region: boxValue(0, 0, 1, 0.5) }])).toThrowError(expect.objectContaining({ code: 'invalid_output' }) as unknown as Error);
  });
});
