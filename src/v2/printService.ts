import { expandItemCropMargin as expandPrintCropMargin } from '../media/images.js';
/**
 * v2.0 T5：打印快照（D17：服务器生成并冻结"结构化内容 + 图片"，PDF 由手机原生排版生成）。
 *
 * 产品规则（简报为准）：
 * 1. 快照只生成一次：ready 之后对题目的任何修改都不影响快照，再请求返回同一份。
 * 2. 把握徽标 low 的题印遮白裁图；ok 的题印文字，另附必要图示。
 * 3. 题面不得出现答案、学生原作、订正、批注。
 * 4. 提示两级，来自 coach；生成失败不阻塞：提示为空，纸上写"对照原卷"。
 * 5. 答案优先原卷参考答案（reference_answer 观察记录），否则 coach 答案，否则空。
 * 6. "对照原卷"措辞随学生设置 paperLocation。
 * 7. 每份包每题至多 1 次 coach，不重试（由逐题单次调用结构保证）。
 * 8. （#334）新打印按题把学段（初中/高中）冻结进 v2 清单，提示与答案跟随冻结学段；
 *    历史 v1 清单（含部分进度）不套用学段规则，也不升级改写。
 *
 * 后台准备在单进程内：同一练习包同时只有一个准备任务（preparing Map）；
 * preparing 行在服务重启后由 resumePendingSnapshots 续做，snapshot_json 里的部分进度决定哪些题已完成。
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { packetsDir } from '../config.js';
import { getDb, now } from '../db/connection.js';
import { type Coaching, type Diagnosis, type Evidence } from '../ai/evidence.js';
import { getCoachProvider } from '../ai/index.js';
import { PRINT_COACH_PROMPT_VERSION, type CoachProvider } from '../ai/provider.js';
import { categoryForItem } from '../classification/itemCategories.js';
import { isStage, type Stage } from '../classification/stages.js';
import { normalizePhoto, type Box } from '../media/images.js';
import { withProcessImage } from '../mobile/admission.js';
import { audit } from '../services/eventLog.js';
import { getEvidence } from '../services/evidenceService.js';
import { getLearningPractice } from '../learning/queries.js';
import { getLearningPrintInput, getLearningSource, learningPrintAnswerBlocked, learningPrintAnswerRegions, materialStoreForItem, type LearningPrintInput } from '../learning/sources.js';
import type { LearningScope } from '../learning/contracts.js';
import { MaterialStore } from '../materials/store.js';
import type { SourceRegion } from '../materials/contracts.js';
import { PRINT_IMAGE_LIMITS, readNormalizedSource, readSourceBytes } from '../materials/media.js';
import { ensureStudentProfile } from '../services/studentService.js';
import { getV2Settings } from './settingsService.js';

// ---------- 快照形状（手机据此排版） ----------

export interface PrintSnapshotItem {
  itemId: string; shortId: string | null; position: number; subject: string | null; knowledgeTags: string[];
  mode: 'text' | 'crop'; stemText: string | null; cropMedia: string | null; diagramMedia: string[];
  keyStepPrompt: string; checkboxes: string[];
  /** crop 模式下需要学生打印前看一眼截图：存在无法定位的手写（遮不全），或徽标 low（AI 没把握）。text 模式恒为 false。 */
  needsGlance: boolean; glanceReason: string | null;
}

export interface PrintAnswerEntry {
  shortId: string | null; hint1: string | null; hint2: string | null;
  answer: { text: string | null; source: 'paper' | 'ai' | 'none'; label: string | null };
  fallbackNote: string;
}

export interface PrintSnapshot {
  packetId: string; week: string; preparedAt: string;
  cover: { title: string; practiceSlot: string; rules: string[]; itemList: Array<{ shortId: string | null; sourceLabel: string }> };
  items: PrintSnapshotItem[];
  answerSheet: PrintAnswerEntry[];
}

export type PrintStatus = 'none' | 'preparing' | 'ready' | 'failed';

const COVER_RULES = ['不看答案，独立做', '卡住先看一级提示，再看二级', '做完打勾，写上做题日期'];
const CHECKBOXES = ['独立做出', '看了一级提示', '看了二级提示', '没做出来'];
const KEY_STEP_PROMPT = '这题的关键一步是：';

