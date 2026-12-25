import fs from 'node:fs';
import path from 'node:path';

if (fs.existsSync(path.resolve('.env'))) process.loadEnvFile(path.resolve('.env'));

export type AiMode = 'mock' | 'openai' | 'bailian';

const wantedMode = (process.env.SEL_AI_MODE ?? 'mock') as AiMode;
if (!['mock', 'openai', 'bailian'].includes(wantedMode)) throw new Error('SEL_AI_MODE 必须为 mock/openai/bailian');
const aiMode = wantedMode;
export const aiModeDegraded: false = false;
function nonNegativeInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return value !== undefined && value.trim() !== '' && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}
const defaultModel = process.env.SEL_AI_MODEL ?? (aiMode === 'bailian' ? 'qwen3.8-27b' : '');
/** 百炼阶段缺省（issue #376，与生产对齐）：强制 strict json_schema 输出的 5 个阶段——material_extract / material_verify /
 * material_fast（单页快速录入，issue #209）/ explain（学生端详情页解答，要看图、可能带交互图，#235）/ explainer（讲解视频脚本，issue #206）——
 * 一律默认 qwen4-max，不跟 SEL_AI_MODEL 走。
 * answer_read（拍照答案转写）默认 qwen3.8-max（2026-10-24 用户指定），同样不跟通用模型走。
 * 其余 json_object 阶段（material_answer、material_grade、followup、correct、coach 等）没有阶段缺省，
 * 回退到 SEL_AI_MODEL（defaultModel，百炼缺省 qwen3.8-27b）。显式 SEL_AI_MODEL_<STAGE> 始终优先于阶段缺省。 */
const stageDefaults: Record<string, string> = aiMode === 'bailian' ? {
  material_extract: 'qwen4-max',
  material_verify: 'qwen4-max',
  material_fast: 'qwen4-max',
  explain: 'qwen4-max',
  explainer: 'qwen4-max',
  answer_read: 'qwen3.8-max',
} : {};
/** 配音语速（倍率）；非法值回退到 1.15。 */
const ttsRateRaw = Number(process.env.SEL_TTS_RATE ?? 1.15);
const ttsRate = Number.isFinite(ttsRateRaw) && ttsRateRaw > 0 ? ttsRateRaw : 1.15;

export const config = {
  port: Number(process.env.PORT ?? 3100),
  host: process.env.SEL_HOST ?? '127.0.0.1',
  dataDir: path.resolve(process.env.SEL_DATA_DIR ?? (aiMode === 'mock' ? 'data' : 'data/real')),
  aiMode,
  aiModeDegraded,
  aiBaseUrl: process.env.SEL_AI_BASE_URL ?? '',
  aiApiKey: process.env.SEL_AI_API_KEY || process.env.DASHSCOPE_API_KEY || '',
  aiModel: defaultModel,
  aiModels: Object.fromEntries(['layout', 'transcribe', 'diagnose', 'coach', 'match', 'crop_inventory', 'crop_verify', 'followup', 'correct', 'material_extract', 'material_fast', 'material_verify', 'material_answer', 'material_grade', 'explain', 'answer_read', 'explainer'].map(stage =>
    [stage, process.env[`SEL_AI_MODEL_${stage.toUpperCase()}`] || stageDefaults[stage] || defaultModel])),
  /** 语音转写模型（学生网页版「说说为什么错」）；不回退到通用 SEL_AI_MODEL（文本模型不能转写）。 */
  aiAsrModel: process.env.SEL_AI_MODEL_ASR || 'qwen-audio-3.1-asr-flash',
  /** 讲解视频配音（CosyVoice）：模型、音色、语速；只在 bailian 模式真实调用，mock 给静音 WAV，openai 不支持。 */
  ttsModel: process.env.SEL_TTS_MODEL || 'cosyvoice-v3-flash',
  ttsVoice: process.env.SEL_TTS_VOICE || 'longanyang',
  ttsRate,
  /** 每个学生每个北京自然日最多生成几条讲解视频（失败不计）。 */
  explainerDailyLimit: nonNegativeInt(process.env.SEL_EXPLAINER_DAILY_LIMIT, 5),
  /** 讲解视频尝试次数上限（0 = 不限制，测试阶段默认关闭；正式开放时可通过环境变量启用）：每题每小时、每个学生每天。 */
  explainerItemHourlyLimit: nonNegativeInt(process.env.SEL_EXPLAINER_ITEM_HOURLY_LIMIT, 0),
  explainerStudentDailyAttemptLimit: nonNegativeInt(process.env.SEL_EXPLAINER_STUDENT_DAILY_ATTEMPT_LIMIT, 0),
  aiTimeoutMs: Number(process.env.SEL_AI_TIMEOUT_MS ?? 90000),
  /** 详情页解答的后台预生成：只自动处理最近多少天录入的题（0 = 只处理学生打开过的题）；队列多久看一次。 */
  insightBackfillDays: nonNegativeInt(process.env.SEL_INSIGHT_BACKFILL_DAYS, 30),
  insightQueueIntervalMs: nonNegativeInt(process.env.SEL_INSIGHT_QUEUE_INTERVAL_MS, 15_000),
  mockFault: process.env.SEL_MOCK_FAULT ?? '',
  maxUploadBytes: 15 * 1024 * 1024,
  allowedMime: new Map<string, string>([
    ['image/jpeg', '.jpg'],
    ['image/png', '.png'],
    ['image/webp', '.webp'],
    ['image/heic', '.heic'],
    ['image/heif', '.heif'],
    ['application/pdf', '.pdf'],
  ]),
} as const;

export function uploadsDir(): string {
  const dir = path.join(config.dataDir, 'uploads');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function dbPath(): string {
  return path.join(config.dataDir, 'app.db');
}

export function packetsDir(): string {
  const dir = path.join(config.dataDir, 'packets');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function eventsLogPath(): string {
  return path.join(config.dataDir, 'events.log');
}
