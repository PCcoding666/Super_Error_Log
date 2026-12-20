import { resetMaterials } from '../helpers/resetMaterials.js';
/**
 * 学生网页版（/s/）路由集成测试：真实 HTTP（云端装配：设备令牌 + PairingManager），合成识别、mock 语音转写，
 * 不调真实模型、不读 .env 与 data/，所有照片与录音都是合成的。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import sharp from 'sharp';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Evidence } from '../../src/ai/evidence.js';
import { MOCK_TRANSCRIPT, MockTranscriber } from '../../src/ai/asr.js';
import { getDb } from '../../src/db/connection.js';
import { ensureStudentProfile } from '../../src/services/studentService.js';
import { createMobileApp } from '../../src/mobile/router.js';
import { PairingManager, decodeWebPairingCode, webPairingLink } from '../../src/mobile/pairing.js';
import { RateLimiter } from '../../src/mobile/rateLimit.js';
import { AdmissionController } from '../../src/mobile/admission.js';
import { cropPhoto } from '../../src/media/images.js';
import type { MobileRecognitionService } from '../../src/mobile/service.js';
import type { InventoryCandidate, MobileVisionBoundary, VisionInventoryResult, VisionQuestionResult } from '../../src/mobile/vision.js';
import { createV2Router } from '../../src/v2/router.js';
import { CAPTURE_EXAMPLE_PAGE, CAPTURE_EXAMPLE_QUESTION } from '../../src/web/captureExamples.js';
import { createWebClientRouter } from '../../src/web/router.js';
import { MockAiProvider } from '../../src/ai/mockProvider.js';
import { drainInsightQueue, insightState, resetInsightQueueForTest, startInsightQueue } from '../../src/v2/insightService.js';
import { readTrail } from '../../src/web/trail.js';
import { syntheticMp4 } from '../helpers/syntheticAudio.js';

const roots: string[] = [];
const servers: Server[] = [];
const services: MobileRecognitionService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.stop()));
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true }));
});

beforeAll(() => { ensureStudentProfile(); });
beforeEach(() => {
  const db = getDb();
  resetMaterials(db);
  for (const table of ['v2_print_snapshot', 'correction', 'correction_proposal', 'v2_reflection_turn', 'mastery_event', 'review_attempt', 'review_packet_item', 'review_packet', 'mobile_item_link', 'evidence_record', 'error_diagnosis', 'error_item', 'asset_origin', 'source_asset', 'source_batch', 'v2_photo', 'v2_setting']) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  db.prepare("UPDATE student_profile SET grade='初中'").run();
});

/** 合成识别：偏红 = 有批改痕迹（自动精读），偏蓝 = 没批改（等学生勾）。 */
class SyntheticVision implements MobileVisionBoundary {
  readonly configured = true;
  gate: Promise<void> | null = null;
  questionCount = 3;
  async inventory(source: Buffer): Promise<VisionInventoryResult> {
    if (this.gate) await this.gate;
    const stats = await sharp(source).stats();
    const marked = (stats.channels[0]?.mean ?? 0) >= (stats.channels[2]?.mean ?? 0);
    return {
      candidates: Array.from({ length: this.questionCount }, (_, index) => ({
        number: String(index + 1), box: { x: 0.1, y: 0.05 + index * 0.9 / this.questionCount, width: 0.8, height: 0.75 / this.questionCount },
        selectionEvidence: marked ? 'marked_wrong' as const : 'unmarked' as const, partial: false,
      })),
      warnings: [],
    };
  }
  async recognizeQuestion(source: Buffer, candidate: InventoryCandidate): Promise<VisionQuestionResult> {
    const n = Number(candidate.number);
    const evidence: Evidence = {
      version: 1, questionNumber: candidate.number, questionText: `解方程：${n}x + 1 = ${n + 1}，求 x。`, subject: '数学', chapter: '',
      knowledgeTags: [['一元一次方程', '二次函数', '相似三角形'][n - 1] ?? '方程'], questionType: '计算', questionRegion: candidate.box, requiresDiagram: false,
      regions: [{ id: 's1', kind: 'student_work', box: candidate.box, confidence: 0.9, cleanForPrint: false }],
      observations: [{ id: 'o1', kind: 'student_work', text: 'x = 2', regionId: 's1', confidence: 0.9 }], uncertainties: [],
    };
    return { evidence, verification: { textComplete: true, questionCropComplete: true, questionCropPure: true, transcriptionMatches: true, diagramSafe: true, issues: [] }, questionCrop: await cropPhoto(source, candidate.box), diagramCrops: [] };
  }
}

async function photo(color: string, size = 600): Promise<Buffer> {
  return sharp({ create: { width: size, height: Math.round(size * 1.3), channels: 3, background: color } }).jpeg().toBuffer();
}

interface Setup { base: string; manager: PairingManager; dataDir: string; vision: SyntheticVision; service: MobileRecognitionService }

async function setup(options: { limiter?: RateLimiter; admission?: AdmissionController; timeZone?: string; now?: () => Date } = {}): Promise<Setup> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-web-'));
  roots.push(dataDir);
  const manager = await PairingManager.open(dataDir, { pairingUrl: 'https://study.pccoding666.com' });
  const vision = new SyntheticVision();
  const transcriber = new MockTranscriber();
  const app = await createMobileApp({
    dataDir, vision, mode: 'cloud', pairing: manager, cloudProxy: true, rateLimiter: options.limiter, admission: options.admission ?? new AdmissionController({ diskProbe: async () => 100n * 1024n ** 3n, dataUsageProbe: async () => 0n }),
    v2Router: ({ limiter }) => createV2Router({ mobileDataDir: dataDir, transcriber, limiter }),
    webClient: deps => createWebClientRouter({ ...deps, mobileDataDir: dataDir, transcriber, timeZone: options.timeZone, now: options.now }),
  });
  const service = app.locals.mobileRecognitionService as MobileRecognitionService;
  services.push(service);
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, manager, dataDir, vision, service };
}

/** 带 cookie 的浏览器替身：不跟随重定向，自己记 cookie。 */
class Browser {
  cookies = new Map<string, string>();
  lastSetCookie: string[] = [];
  constructor(readonly base: string, readonly userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1') {}
  async request(pathname: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('user-agent', this.userAgent);
    if (this.cookies.size > 0) headers.set('cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    if (init.method === 'POST' && !headers.has('origin')) headers.set('origin', this.base);
    const response = await fetch(`${this.base}${pathname}`, { ...init, headers, redirect: 'manual' });
    this.lastSetCookie = response.headers.getSetCookie();
    for (const line of this.lastSetCookie) {
      const [pair] = line.split(';');
      const index = pair!.indexOf('=');
      const name = pair!.slice(0, index); const value = pair!.slice(index + 1);
      if (/Max-Age=0/.test(line)) this.cookies.delete(name); else this.cookies.set(name, value);
    }
    return response;
  }
  get(pathname: string): Promise<Response> { return this.request(pathname); }
  post(pathname: string, fields: Record<string, string | string[]> = {}, headers: Record<string, string> = {}): Promise<Response> {
    const body = new URLSearchParams();
    for (const [name, value] of Object.entries(fields)) for (const v of Array.isArray(value) ? value : [value]) body.append(name, v);
    return this.request(pathname, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers } });
  }
  async text(pathname: string): Promise<string> { return (await this.get(pathname)).text(); }
  /** 页面上看得见的字（去掉标签）：标题、按钮按词组分成了小段（<span class="ph">），文字断言看这个。 */
  async visibleText(pathname: string): Promise<string> { return (await this.text(pathname)).replace(/<[^>]+>/g, ''); }
  /** The SPA JSON API (/s/api) parses application/json bodies, not form fields. */
  postJson(pathname: string, body: unknown): Promise<Response> {
    return this.request(pathname, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', accept: 'application/json' } });
  }
  async json<T>(pathname: string): Promise<T> {
    const response = await this.get(pathname);
    expect(response.status).toBe(200);
    return await response.json() as T;
  }
}

/** The SPA notebook API shape the Ionic client renders (groups of items plus filter state). */
interface NotebookBody {
  subject: string; subjects: string[]; grade: string; stages: string[];
  groups: Array<{ key: string; title: string; items: Array<{ id: string; thumb: string }> }>;
  total: number; shown: number;
}
const notebookIds = (body: NotebookBody): string[] => body.groups.flatMap(group => group.items.map(item => item.id));

async function pairBrowser(env: Setup): Promise<Browser> {
  const browser = new Browser(env.base);
  const link = webPairingLink(env.manager.createSession().payload, env.base);
  const page = await (await browser.get(link.slice(env.base.length))).text();
  const code = /name="code" value="([^"]+)"/.exec(page)![1]!;
  const clientId = /name="clientId" value="([^"]+)"/.exec(page)![1]!;
  const response = await browser.post('/s/pair', { code, clientId });
  expect(response.status).toBe(303);
  return browser;
}