/** crop 模式遮白的区域种类（diagram 不遮）。 */
const MASK_KINDS = new Set(['student_work', 'correction', 'teacher_note', 'reference_answer', 'unknown']);
/** F2：需要"定位才能遮"的手写观察记录种类；缺定位（regionId 为空或区域不存在）即可能遮不全。 */
const GLANCE_KINDS = new Set(['student_work', 'correction', 'teacher_note', 'reference_answer']);
const GLANCE_REASON_UNLOCATED = '这题的手写内容可能没有遮全，打印前请看一眼';
/** T5R2-F1：low 徽标 crop 题恒提示（余量加宽可能带进相邻题目/框漂），让学生打印前核对截图。 */
const GLANCE_REASON_LOW = '这题 AI 没把握，打印前看一眼截图是否完整';
/** 遮白区域外扩：横向 1% 页宽，纵向 1.2% 页高（T5R2-F1，原 1% 遮不住相邻行上沿）。 */
const MASK_EXPAND_X = 0.01;
const MASK_EXPAND_Y = 0.012;

interface SnapshotRow {
  packet_id: string; status: 'preparing' | 'ready' | 'failed';
  progress_done: number; progress_total: number;
  snapshot_json: string | null; error: string | null; created_at: string; ready_at: string | null;
}

function rowOf(packetId: string): SnapshotRow | undefined {
  return getDb().prepare('SELECT * FROM v2_print_snapshot WHERE packet_id = ?').get(packetId) as SnapshotRow | undefined;
}

/**
 * T5R2-F2：fallbackNote 里的题号先规整——去首尾空白和结尾的 .．、。:：)）与"题"、开头的 (（与"第"；
 * 规整后为空就用原值。只影响提示文字，证据里的题号不动。
 */
export function normalizeQuestionNumber(raw: string): string {
  const normalized = raw.trim().replace(/^[（(第]+/, '').replace(/[.．、。:：)）题]+$/, '');
  return normalized || raw;
}

/** coach 的诊断对象：有复盘取学生确认的归纳与错因；没有则 possibleCause=null。 */
function diagnosisFor(itemId: string): Diagnosis {
  const row = getDb().prepare(
    'SELECT cause, confirmed_summary FROM error_diagnosis WHERE item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
  ).get(itemId) as { cause: Diagnosis['possibleCause']; confirmed_summary: string | null } | undefined;
  if (!row) return { summary: '', possibleCause: null, confidence: 0.5, findings: [], clarificationQuestion: null };
  return { summary: row.confirmed_summary ?? '', possibleCause: row.cause, confidence: 0.5, findings: [], clarificationQuestion: null };
}

export { expandItemCropMargin as expandPrintCropMargin } from '../media/images.js';


export interface PixelRect { x: number; y: number; width: number; height: number }

function cropPixelBounds(crop: Box, width: number, height: number): { left: number; top: number; right: number; bottom: number } {
  const left = Math.min(width - 1, Math.floor(crop.x * width));
  const top = Math.min(height - 1, Math.floor(crop.y * height));
  const right = Math.min(width, Math.max(left + 1, Math.ceil((crop.x + crop.width) * width)));
  const bottom = Math.min(height, Math.max(top + 1, Math.ceil((crop.y + crop.height) * height)));
  return { left, top, right, bottom };
}

/**
 * T5R2-F1：遮白矩形（裁图内像素坐标）。先在整页像素坐标里算好（外扩后 floor 起点、ceil 终点），
 * 再减去裁图左上角并裁到裁图范围内——与裁图底边/右边相交时 ceil 终点对齐裁图像素边界，一直遮到那条边，不留像素缝。
 */
