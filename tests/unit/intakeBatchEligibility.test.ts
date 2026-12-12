import { afterEach, describe, expect, it, vi } from 'vitest';
import { UploadFailure, Uploader } from '../../client/src/lib/uploader.js';
import { intakePickMemory } from '../../client/src/lib/intakePickMemory.js';

/** #288 regression: auto-preselect eligibility is an in-memory active-batch record held by the upload queue. */

type Flight = { resolve: (id: string) => void; reject: (error: unknown) => void };

function harness() {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ id: 'cap-1' }), { status: 200, headers: { 'content-type': 'application/json' } })));
  // One entry per attempt: a retry reuses the key but opens a fresh POST.
  const flights = new Map<string, Flight[]>();
  const uploader = new Uploader({
    prepare: async () => new Blob(['jpeg'], { type: 'image/jpeg' }),
    random: () => 0.5,
    xhrUpload: async (_url, _body, headers) => {
      const key = headers['x-upload-id'] ?? headers.key ?? 'legacy';
      return new Promise<string>((resolve, reject) => {
        const list = flights.get(key) ?? [];
        list.push({ resolve, reject });
        flights.set(key, list);
      });
    },
  });
  uploader.setMode({ kind: 'materials', namespace: 'ns-288' });
  return { uploader, flights };
}

const lastFlight = (flights: Map<string, Flight[]>, key: string): Flight => {
  const list = flights.get(key)!;
  return list[list.length - 1]!;
};
const stateOf = (uploader: Uploader, key: string): string | undefined => uploader.entries.find(entry => entry.key === key)?.state;

async function enqueue(uploader: Uploader, flights: Map<string, Flight[]>): Promise<string> {
  uploader.add([new File(['page'], 'page.jpg', { type: 'image/jpeg' })]);
  const entry = uploader.entries[uploader.entries.length - 1]!;
  await vi.waitFor(() => expect(flights.get(entry.key)?.length ?? 0).toBeGreaterThan(0));
  return entry.key;
}

async function succeed(uploader: Uploader, flights: Map<string, Flight[]>, key: string, id: string): Promise<void> {
  lastFlight(flights, key).resolve(id);
  await vi.waitFor(() => expect(stateOf(uploader, key)).toBe('succeeded'));
}

async function failOnce(uploader: Uploader, flights: Map<string, Flight[]>, key: string): Promise<void> {
  lastFlight(flights, key).reject(new UploadFailure('upload_400', '这张照片暂时没传上去。', true, 'rid-288', 'server_error', 0, 400));
  await vi.waitFor(() => expect(stateOf(uploader, key)).toBe('failed'));
}

async function retryAndWait(uploader: Uploader, flights: Map<string, Flight[]>, key: string): Promise<void> {
  const before = flights.get(key)?.length ?? 0;
  uploader.retry();
  await vi.waitFor(() => expect(flights.get(key)?.length ?? 0).toBeGreaterThan(before));
}

