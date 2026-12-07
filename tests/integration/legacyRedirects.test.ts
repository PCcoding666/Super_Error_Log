/**
 * Issue #217：旧服务端渲染的学生页面不再可达。
 * 真实邀请码网关 + 独立 worker（材料夹具），不绕过鉴权：
 * - 每一个有单页应用替代的旧 GET 页面都 303 到确切的新地址（题目 id 保留，查询串丢弃）；
 * - HEAD /s/settings 仍是页面脚本的连接探测（2xx、无 Location）；
 * - POST 表单端点、图片 / JSON 接口、仍在服务端渲染的页面不受影响；
 * - 仍可达的服务端页面不再有旧底部标签栏 / 旧设置齿轮 / 指向旧页面的链接，返回指向单页应用。
 * 只用合成数据（合成照片、合成邀请码），SEL_AI_MODE=mock。
 */
import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';

const active: MaterialGateway[] = [];
afterEach(async () => { for (const g of active.splice(0)) await g.close(); });

class Browser {
  cookies = new Map<string, string>();
  namespace = '';
  constructor(readonly base: string) {}
  async request(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set('cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    if (init.method === 'POST') {
      if (!headers.has('origin')) headers.set('origin', this.base);
      if (this.namespace && !headers.has('x-draft-namespace')) headers.set('x-draft-namespace', this.namespace);
    }
    const response = await fetch(this.base + url, { ...init, headers, redirect: 'manual' });
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(';')[0]!;
      const i = pair.indexOf('=');
      if (/Max-Age=0/.test(line)) this.cookies.delete(pair.slice(0, i)); else this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return response;
  }
  get(url: string): Promise<Response> { return this.request(url, { headers: { accept: 'text/html' } }); }
  json(url: string, body: unknown): Promise<Response> {
    return this.request(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'x-draft-namespace': this.namespace }, body: JSON.stringify(body) });
  }
  form(url: string, fields: Record<string, string>): Promise<Response> {
    return this.request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
  }
  async login(code: string): Promise<void> {
    expect((await this.form('/s/login', { code })).status).toBe(303);
    await this.form('/s/stage', { grade: '初中' });
    this.namespace = (await (await this.request('/s/materials/session', { headers: { accept: 'application/json' } })).json()).draftNamespace;
  }
}

/** Question 1 carries a teacher cross: since #222 nothing files itself, so the fixture files it with one
 *  explicit pick through the SPA intake API (item_id created). Question 2 is all correct (left unfiled). */