async function uploadPhoto(browser: Browser, bytes: Buffer, type = 'image/jpeg'): Promise<Response> {
  const form = new FormData();
  form.append('key', crypto.randomUUID());
  form.append('photo', new Blob([new Uint8Array(bytes)], { type }), 'photo.jpg');
  return browser.request('/s/capture', { method: 'POST', body: form, headers: { accept: 'application/json' } });
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error('等待超时');
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full); else out.push(`${path.relative(dir, full)}:${fs.statSync(full).size}`);
    }
  };
  walk(dir);
  return out.sort();
}

describe('PWA 外壳：manifest、图标、Service Worker、离线页（无学生数据）', () => {
  it('manifest 为 standalone、竖屏、start_url 与 scope 都是 /s/；苹果主屏幕图标 180×180', async () => {
    const env = await setup();
    const response = await fetch(`${env.base}/s/manifest.webmanifest`);
    expect(response.headers.get('content-type')).toContain('application/manifest+json');
    const manifest = await response.json() as Record<string, unknown>;
    expect(manifest).toMatchObject({ display: 'standalone', orientation: 'portrait', start_url: '/s/', scope: '/s/', theme_color: '#F2F2F7' });
    expect((manifest.icons as Array<{ sizes: string }>).map(icon => icon.sizes)).toEqual(['192x192', '512x512', '512x512']);
    const icon = Buffer.from(await (await fetch(`${env.base}/s/assets/apple-touch-icon.png`)).arrayBuffer());
    expect(await sharp(icon).metadata()).toMatchObject({ format: 'png', width: 180, height: 180 });
    const sw = await fetch(`${env.base}/s/sw.js`);
    expect(sw.headers.get('content-type')).toContain('javascript');
    const swText = await sw.text();
    expect(swText).toContain("caches.match('/s/offline')");
    expect(swText).not.toMatch(/\/s\/img|\/v2\//);
    const offline = await (await fetch(`${env.base}/s/offline`)).text();
    expect(offline).toContain('连不上服务器');
  });

  it('每页都带主屏幕所需的 head：manifest、apple-touch-icon、apple-mobile-web-app-capable、theme-color；安全响应头', async () => {
    const env = await setup();
    const response = await fetch(`${env.base}/s/`);
    const html = await response.text();
    for (const needle of ['<link rel="manifest" href="/s/manifest.webmanifest"/>', 'rel="apple-touch-icon"', 'name="apple-mobile-web-app-capable" content="yes"', 'name="theme-color"', 'viewport-fit=cover']) {
      expect(html).toContain(needle);
    }
    expect(response.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(html).not.toMatch(/<script>|<script [^>]*>[^<]/);
  });
});

describe('连接：链接配对 → httpOnly cookie；没有 cookie 只看到连接页', () => {
  it('没有 cookie：/s/ 是连接页（找大人要二维码或链接）；POST 被送回 /s/；图片 401', async () => {
    const env = await setup();
    const browser = new Browser(env.base);
    const page = await browser.text('/s/');
    expect(page).toContain('先连上服务器');
    expect(page).toContain('这一步要大人帮一下');
    expect((await browser.post('/s/capture')).headers.get('location')).toBe('/s/');
    expect((await browser.get('/s/img/item/itm_0123456789abcdef')).status).toBe(401);
    expect((await browser.request('/s/voice', { method: 'POST', body: new Uint8Array(syntheticMp4(2)), headers: { 'content-type': 'audio/mp4' } })).status).toBe(401);
  });

  it('打开链接只显示确认页（不兑换、不设 cookie）；点连接才兑换，cookie 是 httpOnly、Path=/s、SameSite=Lax', async () => {
    const env = await setup();
    const browser = new Browser(env.base);
    const link = webPairingLink(env.manager.createSession().payload, env.base);
    const confirm = await browser.get(link.slice(env.base.length));
    expect(confirm.status).toBe(200);
    expect(browser.lastSetCookie).toEqual([]);
    const html = await confirm.text();
    expect(html).toContain('连接这台手机');
    const code = /name="code" value="([^"]+)"/.exec(html)![1]!;
    const clientId = /name="clientId" value="([^"]+)"/.exec(html)![1]!;
    const redeemed = await browser.post('/s/pair', { code, clientId });
    expect(redeemed.status).toBe(303);
    expect(redeemed.headers.get('location')).toBe('/s/?paired=1');
    const cookie = browser.lastSetCookie.find(line => line.startsWith('sel_device='))!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Path=\/s(;|$)/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).not.toMatch(/Secure/);
    const devices = await env.manager.listDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0]!.deviceInfo).toBe('网页版 · iPhone Safari');
    // 同一次点击重放（同一 clientId）幂等；别的浏览器再用同一个码被拒。
    expect((await browser.post('/s/pair', { code, clientId })).status).toBe(303);
    const other = new Browser(env.base);
    const reused = await other.post('/s/pair', { code, clientId: crypto.randomUUID() });
    expect(reused.status).toBe(409);  // pairing_used，与 /v1/pairing/redeem 同一状态码
    expect(await reused.text()).toContain('这个二维码用不了');
    expect(other.cookies.has('sel_device')).toBe(false);
    // 配对后回到根地址：单页应用的壳（「已连接」提示由它自己显示）；SPA 的 JSON 接口同样认这枚 cookie。
    const today = await browser.text('/s/?paired=1');
    expect(today).toContain('<div id="root"></div>');
    const settings = await browser.json<{ grade: string }>('/s/api/settings');
    expect(settings.grade).toBeTruthy();
  });

  it('非本机主机名一律 Secure（生产只走 HTTPS）', async () => {
    const env = await setup();
    const { payload } = env.manager.createSession();
    const code = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const body = new URLSearchParams({ code, clientId: crypto.randomUUID() }).toString();
    const port = new URL(env.base).port;
    const setCookie = await new Promise<string[]>((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port, path: '/s/pair', method: 'POST', headers: { host: 'study.example.test', origin: 'https://study.example.test', 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } }, response => {
        response.resume(); resolve(response.headers['set-cookie'] ?? []);
      });
      request.on('error', reject); request.end(body);
    });
    expect(setCookie.find(line => line.startsWith('sel_device='))).toMatch(/; Secure/);
  });

  it('粘贴整条链接也能连；坏链接与跨站提交被拒', async () => {
    const env = await setup();
    const browser = new Browser(env.base);
    const bad = await browser.post('/s/pair', { link: 'https://study.pccoding666.com/s/pair?code=@@@' });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('这个二维码用不了');
    const forged = await browser.post('/s/pair', { link: webPairingLink(env.manager.createSession().payload) }, { origin: 'https://evil.example' });
    expect(forged.status).toBe(403);
    const pasted = await browser.post('/s/pair', { link: webPairingLink(env.manager.createSession().payload) });
    expect(pasted.status).toBe(303);
    expect(browser.cookies.has('sel_device')).toBe(true);
  });

  it('在微信里打开：提示换到 Safari，主按钮不可点（一次性码不被浪费）', async () => {
    const env = await setup();
    const browser = new Browser(env.base, 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger/8.0.50');
    const html = await browser.text(webPairingLink(env.manager.createSession().payload, env.base).slice(env.base.length));
    expect(html).toContain('在 Safari 中打开');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="next-step-primary"|<button[^>]*data-testid="next-step-primary"[^>]*disabled/);
  });

  it('设备被撤销：显示「需要重新扫码」并清掉 cookie', async () => {
    const env = await setup();
    const browser = await pairBrowser(env);
    const [device] = await env.manager.listDevices();
    await env.manager.revoke(device!.deviceId);
    const response = await browser.get('/s/');
    expect(response.status).toBe(401);
    expect(await response.text()).toContain('需要重新扫码');
    expect(browser.cookies.has('sel_device')).toBe(false);
  });

  it('网页配对链接与解码：载荷原样往返，接受整条链接', () => {
    const payload = { v: 1 as const, serviceId: crypto.randomUUID(), httpsUrl: 'https://8.163.96.197' as const, sessionId: crypto.randomUUID(), secret: crypto.randomBytes(32).toString('base64url') };
    const link = webPairingLink(payload);
    expect(link.startsWith('https://study.pccoding666.com/s/pair?code=')).toBe(true);
    expect(decodeWebPairingCode(link)).toEqual(payload);
    expect(decodeWebPairingCode(link.split('code=')[1]!)).toEqual(payload);
    expect(decodeWebPairingCode('not base64 !')).toBeNull();
  });
});


