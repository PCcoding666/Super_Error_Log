import { dismissPreviewCandidates, findPreview, progressQuestion, readIntakeProgress, selectPreviewCandidates } from '../materials/intakeProgress.js';
import { candidateDiagram, photoProgress, previewCandidates } from './intakeProgressView.js';
import { applyImageCache, assetImageUrl, cropVersion, fragmentCropUrl, imageCacheControl, readCropDisplay } from '../materials/displayDerivatives.js';
import { displaySize } from './images.js';
/**
 * 学生端单页应用（client/）用的 JSON 接口，挂在 /s/api 下，和服务端页面同一套鉴权、限流与学段门槛。
 * 只做「取数 → 整形 → 返回」，规则都在现有服务里（学习周、证据、分类、材料收录），不在这里另写一份。
 * 出错一律 { error: { code, message } }；写操作要求同源（Origin / Sec-Fetch-Site），和表单页一致。
 */
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import express, { Router, type Request, type Response } from 'express';
import sharp from 'sharp';
import { getDb } from '../db/connection.js';
import { extractSafeInlineSvg } from './safeSvg.js';
import { audit } from '../services/eventLog.js';
import { errorSummary, logEvent, requestIdOf, uaFamily } from '../observability/log.js';
import { latestTraceForEntity, runWithRequestRid } from '../observability/aiTrace.js';
import { isDebugStudent } from '../observability/debugMode.js';
import { routeTemplate, trail } from './trail.js';
import { requireProfile } from '../services/studentService.js';
import { readCatalog } from '../classification/catalog.js';
import { JUNIOR_CATALOG } from '../classification/juniorCatalog.js';
import { ALL_STAGES } from '../classification/stages.js';
import { categoryForItem, chapterOf, chooseStudentStage, editItemCategory, stageChoices, STAGE_REQUIRED_MESSAGE } from '../classification/itemCategories.js';
import { ACCOUNT_ROLE_LABELS, isAccountRole, type AccountRole } from '../studentHost/accountRole.js';
import { getLearningWeek } from '../learning/queries.js';
import type { Figure, PartFigure } from '../ai/evidence.js';
import type { LearningCard } from '../learning/contracts.js';
import { getLearningSource, learningCard, materialStoreForItem } from '../learning/sources.js';
import { intakeDay } from '../learning/redoSchedule.js';
import {
addAnswerPhoto,ANSWER_TEXT_MAX_CHARS,answerPhotoImage,deleteAnswerPhoto,editAnswerPhoto,getItemNoteSearchText,getItemRemarkView,insightState,listAnswerPhotos,NOTE_MAX_CHARS,
prioritizeInsight,requestInsight,retryAnswerPhoto,saveItemNote,type AnswerPhotoRecord,type InsightState,
} from '../v2/insightService.js';
import { directCorrection, getEvidenceView } from '../v2/correctionService.js';
import { explainerAudio, explainerState, requestExplainer } from '../v2/explainerService.js';
import { canDiscardV2Item, discardV2Item, getRegisteredPhotos, restoreV2Item } from '../v2/weekService.js';
import { MobileRequestError, type MobileRecognitionService } from '../mobile/service.js';
import { canRecover } from '../mobile/contracts.js';
import { assembledQuestionTexts, createPairingLookup, preferredQuestionStem } from '../materials/answerSheet.js';
import { intakeVerdict, pendingIntakeQuestionIds, type IntakeEvalContext } from '../materials/grading.js';
import { assembledEffectiveStem, createStemMemo } from '../materials/queries.js';
import { excludeQuestions, includeQuestions, inclusionIntents, markedRight, materialIntakeSummary, notYetIncluded, setQuestionIncluded, sortQuestions, unplacedMaterial } from '../materials/learning.js';
import { ASSET_PAGE_SIZE, createdAtRangeSql, DayFilterError, instantInRange, parseAssetDayFilter, type AssetDayFilter } from '../materials/dayFilter.js';
import { unsupportedSubject, UNSUPPORTED_SUBJECT_MESSAGE } from '../materials/subjects.js';
import type { MaterialJobs } from '../materials/jobs.js';
import type { QuestionBundle } from '../materials/contracts.js';
import { dayOrdinal, localDayText } from '../domain/calendarDay.js';
import { COOKIE, readCookies, readPhotoMarks, setCookie, clearCookie, writePhotoMarks } from './session.js';
import { matchesNotebook, resolveNotebookStage, stagesInScope } from './notebook.js';
import { loadPhotos, type PhotoView, type WebContext } from './state.js';
import { detailDisplay } from './detailDisplay.js';
import { stemFirstSentence } from './views/materials.js';
import { readIntakeCandidateDetail } from './intakeCandidateDetail.js';
import { buildIntakeGroups } from './intakeGroups.js';
import { readIntakePaper } from './intakePaper.js';
import { readIntakeResponses } from './intakeResponses.js';
import { questionSourceKey } from './intakeSourceKey.js';
import { INTAKE_SELECT_LIMIT } from './intakeSelection.js';
import { questionLabel } from './questionLabel.js';
import type {
DebugTraceBadge,DiscardResponse,IntakeCandidate,IntakePhoto,IntakeQuestion,IntakeResponse,ItemAnswerPhoto,ItemDetailResponse,ItemInsight,ItemTrace,
NotebookGroup,NotebookItem,NotebookResponse,SettingsResponse,UploadModeResponse,
} from './apiTypes.js';

function questionOnPhoto(question: QuestionBundle, photoId: string, store?: NonNullable<WebContext['materials']>): boolean {
  const stems = question.stem.filter(fragment => fragment.role === 'question');
  if (stems.length) return stems.some(fragment => fragment.assetId === photoId);
  if (question.stem.some(fragment => fragment.assetId === photoId)
    || question.teacherMarks.some(fragment => fragment.assetId === photoId)
    || question.attempts.some(attempt => attempt.fragments.some(fragment => fragment.assetId === photoId))) return true;
  return !!store && assembledEffectiveStem(store, question).some(fragment => fragment.role === 'question' && fragment.assetId === photoId);
}

const require = createRequire(import.meta.url);
const VERSION: string = (require('../../package.json') as { version: string }).version;
const ITEM_ID = /^itm_[0-9a-f]{16}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * 详情页的识别文字分三处放：你写的（原作，订正和看不出是谁写的另外标出）、批改痕迹、资料上的参考答案。
 * 同一类的几段合在一处，不再一段一行（以前两段原作会出现两行「你写的」）。带着观察 ID，学生可以逐段改。
 */
export function groupTraces(observations: Array<{ id: string; kind: string; text: string }>): { work: ItemTrace[]; marking: ItemTrace[]; sourceAnswers: ItemTrace[] } {
  const work: Array<ItemTrace & { rank: number }> = [], marking: ItemTrace[] = [], sourceAnswers: ItemTrace[] = [];
  for (const { id, kind, text: raw } of observations) {
    const text = raw.trim();
    if (!text) continue;
    if (kind === 'student_work') work.push({ id, label: null, text, rank: 0 });
    else if (kind === 'correction') work.push({ id, label: '订正', text, rank: 1 });
    else if (kind === 'teacher_note') marking.push({ id, label: null, text });
    else if (kind === 'reference_answer') sourceAnswers.push({ id, label: null, text });
    else work.push({ id, label: '看不出是谁写的', text, rank: 2 });
  }
  return { work: work.sort((a, b) => a.rank - b.rank).map(({ id, label, text }) => ({ id, label, text })), marking, sourceAnswers };
}

/** 服务里的解答状态 → 学生看到的文字；low：题目文字可能认错了；figureUrl：按小问和序号生成该图的地址（#331）。 */
export function toItemInsight(state: InsightState, low: boolean, figureUrl: (figure: Figure, index: number) => string = () => '', trace?: DebugTraceBadge | null): ItemInsight {
  const withTrace = trace ? { trace } : {};
  switch (state.state) {
    case 'unavailable': return { state: 'unavailable', message: '题目文字还没识别完整，AI 暂时解不了这道题，先对照照片核对。', ...withTrace };
    case 'failed': return state.rateLimited
      ? { state: 'failed', message: '这道题这一小时试得太多了，过一会儿再点重试。', retryable: false, ...withTrace }
      : { state: 'failed', message: 'AI 没解出来这道题。', retryable: true, ...withTrace };
    case 'ready': {
      const { insight } = state;
      const warnings = [
        ...(low ? ['识别出的题目文字可能有错，解答以照片为准。'] : []),
        ...(state.requiresDiagram && state.images === 0 ? ['这题有图，但 AI 没看到照片，只看了文字。'] : []),
        ...(insight.uncertain ? [insight.uncertain] : []),
      ];
      // 按小问下发（#331）：kind none 的小问 url 为 null、caption 给理由；caption 一律保留，solid 的外层重复由客户端按 kind 抑制；figureUrl 兼容小程序，取第一张可渲染的图。
      const figures = insight.figures.map((figure, index) => ({
        part: figure.part,
        kind: figure.kind,
        caption: figure.caption ?? null,
        url: figure.kind === 'none' ? null : figureUrl(figure, index),
      }));
      const renderable = firstRenderableFigure(insight.figures);
      return { state: 'ready', answer: insight.answer, solution: insight.solution, warnings, figures, figureUrl: renderable ? figureUrl(renderable, insight.figures.indexOf(renderable)) : null,
        ...(insight.nextSteps?.length && { nextSteps: insight.nextSteps.map(({ part, start, question, why }) => ({ part, start, question, why })) }), ...withTrace };
    }
    default: return { ...state, ...withTrace };
  }
}

