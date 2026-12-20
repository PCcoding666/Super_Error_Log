/**
 * A minimal JSON-Schema checker for the subset the #220 response schemas use (types incl. nullable unions,
 * required, additionalProperties: false, enum, arrays/items). Deliberately dependency-free; it only needs to
 * tell the schemas' own shapes right from wrong, not to be a general validator. Extracted from
 * fastExtractSchema.test.ts (phase 1) so the legacy locate/read/verify schema tests reuse the same checker.
 */
export type SchemaNode = {
  type?: string | string[];
  properties?: Record<string, SchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
  items?: SchemaNode;
  enum?: unknown[];
  /** Model-facing prose only (#377); never part of validation. */
  description?: string;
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
export function schemaValid(schema: SchemaNode, value: unknown): boolean {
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
export function objectNodes(schema: SchemaNode): SchemaNode[] {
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