describe('录入与上传记录分开', () => {
  // legacy page unreachable since #217
  it.skip('已有照片不会挤占录入页，拍照入口和历史入口仍可直接使用', async () => {
    const env = await setup();
    const browser = await pairBrowser(env);
    const { jobId } = await (await uploadPhoto(browser, await photo('#f0d0c8'))).json() as { jobId: string };
    await waitFor(async () => (await env.service.getJob(jobId)).status === 'completed');

    const capture = await browser.text('/s/capture');
    expect(capture).not.toContain('data-photo-grid');
    expect(capture).not.toContain('/s/img/photo/');
    expect(capture).toMatch(/<label[^>]*for="camera-input"[^>]*data-testid="next-step-primary"/);
    expect(capture).toContain('href="/s/photos"');
    expect(capture).toContain('aria-label="已上传记录"');
    expect(capture).toContain('已上传记录');

    const history = await browser.text('/s/photos');
    expect(history).toContain('已上传记录');
    expect(history).toContain(`src="/s/img/photo/${jobId}"`);
    expect(history).toContain(`href="/s/img/photo/${jobId}?full=1"`);
    expect(history.replace(/<[^>]+>/g, '')).not.toMatch(/第\s*1\s*张/);
    expect(history.replace(/<[^>]+>/g, '')).toContain('已新增 3 道错题');
  });

  it('历史照片跨周保留，最新上传排在前面，旧照片仍能打开和补勾', async () => {
    const env = await setup();
    const browser = await pairBrowser(env);
    const { jobId: older } = await (await uploadPhoto(browser, await photo('#b0c0ed'))).json() as { jobId: string };
    await waitFor(async () => (await env.service.getJob(older)).status === 'completed');
    getDb().prepare('UPDATE v2_photo SET registered_at = ? WHERE job_id = ?').run(new Date(Date.now() - 14 * 86400000).toISOString(), older);
    const { jobId: newer } = await (await uploadPhoto(browser, await photo('#edc0b0'))).json() as { jobId: string };
    await waitFor(async () => (await env.service.getJob(newer)).status === 'completed');

    // The SPA intake API keeps cross-week history, newest first, with the same image routes.
    const intake = await browser.json<{ photos: Array<{ id: string; thumb: string; full: string }> }>('/s/api/intake');
    expect(intake.photos.map(photo => photo.id)).toEqual([newer, older]);
    expect(intake.photos[1]!.thumb).toBe(`/s/img/photo/${older}`);
    expect(intake.photos[1]!.full).toBe(`/s/img/photo/${older}?full=1`);
    const oldJob = await env.service.getJob(older);
    const select = await browser.postJson(`/s/api/intake/photos/${older}/select`, { ids: [oldJob.questions[0]!.id] });
    expect(select.status).toBe(200);
    expect(await select.json()).toMatchObject({ ok: true, included: 1 });
    await waitFor(async () => (await env.service.getJob(older)).questions[0]!.status !== 'unselected');
    expect((await browser.get(`/s/img/photo/${older}`)).status).toBe(200);
  });
});

describe('拍照上传：直接上传；去掉拍摄信息；与 /v1 共用准入', () => {
  // legacy page unreachable since #217
  it.skip('今天页等待找题时自动刷新并提供查看进度；完成后停止刷新', async () => {
    const env = await setup();
    const browser = await pairBrowser(env);
    let release!: () => void;
    env.vision.gate = new Promise<void>(resolve => { release = resolve; });
    try {
      const response = await uploadPhoto(browser, await photo('#f0d0c8'));
      const { jobId } = await response.json() as { jobId: string };
      const waiting = await browser.text('/s/capture');
      expect(waiting).toContain('data-poll="4"');
      expect(waiting).toContain('照片已收到，正在找题。');
      expect(waiting).not.toContain('大约 1–2 分钟');
      release();
      await waitFor(async () => (await env.service.getJob(jobId)).status === 'completed');
      const done = await browser.text('/s/capture');
      expect(done).not.toContain('data-poll=');
      expect(done).not.toContain('照片已收到，正在找题。');
      expect(done).toContain('查看错题');
    } finally { release(); }
  });

  it('录入页用示例照片代替拍摄说明，旧同意标记不挡上传，原图去掉 EXIF', async () => {
    const env = await setup();
    const browser = await pairBrowser(env);
    browser.cookies.set('sel_consent', 'v1');
    // The example assets are still public static routes the SPA intake page shows.
    for (const asset of [CAPTURE_EXAMPLE_PAGE, CAPTURE_EXAMPLE_QUESTION]) {
      const image = await browser.get(asset.path);
      expect(image.status).toBe(200);
      expect(image.headers.get('content-type')).toContain('image/jpeg');
      expect(image.headers.get('cache-control')).toContain('immutable');
      expect((await image.arrayBuffer()).byteLength).toBe(asset.bytes.length);
    }
    const tagged = await sharp({ create: { width: 500, height: 650, channels: 3, background: '#f0d0c8' } }).withExif({ IFD0: { Artist: 'SYNTHETIC-EXIF-MARKER' } }).jpeg().toBuffer();
    expect((await sharp(tagged).metadata()).exif).toBeDefined();
    const response = await uploadPhoto(browser, tagged);
    expect(response.status).toBe(200);
    const { jobId } = await response.json() as { jobId: string };
    expect(getDb().prepare('SELECT job_id FROM v2_photo').all()).toEqual([{ job_id: jobId }]);
    const job = await env.service.getJob(jobId);
    const stored = await env.service.getMedia(jobId, job.sourceMediaId);
    expect((await sharp(stored).metadata()).exif).toBeUndefined();
    expect(stored.includes(Buffer.from('SYNTHETIC-EXIF-MARKER'))).toBe(false);
    // The SPA intake API shows the one saved photo with its three auto-included questions.
    await waitFor(async () => (await env.service.getJob(jobId)).status === 'completed');
    const intake = await browser.json<{ photos: Array<{ id: string; state: string; statusText: string }> }>('/s/api/intake');
    expect(intake.photos).toHaveLength(1);
    expect(intake.photos[0]!.id).toBe(jobId);
    expect(intake.photos[0]!.state).toBe('done');
    expect(intake.photos[0]!.statusText).toContain('3 道');
  });

  it('PNG 转成 JPEG；读不出来的文件给出换一张的提示', async () => {
    const env = await setup();
    const browser = await pairBrowser(env);
    const png = await sharp({ create: { width: 400, height: 520, channels: 3, background: '#c8d0f0' } }).png().toBuffer();
    expect((await uploadPhoto(browser, png, 'image/png')).status).toBe(200);
    const broken = await uploadPhoto(browser, Buffer.from('definitely not an image'));
    expect(broken.status).toBe(400);
    expect((await broken.json() as { error: { message: string } }).error.message).toContain('这张照片读不出来');
    const form = await browser.request('/s/capture', { method: 'POST', body: (() => { const f = new FormData(); f.append('photo', new Blob([new Uint8Array(Buffer.from('x'))]), 'a.jpg'); return f; })() });
    expect(form.status).toBe(303);
    expect(form.headers.get('location')).toBe('/s/capture?err=unreadable');
  });

  it('HEIC 说清楚是格式问题（不说 iCloud）；48MP 说清楚是像素太高', async () => {
    // 2026-10-15 线上修复：这两类在服务器读不了时不能一律「读不出来」，要给出能操作的提示
    const env = await setup();
    const browser = await pairBrowser(env);
    // 合成 HEIC：只有 ftyp 盒子（无隐私、无真实照片），sharp 必然解码失败，服务器按格式识别
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(12)]);
    const heicResponse = await uploadPhoto(browser, heic, 'image/heic');
    expect(heicResponse.status).toBe(400);
    const heicError = (await heicResponse.json() as { error: { code: string; message: string } }).error;
    expect(heicError.code).toBe('heic');
    expect(heicError.message).toContain('HEIC');
    expect(heicError.message).toContain('Safari');
    expect(heicError.message).not.toContain('iCloud');
    const heicForm = await browser.request('/s/capture', { method: 'POST', body: (() => { const f = new FormData(); f.append('photo', new Blob([new Uint8Array(heic)], { type: 'image/heic' }), 'a.heic'); return f; })() });
    expect(heicForm.headers.get('location')).toBe('/s/capture?err=heic');

    const big = await sharp({ create: { width: 8064, height: 6048, channels: 3, background: '#f0d0c8' } }).jpeg({ quality: 60 }).toBuffer();
    const bigResponse = await uploadPhoto(browser, big);
    expect(bigResponse.status).toBe(400);
    const bigError = (await bigResponse.json() as { error: { code: string; message: string } }).error;
    expect(bigError.code).toBe('pixels');
    expect(bigError.message).toContain('像素');
    expect(bigError.message).not.toContain('iCloud');
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM v2_photo').get()).toEqual({ n: 0 });
  });

  it('磁盘不足时与 /v1 一样拒收（准入规则只有一份）', async () => {
    const env = await setup({ admission: new AdmissionController({ diskProbe: async () => 1n, dataUsageProbe: async () => 0n }) });
    const browser = await pairBrowser(env);
    const response = await uploadPhoto(browser, await photo('#f0d0c8'));
    expect(response.status).toBe(503);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM v2_photo').get()).toEqual({ n: 0 });
  });
});

