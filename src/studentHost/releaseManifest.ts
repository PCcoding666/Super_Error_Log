/**
 * Public release identity for GET /s/version (issue #195).
 *
 * CI writes `deploy/ci-release.json` ({commit, run, createdAt}) into the release archive
 * (see .github/workflows/deploy.yml); the server deploy script verifies it before switching
 * `current`. Release-following bots have no SSH access, so the gateway exposes exactly these
 * three fields publicly, read-only.
 *
 * The manifest is read once at gateway startup and resolved relative to this module
 * (dist/studentHost/releaseManifest.js inside a release, src/studentHost/releaseManifest.ts
 * under tsx) — never relative to process.cwd(), because tests and dev servers may run from
 * anywhere. A missing or invalid file, or an invalid field, yields null; nothing throws.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Exactly the three public fields; each is a validated string or null. */
export interface ReleaseVersion {
  commit: string | null;
  run: string | null;
  createdAt: string | null;
}

/**
 * <module dir>/../../deploy/ci-release.json — the release root in both layouts:
 * dist/studentHost/releaseManifest.js in a release archive, src/studentHost/releaseManifest.ts
 * under tsx. Pure: no filesystem access, so tests can assert exact paths for either layout.
 */
export function releaseManifestPathFor(moduleUrl: string | URL): string {
  return fileURLToPath(new URL('../../deploy/ci-release.json', moduleUrl));
}

/** The manifest resolved relative to this module — never to process.cwd(). */
export function defaultReleaseManifestPath(): string {
  return releaseManifestPathFor(import.meta.url);
}

/** A full lowercase git SHA-1, as written by the deploy workflow. */
const COMMIT_SHAPE = /^[0-9a-f]{40}$/;
/** Actions run identity: <run_id>-<run_attempt>. */
const RUN_SHAPE = /^\d+-\d+$/;
/** Exactly what CI writes: new Date().toISOString() (see .github/workflows/deploy.yml). */
const CREATED_AT_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Read and validate the manifest once. Only the three known fields are ever returned,
 * each independently validated; any other content in the file is dropped. Read/parse
 * failures and non-object JSON produce three nulls instead of throwing.
 */
export function readReleaseVersion(file: string): ReleaseVersion {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { commit: null, run: null, createdAt: null };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { commit: null, run: null, createdAt: null };
  }
  const record = parsed as Record<string, unknown>;
  const commit = typeof record.commit === 'string' && COMMIT_SHAPE.test(record.commit) ? record.commit : null;
  const run = typeof record.run === 'string' && RUN_SHAPE.test(record.run) ? record.run : null;
  const createdAt = typeof record.createdAt === 'string' && CREATED_AT_SHAPE.test(record.createdAt) ? record.createdAt : null;
  return { commit, run, createdAt };
}
