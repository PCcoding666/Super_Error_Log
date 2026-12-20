/**
 * 学生网页版（/s/）：同源挂载学生端单页应用、接口与上传表单。
 * - 鉴权：配对兑换得到的设备令牌放在 httpOnly cookie（Path=/s），每个请求按 /v1 /v2 同一规则鉴权与限流。
 */
import { categoryForItem, chooseStudentStage, editItemCategory, stageChoiceNeeded, STAGE_REQUIRED_MESSAGE } from '../classification/itemCategories.js';
import { SettingsPage, StageChoicePage } from './views/stage.js';
import { requireProfile } from '../services/studentService.js';
import crypto from 'node:crypto';
import express, { Router, type ErrorRequestHandler, type Request, type Response } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sendHtml } from '../views/render.js';
import { getDb } from '../db/connection.js';
import { audit } from '../services/eventLog.js';
import { isHeif } from '../media/images.js';
import { getItemPage, getQuestionCrop } from '../services/evidenceService.js';
import { registerV2Photo } from '../bridge/recognitionToItems.js';
import { MobileRequestError, type MobileRecognitionService } from '../mobile/service.js';
import { PairingError, decodeWebPairingCode, type PairingManager } from '../mobile/pairing.js';
import type { RateLimiter } from '../mobile/rateLimit.js';
import type { AdmissionController } from '../mobile/admission.js';
import { acquireUploadAdmission, releaseUploadAdmission, trackUploadAdmission } from '../mobile/router.js';
import { getTranscriber, type SpeechTranscriber } from '../ai/asr.js';
import type { CorrectionProvider } from '../ai/provider.js';
import { isAccountRole, type AccountRole } from '../studentHost/accountRole.js';
import { installPlatformOf, isInAppBrowserAgent } from './inAppBrowser.js';
import { discardV2Item, getRegisteredPhotos, restoreV2Item } from '../v2/weekService.js';
import { getLearningSource, learningCard, materialStoreForItem } from '../learning/sources.js';
import { runWithRequestRid } from '../observability/aiTrace.js';
import { setQuestionIncluded } from '../materials/learning.js';
import { getLearningWeek } from '../learning/queries.js';
import type { LearningCard as V2WeekItem } from '../learning/contracts.js';
import { getItemFullCrop } from '../v2/fullCrop.js';
import { prioritizeInsight } from '../v2/insightService.js';
import { acceptCorrection, directCorrection, getEvidenceView, proposeCorrection } from '../v2/correctionService.js';
import { TRANSCRIBE_MAX_BYTES, transcribeClip } from '../v2/transcribe.js';
import { registerStaticAssets } from './staticAssets.js';
import { CLIENT_SHELL_ROUTES, sendClientShell, withVoiceContext } from './clientApp.js';
import { createStudentApi } from './api.js';
import { applyImageCache, cropVersion, fragmentCropUrl, imageCacheControl, readCropDisplay } from '../materials/displayDerivatives.js';
import { displayImage, displaySize } from './images.js';
import { COOKIE, clearCookie, markInstallHint, readCookies, readPhotoMarks, setCookie, writePhotoMarks } from './session.js';
import { loadPhotos, type WebContext } from './state.js';
import { routeTemplate, trailRecorder, trailTaps } from './trail.js';
import { errorSummary, logEvent, newRequestId, requestIdOf } from '../observability/log.js';
import { DEFAULT_TIME_ZONE } from './weekPlan.js';
import { BusyPage, ConnectPage, ErrorPage, InstallPage, PairPage, type BusyReason } from './views/today.js';
import { CapturePage, PhotosPage, PickPage } from './views/photos.js';
import { CategoryEditPage, EditPage, FixPage } from './views/items.js';
import { createMaterialsRouter } from './materialsRouter.js';
import { legacyPageRedirect } from './legacyRedirects.js';
import type { WebClientDeps } from '../mobile/router.js';
import type { BarModel } from './views/layout.js';
import { itemNotebookReturn, itemContextUrl, removedNotebookUrl } from './itemLearning.js';

export interface WebClientOptions {
  materials?: WebClientDeps['materials'];
  mobileDataDir: string;
  service: MobileRecognitionService;
  pairing: PairingManager;
  limiter: RateLimiter;
  admission: AdmissionController | null;
  ipOf: (request: Request) => string;
  transcriber?: SpeechTranscriber;
  correctionProvider?: CorrectionProvider;
  /** 学生邀请码网关的 worker 模式：设置页显示「退出登录」（POST /s/logout 由网关处理）。 */
  studentHostWorker?: boolean;
  /** 错题按这个时区的本地日期分组。 */
  timeZone?: string;
  now?: () => Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ITEM_ID = /^itm_[0-9a-f]{16}$/;
const MAX_PHOTO_BYTES = 15 * 1024 * 1024;

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
};

const UPLOAD_ERRORS: Record<string, string> = {
  unreadable: '这张照片读不出来，可能没拍好或者文件坏了。换一张试试。',
  heic: '这张照片是 HEIC 格式，服务器读不了。用 iPhone 自带的 Safari 打开这个网页再选一次（会自动转好），或者先把它存成 JPEG。',
  pixels: '这张照片像素太高，服务器处理不了。用 Safari 打开这个网页重选一次，会自动缩小再传。',
  too_big: '这张照片太大了（超过 15 MB），换一张。',
  submit_failed: '没传上去。过一会儿再试，照片还在这个页面里。',
  busy: '服务器有点忙，过一会儿再试。照片没传上去，再拍一次就好。',
  full: '服务器存不下新照片了，请告诉帮你装错题本的人。',
  paused: '服务器正在恢复，过一会儿再试。',
  empty: '先拍一页或者从相册选一张。',
};