/**
 * 交互图单独一页，在 iframe（sandbox="allow-scripts"）里显示。这一页有自己的 CSP：只许内联脚本和样式，不许任何网络请求、表单和外部资源，
 * 并用 CSP sandbox 强制成不透明来源（直接打开也读不到 cookie、存储）；只许本站嵌入。高度用 postMessage 告诉父页面。
 */
export const FIGURE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts";
/** 立体图：我们自己的脚本（不是模型写的）把坐标画成能拖动旋转的 3D 线框图；点名、说明都用 textContent 放进去。 */
const SOLID_SCRIPT = `(function(){var D=JSON.parse(document.getElementById('d').textContent);var svg=document.getElementById('s'),NS='http://www.w3.org/2000/svg',W=320,H=280;
var names=Object.keys(D.points),c=[0,0,0];names.forEach(function(n){for(var i=0;i<3;i++)c[i]+=D.points[n][i]/names.length});
var r=0;names.forEach(function(n){var p=D.points[n];r=Math.max(r,Math.hypot(p[0]-c[0],p[1]-c[1],p[2]-c[2]))});r=r||1;
var yaw0=-0.55,pitch0=0.38,yaw=yaw0,pitch=pitch0,COLORS=['#d32f2f','#1565c0','#2e7d32','#ef6c00','#6a1b9a','#00838f','#c2185b','#5d4037'];
function proj(n){var p=D.points[n],x=(p[0]-c[0])/r,y=(p[1]-c[1])/r,z=(p[2]-c[2])/r,cy=Math.cos(yaw),sy=Math.sin(yaw),x1=x*cy-y*sy,y1=x*sy+y*cy,cp=Math.cos(pitch),sp=Math.sin(pitch);return[W/2+x1*105,H/2-(y1*sp+z*cp)*105,y1*cp-z*sp]}
function el(t,a){var e=document.createElementNS(NS,t);for(var k in a)e.setAttribute(k,a[k]);svg.appendChild(e);return e}
function draw(){while(svg.firstChild)svg.removeChild(svg.firstChild);var P={};names.forEach(function(n){P[n]=proj(n)});
D.faces.forEach(function(f,i){el('polygon',{points:f.map(function(n){return P[n][0]+','+P[n][1]}).join(' '),fill:COLORS[(i+2)%COLORS.length],'fill-opacity':0.12,stroke:'none'})});
D.edges.forEach(function(e){var a=P[e[0]],b=P[e[1]],far=(a[2]+b[2])/2>0.15;el('line',{x1:a[0],y1:a[1],x2:b[0],y2:b[1],stroke:far?'#9e9e9e':'#37474f','stroke-width':far?1.2:1.8,'stroke-dasharray':far?'5 4':''})});
D.highlights.forEach(function(h,i){var a=P[h.from],b=P[h.to];el('line',{x1:a[0],y1:a[1],x2:b[0],y2:b[1],stroke:COLORS[i%COLORS.length],'stroke-width':3,'stroke-linecap':'round'});if(h.label){var t=el('text',{x:(a[0]+b[0])/2+6,y:(a[1]+b[1])/2-6,fill:COLORS[i%COLORS.length],'font-size':13});t.textContent=h.label}});
names.forEach(function(n){var p=P[n];el('circle',{cx:p[0],cy:p[1],r:2.6,fill:'#263238'});var t=el('text',{x:p[0]+(p[0]>=W/2?6:-6),y:p[1]-6,'text-anchor':p[0]>=W/2?'start':'end','font-size':14,fill:'#263238'});t.textContent=n.replace(/([A-Za-z])(\\d+)$/,function(m,a,d){return a+d.split('').map(function(x){return '₀₁₂₃₄₅₆₇₈₉'[+x]}).join('')})})}
var drag=null;svg.addEventListener('pointerdown',function(e){drag=[e.clientX,e.clientY];svg.setPointerCapture(e.pointerId)});
svg.addEventListener('pointermove',function(e){if(!drag)return;yaw+=(e.clientX-drag[0])*0.012;pitch=Math.max(-1.45,Math.min(1.45,pitch+(e.clientY-drag[1])*0.012));drag=[e.clientX,e.clientY];draw()});
['pointerup','pointercancel'].forEach(function(t){svg.addEventListener(t,function(){drag=null})});
document.getElementById('reset').addEventListener('click',function(){yaw=yaw0;pitch=pitch0;draw()});
if(D.caption)document.getElementById('cap').textContent=D.caption;draw()})();`;

/** 交互图页面：立体图用我们自己的渲染脚本，其他用模型写的 HTML。高度用 postMessage 告诉父页面。 */
export function figureDocument(figure: Figure): string {
  const body = figure.kind === 'html' ? figure.html
    : '<svg id="s" viewBox="0 0 320 280" width="100%" style="max-height:360px;touch-action:none;cursor:grab;display:block;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none" role="img" aria-label="可以拖动旋转的立体图"></svg>'
      + '<p class="hint">用手指拖动可以旋转 · <button type="button" id="reset">回到原来的角度</button></p><p id="cap" class="hint"></p>'
      + `<script type="application/json" id="d">${JSON.stringify(figure).replace(/</g, '\\u003c')}</script><script>${SOLID_SCRIPT}</script>`;
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>交互图</title>'
    + '<style>html,body{margin:0;background:#fff}body{padding:6px;color:#1c1c1e;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;overflow-x:hidden}svg,canvas,img{max-width:100%}.hint{margin:6px 4px 0;font-size:13px;color:#555}.hint button{font:inherit;color:#0066d6;background:none;border:0;padding:0}</style></head><body>'
    + body
    + '<script>(function(){function post(){parent.postMessage({selFigureHeight:Math.ceil(document.body.getBoundingClientRect().height)},"*")}addEventListener("load",post);if(window.ResizeObserver)new ResizeObserver(post).observe(document.body);setTimeout(post,300)})();</script></body></html>';
}

const toAnswerPhoto = (itemId: string, photo: AnswerPhotoRecord): ItemAnswerPhoto => ({
  id: photo.id, status: photo.status, text: photo.text, imageUrl: `/s/api/items/${itemId}/answer-photos/${photo.id}/image`,
});
/** 图的地址带小问序号和内容哈希（#331）：序号定位第几张，哈希用于缓存失效。 */
export const figureUrlFor = (itemId: string) => (figure: Figure, index: number): string => `/s/api/items/${itemId}/figure/${index}?v=${crypto.createHash('sha256').update(JSON.stringify(figure)).digest('hex').slice(0, 12)}`;

/** 第一张可渲染的图（solid/html）：figure-data / figure-svg.png 给小程序用，保持旧单图行为。 */
function firstRenderableFigure(figures: PartFigure[]): Extract<PartFigure, { kind: 'solid' }> | Extract<PartFigure, { kind: 'html' }> | null {
  return figures.find((figure): figure is Extract<PartFigure, { kind: 'solid' }> | Extract<PartFigure, { kind: 'html' }> => figure.kind !== 'none') ?? null;
}

class ApiFailure extends Error { constructor(public status: number, public code: string, message: string) { super(message); } }
const fail = (status: number, code: string, message: string): never => { throw new ApiFailure(status, code, message); };
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
function pageIndex(value: unknown): number { const n = Number(value ?? 0); return Number.isSafeInteger(n) && n >= 0 ? Math.min(n, 100000) : 0; }
function readDayFilter(query: { date?: unknown; from?: unknown; to?: unknown }): AssetDayFilter | null {
  try { return parseAssetDayFilter(query); }
  catch (error) { if (error instanceof DayFilterError) fail(400, 'invalid_request', error.message); throw error; }
}
function dayFilterBody(filter: AssetDayFilter, page: number, total: number): Pick<IntakeResponse, 'filter' | 'page' | 'pageSize' | 'total' | 'hasMore'> {
  return {
    filter: { date: filter.date, from: filter.from, to: filter.to },
    page, pageSize: ASSET_PAGE_SIZE, total, hasMore: (page + 1) * ASSET_PAGE_SIZE < total,
  };
}
const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []);