export function printMaskRects(evidence: Pick<Evidence, 'regions'>, crop: Box, width: number, height: number): PixelRect[] {
  const { left, top, right, bottom } = cropPixelBounds(crop, width, height);
  const cropWidth = right - left;
  const cropHeight = bottom - top;
  const rects: PixelRect[] = [];
  for (const region of evidence.regions) {
    if (!MASK_KINDS.has(region.kind)) continue;
    const box = region.box;
    const ex1 = Math.max(0, box.x - MASK_EXPAND_X);
    const ey1 = Math.max(0, box.y - MASK_EXPAND_Y);
    const ex2 = Math.min(1, box.x + box.width + MASK_EXPAND_X);
    const ey2 = Math.min(1, box.y + box.height + MASK_EXPAND_Y);
    // 与裁图区域求交（页坐标）。
    const ix1 = Math.max(ex1, crop.x);
    const iy1 = Math.max(ey1, crop.y);
    const ix2 = Math.min(ex2, crop.x + crop.width);
    const iy2 = Math.min(ey2, crop.y + crop.height);
    if (ix2 <= ix1 || iy2 <= iy1) continue;
    // 整页像素坐标：floor 起点、ceil 终点，再平移到裁图坐标并裁到 [0, cropWidth]×[0, cropHeight]。
    const x = Math.max(0, Math.floor(ix1 * width) - left);
    const y = Math.max(0, Math.floor(iy1 * height) - top);
    const x2 = Math.min(cropWidth, Math.ceil(ix2 * width) - left);
    const y2 = Math.min(cropHeight, Math.ceil(iy2 * height) - top);
    if (x2 > x && y2 > y) rects.push({ x, y, width: x2 - x, height: y2 - y });
  }
  return rects;
}

/**
 * 遮白裁图：questionRegion 经 expandPrintCropMargin（打印专用宽纵向余量）后裁出；
 * 落在裁图内的作答/订正/批注/参考答案/未知区域填白（见 printMaskRects），diagram 不遮。
 */
export async function maskedQuestionCrop(source: Buffer, evidence: Evidence): Promise<Buffer> {
  return withProcessImage(() => renderMaskedQuestionCrop(source, evidence));
}
async function renderMaskedQuestionCrop(source: Buffer, evidence: Evidence): Promise<Buffer> {
  const crop = expandPrintCropMargin(evidence.questionRegion);
  const normalized = await normalizePhoto(source);
  const metadata = await sharp(normalized).metadata();
  const width = metadata.width;
  const height = metadata.height;
  if (!width || !height) throw new Error('原图尺寸不可读');

  const { left, top, right, bottom } = cropPixelBounds(crop, width, height);
  const cropWidth = right - left;
  const cropHeight = bottom - top;
  const rects = printMaskRects(evidence, crop, width, height)
    .map(r => `<rect x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" fill="#ffffff"/>`);

  let pipeline = sharp(normalized).extract({ left, top, width: cropWidth, height: cropHeight });
  if (rects.length > 0) {
    const overlay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${cropWidth}" height="${cropHeight}">${rects.join('')}</svg>`);
    pipeline = pipeline.composite([{ input: overlay, top: 0, left: 0 }]);
  }
  return pipeline.jpeg({ quality: 88 }).toBuffer();
}

function buildSnapshot(
  packetId: string, week: string, practiceSlot: string, preparedAt: string,
  items: PrintSnapshotItem[], answerSheet: PrintAnswerEntry[],
): PrintSnapshot {
  const ordered = [...items].sort((a, b) => a.position - b.position);
  return {
    packetId, week, preparedAt,
    cover: {
      // 封面只留做题日期；practiceSlot 字段保留给旧快照协议，不再写入具体时段。
      title: '本周练习', practiceSlot: '', rules: [...COVER_RULES],
      itemList: ordered.map(item => ({ shortId: item.shortId, sourceLabel: '原题' })),
    },
    items: ordered,
    answerSheet,
  };
}

/** 在进程内跑的准备任务（packetId → Promise），保证同一包同时只有一个准备。 */
const preparing = new Map<string, Promise<void>>();

/** 学生 worker 空闲退出前要问这一下：正在准备的打印快照不能被杀掉，重启后续做。 */
export function printWorkPending(): boolean {
  return preparing.size > 0;
}