describe('uploader active-batch preselect eligibility (#288)', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); intakePickMemory.reset(); });

  it('grants eligibility only on a successful receipt in the open batch; revoke removes one photo', async () => {
    const { uploader, flights } = harness();
    expect(uploader.preselectPhotoIds.size).toBe(0);
    const key = await enqueue(uploader, flights);
    expect(uploader.preselectPhotoIds.size).toBe(0); // still uploading
    await succeed(uploader, flights, key, 'asset-288-a');
    expect([...uploader.preselectPhotoIds]).toEqual(['asset-288-a']);
    uploader.revokePreselect('asset-288-a');
    expect(uploader.preselectPhotoIds.size).toBe(0);
  });

  it('keeps same-request retries eligible even when the server reports created=false', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ id: 'cap' }), { status: 200 })));
    const uploader = new Uploader({
      prepare: async () => new Blob(['jpeg']),
      xhrUpload: async (_url, _body, _headers, _progress, accept) =>
        accept(200, { ok: true, assetId: 'asset', created: false, job: { kind: 'extract' } })!,
    });
    uploader.setMode({ kind: 'materials', namespace: 'example' });
    uploader.add([new File(['page'], 'page.jpg')]);
    await vi.waitFor(() => expect([...uploader.preselectPhotoIds]).toEqual(['asset']));
  });

  it('dedups a duplicate receipt for the same photo', async () => {
    const { uploader, flights } = harness();
    const a = await enqueue(uploader, flights);
    await succeed(uploader, flights, a, 'asset-288-dup');
    const b = await enqueue(uploader, flights);
    await succeed(uploader, flights, b, 'asset-288-dup'); // same photo id again
    expect([...uploader.preselectPhotoIds]).toEqual(['asset-288-dup']);
  });

  it('revokes the whole batch on 完成, including a zero-question finish', async () => {
    const { uploader, flights } = harness();
    const key = await enqueue(uploader, flights);
    await succeed(uploader, flights, key, 'asset-288-b');
    expect(uploader.preselectPhotoIds.has('asset-288-b')).toBe(true);
    uploader.finishBatch();
    expect(uploader.preselectPhotoIds.size).toBe(0);
  });

  it('a new batch does not inherit eligibility, and an old batch late receipt earns none', async () => {
    const { uploader, flights } = harness();
    const oldKey = await enqueue(uploader, flights); // batch 1, still in flight
    uploader.finishBatch();
    // Batch 2 is enqueued while batch 1 still holds the single upload slot, so it waits queued.
    uploader.add([new File(['page'], 'page.jpg', { type: 'image/jpeg' })]);
    const newKey = uploader.entries[uploader.entries.length - 1]!.key;
    await succeed(uploader, flights, oldKey, 'asset-288-old'); // late receipt from batch 1 frees the slot
    expect(uploader.preselectPhotoIds.has('asset-288-old')).toBe(false);
    await vi.waitFor(() => expect(flights.get(newKey)?.length ?? 0).toBeGreaterThan(0));
    await succeed(uploader, flights, newKey, 'asset-288-new');
    expect([...uploader.preselectPhotoIds]).toEqual(['asset-288-new']);
  });

  it('an old-batch failed photo retried in a new batch earns no eligibility', async () => {
    const { uploader, flights } = harness();
    const oldKey = await enqueue(uploader, flights);
    await failOnce(uploader, flights, oldKey);
    uploader.finishBatch();
    const newKey = await enqueue(uploader, flights); // batch 2
    await succeed(uploader, flights, newKey, 'asset-288-new'); // free the single upload slot
    await retryAndWait(uploader, flights, oldKey); // retries the old failed photo with its original key
    await succeed(uploader, flights, oldKey, 'asset-288-retry-old');
    expect(uploader.preselectPhotoIds.has('asset-288-retry-old')).toBe(false);
    expect(uploader.preselectPhotoIds.has('asset-288-new')).toBe(true);
  });

  it('a failure inside the still-open batch keeps its eligibility when retried', async () => {
    const { uploader, flights } = harness();
    const key = await enqueue(uploader, flights);
    await failOnce(uploader, flights, key);
    await retryAndWait(uploader, flights, key);
    await succeed(uploader, flights, key, 'asset-288-retry-same');
    expect(uploader.preselectPhotoIds.has('asset-288-retry-same')).toBe(true);
  });

  it('switching student / namespace voids eligibility', async () => {
    const { uploader, flights } = harness();
    const key = await enqueue(uploader, flights);
    await succeed(uploader, flights, key, 'asset-288-c');
    expect(uploader.preselectPhotoIds.has('asset-288-c')).toBe(true);
    uploader.setMode({ kind: 'materials', namespace: 'ns-other-student' });
    expect(uploader.preselectPhotoIds.size).toBe(0);
  });

  it('is memory-only: a fresh instance restores the expansion batch but no eligibility', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });
    const { uploader, flights } = harness();
    const key = await enqueue(uploader, flights);
    await succeed(uploader, flights, key, 'asset-288-d');
    expect(uploader.batchIds).toContain('asset-288-d');
    // A hard refresh / new tab: a new uploader reads the persisted expansion batch…
    const reopened = new Uploader({ prepare: async () => new Blob(['jpeg'], { type: 'image/jpeg' }) });
    expect(reopened.batchIds).toContain('asset-288-d');
    // …but never the auto-preselect eligibility.
    expect(reopened.preselectPhotoIds.size).toBe(0);
  });
});

describe('intake pick memory (#288)', () => {
  afterEach(() => { intakePickMemory.reset(); });

  it('keeps the student decisions across a remount until reset, and persists nothing', () => {
    intakePickMemory.touch('photo\u0000source');
    intakePickMemory.replacePicks({ photo: new Set(['q:1']) });
    expect(intakePickMemory.isTouched('photo\u0000source')).toBe(true);
    expect([...intakePickMemory.picksSnapshot().photo!]).toEqual(['q:1']);
    intakePickMemory.reset();
    expect(intakePickMemory.isTouched('photo\u0000source')).toBe(false);
    expect(intakePickMemory.picksSnapshot()).toEqual({});
  });
});
