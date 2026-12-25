/**
 * #393. While uploads to /s/materials are pending the intake page must not hammer the
 * full list on a timer, progress reaching 100% is not a server acknowledgement, and a
 * slow busy-list read must not be overlapped by the next periodic reload. All data and
 * image bytes here are synthetic; server work runs in the mock material gateway.
 */
import { expect, test, type APIResponse, type Page, type Route } from '@playwright/test';
import sharp from 'sharp';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';
import type { FixturePage } from './materialFixture.js';

test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

const NETWORK_FLUSH_MS = 250;
const SERVER_SUCCESS_CLAIM = /上传完成|已上传|上传成功|已保存|保存成功|保存完成|已收录|收录成功/;

type ProgressWindow = Window & { __sel393Progress?: { uploads: number[][] } };

interface HeldUpload {
  pageIndex: number;
  captureId: string;
  uploadId: string;
  hints: Record<string, unknown>;
  ack: { ok: boolean; assetId: string; job?: { id?: string; kind?: string; state?: string } };
  released: boolean;
  release: () => Promise<void>;
}

interface IntakePhotoPayload {
  id: string;
  state: string;
  statusText: string;
  thumb?: string;
  questions: Array<{ id: string; excerpt: string; chapter: string; thumb: string }>;
  [key: string]: unknown;
}

interface IntakePayload {
  busy: boolean;
  photos: IntakePhotoPayload[];
  [key: string]: unknown;
}

interface HeldIntake {
  url: string;
  body: IntakePayload;
  released: boolean;
  release: (payload: unknown) => void;
}

function paper(number: string, label: string): FixturePage {
  return { parts: [
    { role: 'question', number, text: `${label} 合成题干 393。` },
    { role: 'teacher_mark', number, text: '×' },
  ] };
}

async function syntheticPage(shade: number) {
  return {
    name: `synthetic-393-${shade}.jpg`,
    mimeType: 'image/jpeg',
    buffer: await sharp({ create: { width: 240, height: 320, channels: 3, background: { r: shade, g: 190, b: 220 } } }).jpeg().toBuffer(),
  };
}

async function enterNotebook(page: Page, gateway: MaterialGateway): Promise<void> {
  await page.goto(gateway.base + '/s/');
  await page.getByLabel('12 位邀请码').fill(gateway.codes[0]!);
  await page.getByRole('button', { name: '进入我的错题本' }).click();
  await page.getByRole('button', { name: '初中', exact: true }).click();
  await expect(page.getByTestId('empty-notebook')).toBeVisible();
}

async function stageMultiPageSet(page: Page, files: Awaited<ReturnType<typeof syntheticPage>>[]): Promise<void> {
  await page.locator('[data-testid="capture-mode-control"]:visible').last().click();
  await expect(page.getByTestId('capture-mode-sheet')).toBeVisible();
  await page.getByTestId('capture-mode-multi').click();
  const entry = page.locator('#home-capture-input:visible, #camera-input:visible').last();
  await page.locator('#capture-start-input').setInputFiles(files[0]!);
  await expect(page.getByTestId('capture-count')).toHaveText('已拍 1 张');
  await entry.setInputFiles(files[1]!);
  await expect(page.getByTestId('capture-count')).toHaveText('已拍 2 张');
}

function withoutContentLength(response: APIResponse): Record<string, string> {
  const headers = { ...response.headers() };
  delete headers['content-length'];
  return headers;
}

async function intakeText(page: Page): Promise<string> {
  return (await page.locator('.upload-list, .intake-status').allInnerTexts()).join('\n');
}

async function completedUploads(page: Page): Promise<number> {
  return page.evaluate(() => ((window as ProgressWindow).__sel393Progress?.uploads ?? [])
    .filter(values => values.some(percent => percent >= 100)).length);
}

interface CdpRequestPaused {
  requestId: string;
  request: { url: string; method: string; headers: Record<string, string>; postData?: string };
  responseStatusCode?: number;
}

function cdpHeader(headers: Record<string, string>, wanted: string): string {
  const found = Object.entries(headers).find(([name]) => name.toLowerCase() === wanted);
  return found?.[1] ?? '';
}