async function setup() {
  const g = await materialGateway({ pages: [{ parts: [
    { role: 'question', number: '1', text: '1. Solve x + 1 = 3' },
    { role: 'student_work', number: '1', text: 'x = 3' },
    { role: 'teacher_mark', number: '1', text: '×' },
    { role: 'question', number: '2', text: '2. Solve y + 2 = 5' },
    { role: 'student_work', number: '2', text: 'y = 3' },
    { role: 'teacher_mark', number: '2', text: '√' },
  ] }] });
  active.push(g);
  const browser = new Browser(g.base);
  await browser.login(g.codes[0]!);
  const photo = await sharp({ create: { width: 80, height: 120, channels: 3, background: '#fff' } }).jpeg().toBuffer();
  const capture = await (await browser.json('/s/materials/captures', { requestId: crypto.randomUUID() })).json();
  const form = new FormData();
  form.append('photo', new Blob([new Uint8Array(photo)]), 'synthetic.jpg');
  form.append('captureId', capture.id);
  form.append('hints', '{}');
  expect((await browser.request('/s/materials/uploads', { method: 'POST', headers: { accept: 'application/json', 'x-upload-id': crypto.randomUUID() }, body: form })).status).toBe(200);
  await expect.poll(async () => (await g.snapshot()).material_job!.every(j => j.state === 'succeeded'), { timeout: 20000 }).toBe(true);
  // Since #222 even the crossed question waits for an explicit pick: file exactly it through the SPA intake API.
  const assetId = (await g.snapshot()).material_asset![0]!.id;
  const intake = await (await browser.request('/s/api/intake', { headers: { accept: 'application/json' } })).json() as { photos: Array<{ id: string; candidates: Array<{ id: string; verdict: string }> }> };
  const wrong = intake.photos.find(photo => photo.id === assetId)?.candidates.find(candidate => candidate.verdict === 'wrong');
  expect(wrong).toBeTruthy();
  const selected = await browser.json(`/s/api/intake/photos/${assetId}/select`, { ids: [wrong!.id] });
  expect(selected.status).toBe(200);
  expect(await selected.json()).toMatchObject({ included: 1 });
  const snapshot = await g.snapshot();
  // 哪道题已收录（建立了错题）走 JSON 接口反查：materialUrl 正是 /s/materials/questions/<questionId>。
  const notebook = await (await browser.request('/s/api/notebook', { headers: { accept: 'application/json' } })).json();
  const items = notebook.groups.flatMap((group: { items: Array<{ id: string }> }) => group.items);
  expect(items).toHaveLength(1);
  const itemId = items[0]!.id;
  const detail = await (await browser.request(`/s/api/items/${itemId}`, { headers: { accept: 'application/json' } })).json();
  const filedId = String(detail.materialUrl).split('/').pop()!;
  const questions = snapshot.material_question!;
  const filed = questions.find(q => q.id === filedId)!;
  const unfiled = questions.find(q => q.id !== filedId)!;
  expect(filed).toBeTruthy();
  expect(unfiled).toBeTruthy();
  return { g, browser, snapshot, itemId, filed, unfiled, asset: snapshot.material_asset![0]!, fragment: snapshot.material_fragment![0]! };
}

/** 旧页面 → 单页应用。每个用例用不同的 id，证明路径里的 id 原样带过去。 */
const REDIRECT_CASES: Array<[string, string]> = [
  ['/s/items', '/s/'],
  ['/s/items/A', '/s/q/A'],
  ['/s/items/B/edit', '/s/q/B'],
  ['/s/items/C/fix', '/s/q/C'],
  ['/s/items/D/category', '/s/q/D'],
  ['/s/settings', '/s/me'],
  ['/s/photos', '/s/new'],
  ['/s/photos/11111111-1111-4111-8111-111111111111', '/s/new'],
  ['/s/capture', '/s/new'],
  ['/s/materials', '/s/new'],
  ['/s/practices', '/s/'],
  ['/s/practice/pkt_0000000000000001', '/s/'],
  ['/s/practice/pkt_0000000000000002/submit', '/s/'],
  ['/s/practice/pkt_0000000000000003/feedback', '/s/'],
  ['/s/choose', '/s/'],
  ['/s/why/pkt_0000000000000004', '/s/'],
  ['/s/why/pkt_0000000000000004/itm_0000000000000005', '/s/'],
  ['/s/why/pkt_0000000000000004/itm_0000000000000005/confirm', '/s/'],
  ['/s/print/pkt_0000000000000006', '/s/'],
  ['/s/print/pkt_0000000000000007/sheet', '/s/'],
  ['/s/record/pkt_0000000000000008', '/s/'],
  ['/s/results/pkt_0000000000000009', '/s/'],
];