interface FrozenPrintItem {
    itemId: string;
    input: LearningPrintInput;
    answerRegions: SourceRegion[];
    answerBlocked: boolean;
    diagnosis: Diagnosis;
    /** #334：v2 清单按题冻结的学段；历史 v1 清单没有学段（undefined），不套用学段规则。 */
    stage?: Stage;
}
interface FrozenPrintManifest {
    /** #334：v1 历史清单原样续做，不升级改写；v2 新打印按题冻结学段（准备与重启期间不可变）并记录打印辅导提示词版本。 */
    version: 1 | 2;
    coachPromptVersion?: typeof PRINT_COACH_PROMPT_VERSION;
    items: FrozenPrintItem[];
}
function printStore(itemId: string): MaterialStore { return materialStoreForItem(itemId) ?? new MaterialStore(getDb(), ensureStudentProfile().id); }
function freezeInputs(packetId: string, scope: LearningScope): FrozenPrintManifest {
    const detail = getLearningPractice(packetId, scope);
    if (!detail)
        throw new Error('练习包不存在');
    return { version: 2, coachPromptVersion: PRINT_COACH_PROMPT_VERSION, items: detail.items.map(card => {
            const input = getLearningPrintInput(card.id);
            if (!input)
                throw new Error('题目材料待补齐或核验，请先查看材料');
            if (input.questionRegions.length + input.diagramRegions.length > PRINT_IMAGE_LIMITS.regions)
                throw new Error('图片过多，请拆成较小的练习后重试');
            // 学段取自已校验的题目分类（learningCard/categoryForItem），按题冻结，不随后续设置变化。
            if (!isStage(card.grade))
                throw new Error('题目学段不合法，请先设置初中或高中');
            return { itemId: card.id, stage: card.grade, input, answerRegions: learningPrintAnswerRegions(card.id, input.answers), answerBlocked: learningPrintAnswerBlocked(card.id), diagnosis: diagnosisFor(card.id) };
        }) };
}
/** 读取已冻结清单：v2 必须带合法学段与提示词版本；v1 原样接受，不补学段。 */
function parseManifest(json: string): FrozenPrintManifest {
    const manifest = JSON.parse(json) as FrozenPrintManifest;
    if (manifest.version === 1)
        return manifest;
    if (manifest.version !== 2 || manifest.coachPromptVersion !== PRINT_COACH_PROMPT_VERSION)
        throw new Error('打印清单版本不受支持，请重新生成练习纸');
    for (const item of manifest.items)
        if (!isStage(item.stage))
            throw new Error('打印清单学段不合法，请重新生成练习纸');
    return manifest;
}
function basisRow(packetId: string): {
    scope: LearningScope;
    manifest_json: string;
} | undefined {
    return getDb().prepare('SELECT scope,manifest_json FROM v2_print_basis WHERE packet_id=?').get(packetId) as {
        scope: LearningScope;
        manifest_json: string;
    } | undefined;
}
/** Synchronous final guard: covers completed items, masks, selected answers and raw source bytes.
 * No await between this check and the ready transaction. */