function cdpMultipartField(body: string, contentType: string, field: string): string {
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const delimiter = `--${boundary?.[1] ?? boundary?.[2] ?? ''}`;
  const marker = `name="${field}"`;
  const headerAt = body.indexOf(marker);
  if (headerAt < 0 || !delimiter) throw new Error(`missing multipart field ${field}`);
  const valueAt = body.indexOf('\r\n\r\n', headerAt);
  if (valueAt < 0) throw new Error(`missing multipart value for ${field}`);
  const start = valueAt + 4;
  const end = body.indexOf(`\r\n${delimiter}`, start);
  if (end < 0) throw new Error(`unterminated multipart value for ${field}`);
  return body.slice(start, end);
}

async function holdUploadResponses(page: Page, held: HeldUpload[]): Promise<void> {
  // Response-stage interception lets the browser send the bytes and fire upload progress,
  // while the already-produced server acknowledgement is held before it reaches the page.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/s/materials/uploads*', requestStage: 'Response' }] });
  cdp.on('Fetch.requestPaused', (event: CdpRequestPaused) => {
    void (async () => {
      try {
        const contentType = cdpHeader(event.request.headers, 'content-type');
        if (!event.request.postData || !contentType.startsWith('multipart/form-data')) {
          throw new Error('expected a multipart synthetic upload body');
        }
        const hints = JSON.parse(cdpMultipartField(event.request.postData, contentType, 'hints')) as Record<string, unknown>;
        const captureId = cdpMultipartField(event.request.postData, contentType, 'captureId');
        const uploadId = cdpHeader(event.request.headers, 'x-upload-id');
        if (!uploadId) throw new Error('missing synthetic upload id header');
        if (event.responseStatusCode === undefined) return;
        const body = await cdp.send('Fetch.getResponseBody', { requestId: event.requestId }) as { body: string; base64Encoded: boolean };
        const text = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body;
        const ack = JSON.parse(text) as HeldUpload['ack'];
        let releaseGate!: () => void;
        const gate = new Promise<void>(resolve => { releaseGate = resolve; });
        const entry: HeldUpload = {
          pageIndex: typeof hints.pageIndex === 'number' ? hints.pageIndex : 0,
          captureId,
          uploadId,
          hints,
          ack,
          released: false,
          release: async () => {
            if (entry.released) return;
            entry.released = true;
            releaseGate();
          },
        };
        held.push(entry);
        await gate;
      } finally {
        await cdp.send('Fetch.continueResponse', { requestId: event.requestId }).catch(() => {});
      }
    })().catch(() => {});
  });
}

async function pausePageClock(page: Page): Promise<void> {
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 100);
}

async function holdIntakeHandlers(
  page: Page,
  shouldHold: () => boolean,
  onHeld: (entry: HeldIntake, filtered: boolean) => void,
): Promise<void> {
  await page.route('**/s/api/intake*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== 'GET' || url.pathname !== '/s/api/intake' || !shouldHold()) {
      await route.continue().catch(() => {});
      return;
    }
    const response = await route.fetch();
    const text = await response.text();
    if (!response.ok()) throw new Error(`synthetic intake GET failed: ${response.status()} ${text}`);
    let releaseGate!: (payload: unknown) => void;
    const gate = new Promise<unknown>(resolve => { releaseGate = resolve; });
    const entry: HeldIntake = {
      url: request.url(),
      body: JSON.parse(text) as IntakePayload,
      released: false,
      release: (payload: unknown) => {
        if (entry.released) return;
        entry.released = true;
        releaseGate(payload);
      },
    };
    onHeld(entry, url.searchParams.has('date'));
    const payload = await gate;
    await route.fulfill({ status: response.status(), headers: withoutContentLength(response), body: JSON.stringify(payload) }).catch(() => {});
  });
}

function terminalIntake(base: IntakePayload, statusText: string, excerpt: string): IntakePayload {
  const target = base.photos[0];
  if (!target) throw new Error('synthetic intake payload has no seeded photo');
  return {
    ...base,
    busy: false,
    photos: base.photos.map(photo => photo.id === target.id ? {
      ...photo,
      state: 'done',
      statusText,
      questions: [{ id: 'synthetic-393-question', excerpt, chapter: '数学', thumb: photo.thumb ?? '' }],
    } : photo),
  };
}