describe('legacy GET pages redirect to the SPA (#217)', () => {
  it('every legacy GET page 303s to its exact SPA replacement', async () => {
    const { browser } = await setup();
    for (const [path, location] of REDIRECT_CASES) {
      const response = await browser.get(path);
      expect(response.status, path).toBe(303);
      expect(response.headers.get('location'), path).toBe(location);
    }
  });

  it('drops the query string but keeps the id in the path', async () => {
    const { browser } = await setup();
    const cases: Array<[string, string]> = [
      ['/s/items?subject=%E6%95%B0%E5%AD%A6&status=todo', '/s/'],
      ['/s/items/itm_000000000000000a?returnTo=%2Fs%2Fitems', '/s/q/itm_000000000000000a'],
      ['/s/materials?page=2&included=1', '/s/new'],
      ['/s/capture?legacy=1', '/s/new'],
      ['/s/settings?from=account', '/s/me'],
    ];
    for (const [path, location] of cases) {
      const response = await browser.get(path);
      expect(response.status, path).toBe(303);
      expect(response.headers.get('location'), path).toBe(location);
    }
  });

  it('HEAD /s/settings stays a 2xx connectivity probe without a Location', async () => {
    const { browser } = await setup();
    const head = await browser.request('/s/settings', { method: 'HEAD' });
    expect(head.status).toBeGreaterThanOrEqual(200);
    expect(head.status).toBeLessThan(300);
    expect(head.headers.get('location')).toBeNull();
    // 同一地址的 GET 才重定向。
    const get = await browser.get('/s/settings');
    expect(get.status).toBe(303);
    expect(get.headers.get('location')).toBe('/s/me');
  });

  it('POST form endpoints still reach their handlers (no redirect interception)', async () => {
    const { browser } = await setup();
    // 旧设置表单的处理器自己 303 回 /s/settings（不是重定向表的 /s/me）。
    const grade = await browser.form('/s/settings/grade', { grade: '高中' });
    expect(grade.status).toBe(303);
    expect(grade.headers.get('location')).toBe('/s/settings');
    await browser.form('/s/settings/grade', { grade: '初中' });
    // 旧选题表单：空提交由处理器渲染 400，而不是被重定向。
    const choose = await browser.form('/s/choose', {});
    expect(choose.status).toBe(400);
    expect(await choose.text()).toContain('至少选 1 道');
    const select = await browser.form('/s/items/select', {});
    expect(select.status).toBe(400);
    // 材料路由的 POST /s/capture 拒绝处理器仍在。
    const capture = await browser.json('/s/capture', {});
    expect(capture.status).toBe(400);
    // JSON 上传端点不受影响。
    expect((await browser.json('/s/materials/captures', { requestId: crypto.randomUUID() })).status).toBe(200);
  });

  it('image, JSON, SPA shell and still-rendered routes are not redirected', async () => {
    const { browser, itemId, filed, unfiled, asset, fragment } = await setup();
    const session = await browser.request('/s/materials/session', { headers: { accept: 'application/json' } });
    expect(session.status).toBe(200);
    const notebook = await browser.request('/s/api/notebook', { headers: { accept: 'application/json' } });
    expect(notebook.status).toBe(200);
    const detail = await browser.request(`/s/api/items/${itemId}`, { headers: { accept: 'application/json' } });
    expect(detail.status).toBe(200);
    expect((await detail.json()).materialUrl).toBe(`/s/materials/questions/${filed.id}`);
    // 图片 / 裁图原样下发。
    for (const path of [`/s/materials/assets/${asset.id}/image`, `/s/materials/fragments/${fragment.id}/crop`]) {
      const image = await browser.get(path);
      expect(image.status, path).toBe(200);
      expect(image.headers.get('content-type'), path).toContain('image/');
    }
    // 材料题的整题图沿用原有的 303 → 片段裁图（不是重定向表）。
    const itemImage = await browser.get(`/s/img/item/${itemId}`);
    expect(itemImage.status).toBe(303);
    expect(itemImage.headers.get('location')).toMatch(/^\/s\/materials\/fragments\//);
    // 仍在服务端渲染的页面。
    for (const path of ['/s/account', '/s/install', `/s/materials/questions/${filed.id}`, `/s/materials/questions/${filed.id}/answers`, `/s/materials/questions/${unfiled.id}`, '/s/materials/answers/imports', `/s/materials/assets/${asset.id}/match`]) {
      const page = await browser.get(path);
      expect(page.status, path).toBe(200);
      expect(page.headers.get('location'), path).toBeNull();
    }
    // 单页应用壳。
    for (const path of ['/s/', '/s/new', '/s/me', `/s/q/${itemId}`]) {
      const shell = await browser.get(path);
      expect(shell.status, path).toBe(200);
      expect(await shell.text(), path).toContain('/s/app/assets/');
    }
  });

  it('practice image routes below the redirected pages still work', async () => {
    const { browser, itemId } = await setup();
    const created = await browser.form('/s/choose', { itemIds: itemId });
    expect(created.status).toBe(303);
    const pid = created.headers.get('location')!.split('/').pop()!;
    expect(pid).toMatch(/^pkt_/);
    // 练习页本身已重定向，但它的作答照片 / 提交照片接口不在表里。
    const work = await browser.get(`/s/practice/${pid}/${itemId}/work/${crypto.randomUUID()}/image`);
    expect(work.status).toBe(404);
    expect(work.headers.get('location')).toBeNull();
    const submission = await browser.get(`/s/practice/${pid}/submission/${crypto.randomUUID()}/image`);
    expect(submission.status).toBe(404);
    expect(submission.headers.get('location')).toBeNull();
  });
});

/** 旧外壳的痕迹：底部标签栏、设置齿轮、指向旧页面的链接。 */
function expectNoLegacyChrome(html: string, path: string): void {
  expect(html, path).not.toContain('data-testid="root-tabs"');
  expect(html, path).not.toContain('class="tab-bar"');
  expect(html, path).not.toContain('data-testid="tab-');
  expect(html, path).not.toContain('data-testid="settings-link"');
  for (const prefix of ['href="/s/items', 'href="/s/settings', 'href="/s/photos', 'href="/s/practice']) {
    expect(html, `${path} ${prefix}`).not.toContain(prefix);
  }
}

function backHref(html: string): string | null {
  return /<a[^>]*data-testid="back-link"[^>]*>/.exec(html)?.[0]?.match(/href="([^"]+)"/)?.[1] ?? null;
}