function assertCurrent(manifest: FrozenPrintManifest): void {
    for (const saved of manifest.items) {
        if (getLearningPrintInput(saved.itemId)?.basisKey !== saved.input.basisKey || JSON.stringify(diagnosisFor(saved.itemId)) !== JSON.stringify(saved.diagnosis))
            throw new Error('材料或答案已变化，请重新生成练习纸');
        // #334：v2 清单的学段也是冻结依据——准备/重启期间改学段即失效；v1 历史清单不查学段。
        if (manifest.version === 2 && categoryForItem(saved.itemId).grade !== saved.stage)
            throw new Error('题目学段已变化，请重新生成练习纸');
        const seen = new Set<string>();
        for (const region of [...saved.input.questionRegions, ...saved.input.diagramRegions, ...saved.answerRegions]) {
            if (seen.has(region.assetId))
                continue;
            seen.add(region.assetId);
            readSourceBytes(printStore(saved.itemId), region);
        }
    }
}
async function maskedRegion(store: MaterialStore, region: SourceRegion, redactions: SourceRegion[], expand: boolean): Promise<Buffer> {
    return withProcessImage(() => renderMaskedRegion(store, region, redactions, expand));
}
async function renderMaskedRegion(store: MaterialStore, region: SourceRegion, redactions: SourceRegion[], expand: boolean): Promise<Buffer> {
    const source = await readNormalizedSource(store, region), meta = await sharp(source).metadata();
    const crop = expand ? expandPrintCropMargin(region.box) : region.box;
    const { left, top, right, bottom } = cropPixelBounds(crop, meta.width!, meta.height!);
    const width = right - left, height = bottom - top;
    const regions = redactions.filter(r => r.assetId === region.assetId && r.sourceHash === region.sourceHash).map(r => ({ id: r.fragmentId, box: r.box, kind: 'unknown' as const, confidence: 1, cleanForPrint: false }));
    const rects = printMaskRects({ regions }, crop, meta.width!, meta.height!);
    let pipeline = sharp(source).extract({ left, top, width, height });
    if (rects.length)
        pipeline = pipeline.composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${rects.map(r => `<rect x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" fill="white"/>`).join('')}</svg>`) }]);
    return pipeline.jpeg({ quality: 88 }).toBuffer();
}
async function combineCrops(crops: Buffer[]): Promise<Buffer> {
    return withProcessImage(() => renderCombinedCrops(crops));
}
async function renderCombinedCrops(crops: Buffer[]): Promise<Buffer> {
    let width = 0, height = 0, bytes = 0;
    const composites: sharp.OverlayOptions[] = [];
    for (const crop of crops) {
        const m = await sharp(crop).metadata();
        width = Math.max(width, m.width!);
        composites.push({ input: crop, left: 0, top: height });
        height += m.height! + 12;
        bytes += crop.length;
    }
    height -= 12;
    if (width * height > PRINT_IMAGE_LIMITS.pixels || bytes > PRINT_IMAGE_LIMITS.bytes)
        throw new Error('图片过大，请拆成较小的练习后重试');
    return sharp({ create: { width, height, channels: 3, background: '#fff' } }).composite(composites).jpeg({ quality: 88 }).toBuffer();
}
async function prepare(packetId: string, coach: CoachProvider): Promise<void> {
    const db = getDb();
    try {
        const saved = basisRow(packetId), scope = saved?.scope ?? 'legacy', detail = getLearningPractice(packetId, scope);
        if (!detail)
            throw new Error('练习包不存在');
        const row = rowOf(packetId)!, settings = getV2Settings();
        if (!saved && row.snapshot_json)
            throw new Error('旧准备进度无法核对，请重新生成练习纸');
        const manifest: FrozenPrintManifest = saved ? parseManifest(saved.manifest_json) : freezeInputs(packetId, scope);
        if (!saved)
            db.prepare('INSERT INTO v2_print_basis(packet_id,scope,manifest_json) VALUES(?,?,?)').run(packetId, scope, JSON.stringify(manifest));
        assertCurrent(manifest);
        const partial = row.snapshot_json ? JSON.parse(row.snapshot_json) as PrintSnapshot : null;
        const items = partial?.items ?? [], answerSheet = partial?.answerSheet ?? [], preparedAt = partial?.preparedAt ?? now();
        const total = detail.items.length, dir = path.join(packetsDir(), packetId);
        fs.mkdirSync(dir, { recursive: true });
        db.prepare('UPDATE v2_print_snapshot SET progress_done=?,progress_total=? WHERE packet_id=?').run(items.length, total, packetId);
        for (const card of detail.items) {
            if (items.some(item => item.itemId === card.id))
                continue;
            assertCurrent(manifest);
            const frozen = manifest.items.find(i => i.itemId === card.id);
            if (!frozen)
                throw new Error('练习包内容已变化');
            const { input } = frozen, store = printStore(card.id);
            const mode = input.badge === 'low' || input.context.requiresDiagram && !input.diagramRegions.length ? 'crop' : 'text';
            let cropMedia: string | null = null;
            const diagramMedia: string[] = [];
            let imagePixels = 0, imageBytes = 0;
            const budget = async (bytes: Buffer) => { const m = await sharp(bytes).metadata(); imagePixels += m.width! * m.height!; imageBytes += bytes.length; if (imagePixels > PRINT_IMAGE_LIMITS.pixels || imageBytes > PRINT_IMAGE_LIMITS.bytes)
                throw new Error('图片过大，请拆成较小的练习后重试'); };
            if (mode === 'crop') {
                const crops: Buffer[] = [];
                for (const region of input.questionRegions) {
                    const bytes = await maskedRegion(store, region, input.redactRegions, true);
                    await budget(bytes);
                    crops.push(bytes);
                }
                cropMedia = `p${card.position}-crop.jpg`;
                const composed = await combineCrops(crops);
                if (composed.length > PRINT_IMAGE_LIMITS.bytes)
                    throw new Error('图片过大，请拆成较小的练习后重试');
                fs.writeFileSync(path.join(dir, cropMedia), composed);
            }
            // Diagrams stay separate, including diagrams on a supplementary page in crop mode.
            for (const [index, region] of input.diagramRegions.entries()) {
                const bytes = await maskedRegion(store, region, input.redactRegions, false);
                await budget(bytes);
                const name = `p${card.position}-diagram-${index}.jpg`;
                fs.writeFileSync(path.join(dir, name), bytes);
                diagramMedia.push(name);
            }
            assertCurrent(manifest);
            let coaching: Coaching | null = null;
            if (!frozen.answerBlocked)
                try {
                    // #334：学段用冻结值（v2），已完成题与待做题同一份清单；v1 历史清单不传学段。
                    const stage = manifest.version === 2 ? frozen.stage : undefined;
                    coaching = await coach.coachForPrint(input.context, frozen.diagnosis, stage);
                }
                catch {
                    coaching = null;
                }
            assertCurrent(manifest);
            const legacy = getLearningSource(card.id)?.kind === 'legacy' ? getEvidence(card.id)?.content : null;
            const unlocated = legacy ? legacy.observations.some(o => GLANCE_KINDS.has(o.kind) && (o.regionId === null || !legacy.regions.some(r => r.id === o.regionId))) : false;
            let answer: PrintAnswerEntry['answer'];
            if (frozen.answerBlocked)
                answer = { text: null, source: 'none', label: '参考答案待确定' };
            else if (input.answers.length) {
                const allAI = input.answers.every(a => a.source === 'ai');
                answer = { text: input.answers.map(a => `${a.subpart ? `(${a.subpart}) ` : ''}${a.text}`).join('\n\n'), source: allAI ? 'ai' : 'paper', label: input.answers.map(a => a.source === 'ai' ? 'AI 参考，未经老师核验' : a.id.startsWith('legacy:') ? '原卷参考答案' : a.source === 'manual' ? `手工提供${a.claimedSource ? `（自述：${a.claimedSource}，未经核验）` : ''}` : a.fragmentIds.length ? '拍照导入参考答案' : '粘贴导入参考答案').filter((x, i, a) => a.indexOf(x) === i).join('；') };
            }
            else if (coaching)
                answer = { text: coaching.answer, source: 'ai', label: 'AI 参考，未经老师核验' };
            else
                answer = { text: null, source: 'none', label: null };
            items.push({ itemId: card.id, shortId: card.shortId, position: card.position, subject: card.subject, knowledgeTags: card.knowledgeTags,
                mode, stemText: input.context.questionText, cropMedia, diagramMedia, keyStepPrompt: KEY_STEP_PROMPT, checkboxes: [...CHECKBOXES], needsGlance: mode === 'crop' && (unlocated || input.badge === 'low'), glanceReason: mode === 'crop' && (unlocated || input.badge === 'low') ? (unlocated ? GLANCE_REASON_UNLOCATED : GLANCE_REASON_LOW) : null });
            answerSheet.push({ shortId: card.shortId, hint1: coaching?.hints[0] ?? null, hint2: coaching?.hints[1] ?? null, answer, fallbackNote: '对照原卷查看解析' });
            db.prepare('UPDATE v2_print_snapshot SET progress_done=?,snapshot_json=? WHERE packet_id=?').run(items.length, JSON.stringify(buildSnapshot(packetId, detail.week, detail.practiceSlot ?? settings.practiceSlot, preparedAt, items, answerSheet)), packetId);
        }
        const final = buildSnapshot(packetId, detail.week, detail.practiceSlot ?? settings.practiceSlot, preparedAt, items, answerSheet);
        db.exec('BEGIN');
        try {
            assertCurrent(manifest);
            if (JSON.stringify(detail.items.map(i => i.id)) !== JSON.stringify(getLearningPractice(packetId, scope)?.items.map(i => i.id)))
                throw new Error('练习包内容已变化');
            db.prepare("UPDATE v2_print_snapshot SET status='ready',progress_done=?,progress_total=?,snapshot_json=?,error=NULL,ready_at=? WHERE packet_id=?").run(total, total, JSON.stringify(final), now(), packetId);
            const cancelled = db.prepare("SELECT 1 FROM practice_task WHERE packet_id=? AND lifecycle='cancelled'").get(packetId);
            if (!cancelled) {
                db.prepare("UPDATE review_packet SET status='generated',generated_at=COALESCE(generated_at,?) WHERE id=?").run(now(), packetId);
                for (const card of detail.items)
                    db.prepare("UPDATE error_item SET status='packet_generated',updated_at=? WHERE id=? AND status='scheduled'").run(now(), card.id);
            }
            db.exec('COMMIT');
        }
        catch (error) {
            if (db.isTransaction)
                db.exec('ROLLBACK');
            throw error;
        }
        audit('v2_print_ready', 'packet', packetId);
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        db.prepare("UPDATE v2_print_snapshot SET status='failed',error=? WHERE packet_id=?").run(message, packetId);
        audit('v2_print_failed', 'packet', packetId);
    }
}

/** 没有在进行中就启动后台准备；已有的部分进度会被沿用。 */
function ensurePreparing(packetId: string, coach?: CoachProvider): void {
  if (preparing.has(packetId)) return;
  const task = prepare(packetId, coach ?? getCoachProvider()).finally(() => {
    preparing.delete(packetId);
  });
  preparing.set(packetId, task);
}

/** 服务启动时调用：续做所有 preparing 状态的快照（已完成的题不重做）。 */
export function resumePendingSnapshots(coach?: CoachProvider): void {
  const rows = getDb().prepare("SELECT packet_id FROM v2_print_snapshot WHERE status = 'preparing'").all() as Array<{ packet_id: string }>;
  for (const row of rows) ensurePreparing(row.packet_id, coach);
}

export type PrintRequestResult =
  | { httpStatus: 202; body: { status: 'preparing' } }
  | { httpStatus: 200; body: Record<string, unknown> }
  | { httpStatus: 404 };

/** POST /v2/practice/:id/print：没有快照则创建并后台准备（202）；已有返回当前状态（200）。幂等。 */
export function requestPrint(packetId: string, coach?: CoachProvider, scope:LearningScope='legacy'): PrintRequestResult {
  if (!getLearningPractice(packetId,scope)) return { httpStatus: 404 };
  const db = getDb();
  if (db.prepare("SELECT 1 FROM practice_task WHERE packet_id=? AND lifecycle='cancelled'").get(packetId)) {
    const prior = rowOf(packetId);
    if (prior?.status === 'ready') return { httpStatus: 200, body: { status: 'ready', snapshot: JSON.parse(prior.snapshot_json!) } };
    return { httpStatus: 200, body: { status: 'failed', error: '这份练习已取消' } };
  }
  const row = rowOf(packetId);
  if (!row) {
    db.prepare("INSERT INTO v2_print_snapshot (packet_id, status, progress_done, progress_total, created_at) VALUES (?, 'preparing', 0, ?, ?)")
      .run(packetId, getLearningPractice(packetId,scope)!.items.length, now());
    try {
      const manifest=freezeInputs(packetId,scope);
      db.prepare('INSERT INTO v2_print_basis(packet_id,scope,manifest_json) VALUES(?,?,?)').run(packetId,scope,JSON.stringify(manifest));
    } catch(error) {
      db.prepare("UPDATE v2_print_snapshot SET status='failed',error=? WHERE packet_id=?").run(error instanceof Error?error.message:String(error),packetId);
      return {httpStatus:200,body:{status:'failed',error:error instanceof Error?error.message:String(error)}};
    }
    ensurePreparing(packetId, coach);
    return { httpStatus: 202, body: { status: 'preparing' } };
  }
  if (row.status === 'ready') {
    return { httpStatus: 200, body: { status: 'ready', snapshot: JSON.parse(row.snapshot_json!) } };
  }
  if (row.status === 'failed') {
    // Reuse only partials whose complete dependency set (including the frozen stage, #334)
    // is still current. An explicit retry after a material/stage change freezes a wholly
    // new basis and drops all old partials.
    try {
      const previous=basisRow(packetId);let valid=false;
      if(previous)try{assertCurrent(parseManifest(previous.manifest_json));valid=true;}catch{valid=false;}
      if(!valid){
        const manifest=freezeInputs(packetId,scope);
        // A retry must never pair a new grade or source with answers from the old partial.
        db.exec('SAVEPOINT refreeze_print');
        try {
          db.prepare('INSERT INTO v2_print_basis(packet_id,scope,manifest_json) VALUES(?,?,?) ON CONFLICT(packet_id) DO UPDATE SET scope=excluded.scope,manifest_json=excluded.manifest_json').run(packetId,scope,JSON.stringify(manifest));
          db.prepare('UPDATE v2_print_snapshot SET snapshot_json=NULL,progress_done=0 WHERE packet_id=?').run(packetId);
          db.exec('RELEASE refreeze_print');
        } catch (error) {
          db.exec('ROLLBACK TO refreeze_print; RELEASE refreeze_print');
          throw error;
        }
      }
    }catch(error){return {httpStatus:200,body:{status:'failed',error:error instanceof Error?error.message:String(error)}};}
    db.prepare("UPDATE v2_print_snapshot SET status = 'preparing', error = NULL WHERE packet_id = ?").run(packetId);
    ensurePreparing(packetId, coach);
    return { httpStatus: 202, body: { status: 'preparing' } };
  }
  // preparing：重启后进程内任务可能不在，这里兜底续上。
  ensurePreparing(packetId, coach);
  return { httpStatus: 200, body: { status: 'preparing' } };
}

export type PrintStatusResult =
  | { httpStatus: 200; body: Record<string, unknown> }
  | { httpStatus: 404 };

/** GET /v2/practice/:id/print：状态 + 进度；ready 时附快照。 */
export function getPrintStatus(packetId: string, scope:LearningScope='legacy'): PrintStatusResult {
  const detail = getLearningPractice(packetId,scope);
  if (!detail) return { httpStatus: 404 };
  const row = rowOf(packetId);
  if (!row) {
    return { httpStatus: 200, body: { status: 'none', progress: { done: 0, total: detail.items.length } } };
  }
  const body: Record<string, unknown> = {
    status: row.status,
    progress: { done: row.progress_done, total: row.progress_total },
  };
  if (row.status === 'ready') body.snapshot = JSON.parse(row.snapshot_json!);
  if (row.status === 'failed') body.error = row.error;
  return { httpStatus: 200, body };
}

const MEDIA_NAME = /^[a-z0-9][a-z0-9.-]*\.jpg$/;

/** GET /v2/practice/:id/print/media/:name：只返回快照登记过的图片；未登记 404。 */
export function readPrintMedia(packetId: string, name: string, scope:LearningScope='legacy'): Buffer | null {
  if (!getLearningPractice(packetId,scope)) return null;
  if (!MEDIA_NAME.test(name)) return null;
  const row = rowOf(packetId);
  if (!row?.snapshot_json) return null;
  const snapshot = JSON.parse(row.snapshot_json) as PrintSnapshot;
  const registered = new Set<string>();
  for (const item of snapshot.items) {
    if (item.cropMedia) registered.add(item.cropMedia);
    for (const media of item.diagramMedia) registered.add(media);
  }
  if (!registered.has(name)) return null;
  try {
    return fs.readFileSync(path.join(packetsDir(), packetId, name));
  } catch {
    return null;
  }
}