test('multi-page uploads stay pending without success claims or timed list storms until each POST is acknowledged', async ({ page }) => {
  test.setTimeout(90_000);
  const gateway = await materialGateway({ pages: [paper('1', 'PAGE-ONE'), paper('2', 'PAGE-TWO')] });
  const held: HeldUpload[] = [];
  const intakeGets: string[] = [];
  try {
    await page.clock.install();
    await page.addInitScript(() => {
      const store = { uploads: [] as number[][] };
      (window as ProgressWindow).__sel393Progress = store;
      const originalSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, ...args: Parameters<XMLHttpRequest['send']>) {
        const values: number[] = [];
        store.uploads.push(values);
        this.upload?.addEventListener('progress', event => {
          if (event.lengthComputable && event.total > 0) {
            values.push(Math.round((event.loaded * 100) / event.total));
          }
        });
        return originalSend.apply(this, args);
      };
    });
    await holdUploadResponses(page, held);
    page.on('request', request => {
      if (request.method() === 'GET' && new URL(request.url()).pathname === '/s/api/intake') intakeGets.push(request.url());
    });

    await enterNotebook(page, gateway);
    const first = await syntheticPage(90);
    const second = await syntheticPage(165);
    await stageMultiPageSet(page, [first, second]);

    const initialList = page.waitForResponse(response => response.request().method() === 'GET'
      && new URL(response.url()).pathname === '/s/api/intake' && response.ok());
    await page.getByTestId('capture-set-done').click();
    await expect(page).toHaveURL(/\/s\/new$/);
    await initialList;
    await expect(page.locator('.upload-list [data-upload-state]')).toHaveCount(2, { timeout: 20_000 });
    await expect.poll(() => held.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(1);
    await expect.poll(() => completedUploads(page), { timeout: 20_000 }).toBeGreaterThanOrEqual(1);

    // Bytes for page 1 are already on the server, but its POST ack is still withheld.
    const getsBeforePause = intakeGets.length;
    await pausePageClock(page);
    await page.clock.runFor(9_500);
    await page.waitForTimeout(NETWORK_FLUSH_MS);

    const timedGetsWhileHeld = intakeGets.length - getsBeforePause;
    const pendingRows = page.locator('.upload-list [data-upload-state]');
    await expect(pendingRows).toHaveCount(2);
    const states = await pendingRows.evaluateAll(rows => rows.map(row => row.getAttribute('data-upload-state') ?? ''));
    expect(states).toHaveLength(2);
    for (const state of states) expect(['queued', 'preparing', 'uploading', 'backoff']).toContain(state);
    await expect(page.locator('.upload-list')).toContainText(first.name);
    await expect(page.locator('.upload-list')).toContainText(second.name);
    expect.soft(await intakeText(page), '100% upload progress is not a server acknowledgement').not.toMatch(SERVER_SUCCESS_CLAIM);
    expect.soft(timedGetsWhileHeld, 'pending uploads must not trigger the 3s full-list refresh').toBeLessThanOrEqual(1);

    // Acknowledge only page 1; page 2 must become the held upload next (or already be held).
    const pageOne = held.find(item => item.pageIndex === 1);
    expect(pageOne, 'page 1 upload should have reached the server').toBeTruthy();
    await pageOne!.release();
    await expect.poll(() => held.some(item => item.pageIndex === 2), { timeout: 20_000 }).toBe(true);
    await expect.poll(() => completedUploads(page), { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
    await page.waitForTimeout(100);

    await expect(pendingRows).toHaveCount(1);
    await expect(pendingRows).toHaveAttribute('data-upload-state', 'uploading');
    await expect(page.locator('.upload-list')).toContainText(second.name);
    await expect(page.locator('.intake-status')).toContainText('正在上传');
    expect.soft(await intakeText(page), 'page 2 at 100% still awaits its server ack').not.toMatch(SERVER_SUCCESS_CLAIM);

    const pageTwo = held.find(item => item.pageIndex === 2);
    expect(pageTwo, 'page 2 upload should have reached the server').toBeTruthy();
    await pageTwo!.release();
    await expect(page.locator('.upload-list [data-upload-state]')).toHaveCount(0, { timeout: 20_000 });

    expect([...new Set(held.map(item => item.pageIndex))].sort((a, b) => a - b)).toEqual([1, 2]);
    for (const index of [1, 2]) {
      const entry = held.find(item => item.pageIndex === index)!;
      expect(entry.hints).toMatchObject({ captureMode: 'multi', pageIndex: index, pageCount: 2 });
      expect(entry.ack).toMatchObject({ ok: true });
      expect(entry.ack.job?.kind).toBe('extract');
    }
    expect(new Set(held.map(item => item.captureId)).size).toBe(1);
    expect(new Set(held.map(item => item.uploadId)).size).toBe(2);
    const firstId = pageOne!.ack.assetId;
    const secondId = pageTwo!.ack.assetId;
    expect(firstId).not.toBe(secondId);
    const assets = (await gateway.snapshot()).material_asset ?? [];
    expect(assets.map(row => String(row.id)).sort()).toEqual([firstId, secondId].sort());

    // After both acks the list must eventually reflect both distinct assets in capture order.
    await page.clock.resume();
    const photoLinks = page.locator('section[data-testid^="photo-row-"] a.intake-thumb');
    await expect(photoLinks).toHaveCount(2, { timeout: 20_000 });
    const hrefs = await photoLinks.evaluateAll(links => links.map(link => link.getAttribute('href') ?? ''));
    const orderedIds = hrefs.map(href => /\/s\/materials\/assets\/([^/?#]+)\/image/.exec(href)?.[1] ?? '');
    expect(orderedIds).toEqual([firstId, secondId]);
  } finally {
    for (const item of held) await item.release().catch(() => {});
    await gateway.close();
  }
});

test('a held busy intake read is not overlapped by later intervals and its terminal response renders', async ({ page }) => {
  test.setTimeout(60_000);
  const gateway = await materialGateway();
  const held: HeldIntake[] = [];
  const intakeGets: string[] = [];
  let holdIntake = false;
  try {
    await page.clock.install();
    await holdIntakeHandlers(page, () => holdIntake, entry => held.push(entry));
    page.on('request', request => {
      if (request.method() === 'GET' && new URL(request.url()).pathname === '/s/api/intake') intakeGets.push(request.url());
    });

    await enterNotebook(page, gateway);
    expect(await gateway.queueExtract()).toMatchObject({ state: 'queued', questions: 0 });
    const initialBusy = page.waitForResponse(response => response.request().method() === 'GET'
      && new URL(response.url()).pathname === '/s/api/intake' && response.ok());
    await page.goto(gateway.base + '/s/new');
    await initialBusy;
    await pausePageClock(page);
    await expect(page.locator('.intake-status')).toContainText('1 张正在找题');
    const photoRow = page.locator('section[data-testid^="photo-row-"]');
    await expect(photoRow).toHaveAttribute('data-state', 'finding');

    holdIntake = true;
    await page.clock.runFor(3_100);
    await page.waitForTimeout(NETWORK_FLUSH_MS);
    await expect.poll(() => held.length, { timeout: 3_000 }).toBe(1);
    expect(held[0]!.body.busy).toBe(true);

    // Keep the busy response pending across several 3s intervals.
    await page.clock.runFor(9_000);
    await page.waitForTimeout(NETWORK_FLUSH_MS);
    expect(held.length, 'the periodic reload must wait for the in-flight list read').toBe(1);

    const terminal = terminalIntake(held[0]!.body, '合成终态 393 · 已整理', '合成终态题目 393');
    held[0]!.release(terminal);
    await expect(page.getByText('合成终态题目 393', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(photoRow).toHaveAttribute('data-state', 'done');
    await expect(photoRow).toContainText('合成终态 393 · 已整理');
    await expect(page.locator('.intake-status')).not.toContainText('正在找题');
    await expect(page.locator('.intake-status')).toContainText('找到 1 道');

    const getsAfterTerminal = intakeGets.length;
    await page.clock.runFor(7_000);
    await page.waitForTimeout(NETWORK_FLUSH_MS);
    expect(intakeGets.length, 'polling should stop once the terminal response is not busy').toBe(getsAfterTerminal);
    await expect(page.getByText('合成终态题目 393', { exact: true })).toBeVisible();
  } finally {
    for (const item of held) if (!item.released) item.release(item.body);
    await gateway.close();
  }
});

test('switching the day filter during a pending busy read does not overlap polls or let stale data win', async ({ page }) => {
  test.setTimeout(60_000);
  const gateway = await materialGateway();
  const heldFull: HeldIntake[] = [];
  const heldFiltered: HeldIntake[] = [];
  let holdIntake = false;
  try {
    await page.clock.install();
    await holdIntakeHandlers(page, () => holdIntake, (entry, filtered) => (filtered ? heldFiltered : heldFull).push(entry));

    await enterNotebook(page, gateway);
    expect(await gateway.queueExtract()).toMatchObject({ state: 'queued', questions: 0 });
    const initialBusy = page.waitForResponse(response => response.request().method() === 'GET'
      && new URL(response.url()).pathname === '/s/api/intake' && response.ok());
    await page.goto(gateway.base + '/s/new');
    await initialBusy;
    await pausePageClock(page);
    await expect(page.locator('.intake-status')).toContainText('1 张正在找题');

    holdIntake = true;
    await page.clock.runFor(3_100);
    await page.waitForTimeout(NETWORK_FLUSH_MS);
    await expect.poll(() => heldFull.length, { timeout: 3_000 }).toBe(1);
    expect(new URL(heldFull[0]!.url).searchParams.has('date')).toBe(false);

    await page.getByTestId('day-filter-toggle').click();
    await expect.poll(() => heldFiltered.length, { timeout: 5_000 }).toBe(1);
    const filteredUrl = new URL(heldFiltered[0]!.url);
    expect(filteredUrl.searchParams.has('date')).toBe(true);
    expect(filteredUrl.searchParams.get('page')).toBe('0');
    await expect(page.locator('.intake-status')).toContainText('正在查找…');
    await expect(page.locator('section[data-testid^="photo-row-"]')).toHaveCount(0);

    await page.clock.runFor(7_000);
    await page.waitForTimeout(NETWORK_FLUSH_MS);
    expect(heldFiltered.length, 'the filtered reload must not overlap while its read is pending').toBe(1);
    expect(heldFull.length).toBe(1);

    const filteredTerminal = terminalIntake(heldFiltered[0]!.body, '筛选终态 393', '筛选终态题目 393');
    heldFiltered[0]!.release(filteredTerminal);
    await expect(page.getByText('筛选终态题目 393', { exact: true })).toBeVisible({ timeout: 10_000 });
    const photoRow = page.locator('section[data-testid^="photo-row-"]');
    await expect(photoRow).toHaveAttribute('data-state', 'done');
    await expect(photoRow).toContainText('筛选终态 393');
    await expect(page.locator('.intake-status')).not.toContainText('正在查找…');
    await expect(page.locator('.intake-status')).toContainText('这一天上传了 1 张');

    await page.clock.resume();
    const staleDelivered = page.waitForResponse(response => response.request().method() === 'GET'
      && new URL(response.url()).pathname === '/s/api/intake'
      && !new URL(response.url()).searchParams.has('date'), { timeout: 1_500 }).catch(() => null);
    heldFull[0]!.release(terminalIntake(heldFull[0]!.body, '旧全量过期状态 393', '旧全量过期题目 393'));
    await staleDelivered;
    await page.waitForTimeout(100);
    await expect(page.getByText('旧全量过期题目 393', { exact: true })).toHaveCount(0);
    await expect(page.locator('.intake-status')).not.toContainText('正在查找…');
    await expect(page.locator('.intake-status')).toContainText('这一天上传了 1 张');
    await expect(photoRow).toContainText('筛选终态 393');
    await expect(page.getByText('筛选终态题目 393', { exact: true })).toBeVisible();
  } finally {
    for (const item of [...heldFull, ...heldFiltered]) if (!item.released) item.release(item.body);
    await gateway.close();
  }
});