describe('still server-rendered pages lose the old chrome (#217)', () => {
  it('/s/account: back link goes to /s/me, no tab bar or settings gear', async () => {
    const { browser } = await setup();
    const html = await (await browser.get('/s/account')).text();
    expectNoLegacyChrome(html, '/s/account');
    expect(backHref(html)).toBe('/s/me');
  });

  it('/s/install: back link goes to /s/me, no tab bar or settings gear', async () => {
    const { browser } = await setup();
    const html = await (await browser.get('/s/install')).text();
    expectNoLegacyChrome(html, '/s/install');
    expect(backHref(html)).toBe('/s/me');
  });

  it('filed material question: back link returns to the SPA item detail', async () => {
    const { browser, itemId, filed } = await setup();
    const html = await (await browser.get(`/s/materials/questions/${filed.id}`)).text();
    expectNoLegacyChrome(html, 'material question (filed)');
    expect(backHref(html)).toBe(`/s/q/${itemId}`);
    // 「查看错题与修改转写」也指向单页应用详情页。
    expect(html).toContain(`href="/s/q/${itemId}"`);
  });

  it('unfiled material question: back link goes to the SPA intake', async () => {
    const { browser, unfiled } = await setup();
    const html = await (await browser.get(`/s/materials/questions/${unfiled.id}`)).text();
    expectNoLegacyChrome(html, 'material question (unfiled)');
    expect(backHref(html)).toBe('/s/new');
  });

  it('answer history and import history: back links go to the SPA notebook', async () => {
    const { browser, filed } = await setup();
    for (const path of [`/s/materials/questions/${filed.id}/answers`, '/s/materials/answers/imports']) {
      const html = await (await browser.get(path)).text();
      expectNoLegacyChrome(html, path);
      expect(backHref(html), path).toBe('/s/');
    }
  });
});
