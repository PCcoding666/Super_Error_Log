// The multi-page P0 scorer libraries are plain ESM (.mjs) and are not part of
// the server tsconfig program. These ambient types let unit tests import them
// directly without pulling the whole scripts tree into typecheck.
declare module '*.mjs' {
  export function canon(s: unknown): string;
  export function contentHit(g: unknown, observations: unknown[]): boolean | null;
}