class NotFound extends Error {}

function render(response: Response, node: ReactNode, status = 200): void {
  response.status(status);
  const namespace = response.locals.draftNamespace as string | undefined;
  const context = response.locals.voiceContext;
  if (!namespace && !context) { sendHtml(response, node); return; }
  let html = withVoiceContext(renderToStaticMarkup(node), context);
  if (namespace) {
    html = html.replace(/<body\b/, `<body data-draft-namespace="${namespace}"`).replace(/(<form\b[^>]*>)([\s\S]*?)(<\/form>)/g, (_match, open: string, body: string, close: string) => `${open}${body.includes('name="namespace"') ? '' : `<input type="hidden" name="namespace" value="${namespace}"/>`}${body}${close}`);
  }
  response.type('html').send(`<!doctype html>${html}`);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : Array.isArray(value) && typeof value[0] === 'string' ? value[0] : '';
}

function list(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string');
  return typeof value === 'string' && value !== '' ? [value] : [];
}

function wantsJson(request: Request): boolean {
  return (request.headers.accept ?? '').includes('application/json');
}

/** 跨站提交拦截（cookie 已是 SameSite=Lax；这里再看 Origin / Sec-Fetch-Site）。 */
function crossSite(request: Request): boolean {
  if (request.headers['sec-fetch-site'] === 'cross-site') return true;
  const origin = request.headers.origin;
  if (!origin || origin === 'null') return false;
  try { return new URL(origin).host !== request.headers.host; } catch { return true; }
}

/** 网页的设备说明（管理员 `devices` 列表里看到的）：只写浏览器类型，不写版本号以外的任何东西。 */
function deviceInfo(request: Request): string {
  const ua = request.headers['user-agent'] ?? '';
  const device = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : '其他设备';
  const browser = /MicroMessenger/.test(ua) ? '微信内置浏览器' : /CriOS|Chrome/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : '浏览器';
  return `网页版 · ${device} ${browser}`.slice(0, 200);
}

function inAppBrowser(request: Request): boolean {
  return isInAppBrowserAgent(request.headers['user-agent']);
}

function requireMatch(value: string, pattern: RegExp): string {
  if (!pattern.test(value)) throw new NotFound();
  return value;
}

/**
 * 连接失败时「具体原因」里给学生看的话（设计稿 §6：不说「配对」「配对码」）。服务器的错误码与日志不变。
 */
const PAIRING_REASONS: Record<string, string> = {
  invalid_pairing_payload: '链接不完整，可能复制漏了一段。',
  pairing_used: '这个二维码已经被另一台手机用过了，每个只能用一次。',
  pairing_expired: '这个二维码过期了。',
  pairing_not_found: '这个二维码已经失效了。',
  pairing_unavailable: '服务器暂时连不上，过一会儿再试。',
};