describe('勾出做错的题：没批改的页由学生勾，勾了才精读', () => {
  it('没批改痕迹的页：今天说「勾出错题」，勾 2 道后进错题本；「这页没有做错的题」只记在 cookie', async () => {
    const env = await setup();
    const browser = await pairBrowser(env);
    const { jobId } = await (await uploadPhoto(browser, await photo('#c8d0f0'))).json() as { jobId: string };
    await waitFor(async () => (await env.service.getJob(jobId)).status === 'completed');
    // The SPA intake API reports the unmarked page as needsPick with its three candidates.
    const intake = await browser.json<{ photos: Array<{ id: string; state: string; statusText: string; candidates: Array<{ id: string; crop: string }> }> }>('/s/api/intake');
    expect(intake.photos).toHaveLength(1);
    expect(intake.photos[0]!.state).toBe('needsPick');
    expect(intake.photos[0]!.statusText).toContain('勾出做错的题');
    const ids = intake.photos[0]!.candidates.map(candidate => candidate.id);
    expect(ids).toHaveLength(3);
    const candidate = await browser.get(`/s/img/cand/${jobId}/${ids[0]}`);
    expect(candidate.headers.get('content-type')).toBe('image/jpeg');
    expect((await browser.postJson(`/s/api/intake/photos/${jobId}/select`, { ids: [] })).status).toBe(400);
    // Picking two files exactly two; the SPA API answers how many were included.
    const picked = await browser.postJson(`/s/api/intake/photos/${jobId}/select`, { ids: ids.slice(0, 2) });
    expect(picked.status).toBe(200);
    expect(await picked.json()).toMatchObject({ ok: true, included: 2 });
    await waitFor(async () => (await env.service.getJob(jobId)).status === 'completed' && (await env.service.getJob(jobId)).questions.filter(q => q.status === 'ready').length === 2);
    const notebook = await browser.json<NotebookBody>('/s/api/notebook');
    expect(notebookIds(notebook)).toHaveLength(2);
    // The notebook UI and the main error_item table must agree on the active item population.
    const active = getDb().prepare("SELECT COUNT(*) AS n FROM error_item WHERE status != 'archived_not_worth_review'").get() as { n: number };
    expect(active.n).toBe(notebook.total);
    // One candidate is still unpicked: the intake API keeps offering it (the SPA renders candidates regardless of state).
    const remaining = await browser.json<{ photos: Array<{ state: string; candidates: Array<{ id: string }> }> }>('/s/api/intake');
    expect(remaining.photos[0]!.candidates.map(candidate => candidate.id)).toEqual([ids[2]]);
    // 「这页没有做错的题」still only writes the browser cookie mark (POST is not redirected).
    await browser.post(`/s/photos/${jobId}/none`);
    expect(browser.cookies.get('sel_photos')).toContain(`p-${jobId}`);
    const dismissed = await browser.json<{ photos: Array<{ state: string; statusText: string; candidates: unknown[] }> }>('/s/api/intake');
    expect(dismissed.photos[0]!.state).toBe('done');
    expect(dismissed.photos[0]!.candidates).toHaveLength(0);
    expect(dismissed.photos[0]!.statusText).not.toContain('勾出做错的题');
  });
});

describe('错题页学科切换', () => {
  it('筛选当前题目、数量和历史题目，记住选择并保留旧学科与未分类入口', async () => {
    const env = await setup();
    const browser = await pairBrowser(env);
    const upload = await uploadPhoto(browser, await photo('#d34040'));
    expect(upload.status).toBe(200);
    const { jobId } = await upload.json() as { jobId: string };
    await waitFor(async () => (await env.service.getJob(jobId)).status === 'completed');
    await browser.get('/s/api/notebook'); // Bridge synthetic recognition into learning records.
    const db = getDb();
    const ids = (db.prepare('SELECT item_id FROM mobile_item_link ORDER BY item_id').all() as { item_id: string }[]).map(row => row.item_id);
    expect(ids).toHaveLength(3);
    db.prepare('UPDATE error_item SET subject=? WHERE id=?').run('物理', ids[1]!);
    db.prepare('UPDATE error_item SET subject=NULL WHERE id=?').run(ids[2]!);
    db.prepare("UPDATE evidence_record SET confidence_badge='low' WHERE item_id=?").run(ids[0]!);
    const physics = await browser.json<NotebookBody>('/s/api/notebook?subject=' + encodeURIComponent('物理'));
    expect(notebookIds(physics)).toEqual([ids[1]]);
    expect(physics.shown).toBe(1);
    expect(physics.subject).toBe('物理');
    // The choice is remembered in the same business cookie when no subject is given.
    const remembered = await browser.json<NotebookBody>('/s/api/notebook');
    expect(remembered.subject).toBe('物理');
    expect(notebookIds(remembered)).toContain(ids[1]);
    const empty = await browser.json<NotebookBody>('/s/api/notebook?subject=' + encodeURIComponent('化学'));
    expect(notebookIds(empty)).toEqual([]);
    expect(empty.shown).toBe(0);
    const unknown = await browser.json<NotebookBody>('/s/api/notebook?subject=' + encodeURIComponent('未分类'));
    expect(notebookIds(unknown)).toContain(ids[2]);
    expect(notebookIds(unknown)).not.toContain(ids[0]);
    db.prepare('UPDATE error_item SET subject=? WHERE id=?').run('英语', ids[2]!);
    expect(notebookIds(await browser.json<NotebookBody>('/s/api/notebook?subject=' + encodeURIComponent('英语')))).toContain(ids[2]);
    // An unknown subject is kept as an explicit empty filter, not silently replaced.
    const invalid = await browser.json<NotebookBody>('/s/api/notebook?subject=not-a-subject');
    expect(invalid.subject).toBe('not-a-subject');
    expect(invalid.subjects).toContain('not-a-subject');
    expect(notebookIds(invalid)).toEqual([]);
    await browser.get('/s/api/notebook?subject=' + encodeURIComponent('物理'));
    db.prepare('UPDATE v2_photo SET registered_at=?').run('2020-01-01T00:00:00Z');
    // Backlog (cross-week) items stay in the same subject filter.
    const backlog = await browser.json<NotebookBody>('/s/api/notebook');
    expect(backlog.shown).toBe(1);
    expect(notebookIds(backlog)).toEqual([ids[1]]);
  });
});

describe('语音转写：同源 /s/voice 与 /v2/reflections/transcribe，录音不落盘', () => {
  it('/s/voice 返回 mock 转写；只收音频；按设备限流；数据目录里不多任何文件', async () => {
    const env = await setup({ limiter: new RateLimiter({ transcribePerDevice: 2 }) });
    const browser = await pairBrowser(env);
    const before = [...listFiles(env.dataDir), ...listFiles(process.env.SEL_DATA_DIR!)].filter(entry => !entry.startsWith('app.db'));
    const clip = syntheticMp4(5);
    const ok = await browser.request('/s/voice', { method: 'POST', body: new Uint8Array(clip), headers: { 'content-type': 'audio/mp4' } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ text: MOCK_TRANSCRIPT });
    const wrong = await browser.request('/s/voice', { method: 'POST', body: new Uint8Array(Buffer.from('png')), headers: { 'content-type': 'image/png' } });
    expect(wrong.status).toBe(415);
    const limited = await browser.request('/s/voice', { method: 'POST', body: new Uint8Array(clip), headers: { 'content-type': 'audio/webm;codecs=opus' } });
    expect(limited.status).toBe(429);
    const after = [...listFiles(env.dataDir), ...listFiles(process.env.SEL_DATA_DIR!)].filter(entry => !entry.startsWith('app.db'));
    expect(after).toEqual(before);
    const forged = await browser.request('/s/voice', { method: 'POST', body: new Uint8Array(clip), headers: { 'content-type': 'audio/mp4', origin: 'https://evil.example' } });
    expect(forged.status).toBe(403);
  });

  it('/v2/reflections/transcribe：设备令牌鉴权，超过 5 MB 413，超过 60 秒 400', async () => {
    const env = await setup();
    const { token } = await env.manager.redeem(env.manager.createSession().payload, crypto.randomUUID(), 'iPhone');
    const call = (body: Buffer, auth = true) => fetch(`${env.base}/v2/reflections/transcribe`, {
      method: 'POST', body: new Uint8Array(body), headers: { 'content-type': 'audio/mp4', ...(auth ? { authorization: `Bearer ${token}` } : {}) },
    });
    expect((await call(syntheticMp4(3), false)).status).toBe(401);
    const ok = await call(syntheticMp4(3));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ text: MOCK_TRANSCRIPT });
    const big = await call(Buffer.alloc(5 * 1024 * 1024 + 10, 1));
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: { code: 'payload_too_large', message: '录音超过 5 MB 限制。' } });
    expect((await call(syntheticMp4(90))).status).toBe(400);
  });
});