function crossSite(request: Request): boolean {
  if (request.headers['sec-fetch-site'] === 'cross-site') return true;
  const origin = request.headers.origin;
  if (!origin || origin === 'null') return false;
  try { return new URL(origin).host !== request.headers.host; } catch { return true; }
}

export interface StudentApiOptions {
  studentHostWorker: boolean;
  service: MobileRecognitionService;
  materialsJobs?: MaterialJobs;
  accountRoleOf: (response: Response) => AccountRole | null;
  inviteExpiresOf: (response: Response) => string | null;
}

export function createStudentApi(ctx: WebContext, options: StudentApiOptions): Router {
  const r = Router();
  r.use(express.json({ limit: '64kb' }));
  r.use((request, response, next) => {
    response.setHeader('cache-control', 'private, no-store');
    if (request.method !== 'GET' && request.method !== 'HEAD' && crossSite(request)) { response.status(403).json({ error: { code: 'forbidden', message: '请从自己的页面提交。' } }); return; }
    next();
  });
  const traceDir = (): string => process.env.SEL_STUDENT_DATA_DIR || ctx.mobileDataDir;
  const handler = (fn: (request: Request, response: Response) => Promise<unknown> | unknown) =>
    async (request: Request, response: Response, next: express.NextFunction): Promise<void> => {
      try {
        const rid = requestIdOf(response.locals.requestId);
        const body = await runWithRequestRid(rid, () => fn(request, response));
        if (!response.headersSent) response.json(body ?? { ok: true });
      }
      catch (error) { next(error); }
    };

  // ---------- 错题本 ----------
  const findItem = (itemId: string): LearningCard => {
    if (!ITEM_ID.test(itemId)) return fail(404, 'not_found', '题目不存在。');
    const stored = learningCard(itemId);
    if (stored) return stored;
    return fail(404, 'not_found', '题目不存在。');
  };
  const toNotebookItem = (item: LearningCard): NotebookItem => {
    return {
      id: item.id, shortId: item.shortId, subject: item.subject || '未分类', grade: item.grade ?? null, chapter: item.chapter || '未分类',
      knowledgeTags: item.knowledgeTags, excerpt: item.questionExcerpt ?? '',
      thumb: `/s/img/item/${item.id}?s=thumb`, intakeDay: intakeDay(item.id),
    };
  };
  const todayText = (): string => {
    // 和服务端页面一样按进程时区算「今天」。
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: ctx.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ctx.now());
    return /^\d{4}-\d{2}-\d{2}$/.test(parts) ? parts : localDayText(ctx.now());
  };

  r.get('/notebook', handler((request, response) => {
    const library = getLearningWeek(ctx.mobileDataDir, 'all', true);
    const all = [...library.items, ...library.backlog];
    const cookies = readCookies(request);
    const profile = requireProfile();
    const subjects = [...new Set([...readCatalog(getDb(), profile.id).subjects.map(subject => subject.name), ...all.map(item => item.subject || '未分类')])];
    const requested = str(request.query.subject).trim().slice(0, 100);
    if (requested && !subjects.includes(requested)) subjects.push(requested);
    const subject = [requested, cookies[COOKIE.itemsSubject], ...all.filter(item => item.grade === profile.grade).map(item => item.subject), ...all.map(item => item.subject), ...subjects]
      .find(value => value && subjects.includes(value)) ?? '数学';
    const resolved = resolveNotebookStage(str(request.query.grade), [cookies[COOKIE.itemsGrade], profile.grade, ALL_STAGES], stagesInScope(all, subject));
    setCookie(request, response, COOKIE.itemsSubject, subject, null);
    setCookie(request, response, COOKIE.itemsGrade, resolved.grade, null);
    const scope = all.filter(item => (item.subject || '未分类') === subject && (resolved.grade === ALL_STAGES || item.grade === resolved.grade));
    const chapters = [...new Set(scope.map(item => item.chapter || '未分类'))];
    const chapter = str(request.query.chapter).trim().slice(0, 100);
    if (chapter && !chapters.includes(chapter)) chapters.push(chapter);
    const tag = str(request.query.tag).trim().slice(0, 100);
    const tags = [...new Set(scope.flatMap(item => item.knowledgeTags.map(value => value.trim()).filter(Boolean)))].sort((a, b) => a.localeCompare(b, 'zh'));
    if (tag && !tags.includes(tag)) tags.push(tag);
    const q = str(request.query.q).trim().slice(0, 200);
    const filters = { grade: resolved.grade, subject, chapter, q };
    // #346：先用标签/章节这些便宜条件排除，再为剩下的题取搜索文本；source 直接用卡片自带的，
    // 笔记只做一次索引查询（getItemNoteSearchText），不重复查来源、不整本加载批改历史。
    const shown = scope.filter(item => {
      if (tag && !item.knowledgeTags.includes(tag)) return false;
      if (chapter && (item.chapter || '未分类') !== chapter) return false;
      return matchesNotebook(item, filters, q ? getEvidenceView(item.id)?.questionText : '', q ? getItemNoteSearchText(item.id, item.source) : '');
    });
    const today = todayText(), todayOrdinal = dayOrdinal(today) ?? 0;
    const groups: Record<NotebookGroup['key'], NotebookItem[]> = { today: [], week: [], earlier: [] };
    for (const item of shown.map(toNotebookItem)) {
      const day = item.intakeDay ? dayOrdinal(item.intakeDay) : null;
      const age = day === null ? Infinity : todayOrdinal - day;
      (age <= 0 ? groups.today : age < 7 ? groups.week : groups.earlier).push(item);
    }
    const order = (items: NotebookItem[]) => [...items].sort((a, b) => (b.intakeDay ?? '').localeCompare(a.intakeDay ?? ''));
    const photos = getRegisteredPhotos(ctx.mobileDataDir, true);
    // processing is the latest extract per photo while it is queued or running. Failed and interrupted jobs stay out.
    // pending is the same not-yet-included count as before; processing is not added there.
    const intake = ctx.materials ? materialIntakeSummary(ctx.materials) : null;
    const body: NotebookResponse = {
      subject, subjects, grade: resolved.grade, stages: resolved.stages, chapter, chapters, tag, tags, q,
      total: scope.length, shown: shown.length,
      groups: ([['today', '今天'], ['week', '本周'], ['earlier', '更早']] as const).filter(([key]) => groups[key].length).map(([key, title]) => ({ key, title, items: order(groups[key]) })),
      finding: photos.filter(photo => photo.recognition === 'processing').length + (intake?.processing ?? 0),
      pendingIntake: intake?.pending ?? 0,
    };
    return body;
  }));

  r.get('/items/:id', handler((request) => {
    const item = findItem(String(request.params.id));
    const evidence = getEvidenceView(item.id);
    const traces = groupTraces(evidence?.observations ?? []);
    const badge = evidence?.badge ?? item.badge;
    const category = categoryForItem(item.id);
    const profile = requireProfile();
    const catalog = readCatalog(getDb(), profile.id);
    const subjects = [...new Set([...JUNIOR_CATALOG.map(subject => subject.name), ...catalog.subjects.map(subject => subject.name), category.subject].filter(Boolean))];
    // 可选章节按「学段 × 学科」各给一份：目录里这个学科的章节（细知识点归到所属章节，只有初中有目录），
    // 加上同学段同学科已有题目用过的章节；当前分类的那份一定含当前章节。修改分类时学段、学科改了，候选也要跟着换。
    const week = getLearningWeek(ctx.mobileDataDir, 'all', true);
    const cards = [...week.items, ...week.backlog];
    const stages = stageChoices(category.grade);
    const chapterOptions = stages.flatMap(grade => subjects.map(subject => {
      const used = cards.filter(card => (card.subject || '未分类') === subject && (card.grade || '') === grade).map(card => card.chapter || '').filter(Boolean);
      const fromCatalog = grade === '初中' ? (catalog.subjects.find(entry => entry.name === subject)?.topics ?? []).map(topic => chapterOf(subject, topic.name, [], grade)) : [];
      const current = grade === category.grade && subject === category.subject ? [category.chapter] : [];
      return { grade, subject, chapters: [...new Set([...current, ...fromCatalog, ...used].filter(Boolean))] };
    }));
    const insightTrace = latestTraceForEntity(traceDir(), 'item', item.id, ['insight']);
    const itemTrace = latestTraceForEntity(traceDir(), 'item', item.id);
    // #286: 我的笔记（个人内容）与只读 AI 判断分开；读取不改写旧 item_note。
    const remarkView = getItemRemarkView(item.id, item.source);
    const body: ItemDetailResponse = {
      item: toNotebookItem(item), questionText: evidence?.questionText || item.questionExcerpt || '', badge, revision: evidence?.revision ?? null,
      ...detailDisplay(item, evidence?.questionText), ...traces, answerPhotos: listAnswerPhotos(item.id).map(photo => toAnswerPhoto(item.id, photo)), editable: !!evidence,
      insight: toItemInsight(insightState(item.id), badge === 'low', figureUrlFor(item.id), insightTrace), remark: remarkView.remark,
      intakeJudgment: remarkView.intakeJudgment, intakeJudgmentHistory: remarkView.intakeJudgmentHistory,
      canDiscard: item.source.kind === 'material' || canDiscardV2Item(item.status),
      category: { grade: category.grade, subject: category.subject, chapter: category.chapter, stages, subjects, chapterOptions },
      materialUrl: item.source.kind === 'material' && item.source.questionId ? `/s/materials/questions/${item.source.questionId}` : null,
      ...(itemTrace ? { trace: itemTrace } : {}),
    };
    return body;
  }));

  // 详情页的 AI 解答在后台排队生成（insightService）；打开详情页只把这道题排到最前。只查这一题，不算整本错题本。
  const learningItem = (itemId: string): LearningCard => {
    const card = ITEM_ID.test(itemId) ? learningCard(itemId) : null;
    return card ?? fail(404, 'not_found', '题目不存在。');
  };
  r.get('/items/:id/insight', handler((request) => {
    const card = learningItem(String(request.params.id));
    const trace = latestTraceForEntity(traceDir(), 'item', card.id, ['insight']);
    return toItemInsight(insightState(card.id), card.badge === 'low', figureUrlFor(card.id), trace);
  }));
  r.post('/items/:id/insight', handler((request) => {
    const card = learningItem(String(request.params.id));
    const nextState = requestInsight(card.id, { retry: request.body?.retry === true });
    const trace = latestTraceForEntity(traceDir(), 'item', card.id, ['insight']);
    return toItemInsight(nextState, card.badge === 'low', figureUrlFor(card.id), trace);
  }));
  // 按小问序号取图（#331）：地址由 toItemInsight 现生成，无持久化旧 URL；kind none 的小问没有图。
  r.get('/items/:id/figure/:index', (request, response, next) => {
    try {
      const card = learningItem(String(request.params.id));
      const index = Number(request.params.index);
      const state = insightState(card.id);
      const figure = state.state === 'ready' && Number.isInteger(index) && index >= 0 ? state.insight.figures[index] : undefined;
      if (!figure || figure.kind === 'none') return fail(404, 'not_found', '这道题没有交互图。');
      response.setHeader('content-security-policy', FIGURE_CSP);
      response.setHeader('x-frame-options', 'SAMEORIGIN');
      response.type('html').send(figureDocument(figure));
    } catch (error) { next(error); }
  });
  r.get('/items/:id/figure-data', handler((request) => {
    const card = learningItem(String(request.params.id));
    const state = insightState(card.id);
    if (state.state !== 'ready') return fail(404, 'not_found', '这道题没有交互图。');
    const figure = firstRenderableFigure(state.insight.figures);
    if (!figure) return fail(404, 'not_found', '这道题没有交互图。');
    if (figure.kind === 'solid') {
      return {
        kind: 'solid' as const,
        points: figure.points,
        edges: figure.edges,
        highlights: figure.highlights,
        faces: figure.faces,
        caption: figure.caption,
      };
    }
    const safeSvg = extractSafeInlineSvg(figure.html);
    const hash = crypto.createHash('sha256').update(JSON.stringify(figure)).digest('hex').slice(0, 12);
    return {
      kind: 'html' as const,
      svgPngUrl: safeSvg ? `/s/api/items/${card.id}/figure-svg.png?v=${hash}` : null,
      webPath: `/s/q/${card.id}`,
    };
  }));
  r.get('/items/:id/figure-svg.png', async (request, response, next) => {
    try {
      const card = learningItem(String(request.params.id));
      const state = insightState(card.id);
      if (state.state !== 'ready') return fail(404, 'not_found', '这道题没有可渲染的矢量图。');
      const figure = state.insight.figures.find(entry => entry.kind === 'html');
      if (!figure) return fail(404, 'not_found', '这道题没有可渲染的矢量图。');
      const safeSvg = extractSafeInlineSvg(figure.html);
      if (!safeSvg) fail(404, 'not_found', '这道题的交互图需要在浏览器中查看。');
      let png: Buffer;
      try {
        png = await sharp(Buffer.from(safeSvg!, 'utf8'), { density: 144, limitInputPixels: 4_000_000 })
          .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
          .png()
          .toBuffer();
      } catch {
        fail(404, 'not_found', '这道题的交互图需要在浏览器中查看。');
        return;
      }
      response.setHeader('cache-control', 'private, max-age=86400');
      response.type('image/png').send(png);
    } catch (error) { next(error); }
  });
  // 讲解短视频：脚本 JSON 和每句配音在后台排队生成（explainerService），只在 AI 解答就绪后生成；浏览器里播放，服务器不产视频文件。
  r.get('/items/:id/explainer', handler((request) => {
    const card = learningItem(String(request.params.id));
    const state = explainerState(card.id);
    const trace = latestTraceForEntity(traceDir(), 'item', card.id, ['explainer']);
    return trace ? { ...state, trace } : state;
  }));
  r.post('/items/:id/explainer', handler((request) => {
    const card = learningItem(String(request.params.id));
    const state = requestExplainer(card.id, { retry: request.body?.retry === true });
    const trace = latestTraceForEntity(traceDir(), 'item', card.id, ['explainer']);
    return trace ? { ...state, trace } : state;
  }));
  r.get('/items/:id/explainer/audio/:lineId', (request, response, next) => {
    try {
      const card = learningItem(String(request.params.id));
      const lineId = String(request.params.lineId);
      if (!/^[a-z][0-9]{1,2}$/.test(lineId)) fail(404, 'not_found', '这句配音不存在。');
      const clip = explainerAudio(card.id, lineId) ?? fail(404, 'not_found', '这句配音不存在。');
      response.setHeader('cache-control', 'private, max-age=86400');
      response.type(clip.mime).send(clip.audio);
    } catch (error) { next(error); }
  });
  r.post('/items/:id/remark', handler((request) => {
    const card = learningItem(String(request.params.id));
    const remark = saveItemNote(card.id, request.body?.text);
    if (!remark) fail(400, 'invalid_request', `备注最多 ${NOTE_MAX_CHARS} 字。`);
    return { remark };
  }));

  // 改识别结果：题干或某一段笔迹，键盘直改（不调用模型），规则同「不对，改一下」：学生原作只能改回纸上写的，不能改对。
  r.post('/items/:id/text', handler((request) => {
    const card = learningItem(String(request.params.id));
    const view = getEvidenceView(card.id) ?? fail(409, 'conflict', '这道题没有可修改的识别结果。');
    const target = str(request.body?.target), after = str(request.body?.text);
    if (!after.trim() || after.length > 4000) fail(400, 'invalid_request', '内容不能为空，最多 4000 字。');
    const observation = target === 'question' ? null : view.observations.find(o => o.id === target) ?? fail(404, 'not_found', '这段文字已经不在了，刷新一下。');
    const before = observation ? observation.text : view.questionText;
    if (after === before) return { revision: view.revision };
    const change = observation ? { field: 'observation', observationId: observation.id, before, after } : { field: 'questionText', before, after };
    const result = directCorrection(card.id, { revision: request.body?.revision, changes: [change] });
    if (!result.ok) fail(result.httpStatus, result.httpStatus === 409 ? 'conflict' : 'invalid_request', result.message);
    prioritizeInsight(card.id);
    return { revision: (result as { revision: number }).revision };
  }));

  // 拍照录入答案：照片存库，后台转写这道题的答案，学生可以改文字、重新转写、删掉。
  r.post('/items/:id/answer-photos', express.raw({ type: () => true, limit: '15mb' }), handler(async (request) => {
    const card = learningItem(String(request.params.id));
    if (!Buffer.isBuffer(request.body) || !request.body.length) fail(400, 'invalid_request', '先拍一张答案。');
    const added = await addAnswerPhoto(card.id, request.body as Buffer);
    if (typeof added === 'string') fail(400, 'invalid_request', added);
    return { photo: toAnswerPhoto(card.id, added as AnswerPhotoRecord) };
  }));
  r.get('/items/:id/answer-photos/:photoId/image', (request, response, next) => {
    try {
      const card = learningItem(String(request.params.id));
      const image = answerPhotoImage(card.id, String(request.params.photoId)) ?? fail(404, 'not_found', '照片不在了。');
      response.type('image/jpeg').send(image);
    } catch (error) { next(error); }
  });
  r.post('/items/:id/answer-photos/:photoId', handler((request) => {
    const card = learningItem(String(request.params.id));
    const photo = editAnswerPhoto(card.id, String(request.params.photoId), request.body?.text) ?? fail(400, 'invalid_request', `答案不能为空，最多 ${ANSWER_TEXT_MAX_CHARS} 字。`);
    return { photo: toAnswerPhoto(card.id, photo) };
  }));
  r.post('/items/:id/answer-photos/:photoId/retry', handler((request) => {
    const card = learningItem(String(request.params.id));
    if (!retryAnswerPhoto(card.id, String(request.params.photoId))) fail(409, 'conflict', '这张照片现在不用重新转写。');
    return { ok: true };
  }));
  r.post('/items/:id/answer-photos/:photoId/delete', handler((request) => {
    const card = learningItem(String(request.params.id));
    if (!deleteAnswerPhoto(card.id, String(request.params.photoId))) fail(404, 'not_found', '照片不在了。');
    return { ok: true };
  }));

  const discardOne = (itemId: string): string | null => {
    const source = getLearningSource(itemId);
    if (!ITEM_ID.test(itemId) || !source) return '题目不存在。';
    if (source.kind === 'material') {
      const store = materialStoreForItem(itemId)!;
      const question = store.getQuestion(source.questionId);
      if (!question) return '题目不存在。';
      setQuestionIncluded(store, source.questionId, false, question.revision);
      return null;
    }
    const result = discardV2Item(itemId);
    return result.ok ? null : result.message;
  };
  r.post('/items/discard', handler((request) => {
    const ids = [...new Set(list(request.body?.ids))].slice(0, 200);
    if (!ids.length) fail(400, 'invalid_request', '先选几道题。');
    const body: DiscardResponse = { removed: [], failed: [] };
    for (const id of ids) {
      const message = discardOne(id);
      if (message) body.failed.push({ id, message }); else body.removed.push(id);
    }
    if (body.removed.length) audit('web_items_discarded', 'item', body.removed.join(','));
    return body;
  }));
  r.post('/items/:id/restore', handler((request) => {
    const itemId = String(request.params.id);
    const source = getLearningSource(itemId);
    if (!ITEM_ID.test(itemId) || !source) fail(404, 'not_found', '题目不存在。');
    if (source!.kind === 'material') {
      const store = materialStoreForItem(itemId)!;
      setQuestionIncluded(store, source!.questionId, true, store.getQuestion(source!.questionId)!.revision);
    } else {
      const result = restoreV2Item(itemId);
      if (!result.ok) fail(result.httpStatus, 'conflict', result.message);
    }
    return { ok: true };
  }));
  r.post('/items/:id/category', handler((request, response) => {
    const item = findItem(String(request.params.id));
    const values = { grade: str(request.body?.grade), subject: str(request.body?.subject), chapter: str(request.body?.chapter) };
    // item.grade 是编辑前的真实分类学段（learningCard → categoryForItem，含手动覆盖）。
    const gradeChanged = values.grade !== item.grade;
    const error = editItemCategory(getDb(), requireProfile().id, item.id, values);
    if (error) fail(400, 'invalid_request', error);
    if (gradeChanged) {
      clearCookie(request, response, COOKIE.itemsGrade);
      // 学段变了：旧解答已墓碑化。旧题不在回填范围，UI 只轮询 GET 不会再请求，
      // 成功编辑即按普通（非手动）语义重新排队；配额/限流语义不变（#330 审查 r4905716544）。
      prioritizeInsight(item.id);
    }
    audit('item_category_updated', 'item', item.id);
    return { ok: true };
  }));

  // ---------- 设置 ----------
  r.get('/settings', handler((_request, response) => {
    const role = options.studentHostWorker && isAccountRole(options.accountRoleOf(response)) ? options.accountRoleOf(response) : null;
    const grade = requireProfile().grade;
    const body: SettingsResponse = {
      grade, stages: stageChoices(grade), invitation: options.studentHostWorker, accountRole: role, accountRoleLabel: role ? ACCOUNT_ROLE_LABELS[role] : null,
      inviteExpires: options.studentHostWorker ? options.inviteExpiresOf(response) : null, version: VERSION,
      debugEligible: isDebugStudent(),
    };
    return body;
  }));
  r.post('/settings/grade', handler((request, response) => {
    if (!chooseStudentStage(getDb(), requireProfile().id, request.body?.grade)) fail(400, 'invalid_request', STAGE_REQUIRED_MESSAGE);
    clearCookie(request, response, COOKIE.itemsGrade);
    audit('student_grade_updated', 'student', requireProfile().id);
    return { ok: true };
  }));

  // ---------- 录入态 ----------
  const legacyIntake = async (request: Request, filter: AssetDayFilter | null, page: number): Promise<IntakeResponse> => {
    const marks = readPhotoMarks(request);
    const week = getLearningWeek(ctx.mobileDataDir, 'all', true);
    const photos = await loadPhotos(ctx, { ...week, photos: getRegisteredPhotos(ctx.mobileDataDir, true) }, marks);
    const byJob = new Map<string, LearningCard[]>();
    for (const item of [...week.items, ...week.backlog]) {
      if (item.source.kind !== 'legacy' || !item.source.jobId) continue;
      byJob.set(item.source.jobId, [...(byJob.get(item.source.jobId) ?? []), item]);
    }
    const toPhoto = (photo: PhotoView): IntakePhoto => {
      const questions: IntakeQuestion[] = (byJob.get(photo.jobId) ?? []).map(item => ({ id: item.id, excerpt: item.questionExcerpt ?? '', chapter: item.chapter || '未分类', thumb: `/s/img/item/${item.id}?s=thumb` }));
      const candidates: IntakeCandidate[] = photo.state === 'needsPick' || (photo.job && !photo.pickDone)
        ? (photo.job?.questions ?? []).filter(q => q.status === 'unselected').map(q => ({ id: q.id, label: questionLabel(q.number), excerpt: '', crop: `/s/img/cand/${photo.jobId}/${q.id}?s=list`, verdict: 'confirm' as const, preselected: false }))
        : [];
      // Skipping a candidate moves it off `unselected`, which used to make the whole page look finished
      // while the other candidates were still waiting. Keep the page in the pick state when nothing was filed.
      let state: IntakePhoto['state'] = photo.state === 'finding' ? 'finding' : photo.state === 'needsPick' ? 'needsPick' : photo.state === 'failed' ? 'failed' : 'done';
      if (state === 'done' && !questions.length && candidates.length) state = 'needsPick';
      const statusText = state === 'finding' ? 'AI 正在找题' : state === 'needsPick' ? '没有批改痕迹 · 勾出做错的题' : state === 'failed' ? photo.failure?.title ?? '没识别成功'
        : questions.length ? `找到 ${questions.length} 道` : '没有新增错题';
      return {
        id: photo.jobId, number: photo.number, takenAt: photo.registeredAt, thumb: `/s/img/photo/${photo.jobId}`, full: `/s/img/photo/${photo.jobId}?full=1`,
        state, statusText, questions, candidates,
        failure: photo.failure ? { title: photo.failure.title, detail: photo.failure.detail, retryable: photo.failure.retryTitle !== null } : null,
      };
    };
    const visible = photos.filter(photo => !(photo.dismissed && photo.failure)).sort((a, b) => Date.parse(b.registeredAt) - Date.parse(a.registeredAt) || b.number - a.number);
    if (!filter) return { mode: 'legacy', draftNamespace: null, photos: visible.map(toPhoto), busy: visible.some(photo => photo.state === 'finding') };
    const matched = visible.filter(photo => instantInRange(photo.registeredAt, filter));
    const start = page * ASSET_PAGE_SIZE;
    return {
      mode: 'legacy', draftNamespace: null, photos: matched.slice(start, start + ASSET_PAGE_SIZE).map(toPhoto),
      busy: matched.some(photo => photo.state === 'finding'), ...dayFilterBody(filter, page, matched.length),
    };
  };

  const materialsIntake = (filter: AssetDayFilter | null, page: number): IntakeResponse => {
    const store = ctx.materials!;
    const previews = readIntakeProgress(store);
    const range = createdAtRangeSql(filter);
    const total = filter ? (store.db.prepare(`SELECT count(*) n FROM material_asset WHERE owner_id=?${range.sql}`).get(store.studentId, ...range.params) as { n: number }).n : 0;
    const rangeSql = range.sql.replaceAll('created_at', 'a.created_at');
    const assets = store.db.prepare(`SELECT a.id, a.created_at, s.content_hash,
      CASE WHEN json_valid(a.extraction_json) THEN json_extract(a.extraction_json, '$.document.subject') END AS subject,
      CASE WHEN json_valid(a.hints_json) THEN
        CASE WHEN json_extract(a.hints_json, '$.captureMode')='multi' THEN a.capture_id END END AS paperSet
      FROM material_asset a JOIN source_asset s ON s.id=a.source_asset_id WHERE a.owner_id=?${rangeSql} ORDER BY a.created_at DESC, a.rowid DESC${filter ? ` LIMIT ${ASSET_PAGE_SIZE} OFFSET ?` : ''}`).all(...(filter ? [store.studentId, ...range.params, page * ASSET_PAGE_SIZE] : [store.studentId])) as { id: string; created_at: string; content_hash: string; subject: string | null; paperSet: string | null }[];
    const jobs = store.db.prepare(`SELECT j.id, j.state, j.asset_id, j.error FROM material_job j WHERE j.owner_id=? AND j.kind='extract'
      AND NOT EXISTS (SELECT 1 FROM material_job n WHERE n.owner_id=j.owner_id AND n.kind='extract' AND n.asset_id=j.asset_id AND n.rowid>j.rowid)`).all(store.studentId) as { id: string; state: string; asset_id: string | null; error: string | null }[];
    const jobByAsset = new Map(jobs.map(job => [job.asset_id, job]));
    // #383: one full read per request. rawAll is the exact uncached store.listQuestions()
    // equivalent; the pairing lookup memoizes only within this request, never across requests.
    const pairing = createPairingLookup(store);
    const rawAll = store.listQuestions(pairing);
    const all = sortQuestions(store, rawAll).filter(q => !unplacedMaterial(q));
    // #393: one request-scoped stem memo shared by every projection below (never across requests).
    const stemMemo = createStemMemo();
    const intakeContext: IntakeEvalContext = { allQuestions: rawAll, pairing, stemMemo };
    const intents = inclusionIntents(store);
    const pending = new Map(notYetIncluded(store, all, intents, pairing, stemMemo).map(group => [group.assetId, group.questions]));
    // #393: resolve each question's photo once with the unchanged fallback chain, not per asset × question.
    const assetByQuestion = new Map<string, string | null>();
    const assetOf = (q: QuestionBundle): string | null => {
      if (assetByQuestion.has(q.id)) return assetByQuestion.get(q.id)!;
      const asset = preferredQuestionStem(store, q, q.stem, q.stem, pairing).find(f => f.role === 'question')?.assetId
        ?? assembledEffectiveStem(store, q, all, pairing, stemMemo).find(f => f.role === 'question')?.assetId
        ?? q.stem[0]?.assetId
        ?? q.teacherMarks[0]?.assetId
        ?? q.attempts.flatMap(a => a.fragments)[0]?.assetId
        ?? null;
      assetByQuestion.set(q.id, asset);
      return asset;
    };
    const listedIds = filter
      ? new Set((store.db.prepare(`SELECT id FROM material_asset WHERE owner_id=?${range.sql}`).all(store.studentId, ...range.params) as { id: string }[]).map(row => row.id))
      : null;
    const visibleQuestions = new Set(all.filter(question => {
      const asset = assetOf(question);
      return !!asset && (!listedIds || listedIds.has(asset));
    }).map(question => question.id));
    const pendingIntake = pendingIntakeQuestionIds(store, visibleQuestions);
    const included = new Map<string, QuestionBundle[]>();
    for (const q of all) {
      const asset = assetOf(q);
      if (!asset || !q.itemId || intents.get(q.id) === false) continue;
      included.set(asset, [...(included.get(asset) ?? []), q]);
    }
    const cropOf = (q: QuestionBundle, size: 'thumb' | 'list'): string | null => {
      const f = preferredQuestionStem(store, q, q.stem, q.stem, pairing).find(fragment => fragment.role === 'question')
        ?? assembledEffectiveStem(store, q, all, pairing, stemMemo).find(fragment => fragment.role === 'question')
        ?? q.stem[0];
      return f ? fragmentCropUrl(f, size) : null;
    };
    const span = filter ? total : assets.length;
    const offset = filter ? page * ASSET_PAGE_SIZE : 0;
    // #393: single pass for the per-photo √ counts (previously an assets × all-questions scan).
    const correctByAsset = new Map<string, number>();
    for (const q of all) {
      const asset = assetOf(q);
      if (asset && markedRight(q)) correctByAsset.set(asset, (correctByAsset.get(asset) ?? 0) + 1);
    }
    const photos: IntakePhoto[] = assets.map((asset, index) => {
      const job = jobByAsset.get(asset.id);
      const preview = previews.get(asset.id);
      const other = unsupportedSubject(asset.subject);
      let retryable = true;
      try { if (job?.error) retryable = canRecover({ ...JSON.parse(job.error), stage: 'transcribe' }); } catch { retryable = false; }
      const processing = job?.state === 'queued' || job?.state === 'running';
      const failed = job?.state === 'failed' || job?.state === 'interrupted';
      const questions: IntakeQuestion[] = (included.get(asset.id) ?? []).map(q => ({ id: q.itemId!, label: questionLabel(q.number), excerpt: stemFirstSentence(q, 60), chapter: (() => { try { return categoryForItem(q.itemId!).chapter || '未分类'; } catch { return q.subject ?? '未分类'; } })(), thumb: cropOf(q, 'thumb') ?? `/s/img/item/${q.itemId}?s=thumb` }));
      const pendingQuestions = (pending.get(asset.id) ?? []).filter(q => !preview || !progressQuestion(preview, q));
      const candidates: IntakeCandidate[] = pendingQuestions.map(q => ({ id: `${q.id}:${q.revision}`, label: questionLabel(q.number), excerpt: stemFirstSentence(q, 60), crop: cropOf(q, 'list'), ...candidateDiagram(q.stem), sourceKey: questionSourceKey(q), ...intakeVerdict(q, store, intakeContext) }));
      if (preview) candidates.push(...previewCandidates(preview, all, intents, store, intakeContext));
      const state = processing ? (preview ? (preview.phase === 'located' ? 'located' : 'enriching') : 'finding') : failed ? 'failed' : other ? 'unsupported' : candidates.length ? 'needsPick' : 'done';
      const correct = correctByAsset.get(asset.id) ?? 0;
      const photoGrading = state === 'needsPick' && pendingQuestions.some(q => pendingIntake.grading.has(q.id));
      const photoAnswering = state === 'needsPick' && pendingQuestions.some(q => pendingIntake.answering.has(q.id));
      // #216: recognised-wrong rows wait for an explicit pick; the photo line must not pretend they are filed.
      const focusCount = candidates.filter(candidate => candidate.verdict === 'wrong' || candidate.verdict === 'partial').length;
      const allUnanswered = candidates.length > 0 && candidates.every(candidate => candidate.unanswered === true);
      const statusText = state === 'located' ? '已找到题目 · 可以先勾选' : state === 'enriching' ? '正在识别和校验 · 可以先勾选' : state === 'finding' ? 'AI 正在找题' : state === 'failed' ? '没整理成功' : state === 'unsupported' ? `${other}：${UNSUPPORTED_SUBJECT_MESSAGE}`
        : state === 'needsPick' ? (
          photoGrading ? (focusCount ? 'AI 正在批改其余题目 · 已识别错题可先核对' : '未见批改痕迹 · AI 正在批改')
            : focusCount ? '勾选后点「加入」才会进错题本'
              : photoAnswering && !correct ? '未作答题目 · 正在生成参考答案'
                : correct ? `${correct} 道打了 √ · 想加入的题勾上`
                  : allUnanswered ? '未作答 · 已备好参考答案，需要时可勾选加入'
                    : '没有批改痕迹 · 勾出做错的题'
        ) : questions.length ? `找到 ${questions.length} 道${correct ? ` · ${correct} 道打了 √` : ''}` : correct ? `${correct} 道都打了 √，没有错题` : '没有新增错题';
      const assetTrace = latestTraceForEntity(traceDir(), 'asset', asset.id, ['material_extract']);
      return {
        id: asset.id, number: span - offset - index, takenAt: asset.created_at.includes('T') ? asset.created_at : asset.created_at.replace(' ', 'T') + 'Z',
        ...(asset.paperSet ? { paperSet: asset.paperSet } : {}),
        thumb: assetImageUrl(asset.id, asset.content_hash, 'thumb'), full: assetImageUrl(asset.id, null, null), state, statusText, ...(photoGrading || photoAnswering ? { grading: true } : {}), questions, candidates, ...(preview ? { progress: photoProgress(preview) } : {}),
        failure: failed ? { title: '没整理成功', detail: retryable ? '原图已保留，可以重新整理。' : '看不清或格式不对，请重拍这张。', retryable } : null,
        ...(assetTrace ? { trace: assetTrace } : {}),
      };
    });
    const busy = (listedIds
      ? jobs.some(job => !!job.asset_id && listedIds.has(job.asset_id) && (job.state === 'queued' || job.state === 'running'))
      : jobs.some(job => job.state === 'queued' || job.state === 'running'))
      || pendingIntake.grading.size > 0 || pendingIntake.answering.size > 0;
    const listed = new Set(assets.map(asset => asset.id));
    const listedQuestions = all.filter(question => [...question.stem, ...question.teacherMarks, ...question.attempts.flatMap(attempt => attempt.fragments)].some(fragment => listed.has(fragment.assetId)));
    const filedQuestions = photos.flatMap(photo => photo.questions);
    const filedByQuestion = new Map<string, string>();
    for (const question of listedQuestions) if (question.itemId) filedByQuestion.set(question.id, question.itemId);
    const groups = buildIntakeGroups(store, listedQuestions, filedQuestions, filedByQuestion, pendingIntake, intakeContext);
    for (const group of groups) {
      for (const candidate of group.candidates) {
        // #216: right rows are offered too — the student decides what is filed, on the card and the photo list alike.
        const photo = photos.find(item => item.id === candidate.photoId);
        if (!photo) continue;
        const existing = photo.candidates.find(item => item.id === candidate.id);
        if (existing) { existing.verdict = candidate.verdict; existing.preselected = candidate.preselected; existing.unanswered = candidate.unanswered; existing.photoId = candidate.photoId; }
        else photo.candidates.push(candidate);
      }
    }
    return {
      mode: 'materials', draftNamespace: store.getWorkspace().draftNamespace, photos, busy,
      ...(groups.length ? { groups } : {}),
      ...(filter ? dayFilterBody(filter, page, total) : {}),
    };
  };

  r.get('/intake', handler(async (request) => {
    const filter = readDayFilter(request.query);
    const page = pageIndex(request.query.page);
    return ctx.materials ? materialsIntake(filter, page) : legacyIntake(request, filter, page);
  }));
  // Use a visible photo as the anchor. A capture may span several intake list pages.
  r.get('/intake/photos/:id/paper', handler(request => {
    const paper = ctx.materials && readIntakePaper(ctx.materials, String(request.params.id));
    if (!paper) fail(404, 'not_found', '找不到这组多页原卷，请刷新后再试。');
    return paper;
  }));
  r.get('/intake/photos/:id/responses', handler(request => {
    const responses = ctx.materials && readIntakeResponses(ctx.materials, String(request.params.id));
    if (!responses) fail(404, 'not_found', '找不到这组多页作答，请刷新后再试。');
    return responses;
  }));
  // 候选题详情：只读已经识别并保存的文字、裁图和已有答案/判断。不排队、不写库、不编造缺的内容。
  r.get('/intake/candidates/:questionId', handler((request) => {
    const materials = ctx.materials;
    if (!materials) fail(404, 'not_found', '这道题没有可查看的识别详情。');
    else {
      const revisionText = str(request.query.revision);
      const revision = /^[0-9]{1,9}$/.test(revisionText) ? Number(revisionText) : Number.NaN;
      const result = readIntakeCandidateDetail(materials, String(request.params.questionId), revision);
      if (result.ok) return result.detail;
      fail(result.status, result.code, result.message);
    }
  }));
  r.get('/intake/candidates/:fragmentId/crop', handler(async (request, response) => {
    const store = ctx.materials;
    const revision = Number(request.query.revision);
    if (!store || !Number.isSafeInteger(revision) || revision < 1) fail(404, 'not_found', '题目裁图不存在。');
    const found = findPreview(store!, String(request.params.fragmentId), revision, ['question', 'diagram']);
    if (!found) fail(404, 'not_found', '题目裁图不存在或已更新。');
    else {
      const size = displaySize(request.query.s);
      const image = await readCropDisplay(store!, found.fragment, size);
      const latest = findPreview(store!, String(request.params.fragmentId), revision, ['question', 'diagram']);
      if (!latest || latest.fragment.sourceHash !== found.fragment.sourceHash || cropVersion(latest.fragment) !== cropVersion(found.fragment)) fail(409, 'revision_conflict', '材料已更新。');
      applyImageCache(response, imageCacheControl(request.query.v, cropVersion(found.fragment), size !== null));
      response.type('image/jpeg').send(image);
    }
  }));
  // 上传队列在发第一张之前先问这个：材料流程的学生空间不接受旧的 /s/capture。
  r.get('/upload', handler((): UploadModeResponse => (ctx.materials ? { mode: 'materials', draftNamespace: ctx.materials.getWorkspace().draftNamespace } : { mode: 'legacy', draftNamespace: null })));

  r.post('/intake/photos/:id/select', handler(async (request) => {
    const photoId = String(request.params.id);
    const cap = ctx.materials ? INTAKE_SELECT_LIMIT.materials : INTAKE_SELECT_LIMIT.legacy;
    const ids = [...new Set(list(request.body?.ids))].slice(0, cap);
    if (!ids.length) fail(400, 'invalid_request', '先勾出做错的题。');
    if (ctx.materials) {
      const picks = ids.map(value => { const m = /^([A-Za-z0-9_-]{1,80}):([0-9]{1,9})$/.exec(value); if (!m) fail(400, 'invalid_request', '勾选信息不可用，请刷新后再试。'); return { questionId: m![1]!, revision: Number(m![2]) }; });
      const store = ctx.materials;
      const previewPicks = picks.filter(p => p.questionId.startsWith('mfr_'));
      const questions = new Map(store.listQuestions().map(q => [q.id, q]));
      const regular = picks.filter(p => !p.questionId.startsWith('mfr_'));
      const owned = regular.filter(p => {
        const question = questions.get(p.questionId);
        // A blank whose stem is not in the upload stays on the list; it is not filed as an invented question.
        return !!question && questionOnPhoto(question, photoId, store) && (!question.missing.includes('stem') || assembledQuestionTexts(store, question).length > 0);
      });
      const saved = includeQuestions(store, owned);
      const early = selectPreviewCandidates(store, photoId, previewPicks);
      return { ok: true, included: saved.included + early.included, pending: early.pending, skipped: saved.skipped + early.skipped + regular.length - owned.length };
    }
    if (!UUID.test(photoId) || !ids.every(id => UUID.test(id))) fail(400, 'invalid_request', '勾选信息不可用，请刷新后再试。');
    try { await options.service.select(photoId, ids); }
    catch (error) { if (error instanceof MobileRequestError) fail(error.status, error.code, error.message); throw error; }
    return { ok: true, included: ids.length, skipped: 0 };
  }));

  // Remove candidates from the intake list without filing them. Already-filed questions use /items/discard.
  r.post('/intake/photos/:id/dismiss-candidates', handler(async (request) => {
    const photoId = String(request.params.id);
    const cap = ctx.materials ? INTAKE_SELECT_LIMIT.materials : INTAKE_SELECT_LIMIT.legacy;
    const ids = [...new Set(list(request.body?.ids))];
    if (!ids.length) fail(400, 'invalid_request', '先选择要去掉的题。');
    if (ids.length > cap) fail(400, 'invalid_request', `一次最多去掉 ${cap} 道。`);
    const body: DiscardResponse = ctx.materials ? dismissMaterialCandidates(ctx.materials, photoId, ids) : await dismissLegacyCandidates(photoId, ids);
    if (body.removed.length) audit('web_candidates_dismissed', 'photo', photoId);
    return body;
  }));

  const dismissMaterialCandidates = (store: NonNullable<WebContext['materials']>, photoId: string, ids: string[]): DiscardResponse => {
    const removed: string[] = [];
    const failed: DiscardResponse['failed'] = [];
    const preview: { questionId: string; revision: number; clientId: string }[] = [];
    const regular: { questionId: string; revision: number; clientId: string }[] = [];
    for (const id of ids) {
      const match = /^([A-Za-z0-9_-]{1,80}):([0-9]{1,9})$/.exec(id);
      if (!match) { failed.push({ id, message: '勾选信息不可用，请刷新后再试。' }); continue; }
      const pick = { questionId: match[1]!, revision: Number(match[2]), clientId: id };
      if (pick.questionId.startsWith('mfr_')) preview.push(pick);
      else regular.push(pick);
    }
    if (preview.length) {
      const result = dismissPreviewCandidates(store, photoId, preview);
      const gone = new Set(result.dismissed);
      for (const pick of preview) {
        if (gone.has(pick.questionId)) removed.push(pick.clientId);
        else failed.push({ id: pick.clientId, message: '这道题已经不在待选列表里，请刷新后再试。' });
      }
    }
    if (regular.length) {
      const questions = new Map(store.listQuestions().map(question => [question.id, question]));
      const accepted: { questionId: string; revision: number; clientId: string }[] = [];
      for (const pick of regular) {
        const question = questions.get(pick.questionId);
        if (!question) { failed.push({ id: pick.clientId, message: '题目不存在。' }); continue; }
        if (!questionOnPhoto(question, photoId, store)) { failed.push({ id: pick.clientId, message: '这道题不在这张照片上。' }); continue; }
        if (question.itemId) { failed.push({ id: pick.clientId, message: '这道题已经在错题本里。' }); continue; }
        accepted.push(pick);
      }
      if (accepted.length) {
        const result = excludeQuestions(store, accepted.map(pick => ({ questionId: pick.questionId, revision: pick.revision })));
        const gone = new Set(result.excluded);
        for (const pick of accepted) {
          if (gone.has(pick.questionId)) removed.push(pick.clientId);
          else failed.push({ id: pick.clientId, message: '这道题已经不在待选列表里，请刷新后再试。' });
        }
      }
    }
    return { removed, failed };
  };

  const dismissLegacyCandidates = async (photoId: string, ids: string[]): Promise<DiscardResponse> => {
    if (!UUID.test(photoId) || !ids.every(id => UUID.test(id))) fail(400, 'invalid_request', '勾选信息不可用，请刷新后再试。');
    const photos = getRegisteredPhotos(ctx.mobileDataDir, true);
    if (!photos.some(photo => photo.jobId === photoId)) fail(404, 'not_found', '照片不存在。');
    try {
      const result = await options.service.dismissUnselected(photoId, ids);
      const gone = new Set(result.dismissed);
      return {
        removed: ids.filter(id => gone.has(id)),
        failed: ids.filter(id => !gone.has(id)).map(id => ({ id, message: '这道题已经不在待选列表里。' })),
      };
    } catch (error) {
      if (error instanceof MobileRequestError) fail(error.status, error.code, error.message);
      throw error;
    }
  };

  r.post('/intake/photos/:id/retry', handler(async (request) => {
    const photoId = String(request.params.id);
    if (ctx.materials) {
      const job = ctx.materials.db.prepare(`SELECT id FROM material_job WHERE owner_id=? AND kind='extract' AND asset_id=? ORDER BY rowid DESC LIMIT 1`).get(ctx.materials.studentId, photoId) as { id: string } | undefined;
      if (!job || !options.materialsJobs) fail(404, 'not_found', '这张照片没有可以重试的整理任务。');
      const requestId = UUID.test(str(request.body?.requestId)) ? str(request.body?.requestId) : crypto.randomUUID();
      try { options.materialsJobs!.retry(job!.id, requestId); }
      catch (error) { if (error instanceof MobileRequestError) fail(error.status, error.code, error.message); throw error; }
      return { ok: true };
    }
    if (!UUID.test(photoId)) fail(404, 'not_found', '照片不存在。');
    try { await options.service.retry(photoId, null); }
    catch (error) { if (error instanceof MobileRequestError) fail(error.status, error.code, error.message); throw error; }
    return { ok: true };
  }));

  r.post('/intake/photos/:id/dismiss', handler(async (request, response) => {
    const photoId = String(request.params.id);
    if (ctx.materials || !UUID.test(photoId)) fail(400, 'invalid_request', '这张照片不能移除。');
    const week = getRegisteredPhotos(ctx.mobileDataDir, true);
    if (!week.some(photo => photo.jobId === photoId)) fail(404, 'not_found', '照片不存在。');
    const marks = readPhotoMarks(request);
    marks.dismissed.add(photoId);
    writePhotoMarks(request, response, marks, week.map(photo => photo.jobId), { kind: 'dismissed', id: photoId });
    return { ok: true };
  }));

  // ---------- 浏览器端出错上报（client/src/lib/report.ts） ----------
  // 服务器看不见的事：脚本报错、渲染白屏、fetch 没发出去、上传在浏览器里失败、安卓壳吞掉选择器。
  // 每条写一行 sel_client_event（只收白名单字段、全部截短、路由只留模板），并记进互动记录 web_error …#client:类别:错误码。
  const CLIENT_EVENT_LEVEL: Record<string, 'error' | 'warn'> = {
    script_error: 'error', unhandled_rejection: 'error', render_error: 'error', api_not_json: 'error', api_server_error: 'error',
    api_network: 'warn', upload_failed: 'warn', chooser_blocked: 'warn',
  };
  const SHORT_CODE = /^[A-Za-z0-9_.:-]{1,60}$/;
  const CLIENT_ID = /^[A-Za-z0-9]{6,16}$/;
  r.post('/client-log', handler((request, response) => {
    const raw = Array.isArray(request.body?.events) ? (request.body.events as unknown[]).slice(0, 20) : [];
    const device = typeof response.locals.deviceId === 'string' ? response.locals.deviceId : null;
    let accepted = 0;
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const event = item as Record<string, unknown>;
      const kind = str(event.kind);
      const level = CLIENT_EVENT_LEVEL[kind];
      if (!level) continue;
      const code = SHORT_CODE.test(str(event.code)) ? str(event.code) : undefined;
      const route = routeTemplate(str(event.route) || '/s/*');
      logEvent('sel_client_event', level, {
        kind, cid: CLIENT_ID.test(str(event.cid)) ? str(event.cid) : undefined, code, route,
        message: str(event.message).slice(0, 200) || undefined,
        rid: requestIdOf(event.rid) ?? undefined,
        status: Number.isInteger(event.status) ? (event.status as number) : undefined,
        retryable: typeof event.retryable === 'boolean' ? event.retryable : undefined,
        build: str(event.build).slice(0, 40) || undefined,
        online: typeof event.online === 'boolean' ? event.online : undefined,
        visible: typeof event.visible === 'boolean' ? event.visible : undefined,
        component: str(event.component).slice(0, 80) || undefined,
        ua: uaFamily(request.headers['user-agent']),
        reportRid: String(response.locals.requestId ?? '-'),
      });
      trail('error', route, `client:${kind}${code ? `:${code}` : ''}`, device);
      accepted += 1;
    }
    return { ok: true, accepted };
  }));

  r.use(((error: unknown, request: Request, response: Response, _next: express.NextFunction) => {
    // 出错一律带请求 ID（页面上显示成「错误编号」），错误码放进响应头，网关的访问日志据此记原因。
    const requestId = String(response.locals.requestId ?? '-');
    const sendError = (status: number, code: string, message: string): void => {
      if (!response.headersSent) response.setHeader('x-sel-error-code', code);
      response.status(status).json({ error: { code, message, requestId } });
    };
    if (error instanceof ApiFailure) { sendError(error.status, error.code, error.message); return; }
    if (error instanceof MobileRequestError) { sendError(error.status, error.code, error.message); return; }
    if (error instanceof SyntaxError || (error as { type?: string })?.type === 'entity.parse.failed') { sendError(400, 'invalid_request', '请求内容不合法。'); return; }
    if ((error as { type?: string })?.type === 'entity.too.large') { sendError(413, 'payload_too_large', '照片太大了（超过 15 MB），换一张。'); return; }
    // 未预期的错误：一行结构化日志（请求 ID、方法、路由模板、错误摘要），不带请求内容。
    logEvent('sel_request_failed', 'error', { rid: requestId, method: request.method, route: routeTemplate(`/s/api${request.path}`), status: 500, ...errorSummary(error) });
    sendError(500, 'internal', '出了点问题，稍后再试。');
  }) as express.ErrorRequestHandler);
  return r;
}