export function createWebClientRouter(options: WebClientOptions): Router {
  // 日历与服务器的领域规则用同一个时区（进程时区）：回传日期校验、ISO 周都按进程本地时间算，
  // 网页按别的时区算「今天」会让他选到被服务器拒收的日期。生产服务器应为 Asia/Shanghai（见 deploy/README.md）。
  const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? DEFAULT_TIME_ZONE;
  new Intl.DateTimeFormat('en-US', { timeZone }); // 时区写错启动即失败
  const ctx: WebContext = { mobileDataDir: options.mobileDataDir, service: options.service, timeZone, now: options.now ?? (() => new Date()) };
  const transcriber = (): SpeechTranscriber => options.transcriber ?? getTranscriber();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PHOTO_BYTES, files: 2, fields: 10, parts: 14 } });
  const form = express.urlencoded({ extended: false, limit: '64kb', parameterLimit: 200 });
  const r = Router();

  r.use((request, response, next) => {
    // 请求 ID：学生空间 worker 用父进程网关交来的（内部头；浏览器带来的同名头在网关已被丢弃），单进程模式自己生成。
    // 回给浏览器（x-sel-request-id），500 时写进日志和页面上的「错误编号」。
    const requestId = (options.studentHostWorker === true ? requestIdOf(request.headers['x-sel-internal-request-id']) : null) ?? newRequestId();
    response.locals.requestId = requestId;
    response.setHeader('x-sel-request-id', requestId);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
    runWithRequestRid(requestId, () => next());
  });
  // 互动记录：每个请求结束时记看页 / 提交 / 跳过 / 出错（只记路由模板、动作标识、设备 ID，见 trail.ts）。
  r.use(trailRecorder());
  /** 给这次请求的互动记录标一个出错原因（固定的短标识，不是给人看的文案）。 */
  const failed = (response: Response, code: string): void => {
    response.locals.trailError = code;
    // 网关的访问日志从这个头读出错原因（它只是固定的短标识，不是给人看的文案）。
    if (!response.headersSent) response.setHeader('x-sel-error-code', code);
  };

  // ---------- 公开资源（无学生数据） ----------
  registerStaticAssets(r);

  r.use((request, response, next) => {
    const internalPage = options.studentHostWorker === true && (request.method === 'GET' || request.method === 'POST')
      && !/^\/voice\/?$/i.test(request.path);
    if (internalPage) {
      const context = request.headers['x-sel-internal-voice-context'];
      // The strict hex value comes only from the parent gateway, never from page input.
      if (typeof context === 'string' && /^[0-9a-f]{64}$/.test(context)) response.locals.voiceContext = context;
      // 账号身份标签：只信父进程网关注入的内部头（网关在白名单重建时已丢弃浏览器同名头），
      // 且必须是四个合法值之一；只是展示用元数据，不参与鉴权。
      const role = request.headers['x-sel-internal-account-role'];
      if (isAccountRole(role)) response.locals.accountRole = role;
      // 邀请码快到期提醒：同样只信网关注入的内部头（ISO 时间或 none），只用于设置页展示。
      const inviteExpires = request.headers['x-sel-internal-invite-expires'];
      if (typeof inviteExpires === 'string' && (inviteExpires === 'none' || /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(inviteExpires))) response.locals.inviteExpires = inviteExpires;
    }
    next();
  });

  /** 连接页上「服务器忙」时这台手机的连接情况：没有 cookie = 还没连上；cookie 有效 = 连着；cookie 失效 = 连接过期（只读，不计入失败次数）。 */
  const connectionOf = async (request: Request): Promise<BusyReason> => {
    const token = readCookies(request)[COOKIE.device];
    if (!token) return 'unpaired';
    try { await options.pairing.authenticate(`Bearer ${token}`); return 'connected'; }
    catch (error) { if (error instanceof PairingError) return 'expired'; throw error; }
  };

  // ---------- 配对：打开链接 → 确认页 → 点一下兑换 → httpOnly cookie ----------
  r.get('/pair', (request, response) => {
    const code = str(request.query.code);
    if (decodeWebPairingCode(code) === null) { render(response, ConnectPage({ reason: 'unpaired', error: PAIRING_REASONS.invalid_pairing_payload }), 400); return; }
    render(response, PairPage({ code, clientId: crypto.randomUUID(), inAppBrowser: inAppBrowser(request) }));
  });

  r.post('/pair', form, async (request, response, next) => {
    try {
      if (crossSite(request)) { response.status(403).send('forbidden'); return; }
      const raw = str(request.body?.code) || str(request.body?.link);
      const payload = decodeWebPairingCode(raw);
      const clientId = UUID.test(str(request.body?.clientId)) ? str(request.body?.clientId) : crypto.randomUUID();
      try {
        if (payload === null) throw new PairingError('invalid_pairing_payload', PAIRING_REASONS.invalid_pairing_payload!);
        const result = await options.pairing.redeem(payload, clientId, deviceInfo(request));
        const seconds = (Date.parse(result.expiresAt) - Date.now()) / 1000;
        setCookie(request, response, COOKIE.device, result.token, seconds);
        audit('web_client_paired', 'device', result.deviceId);
        response.locals.deviceId = result.deviceId;
        response.redirect(303, '/s/?paired=1');
      } catch (error) {
        if (!(error instanceof PairingError)) throw error;
        failed(response, error.code);
        const gate = options.limiter.pairingFailure(options.ipOf(request));
        if (!gate.allowed) {
          failed(response, 'busy');
          response.setHeader('retry-after', String(gate.retryAfterSeconds));
          render(response, BusyPage({ retryAfterSeconds: gate.retryAfterSeconds, reason: await connectionOf(request) }), 429);
          return;
        }
        const status = error.code === 'pairing_expired' ? 410 : error.code === 'pairing_used' ? 409 : error.code === 'pairing_not_found' ? 404 : error.code === 'pairing_unavailable' ? 503 : 400;
        render(response, ConnectPage({ reason: 'unpaired', error: PAIRING_REASONS[error.code] ?? '这个二维码用不了。' }), status);
      }
    } catch (error) { next(error); }
  });

  // ---------- 鉴权：设备令牌 cookie，与 /v1 /v2 同一套鉴权与限流 ----------
  r.use(async (request, response, next) => {
    try {
      const token = readCookies(request)[COOKIE.device];
      const isPage = request.method === 'GET' && !request.path.startsWith('/img/') && !/\/image\/?$/.test(request.path);
      const reject = (reason: 'unpaired' | 'unauthorized'): void => {
        if (reason === 'unauthorized') clearCookie(request, response, COOKIE.device);
        if (request.method !== 'GET') { if (wantsJson(request) || request.path === '/voice') { response.status(401).json({ error: { code: 'unauthorized', message: '需要重新连接。' } }); } else { response.redirect(303, '/s/'); } return; }
        if (!isPage) { response.status(401).type('text/plain').send('unauthorized'); return; }
        if (reason === 'unauthorized') failed(response, 'unauthorized'); else response.locals.trailView = 'connect';
        render(response, ConnectPage({ reason }), reason === 'unauthorized' ? 401 : 200);
      };
      if (!token) { reject('unpaired'); return; }
      let deviceId: string;
      try { deviceId = (await options.pairing.authenticate(`Bearer ${token}`)).deviceId; }
      catch (error) {
        if (!(error instanceof PairingError)) throw error;
        const fail = options.limiter.authFailure(options.ipOf(request));
        // 带着 cookie 却鉴权失败：以前连上过、连接失效了（不是「还没连上」）。
        if (!fail.allowed) { failed(response, 'busy'); response.setHeader('retry-after', String(fail.retryAfterSeconds)); render(response, BusyPage({ retryAfterSeconds: fail.retryAfterSeconds, reason: 'expired' }), 429); return; }
        reject('unauthorized');
        return;
      }
      response.locals.deviceId = deviceId;
      const query = options.limiter.authedQuery(deviceId);
      if (!query.allowed) {
        failed(response, 'busy');
        response.setHeader('retry-after', String(query.retryAfterSeconds));
        if (request.path === '/voice' || wantsJson(request)) { response.status(429).json({ error: { code: 'rate_limited', message: '请求过于频繁，请稍后再试。' } }); return; }
        render(response, BusyPage({ retryAfterSeconds: query.retryAfterSeconds, reason: 'connected' }), 429);
        return;
      }
      if (request.method === 'POST' && crossSite(request)) { failed(response, 'cross_site'); response.status(403).send('forbidden'); return; }
      next();
    } catch (error) { next(error); }
  });
  // 页面脚本记下的点按（cookie sel_tap）在这里收下；不跳页的点按发来的 HEAD 到这里就结束。
  r.use(trailTaps());

  // #217：学生界面已是单页应用（/s/、/s/new、/s/q/:id、/s/me）。旧服务端页面的 GET 一律 303 到对应新屏，
  // 重定向表集中在 legacyRedirects.ts，挂在所有旧页面路由（含材料路由）之前，旧处理器保留但不再可达。
  // 只拦 GET：HEAD /s/settings 仍是页面脚本的连接探测（clientScript.ts，redirect:'error'，要求 r.ok）；
  // POST/PUT/DELETE 表单端点、图片与 JSON 接口不受影响。
  r.use(legacyPageRedirect);

  const page = (handler: (request: Request, response: Response) => Promise<void> | void) =>
    async (request: Request, response: Response, next: express.NextFunction): Promise<void> => {
      try { await handler(request, response); } catch (error) { next(error); }
    };

  // 新注册的账号先选学段（初中/高中）才能用其他页面：直接打开拍照、错题本、材料页或上传都会先被拦下。
  // 已有题目、照片（含旧版照片）或已经选过的账号不会被问。只在邀请码网关里生效；设置页本身也能选学段。
  // 设置页「退出登录」先只读查一次本机草稿属于哪个账号（GET /materials/session），这一步也放行，否则没选学段的新账号退不出去。
  r.post('/stage', form, page((request, response) => {
    if (!chooseStudentStage(getDb(), requireProfile().id, request.body?.grade)) { render(response, StageChoicePage({ error: STAGE_REQUIRED_MESSAGE }), 400); return; }
    clearCookie(request, response, COOKIE.itemsGrade);
    audit('student_grade_updated', 'student', requireProfile().id);
    response.redirect(303, '/s/');
  }));
  r.use((request, response, next) => {
    try {
      if (options.studentHostWorker !== true || request.path === '/settings' || request.path.startsWith('/settings/') || request.path.startsWith('/api/settings') || request.path === '/api/client-log' || request.path === '/install' || request.path === '/install/seen'
        || (request.method === 'GET' && request.path === '/materials/session')) { next(); return; }
      if (!stageChoiceNeeded(getDb(), requireProfile().id)) { next(); return; }
      failed(response, 'stage_required');
      const isPage = (request.method === 'GET' || request.method === 'HEAD') && !wantsJson(request) && !request.path.startsWith('/img/') && !/\/(?:image|crop)\/?$/.test(request.path);
      if (isPage) { render(response, StageChoicePage({})); return; }
      if (request.method === 'POST' && !wantsJson(request) && !request.headers['x-upload-id'] && request.path !== '/voice') { response.redirect(303, '/s/'); return; }
      response.status(409).json({ error: { code: 'stage_required', message: '请先选择初中或高中，再上传或整理。' } });
    } catch (error) { next(error); }
  });

  const useMaterials = options.materials && !(process.env.NODE_ENV === 'test' && process.env.SEL_STUDENT_WORKER_FAKE === '1' && process.env.SEL_E2E_LEGACY_CAPTURE === '1');
  if (useMaterials && options.materials) {
    ctx.materials = options.materials.store;
    const namespace = options.materials.store.getWorkspace().draftNamespace;
    r.use((request, response, next) => request.path.startsWith('/materials/answers/') ? next() : form(request, response, next), (request, response, next) => {
      response.locals.draftNamespace = namespace;
      // Rendered forms carry the draft namespace. Reject a stale page after an account switch.
      // Posts that never included one, such as the settings form, stay bound to the current session.
      if (request.method === 'POST' && request.body?.namespace && request.body.namespace !== namespace) { response.status(409).send('登录的账号已变化，请重新打开页面。'); return; }
      next();
    });
    r.use(createMaterialsRouter({ ...options.materials, draftNamespace: namespace, admission: options.admission }));
  }

  // 根地址和三个子路径下发学生端单页应用（Ionic React，client/）；数据走 /s/api。
  // 旧的服务端页面（/s/items、/s/photos、/s/settings …）自 #217 起 GET 被上面的重定向表拦下，
  // 处理器保留但不再可达；仍由服务端渲染的页面（/s/install、材料题目页等）不在表里。
  // 新账号先在服务端的选学段页选好（关掉脚本也能用）；深链接直接打接口时单页应用自己也会处理 409 stage_required。
  for (const route of CLIENT_SHELL_ROUTES) r.get(route, (_request, response) => sendClientShell(response));
  r.use('/api', createStudentApi(ctx, { studentHostWorker: options.studentHostWorker === true, service: options.service, materialsJobs: options.materials?.jobs, accountRoleOf: response => accountRoleOf(response), inviteExpiresOf: response => inviteExpiresOf(response) }));
  r.post('/install/seen', page((request, response) => { markInstallHint(request, response); response.redirect(303, '/s/'); }));
  r.get('/install', page((request, response) => render(response, InstallPage({ invitation: options.studentHostWorker === true, platform: installPlatformOf(request.headers['user-agent']) }))));

  // ---------- 拍这周的卷子 ----------
  r.get('/capture', page(async (request, response) => {
    const week = getLearningWeek(ctx.mobileDataDir);
    const photos = await loadPhotos(ctx, week, readPhotoMarks(request));
    const next = { title: '查看错题', href: '/s/items' };
    const err = UPLOAD_ERRORS[str(request.query.err)] ?? null;
    render(response, CapturePage({ photos, next, caption: '', flash: { err } }));
  }));

  r.post('/capture', async (request, response, next) => {
    const fail = (code: string, status: number): void => {
      failed(response, code);
      if (wantsJson(request)) { response.status(status).json({ error: { code, message: UPLOAD_ERRORS[code] ?? '没传上去。' } }); return; }
      response.redirect(303, `/s/capture?err=${code}`);
    };
    const admission = options.admission;
    const reserve = admission ? trackUploadAdmission(admission, response) : null;
    try {
      if (admission && reserve) {
        const rejection = await acquireUploadAdmission(admission, reserve);
        if (rejection) { if (rejection.retryAfterSeconds !== undefined) response.setHeader('retry-after', String(rejection.retryAfterSeconds)); fail(rejection.status === 503 ? 'full' : 'busy', rejection.status); return; }
      }
      try {
        await new Promise<void>((resolve, reject) => upload.any()(request, response, error => (error ? reject(error) : resolve())));
      } catch (error) {
        fail(error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE' ? 'too_big' : 'empty', 400);
        return;
      }
      const file = (request.files as Express.Multer.File[] | undefined ?? []).find(entry => entry.size > 0);
      if (!file) { fail('empty', 400); return; }
      // 统一转成 JPEG：按 EXIF 摆正，去掉位置等拍摄信息（sharp 默认不保留元数据）。
      // 失败要分清原因（2026-10-15 线上修复）：HEIC 服务器读不了、像素超限、文件损坏，不能一律说「读不出来」。
      // 脚本端已在浏览器里转过格式与尺寸，走到这里的多是没脚本/旧缓存的原图直传，告诉他换 Safari 或 JPEG。
      let jpeg: Buffer;
      try {
        const normalize = async (): Promise<Buffer> => {
          const high = await sharp(file.buffer, { failOn: 'error', limitInputPixels: 40_000_000 }).rotate().jpeg({ quality: 90 }).toBuffer();
          return high.length <= MAX_PHOTO_BYTES ? high : sharp(file.buffer, { failOn: 'error', limitInputPixels: 40_000_000 }).rotate().jpeg({ quality: 75 }).toBuffer();
        };
        // Release the image slot before submit(), which acquires the same slot itself.
        jpeg = admission ? await admission.withImage(normalize) : await normalize();
      } catch (error) {
        const code = isHeif(file.buffer) ? 'heic'
          : error instanceof Error && /pixel limit/i.test(error.message) ? 'pixels'
          : 'unreadable';
        fail(code, 400);
        return;
      }
      if (jpeg.length > MAX_PHOTO_BYTES) { fail('too_big', 400); return; }
      const key = UUID.test(str(request.body?.key)) ? str(request.body?.key) : crypto.randomUUID();
      let jobId: string;
      try {
        const submitted = await options.service.submit({ idempotencyKey: key, photoName: `${key}.jpg`, sourceBytes: jpeg });
        if (submitted.created && reserve?.capacity) reserve.handoff = true;
        jobId = submitted.job.id;
      } catch (error) {
        if (error instanceof MobileRequestError) {
          if (error.retryAfterSeconds !== undefined && error.retryAfterSeconds > 0 && !response.getHeader('retry-after')) response.setHeader('retry-after', String(error.retryAfterSeconds));
          fail(error.status === 503 ? 'paused' : error.status === 429 ? 'busy' : 'submit_failed', error.status);
          return;
        }
        throw error;
      }
      registerV2Photo(jobId);
      audit('v2_photo_registered', 'v2_photo', jobId);
      if (wantsJson(request)) { response.json({ ok: true, jobId, next: '/s/capture' }); return; }
      response.redirect(303, '/s/capture');
    } catch (error) { next(error); }
    finally { if (admission && reserve) releaseUploadAdmission(admission, reserve); }
  });

  // ---------- 勾出做错的题 ----------
  r.get('/photos', page(async (request, response) => {
    const week = getLearningWeek(ctx.mobileDataDir);
    const history = await loadPhotos(ctx, { ...week, photos: getRegisteredPhotos(ctx.mobileDataDir, true) }, readPhotoMarks(request));
    const refresh = history.some(photo => photo.state === 'finding');
    const err = request.query.err === 'retry' ? '这次没重试成功，过一会儿再试。' : null;
    // 刚从勾选面板加了题回来：说一声加了几道，那一张的那一行浮上来（只是两个小数字，不带任何 ID）。
    const addedPhoto = history.find(photo => photo.number === Number(str(request.query.n)));
    const added = /^[1-9]\d?$/.test(str(request.query.added)) && addedPhoto && addedPhoto.itemCount > 0 ? { count: addedPhoto.itemCount, number: addedPhoto.number } : null;
    const photos = history.filter(photo => !(photo.dismissed && photo.failure));
    const needsPick = photos.find(photo => photo.state === 'needsPick');
    const bar: BarModel = {
      caption: '', primary: needsPick
        ? {title: '勾出错题', key:'openPick', href:`/s/photos/${needsPick.jobId}`}
        : {title:'查看错题', key:'items', href:'/s/items'},
      secondary: [{title:'继续录入',key:'capture',href:'/s/capture'}],
    };
    render(response, PhotosPage({ photos, bar, refresh, itemCount: week.items.length, newSince: null, added, now: ctx.now(), timeZone: ctx.timeZone, flash: { err } }));
  }));

  const weekPhoto = async (request: Request, jobId: string) => {
    const week = { ...getLearningWeek(ctx.mobileDataDir, 'all'), photos: getRegisteredPhotos(ctx.mobileDataDir, true) };
    if (!week.photos.some(photo => photo.jobId === jobId)) throw new NotFound();
    const photos = await loadPhotos(ctx, week, readPhotoMarks(request));
    return { week, photo: photos.find(photo => photo.jobId === jobId)! };
  };

  r.get('/photos/:jobId', page(async (request, response) => {
    const { photo } = await weekPhoto(request, requireMatch(String(request.params.jobId), UUID));
    render(response, PickPage({ photo, timeZone: ctx.timeZone }));
  }));

  r.post('/photos/:jobId/select', form, page(async (request, response) => {
    const jobId = requireMatch(String(request.params.jobId), UUID);
    const { photo } = await weekPhoto(request, jobId);
    const ids = list(request.body?.questionIds).filter(id => UUID.test(id));
    if (ids.length === 0) { failed(response, 'none_picked'); render(response, PickPage({ photo, error: '先勾出做错的题。', timeZone: ctx.timeZone }), 400); return; }
    const chosen = [...new Set(ids)].slice(0, 30);
    try { await options.service.select(jobId, chosen); }
    catch (error) {
      if (error instanceof MobileRequestError) { failed(response, 'select_failed'); render(response, PickPage({ photo, error: error.message, timeZone: ctx.timeZone }), error.status); return; }
      throw error;
    }
    response.redirect(303, `/s/photos?added=${chosen.length}&n=${photo.number}`);
  }));

  const markPhoto = (kind: 'pickDone' | 'dismissed') => page(async (request, response) => {
    const jobId = requireMatch(String(request.params.jobId), UUID);
    const { week } = await weekPhoto(request, jobId);
    const marks = readPhotoMarks(request);
    marks[kind].add(jobId);
    writePhotoMarks(request, response, marks, week.photos.map(photo => photo.jobId), { kind, id: jobId });
    response.redirect(303, '/s/photos');
  });
  r.post('/photos/:jobId/none', markPhoto('pickDone'));
  r.post('/photos/:jobId/dismiss', markPhoto('dismissed'));

  r.post('/photos/:jobId/retry', form, page(async (request, response) => {
    const jobId = requireMatch(String(request.params.jobId), UUID);
    await weekPhoto(request, jobId);
    const ids = list(request.body?.questionIds).filter(id => UUID.test(id));
    try {
      if (ids.length === 0) await options.service.retry(jobId, null);
      else for (const id of ids) await options.service.retry(jobId, id);
    } catch (error) {
      if (error instanceof MobileRequestError) { failed(response, 'retry_failed'); response.redirect(303, '/s/photos?err=retry'); return; }
      throw error;
    }
    response.redirect(303, '/s/photos');
  }));

  // ---------- 这周的错题 / 题目详情 / 改一下 ----------
  const findItem = (itemId: string): V2WeekItem => {
    requireMatch(itemId, ITEM_ID);
    const item = learningCard(itemId);
    if (!item) throw new NotFound();
    return item;
  };

  r.head('/items', (_request, response) => response.sendStatus(200));
  r.head('/items/:id', page((request, response) => {
    findItem(String(request.params.id));
    response.sendStatus(200);
  }));

  r.get('/items/:id/category', page((request, response) => {
    const item = findItem(String(request.params.id));
    render(response, CategoryEditPage({item,returnTo:itemNotebookReturn(request.query.returnTo,item)}));
  }));
  r.post('/items/:id/category', form, page((request, response) => {
    const item = findItem(String(request.params.id));
    const returnTo = itemNotebookReturn(request.body?.returnTo,item);
    const values = {grade:str(request.body?.grade),subject:str(request.body?.subject),chapter:str(request.body?.chapter)};
    const gradeChanged = values.grade !== item.grade;
    const error = editItemCategory(getDb(), requireProfile().id, item.id, values);
    if (error) { render(response, CategoryEditPage({item,values,error,returnTo}), 400); return; }
    if (gradeChanged) {
      clearCookie(request, response, COOKIE.itemsGrade);
      // 与学生 API 相同：成功改学段后按普通语义重新排队，旧题不再依赖回填（#330 审查 r4905716544）。
      prioritizeInsight(item.id);
    }
    audit('item_category_updated', 'item', item.id);
    response.redirect(303, itemContextUrl(item,returnTo));
  }));

  r.post('/items/:id/discard', form, page((request, response) => {
    const itemId = String(request.params.id);
    const item = findItem(itemId);
    const returnTo = itemNotebookReturn(request.body?.returnTo, item);
    const source = getLearningSource(itemId)!;
    if (source.kind === 'material') {
      const store = materialStoreForItem(itemId)!;
      setQuestionIncluded(store, source.questionId, false, store.getQuestion(source.questionId)!.revision);
      response.redirect(303, removedNotebookUrl(returnTo, itemId));
      return;
    }
    const result = discardV2Item(itemId);
    if (!result.ok) { failed(response, 'discard_refused'); render(response, ErrorPage({ title: '题目没有移出错题本', detail: result.message }), result.httpStatus); return; }
    response.redirect(303, removedNotebookUrl(returnTo,itemId));
  }));

  r.post('/items/:id/restore', form, page((request, response) => {
    const itemId = requireMatch(String(request.params.id), ITEM_ID);
    const source = getLearningSource(itemId);
    if (!source) throw new NotFound();
    const returnTo = itemNotebookReturn(request.body?.returnTo, { id: itemId, ...categoryForItem(itemId) });
    if (source.kind === 'material') {
      const store = materialStoreForItem(itemId)!;
      setQuestionIncluded(store, source.questionId, true, store.getQuestion(source.questionId)!.revision);
    } else restoreV2Item(itemId);
    response.redirect(303, returnTo);
  }));

  const fixPage = (itemId: string, extra: { error?: string | null; instruction?: string; proposal?: Parameters<typeof FixPage>[0]['proposal']; returnTo?: string } = {}): ReactNode => {
    const item = findItem(itemId);
    const evidence = getEvidenceView(itemId);
    if (!evidence) throw new NotFound();
    return FixPage({ item, revision: evidence.revision, clientRequestId: crypto.randomUUID(), ...extra });
  };

  r.get('/items/:id/fix', page((request, response) => render(response, fixPage(String(request.params.id),{returnTo:str(request.query.returnTo)}))));

  r.post('/items/:id/fix', form, page(async (request, response) => {
    const itemId = String(request.params.id);
    const item = findItem(itemId);
    const returnTo = itemNotebookReturn(request.body?.returnTo,item);
    const instruction = str(request.body?.instruction);
    const method = str(request.body?.method) === 'voice' ? 'voice' : 'keyboard';
    const result = await proposeCorrection(itemId, {
      instruction, method, revision: Number(str(request.body?.revision)), clientRequestId: str(request.body?.clientRequestId),
    }, options.correctionProvider);
    if (!result.ok) { failed(response, 'fix_failed'); render(response, fixPage(itemId, { error: result.message, instruction, returnTo }), result.httpStatus); return; }
    render(response, fixPage(itemId, { instruction, returnTo, proposal: { proposalId: result.proposalId, revision: result.revision, changes: result.changes, clarify: result.clarify } }));
  }));

  r.post('/items/:id/fix/accept', form, page((request, response) => {
    const itemId = String(request.params.id);
    const item = findItem(itemId);
    const returnTo = itemNotebookReturn(request.body?.returnTo,item);
    const result = acceptCorrection(itemId, { proposalId: str(request.body?.proposalId), revision: Number(str(request.body?.revision)) });
    if (!result.ok) { failed(response, 'fix_accept_failed'); render(response, fixPage(itemId, { error: result.message, returnTo }), result.httpStatus); return; }
    response.redirect(303, itemContextUrl(item,returnTo));
  }));

  r.get('/items/:id/edit', page((request, response) => {
    const itemId = String(request.params.id);
    const item = findItem(itemId);
    const evidence = getEvidenceView(itemId);
    if (!evidence) throw new NotFound();
    render(response, EditPage({ item, evidence, returnTo:itemNotebookReturn(request.query.returnTo,item) }));
  }));

  r.post('/items/:id/edit', form, page((request, response) => {
    const itemId = String(request.params.id);
    const item = findItem(itemId);
    const evidence = getEvidenceView(itemId);
    if (!evidence) throw new NotFound();
    const returnTo = itemNotebookReturn(request.body?.returnTo,item);
    const after = str(request.body?.questionText).replace(/\r\n/g, '\n');
    if (after.trim() === '' || after === evidence.questionText) { response.redirect(303, itemContextUrl(item,returnTo)); return; }
    const result = directCorrection(itemId, { revision: Number(str(request.body?.revision)), changes: [{ field: 'questionText', before: evidence.questionText, after }] });
    if (!result.ok) { failed(response, 'edit_failed'); render(response, EditPage({ item, evidence: getEvidenceView(itemId) ?? evidence, error: result.message, returnTo }), result.httpStatus); return; }
    response.redirect(303, itemContextUrl(item,returnTo));
  }));

  // ---------- 设置 ----------
  /** 设置页的账号身份标签：只有邀请码网关 worker 模式才有（locals 由上面的内部头中间件写入）；旧独立版一律不显示。 */
  const accountRoleOf = (response: Response): AccountRole | null =>
    options.studentHostWorker === true && isAccountRole(response.locals.accountRole) ? response.locals.accountRole : null;
  const inviteExpiresOf = (response: Response): string | null =>
    options.studentHostWorker === true && typeof response.locals.inviteExpires === 'string' ? response.locals.inviteExpires : null;

  r.get('/settings', page((_request, response) => {
    render(response, SettingsPage({ studentHostWorker: options.studentHostWorker === true, accountRole: accountRoleOf(response), grade: requireProfile().grade, inviteExpires: inviteExpiresOf(response) }));
  }));

  r.post('/settings/grade', form, page((request, response) => {
    if (!chooseStudentStage(getDb(), requireProfile().id, request.body?.grade)) {
      render(response, SettingsPage({studentHostWorker:options.studentHostWorker === true,accountRole:accountRoleOf(response),grade:requireProfile().grade,inviteExpires:inviteExpiresOf(response),error:STAGE_REQUIRED_MESSAGE}), 400); return;
    }
    // A notebook filter remembered from the old stage would hide new questions.
    clearCookie(request, response, COOKIE.itemsGrade);
    audit('student_grade_updated', 'student', requireProfile().id);
    response.redirect(303, '/s/settings');
  }));

  // ---------- 语音转写（同源镜像 /v2/reflections/transcribe：同一校验、同一转写器、同一限流档） ----------
  r.post('/voice', express.raw({ type: () => true, limit: TRANSCRIBE_MAX_BYTES }), async (request, response, next) => {
    try {
      const gate = options.limiter.transcribe(String(response.locals.deviceId));
      if (!gate.allowed) {
        failed(response, 'rate_limited');
        response.setHeader('retry-after', String(gate.retryAfterSeconds));
        response.status(429).json({ error: { code: 'rate_limited', message: '说得太频繁了，过一会儿再试，或者直接打字。' } });
        return;
      }
      const outcome = await transcribeClip(transcriber(), request.body, request.headers['content-type']);
      response.status(outcome.status).json(outcome.body);
    } catch (error) { next(error); }
  });

  // ---------- 图片（全部要设备令牌；只给本周 / 本学生的识别任务、v2 题目与练习快照） ----------
  const registered = (jobId: string): boolean => !!getDb().prepare('SELECT 1 FROM v2_photo WHERE job_id = ?').get(jobId);
  r.get('/img/photo/:jobId', page(async (request, response) => {
    const jobId = requireMatch(String(request.params.jobId), UUID);
    if (!registered(jobId)) throw new NotFound();
    const job = await options.service.getJob(jobId);
    const source = await options.service.getMedia(jobId, job.sourceMediaId);
    const full = request.query.full === '1';
    // 网格里的缩略图：一格约 114 CSS px 宽，按 2 倍下发（228 px）；「看原图」1600 px。
    const bytes = await sharp(source, { limitInputPixels: 40_000_000 }).rotate().resize({ width: full ? 1600 : 228, withoutEnlargement: true }).jpeg({ quality: full ? 85 : 70 }).toBuffer();
    response.type('image/jpeg').send(bytes);
  }));
  // 题目裁图：?s=thumb|list|big 按显示尺寸的 2 倍以内缩小后下发（从不放大）；不带 s 的是原图（「看原图」、打印用）。磁盘上的原图不动。
  r.get('/img/cand/:jobId/:questionId', page(async (request, response) => {
    const jobId = requireMatch(String(request.params.jobId), UUID);
    if (!registered(jobId)) throw new NotFound();
    response.type('image/jpeg').send(await displayImage(await options.service.getCandidateCrop(jobId, requireMatch(String(request.params.questionId), UUID)), displaySize(request.query.s)));
  }));
  r.get('/img/item/:id', page(async (request, response) => {
    const itemId = requireMatch(String(request.params.id), ITEM_ID);
    const source = getLearningSource(itemId);
    if (!source) throw new NotFound();
    if (source.kind === 'legacy' && request.query.scope === 'page') {
      // 详情页看的是整张来源页。scope=full 仍是题目框并集，框偏了会切掉题干。
      response.type('image/jpeg').send(await displayImage(await getItemPage(itemId), displaySize(request.query.s)));
      return;
    }
    if (source.kind === 'material') {
      const store = materialStoreForItem(itemId)!;
      const question = store.getQuestion(source.questionId)!;
      const fragment = question.stem.find(entry => entry.role === 'question');
      if (!fragment) throw new NotFound();
      const size = displaySize(request.query.s) ?? 'big';
      if (request.headers['x-sel-native-web'] === '1') {
        const image = await readCropDisplay(store, fragment, size);
        applyImageCache(response, imageCacheControl(request.query.v, cropVersion(fragment), true));
        response.type('image/jpeg').send(image);
        return;
      }
      response.redirect(303, fragmentCropUrl(fragment, size));
      return;
    }
    response.type('image/jpeg').send(await displayImage(request.query.scope === 'full' ? await getItemFullCrop(itemId) : await getQuestionCrop(itemId), displaySize(request.query.s)));
  }));
  r.use((_request, response) => render(response, ErrorPage({ title: '这一页不存在', detail: '可能链接不完整。回到错题本接着做。' }), 404));

  const errors: ErrorRequestHandler = (error, request, response, _next) => {
    const expected = error instanceof NotFound || error instanceof MobileRequestError || (error as { type?: string }).type === 'entity.too.large';
    const requestId = String(response.locals.requestId ?? '-');
    // 未预期的错误先记日志再回应：带请求 ID、方法、路由模板和错误摘要，不带题目、照片或任何请求内容。
    if (!expected) logEvent('sel_request_failed', 'error', { rid: requestId, method: request.method, route: routeTemplate(`/s${request.path}`), status: 500, ...errorSummary(error) });
    if (response.headersSent) return;
    const isImage = request.path.startsWith('/img/');
    if (error instanceof NotFound || (error instanceof MobileRequestError && error.status === 404)) {
      if (isImage) { response.status(404).type('text/plain').send('not found'); return; }
      render(response, ErrorPage({ title: '这一页不存在', detail: '可能链接不完整，或者这道题已经不在了。回到错题本接着做。' }), 404);
      return;
    }
    if ((error as { type?: string }).type === 'entity.too.large') {
      response.status(413).json({ error: { code: 'payload_too_large', message: request.path === '/voice' ? '录音超过 5 MB 限制。' : '内容太大了。' } });
      return;
    }
    response.setHeader('x-sel-error-code', 'internal');
    if (request.path === '/voice' || isImage || wantsJson(request)) { response.status(500).json({ error: { code: 'internal', message: '服务器暂时没处理好，再试一次。', requestId } }); return; }
    render(response, ErrorPage({ title: '服务器暂时没处理好', detail: `再试一次；照片和错题都还在。反馈时报上错误编号 ${requestId}。` }), 500);
  };
  r.use(errors);
  return r;
}