describe('互动记录：每个动作只记时间、路由模板、动作标识、设备 ID（docs/web-interaction-trail.md）', () => {
  it('看页、点按（随请求带来 / 不跳页时的 HEAD）、提交、出错都写进审计日志，不带任何内容', async () => {
    const env = await setup();
    const stranger = new Browser(env.base);
    await stranger.get('/s/');
    const browser = await pairBrowser(env);
    const [device] = await env.manager.listDevices();
    const deviceId = device!.deviceId;
    await browser.get('/s/?paired=1');
    // 页面脚本把点了哪个按钮放进 sel_tap，随下一个请求带来；带来后清掉。同一条点按再来一次不重复记。
    // The SPA shell (/s/new) is the live page the capture tap navigates to.
    browser.cookies.set('sel_tap', encodeURIComponent('a1b2c3.primary.capture@/s/'));
    await browser.get('/s/new');
    expect(browser.cookies.has('sel_tap')).toBe(false);
    browser.cookies.set('sel_tap', encodeURIComponent('a1b2c3.primary.capture@/s/'));
    await browser.get('/s/new');
    // 不跳页的点按（拍照、录音）：脚本立刻发 HEAD 把它带来，服务器记完回 204。
    browser.cookies.set('sel_tap', encodeURIComponent('d4e5f6.primary.capture@/s/capture|e7.error.mic_denied@/s/new'));
    const beacon = await browser.request('/s/capture', { method: 'HEAD' });
    expect(beacon.status).toBe(204);
    expect((await uploadPhoto(browser, Buffer.from('definitely not an image'))).status).toBe(400);
    // The SPA item API 404s through the same trail route template as the old detail page.
    expect((await browser.get('/s/api/items/itm_0123456789abcdef')).status).toBe(404);
    expect((await browser.get('/s/some-page-that-does-not-exist')).status).toBe(404);
    // 脚本的自动刷新（等 AI 的页面）记成 refresh，不和他自己打开的页面混在一起。
    browser.cookies.set('sel_tap', encodeURIComponent('r1.auto.refresh@/s/new'));
    await browser.get('/s/new');

    const rows = readTrail(deviceId);
    const lines = rows.map(row => `${row.kind} ${row.route}#${row.action}`);
    expect(lines).toEqual(expect.arrayContaining([
      'submit /s/pair#submit',
      'view /s/#open',
      'tap /s/#primary.capture',
      'view /s/new#open',
      'tap /s/capture#primary.capture',
      'error /s/new#client:mic_denied',
      'error /s/capture#400:unreadable',
      'error /s/items/:id#404',
      'error /s/*#404',
      'view /s/new#refresh',
    ]));
    expect(lines.filter(line => line === 'tap /s/#primary.capture')).toHaveLength(1);
    expect(readTrail(null).map(row => `${row.kind} ${row.route}#${row.action}`)).toContain('view /s/#connect');
    // 每一行都有时间戳和这台设备的 ID；路由与动作里没有任何 ID、配对码、查询参数或内容。
    for (const row of rows) {
      expect(row.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(row.deviceId).toBe(deviceId);
      expect(`${row.route}#${row.action}`).not.toMatch(/pkt_|itm_[0-9a-f]|[0-9a-f]{8}-[0-9a-f]{4}|code=|\?|not an image|[\u4e00-\u9fff]/);
    }
    expect(new Set(rows.map(row => row.kind))).toEqual(new Set(['view', 'tap', 'submit', 'error']));
  });

});

describe('稀疏的屏用现有数据填满；服务器忙页不替没连上的人说「都在」（quality round 1 iteration 2）', () => {
  it('服务器忙：连着的手机说「照片和错题都在」，还没连上的不说', async () => {
    const env = await setup({ limiter: new RateLimiter({ pairingFailPerIp: 1, authedQueryPerDevice: 4 }) });
    const stranger = new Browser(env.base);
    let unpaired = '';
    for (let attempt = 0; attempt < 4 && !unpaired; attempt += 1) {
      const response = await stranger.post('/s/pair', { link: 'https://example.invalid/s/pair?code=nope' });
      if (response.status === 429) unpaired = await response.text();
    }
    expect(unpaired).toContain('服务器有点忙');
    const unpairedText = unpaired.replace(/<[^>]+>/g, '');
    expect(unpairedText).toContain('还没连上服务器。等一会儿再试；还是不行，请大人给一个新的二维码或链接。');
    // 会走到这一页的，是连接失败太多次：手里的链接多半已经用过或过期，不再叫他「再用同一个」。
    expect(unpairedText).not.toContain('同一个');
    expect(unpaired).not.toContain('照片和错题都在');
    expect(unpaired).not.toContain('data-testid="settings-link"');

    // 连接失效（cookie 无效）的人：以前连上过，不说「还没连上」。
    const expiredBrowser = new Browser(env.base);
    expiredBrowser.cookies.set('sel_device', 'not-a-valid-token');
    let expired = '';
    for (let attempt = 0; attempt < 40 && !expired; attempt += 1) {
      const response = await expiredBrowser.get('/s/');
      if (response.status === 429) expired = await response.text(); else expiredBrowser.cookies.set('sel_device', 'not-a-valid-token');
    }
    const expiredText = expired.replace(/<[^>]+>/g, '');
    expect(expiredText).toContain('服务器有点忙');
    expect(expiredText).toContain('连接过期了，要请大人给一个新的二维码或链接。');
    expect(expiredText).toContain('照片和错题都还在服务器上');
    expect(expiredText).not.toContain('还没连上');

    const browser = await pairBrowser(env);
    let paired = '';
    for (let attempt = 0; attempt < 10 && !paired; attempt += 1) {
      const response = await browser.get('/s/');
      if (response.status === 429) paired = await response.text();
    }
    expect(paired).toContain('已经传上去的照片和错题都在服务器上');
  });

  it('已经连着的手机又点了一个坏链接、连接失败太多次：服务器忙页按「连着」说（照片和错题都在）', async () => {
    const env = await setup({ limiter: new RateLimiter({ pairingFailPerIp: 1 }) });
    const browser = await pairBrowser(env);
    let busy = '';
    for (let attempt = 0; attempt < 4 && !busy; attempt += 1) {
      const response = await browser.post('/s/pair', { link: 'https://example.invalid/s/pair?code=nope' });
      if (response.status === 429) busy = await response.text();
    }
    expect(busy).toContain('已经传上去的照片和错题都在服务器上');
    expect(busy).not.toContain('还没连上');
  });
});

describe('等 AI 的页面：局部轮询代替整页刷新（quality round 2）', () => {
  // legacy page unreachable since #217
  it.skip('找题中：页面带 data-poll 与可换的区域、等了多久；关掉脚本时退回 meta refresh；轮询请求不记「打开了一页」，状态变了只记一次 update', async () => {
    const env = await setup();
    let release!: () => void;
    env.vision.gate = new Promise<void>(resolve => { release = resolve; });
    const browser = await pairBrowser(env);
    const [device] = await env.manager.listDevices();
    const { jobId } = await (await uploadPhoto(browser, await photo('#f0d0c8'))).json() as { jobId: string };

    const waiting = await browser.text('/s/photos');
    expect(waiting).toMatch(/<body[^>]* data-poll="3"/);
    expect(waiting).toContain('<noscript><meta http-equiv="refresh" content="3"/></noscript>');
    for (const region of ['photos', 'more', 'bar']) expect(waiting).toContain(`data-live="${region}"`);
    expect(waiting).toMatch(/data-testid="wait-line"[^>]*><span class="ph" data-elapsed="\d+">已经等了 \d+ 秒<\/span>/);
    expect(waiting.replace(/<[^>]+>/g, '')).toContain('找好了这一页会自己更新，可以先离开');
    expect(waiting).toContain('data-announcer=""');
    const capture = await browser.text('/s/capture');
    expect(capture).toMatch(/<body[^>]* data-poll="4"/);
    expect(capture).toContain('data-live="capture-status"');
    expect(await browser.text('/s/capture')).toMatch(/<body[^>]* data-poll="4"/);

    // 脚本的轮询：同一页带 x-sel-poll: 1，取三次也不记「打开了一页」。
    for (let i = 0; i < 3; i += 1) expect((await browser.request('/s/photos', { headers: { 'x-sel-poll': '1' } })).status).toBe(200);
    // 状态变了：脚本换掉区域后报一次 update（随 HEAD 带来）。
    release();
    await waitFor(async () => (await env.service.getJob(jobId)).status === 'completed');
    const done = await browser.text('/s/photos');
    expect(done).not.toContain('data-poll=');
    expect(done).not.toContain('http-equiv="refresh"');
    expect(done).not.toContain('data-testid="wait-line"');
    browser.cookies.set('sel_tap', encodeURIComponent('u1.auto.update@/s/photos'));
    expect((await browser.request('/s/photos', { method: 'HEAD' })).status).toBe(204);

    const lines = readTrail(device!.deviceId).map(row => `${row.kind} ${row.route}#${row.action}`);
    expect(lines.filter(line => line === 'view /s/photos#open')).toHaveLength(2);
    expect(lines.filter(line => line === 'view /s/photos#update')).toHaveLength(1);
    expect(lines.filter(line => line.includes('#refresh'))).toHaveLength(0);
  });

});

describe('性能卫生（quality round 2，代码这一侧）：带指纹的静态资源长缓存、脚本 defer、裁图按显示尺寸下发', () => {
  it('页面引用带内容指纹的样式与脚本（脚本 defer）；指纹对得上缓存一年，对不上不缓存；Service Worker 的外壳清单用同样的名字', async () => {
    const env = await setup();
    const html = await (await fetch(`${env.base}/s/`)).text();
    const css = /<link rel="stylesheet" href="(\/s\/assets\/app\.([0-9a-f]{10})\.css)"\/>/.exec(html);
    const js = /<script src="(\/s\/assets\/app\.([0-9a-f]{10})\.js)" defer=""><\/script>/.exec(html);
    expect(css).not.toBeNull();
    expect(js).not.toBeNull();
    const cssResponse = await fetch(`${env.base}${css![1]}`);
    expect(cssResponse.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(cssResponse.headers.get('pragma')).toBeNull();
    expect(cssResponse.headers.get('content-type')).toContain('text/css');
    const cssText = await cssResponse.text();
    expect(crypto.createHash('sha256').update(cssText).digest('hex').slice(0, 10)).toBe(css![2]);
    const jsResponse = await fetch(`${env.base}${js![1]}`);
    expect(jsResponse.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const jsText = await jsResponse.text();
    expect(crypto.createHash('sha256').update(jsText).digest('hex').slice(0, 10)).toBe(js![2]);
    // 下发的版本去掉了注释，仍然是能解析的脚本、能用的样式。
    expect(jsText).toContain('正在准备照片');
    expect(() => new Function(jsText)).not.toThrow();
    expect(cssText).toContain('@media (prefers-reduced-motion:reduce){');
    // 旧页面拿着别的指纹：照样给现在的内容，但不缓存；不带指纹的旧地址也一样。
    expect((await fetch(`${env.base}/s/assets/app.0000000000.css`)).headers.get('cache-control')).toBe('no-cache');
    expect((await fetch(`${env.base}/s/assets/app.css`)).headers.get('cache-control')).toBe('no-cache');
    expect((await fetch(`${env.base}/s/sw.js`)).headers.get('cache-control')).toBe('no-cache');
    expect((await fetch(`${env.base}/s/assets/icon-192.png`)).headers.get('cache-control')).toBe('public, max-age=604800');
    const sw = await (await fetch(`${env.base}/s/sw.js`)).text();
    expect(sw).toContain(`'${css![1]}'`);
    expect(sw).toContain(`'${js![1]}'`);
    // 页面本身仍然不缓存（学生数据）。
    expect((await fetch(`${env.base}/s/`)).headers.get('cache-control')).toBe('private, no-store');
  });

  it('题目裁图：thumb / list / big 按显示尺寸的 2 倍以内缩小，从不放大；不带尺寸的是原图；图片仍然不缓存', async () => {
    const env = await setup();
    const browser = await pairBrowser(env);
    const job = await (await uploadPhoto(browser, await photo('#f0d0c8', 2400))).json() as { jobId: string };
    await waitFor(async () => (await env.service.getJob(job.jobId)).status === 'completed');
    // The SPA notebook API hands out the same thumb image route the old list did.
    const notebook = await browser.json<NotebookBody>('/s/api/notebook');
    const itemId = /\/s\/img\/item\/(itm_[0-9a-f]+)\?s=thumb/.exec(notebook.groups[0]!.items[0]!.thumb)![1]!;
    const size = async (path: string): Promise<{ width: number; height: number; bytes: number; cache: string | null }> => {
      const response = await browser.get(path);
      const buffer = Buffer.from(await response.arrayBuffer());
      const meta = await sharp(buffer).metadata();
      return { width: meta.width!, height: meta.height!, bytes: buffer.length, cache: response.headers.get('cache-control') };
    };
    const original = await size(`/s/img/item/${itemId}`);
    const thumb = await size(`/s/img/item/${itemId}?s=thumb`);
    const list = await size(`/s/img/item/${itemId}?s=list`);
    const big = await size(`/s/img/item/${itemId}?s=big`);
    expect(original.width).toBeGreaterThan(1088);
    expect(Math.max(thumb.width, thumb.height)).toBeLessThanOrEqual(168);
    expect(list.height).toBeLessThanOrEqual(192);
    expect(list.width).toBeLessThanOrEqual(1088);
    expect(big.width).toBeLessThanOrEqual(1088);
    expect(thumb.bytes).toBeLessThan(original.bytes);
    expect(big.bytes).toBeLessThan(original.bytes);
    expect(thumb.cache).toBe('private, no-store');
    // 原图再取一次还是原样（磁盘上的原图不动）。
    expect(await size(`/s/img/item/${itemId}`)).toEqual(original);
    // 已经比目标小的图原样返回（不放大）。
    const tiny = await photo('#f0d0c8', 120);
    const { displayImage } = await import('../../src/web/images.js');
    expect(await displayImage(tiny, 'big')).toBe(tiny);
  });
});

describe('年级、学科、章节分类', () => {
  async function categoryFixture(count = 3) {
    const env = await setup();
    env.vision.questionCount = count;
    const browser = await pairBrowser(env);
    expect((await uploadPhoto(browser, await photo('#fa8080'))).status).toBe(200);
    await waitFor(async () => { await browser.get('/s/api/notebook'); return (getDb().prepare('SELECT COUNT(*) AS n FROM error_item').get() as {n:number}).n === count; });
    const rows = getDb().prepare('SELECT id FROM error_item ORDER BY item_index').all() as {id:string}[];
    return { browser, rows };
  }

  it('edits only one item and keeps knowledge points as detail rather than a fourth classification', async () => {
    const { browser, rows } = await categoryFixture();
    const id = rows[0]!.id;
    const before = getDb().prepare('SELECT * FROM error_item WHERE id=?').get(id);
    const response = await browser.post(`/s/items/${id}/category`, { grade: '高中', subject: '物理', chapter: '力与运动' });
    expect(response.status).toBe(303);
    // The SPA detail API shows the new classification; the raw learning row is untouched.
    const detail = await browser.json<{ category: { grade: string; subject: string; chapter: string } }>(`/s/api/items/${id}`);
    expect(detail.category).toMatchObject({ grade: '高中', subject: '物理', chapter: '力与运动' });
    expect(getDb().prepare('SELECT * FROM error_item WHERE id=?').get(id)).toEqual(before);
    const other = await browser.json<{ category: { grade: string; subject: string; chapter: string } }>(`/s/api/items/${rows[1]!.id}`);
    expect(other.category).toMatchObject({ grade: '初中', subject: '数学', chapter: '二次函数' });
    expect((await browser.post(`/s/items/${id}/category`, { grade: '大学', subject: '物理', chapter: '力' })).status).toBe(400);
    expect((await browser.json<{ category: { grade: string; subject: string; chapter: string } }>(`/s/api/items/${id}`)).category)
      .toMatchObject({ grade: '高中', subject: '物理', chapter: '力与运动' });
  });

  it.each(['api', 'form'])('a grade edit via %s requeues a ready old item without a second insight request (#330)', async route => {
    const { browser, rows } = await categoryFixture(1);
    const id = rows[0]!.id, path = `/s/api/items/${id}`;
    getDb().prepare("UPDATE error_item SET created_at='2020-01-01T00:00:00.000Z' WHERE id=?").run(id);
    const { category } = await browser.json<{ category: { subject: string; chapter: string } }>(path);
    const changes = { grade: '高中', subject: category.subject, chapter: category.chapter };
    const provider = new MockAiProvider();
    const explain = vi.spyOn(provider, 'explainItem');
    const poll = () => browser.json<{ state: string }>(`${path}/insight`);
    resetInsightQueueForTest();
    const stop = startInsightQueue({ busy: () => false, intervalMs: 0, backfillDays: 30, provider });
    try {
      // Once the first request finishes, the page only polls. Backfill excludes this old item.
      expect((await browser.postJson(`${path}/insight`, {})).status).toBe(200);
      await drainInsightQueue();
      expect((await poll()).state).toBe('ready');
      expect(explain.mock.calls.map(([request]) => request.stage)).toEqual(['初中']);
      const edited = route === 'api' ? await browser.postJson(`${path}/category`, changes)
        : await browser.post(`/s/items/${id}/category`, changes);
      expect(edited.status).toBe(route === 'api' ? 200 : 303);
      expect((await poll()).state).toBe('queued');
      await drainInsightQueue();
      expect((await poll()).state).toBe('ready');
      await drainInsightQueue();
      expect(explain.mock.calls.map(([request]) => request.stage)).toEqual(['初中', '高中']);
    } finally {
      stop();
      explain.mockRestore();
      resetInsightQueueForTest();
    }
  });

  it('old question category API queues only a real grade change, not rejected or same-stage edits', async () => {
    const { browser, rows } = await categoryFixture(2);
    const target = rows[0]!.id, other = rows[1]!.id;
    getDb().prepare("UPDATE error_item SET created_at='2020-01-01T00:00:00.000Z'").run();
    resetInsightQueueForTest();
    try {
      // A fresh item without a cached answer makes accidental jobs observable.
      const path = `/s/api/items/${target}/category`;
      expect(insightState(target)).toEqual({ state: 'none' });
      const rejected = await browser.postJson(path, { grade: '高中', subject: '物理', chapter: ' ' });
      expect(rejected.status).toBe(400);
      expect(insightState(target)).toEqual({ state: 'none' });

      const same = await browser.postJson(path, { grade: '初中', subject: '物理', chapter: '力' });
      expect(same.status).toBe(200);
      expect(insightState(target)).toEqual({ state: 'none' });

      const changed = await browser.postJson(path, { grade: '高中', subject: '物理', chapter: '力与运动' });
      expect(changed.status).toBe(200);
      expect(insightState(target)).toEqual({ state: 'queued' });
      expect(insightState(other)).toEqual({ state: 'none' });
    } finally {
      resetInsightQueueForTest();
    }
  });

  it('A17: a stage change (settings or one question) forgets the remembered stage filter so new questions stay visible', async () => {
    const { browser, rows } = await categoryFixture();
    await browser.get('/s/api/notebook?grade=' + encodeURIComponent('初中'));
    expect(browser.lastSetCookie.some(line => line.startsWith('sel_items_grade=') && !/Max-Age=0/.test(line))).toBe(true);
    expect((await browser.post('/s/settings/grade', { grade: '高中' })).status).toBe(303);
    expect(browser.lastSetCookie.some(line => line.startsWith('sel_items_grade=') && /Max-Age=0/.test(line))).toBe(true);
    await browser.get('/s/api/notebook?grade=' + encodeURIComponent('初中'));
    // Only the stage changes; the current subject/chapter come from the SPA detail API, not a legacy form.
    const item = rows[0]!.id;
    const current = await browser.json<{ category: { subject: string; chapter: string } }>(`/s/api/items/${item}`);
    expect((await browser.post(`/s/items/${item}/category`, { grade: '高中', subject: current.category.subject, chapter: current.category.chapter })).status).toBe(303);
    expect(browser.lastSetCookie.some(line => line.startsWith('sel_items_grade=') && /Max-Age=0/.test(line))).toBe(true);
    expect(getDb().prepare('SELECT subject,chapter FROM item_category WHERE item_id=?').get(item)).toEqual({ subject: null, chapter: null });
  });

  it('shows full readable questions directly and combines chapter and search across older records', async () => {
    const { browser, rows } = await categoryFixture();
    getDb().prepare("UPDATE v2_photo SET registered_at='2025-01-01T00:00:00Z'").run();
    for (const [i,row] of rows.entries()) {
      await browser.post(`/s/items/${row.id}/category`, {grade:'初中',subject:'数学',chapter:i<2?'方程':'未分类'});
    }
    getDb().prepare("UPDATE error_item SET status='needs_recheck',text_excerpt='寻找完整题干 只匹配本题' WHERE id=?").run(rows[0]!.id);
    // The SPA notebook API lists thumb crops (never full-scope images) and readable excerpts.
    const browse = await browser.json<NotebookBody>('/s/api/notebook?grade=初中&subject=数学');
    const ids = notebookIds(browse);
    expect(ids).toContain(rows[0]!.id);
    expect(browse.groups.flatMap(group => group.items).every(item => item.thumb.includes('s=thumb'))).toBe(true);
    expect(JSON.stringify(browse)).not.toContain('scope=full');
    const filtered = await browser.json<NotebookBody>('/s/api/notebook?grade=初中&subject=数学&chapter=方程&q=完整题干');
    expect(notebookIds(filtered)).toEqual([rows[0]!.id]);
    const unknown = await browser.json<NotebookBody>('/s/api/notebook?grade=初中&subject=数学&chapter=未分类&q=相似三角形');
    expect(notebookIds(unknown)).toContain(rows[2]!.id);
    await browser.get('/s/api/notebook?grade=高中&subject=数学');
    // The remembered stage only applies while the subject still has questions of that stage.
    const remembered = await browser.json<NotebookBody>('/s/api/notebook');
    expect(remembered.grade).toBe('初中');
    expect(remembered.stages).not.toContain('高中');
  });

  // legacy page unreachable since #217
  it.skip('preserves canonical filter and item-anchor context and rejects arbitrary return paths', async () => {
    const { browser, rows } = await categoryFixture();
    const id = rows[0]!.id;
    const returnTo = `/s/items?${new URLSearchParams({grade:'初中',subject:'数学',chapter:'一元一次方程',status:'todo',q:'1x'})}#item-${id}`;
    const html = await browser.text(`/s/items/${id}?${new URLSearchParams({returnTo})}`);
    expect(html).toContain(`href="${returnTo.replaceAll('&','&amp;')}"`);
    for (const bad of ['https://evil.example/s/items','//evil.example/s/items','/s/settings','/s/items/../settings','/s/items?returnTo=https://evil.example']) {
      const detail = await browser.text(`/s/items/${id}?${new URLSearchParams({returnTo:bad})}`);
      expect(detail).not.toContain('href="https://evil');
      expect(detail).not.toContain('href="//evil');
      expect(detail).toContain(`#item-${id}`);
    }
  });

  it('settings saves the student grade for future questions without moving existing classifications', async () => {
    const { browser, rows } = await categoryFixture();
    expect((await browser.post('/s/settings/grade', { grade: '高中' })).status).toBe(303);
    try {
      // The SPA settings API reports the saved stage; existing classifications stay put.
      expect((await browser.json<{ grade: string }>('/s/api/settings')).grade).toBe('高中');
      const detail = await browser.json<{ category: { grade: string; subject: string } }>(`/s/api/items/${rows[0]!.id}`);
      expect(detail.category).toMatchObject({ grade: '初中', subject: '数学' });
      expect((await browser.post('/s/settings/grade', { grade: '初二' })).status).toBe(400);
    } finally { getDb().prepare("UPDATE student_profile SET grade='初中'").run(); }
  });

  it('lists only stages present for the subject and keeps a high-school chapter as written', async () => {
    const { browser, rows } = await categoryFixture();
    try {
      await browser.post(`/s/items/${rows[0]!.id}/category`, { grade: '高中', subject: '物理', chapter: '求导数' });
      await browser.post(`/s/items/${rows[1]!.id}/category`, { grade: '初中', subject: '物理', chapter: '力' });
      // The SPA notebook API offers exactly the stages stored for the subject, plus 全部 when mixed.
      const physics = await browser.json<NotebookBody>(`/s/api/notebook?subject=${encodeURIComponent('物理')}&grade=${encodeURIComponent('全部')}`);
      expect(physics.stages).toEqual(['全部', '初中', '高中']);
      expect(notebookIds(physics)).toEqual(expect.arrayContaining([rows[0]!.id, rows[1]!.id]));
      const senior = await browser.json<NotebookBody>(`/s/api/notebook?subject=${encodeURIComponent('物理')}&grade=${encodeURIComponent('高中')}`);
      expect(notebookIds(senior)).toEqual([rows[0]!.id]);
      const seniorDetail = await browser.json<{ category: { chapter: string } }>(`/s/api/items/${rows[0]!.id}`);
      expect(seniorDetail.category.chapter).toBe('求导数');
      const chemistry = await browser.json<NotebookBody>(`/s/api/notebook?subject=${encodeURIComponent('化学')}`);
      expect(notebookIds(chemistry)).toEqual([]);
      expect(chemistry.grade).toBe('全部');
      expect(chemistry.stages).toEqual(['全部']);
      const math = await browser.json<NotebookBody>(`/s/api/notebook?subject=${encodeURIComponent('数学')}`);
      expect(math.grade).toBe('初中');
      expect(math.stages).toEqual(['初中']);
      expect((await browser.post('/s/settings/grade', { grade: '高中' })).status).toBe(303);
      expect((await uploadPhoto(browser, await photo('#c83030', 640))).status).toBe(200);
      await waitFor(async () => {
        await browser.get('/s/api/notebook');
        return (getDb().prepare('SELECT COUNT(*) AS n FROM error_item').get() as { n: number }).n > rows.length;
      });
      const created = getDb().prepare(`SELECT id FROM error_item WHERE id NOT IN (${rows.map(() => '?').join(',')}) ORDER BY item_index LIMIT 1`).get(...rows.map(row => row.id)) as { id: string };
      // New questions follow the saved profile stage; old classifications are untouched.
      const createdDetail = await browser.json<{ category: { grade: string; subject: string; chapter: string } }>(`/s/api/items/${created.id}`);
      expect(createdDetail.category).toMatchObject({ grade: '高中', subject: '数学', chapter: '未分类' });
      const oldDetail = await browser.json<{ category: { grade: string; subject: string } }>(`/s/api/items/${rows[2]!.id}`);
      expect(oldDetail.category).toMatchObject({ grade: '初中', subject: '数学' });
    } finally { getDb().prepare("UPDATE student_profile SET grade='初中'").run(); }
  });
});

describe('single-question learning detail', () => {
  async function fixture(options: Parameters<typeof setup>[0] = {}) {
    const env = await setup(options);
    const browser = await pairBrowser(env);
    const {jobId} = await (await uploadPhoto(browser, await photo('#f0d0c8'))).json() as {jobId:string};
    await waitFor(async () => (await env.service.getJob(jobId)).status === 'completed');
    await browser.get('/s/api/notebook');
    const {id} = getDb().prepare('SELECT id FROM error_item ORDER BY item_index LIMIT 1').get() as {id:string};
    return {env,browser,id};
  }
  // legacy page unreachable since #217
  it.skip('GET reads reflection without creating a practice or presenting unconfirmed AI suggestions', async () => {
    const {browser,id} = await fixture();
    const {askFollowup,answerFollowup,getV2Reflection,submitV2Reflection} = await import('../../src/v2/reflectionService.js');
    await askFollowup(id);
    expect((await answerFollowup(id,{answer:'我跳过了检查符号这一步'})).ok).toBe(true);
    const suggestion = getV2Reflection(id)?.suggestion?.summary;
    expect(suggestion).toBeTruthy();
    const neutral = await browser.visibleText(`/s/items/${id}`);
    expect(neutral).toContain('还没有已确认的错因记录');
    expect(neutral).not.toContain(suggestion);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM review_packet').get()).toEqual({n:0});
    expect(submitV2Reflection(id,{attemptState:'方法基本正确但步骤出错',cause:'计算',masteryFeeling:2,summary:'移项忘了变号'}).ok).toBe(true);
    expect(await browser.visibleText(`/s/items/${id}`)).toContain('移项忘了变号');
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM review_packet').get()).toEqual({n:0});
  });
  async function managementFixture() {
    const {browser,id}=await fixture();
    const other=(getDb().prepare('SELECT id FROM error_item WHERE id!=? ORDER BY item_index LIMIT 1').get(id) as {id:string}).id;
    await browser.post(`/s/items/${id}/category`,{grade:'初中',subject:'管理原学科',chapter:'管理原章节'});
    const query=new URLSearchParams({grade:'初中',subject:'管理原学科',chapter:'管理原章节',status:'todo',q:'x',mode:'select'});
    for(const itemId of [id,other]) query.append('itemIds',itemId);
    const returnTo=`/s/items?${query}#item-${other}`;
    const detailUrl=`/s/items/${id}?${new URLSearchParams({returnTo})}`;
    const hidden=(html:string,name:string)=>new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1]?.replaceAll('&amp;','&');
    const assertContext=(html:string)=>expect(hidden(html,'returnTo')).toBe(returnTo);
    return {browser,id,other,returnTo,detailUrl,hidden,assertContext};
  }
  // legacy page unreachable since #217
  it.skip('management category preserves context on link, cancel, validation error and successful reclassification',async()=>{
    const {browser,id,returnTo,detailUrl,assertContext}=await managementFixture();
    const detailHtml=await browser.text(detailUrl);
    const category=`/s/items/${id}/category?${new URLSearchParams({returnTo})}`;
    expect(detailHtml).toContain(`href="${category}"`);
    const formHtml=await browser.text(category);assertContext(formHtml);
    expect(formHtml).toContain(`href="${detailUrl}"`);
    const invalid=await browser.post(`/s/items/${id}/category`,{returnTo,grade:'初中',subject:'新学科',chapter:' '});
    expect(invalid.status).toBe(400);assertContext(await invalid.text());
    const saved=await browser.post(`/s/items/${id}/category`,{returnTo,grade:'高中',subject:'新学科',chapter:'新章节'});
    expect(saved.headers.get('location')).toBe(detailUrl);
    expect(await browser.text(detailUrl)).toContain(returnTo.replaceAll('&','&amp;'));
    const library=await browser.text(returnTo);
    expect(library).toContain('管理原学科');
    expect(library).toContain('管理原章节');
    expect(library).toContain('name="subject" value="管理原学科"');
    expect(library).toContain('这个学段还没有管理原学科错题');
    expect(library).toContain('name="grade" value="初中"');
    expect(library).toContain('清除筛选');
    expect(library).toContain('保留的选择');
  });
  // legacy page unreachable since #217
  it.skip('management OCR correction retains context through proposal/error/accept and manual edit cancel/no-op/save/error',async()=>{
    const {browser,id,returnTo,detailUrl,hidden,assertContext}=await managementFixture();
    const fixUrl=`/s/items/${id}/fix?${new URLSearchParams({returnTo})}`;
    const fix=await browser.text(fixUrl);assertContext(fix);
    expect(fix).toContain(`href="${detailUrl}"`);
    const invalid=await browser.post(`/s/items/${id}/fix`,{returnTo,revision:hidden(fix,'revision')!,clientRequestId:hidden(fix,'clientRequestId')!,instruction:' '});
    expect(invalid.status).toBe(400);assertContext(await invalid.text());
    const proposal=await browser.post(`/s/items/${id}/fix`,{returnTo,revision:hidden(fix,'revision')!,clientRequestId:hidden(fix,'clientRequestId')!,instruction:'题干末尾补上记号'});
    expect(proposal.status).toBe(200);const proposed=await proposal.text();assertContext(proposed);
    const proposalId=hidden(proposed,'proposalId')!;
    const badAccept=await browser.post(`/s/items/${id}/fix/accept`,{returnTo,proposalId,revision:'999'});
    expect(badAccept.status).toBe(409);assertContext(await badAccept.text());
    const accepted=await browser.post(`/s/items/${id}/fix/accept`,{returnTo,proposalId,revision:hidden(proposed,'revision')!});
    expect(accepted.headers.get('location')).toBe(detailUrl);
    const editUrl=`/s/items/${id}/edit?${new URLSearchParams({returnTo})}`;
    const edit=await browser.text(editUrl);assertContext(edit);expect(edit).toContain(`href="${detailUrl}"`);
    const {getEvidenceView}=await import('../../src/v2/correctionService.js');
    const evidence=getEvidenceView(id)!;
    for(const questionText of ['',evidence.questionText]) expect((await browser.post(`/s/items/${id}/edit`,{returnTo,revision:String(evidence.revision),questionText})).headers.get('location')).toBe(detailUrl);
    const error=await browser.post(`/s/items/${id}/edit`,{returnTo,revision:'999',questionText:evidence.questionText+'（改）'});
    expect(error.status).toBe(409);assertContext(await error.text());
    const saved=await browser.post(`/s/items/${id}/edit`,{returnTo,revision:String(evidence.revision),questionText:evidence.questionText+'（改）'});
    expect(saved.headers.get('location')).toBe(detailUrl);
  });
  // Covered by passing SPA tests: tests/e2e/app.spec.ts "网格与列表切换、选择移除并撤销、搜索与章节筛选"
  // (remove + undo + filters) and "配对后看到错题本，拍照进入录入态，自动收录的题左滑可删，没批改的页勾选加入" (swipe delete).
  // The legacy returnTo/anchor form-context mechanics no longer exist in the SPA.
  it.skip('management discard and undo preserve exact filters, selection and original anchor with safe fallbacks',async()=>{
    const {browser,id,returnTo,other,assertContext}=await managementFixture();
    const discarded=await browser.post(`/s/items/${id}/discard`,{returnTo});
    expect(discarded.status).toBe(303);
    const target=new URL(discarded.headers.get('location')!,'http://notebook.invalid');
    expect(target.searchParams.get('removed')).toBe(id);
    target.searchParams.delete('removed');target.searchParams.delete('returnItem');
    expect(target.pathname+target.search+target.hash).toBe(returnTo);
    const flash=await browser.text(discarded.headers.get('location')!);assertContext(flash);
    const restored=await browser.post(`/s/items/${id}/restore`,{returnTo});
    expect(restored.headers.get('location')).toBe(returnTo);
    const restoredPage=await browser.text(returnTo);
    expect(restoredPage).toContain(`value="${id}"`);expect(restoredPage).toContain(`value="${other}"`);
    getDb().prepare("UPDATE error_item SET status='scheduled' WHERE id=?").run(id);
    const refused=await browser.post(`/s/items/${id}/discard`,{returnTo});
    expect(refused.status).toBe(409);expect(await refused.text()).toContain(returnTo.replaceAll('&','&amp;'));
    for(const malicious of ['https://evil.example/s/items','/s/settings','/s/items?redirect=https://evil.example']){
      const pageHtml=await browser.text(`/s/items/${id}/category?${new URLSearchParams({returnTo:malicious})}`);
      expect(pageHtml).not.toContain('evil.example');
      const result=await browser.post(`/s/items/${id}/category`,{returnTo:malicious,grade:'初中',subject:'管理原学科',chapter:'管理原章节'});
      const location=result.headers.get('location')!;
      expect(location.startsWith(`/s/items/${id}?returnTo=`)).toBe(true);expect(location).not.toContain('evil.example');
    }
  });
});
