/**
 * 学生端单页应用（client/）和服务器 JSON 接口（src/web/api.ts）共用的数据形状。
 * 只放类型，不放实现：客户端用 Bundler 解析直接引用这个文件。
 */
import type { ExplainerScript } from '../explainer/script.js';
import type { NextStep } from '../ai/evidence.js';
import type { PaperStructure } from '../materials/paperStructure.js';
import type { ResponseStructure } from '../materials/responseStructure.js';

/** requestId：这次请求的编号（响应头 x-sel-request-id 同一个值）；页面上显示成「错误编号」，排查时在服务器日志里按它找。 */
export interface ApiError { error: { code: string; message: string; requestId?: string } }

/** 开发者模式下展示的轻量追踪编号（绝不含题目正文、照片或模型载荷）。 */
export interface DebugTraceBadge {
  traceId: string;
  outcome: 'succeeded' | 'model_failed' | 'rule_failed' | 'degraded' | 'blocked';
  ruleCode?: string | null;
  ruleDetail?: string | null;
  errorCode?: string | null;
  lastFailureRule?: string | null;
}

export interface NotebookItem {
  id: string;
  shortId: string | null;
  subject: string;
  grade: string | null;
  chapter: string;
  knowledgeTags: string[];
  /** 题干摘录；没有可读文字时为空串。 */
  excerpt: string;
  /** 缩略图（题干裁图）。 */
  thumb: string;
  /** 录入日 YYYY-MM-DD；旧数据可能为 null。 */
  intakeDay: string | null;
}

export interface NotebookGroup { key: 'today' | 'week' | 'earlier'; title: string; items: NotebookItem[] }

export interface NotebookResponse {
  subject: string;
  subjects: string[];
  grade: string;
  stages: string[];
  chapter: string;
  chapters: string[];
  /** 二级标题（知识点）筛选；空串为全部。 */
  tag: string;
  /** 这个学科和学段下出现过的知识点。 */
  tags: string[];
  q: string;
  /** 这个学科和学段下的总数（不受章节 / 知识点 / 搜索影响）。 */
  total: number;
  /** 当前筛选结果数。 */
  shown: number;
  groups: NotebookGroup[];
  /** 还在找题的数量：旧照片仍在识别，加上材料里最新一条提取为排队或进行中的份数。失败的不算。空状态时提示「AI 还在找题」。 */
  finding: number;
  /** 照片里还有没收进错题本的题（材料流程）。 */
  pendingIntake: number;
}

export interface ItemImage { url: string; fullUrl: string; title: string }
/** 一段识别出的文字。id 是识别记录里的观察 ID（改文字时用）；label 为 null 是这一类的本体（你写的原作、老师批改），订正、看不出是谁写的另外标出。 */
export interface ItemTrace { id: string; label: string | null; text: string }

/**
 * 详情页的 AI 参考答案（未经老师核验；不推测错因，错因由学生自己写在备注里），在后台排队生成。
 * none：还没轮到；queued：排上了，等空闲；generating：正在生成——这三种都只是「稍后就有」，不用强调；
 * unavailable：题目文字不完整等，没法生成；failed：没生成出来，retryable 为 false 时是一小时内问得太多。
 */
export type ItemInsight =
  | { state: 'none'; trace?: DebugTraceBadge | null }
  | { state: 'queued'; trace?: DebugTraceBadge | null }
  | { state: 'generating'; trace?: DebugTraceBadge | null }
  | { state: 'unavailable'; message: string; trace?: DebugTraceBadge | null }
  | { state: 'failed'; message: string; retryable: boolean; trace?: DebugTraceBadge | null }
  | {
    state: 'ready';
    /** 各小问的最终答案（可含 $…$ 公式）。 */
    answer: string;
    /** 每个待完成的小问的引导。旧解答没有此字段。 */
    nextSteps?: NextStep[];
    /** Markdown 解题过程，公式用 $…$ / $$…$$。 */
    solution: string;
    /** 提醒：题目可能认错、AI 没看到照片、要对照原题核实的地方。 */
    warnings: string[];
    /** 按小问的交互图（#331）：part 是小问标识（如 "(1)"，整题一张图为 "整题"）；
     * kind none 的小问 url 为 null，caption 是「无需图」的一句理由；有图时 caption 可为 null（solid 的说明也在 iframe 内 #cap 显示）。
     * kind 区分图的类型，客户端据此抑制 solid 的外层重复；旧部署可能缺省，缺省时外层 caption 照旧显示。 */
    figures: Array<{ part: string; kind?: 'none' | 'solid' | 'html'; caption: string | null; url: string | null }>;
    /** 旧接口字段：第一张可渲染图的地址（小程序仍在用）；没有可渲染的图时为 null。 */
    figureUrl: string | null;
    trace?: DebugTraceBadge | null;
  };
type ReadyItemInsight = Extract<ItemInsight, { state: 'ready' }>;
type _AssertReadyInsightNoCause = Extract<keyof ReadyItemInsight, 'cause' | 'causes' | 'mistake' | 'mistakeCause' | 'errorCause'> extends never ? true : never;
type _AssertDebugBadgeNoContent = Extract<keyof DebugTraceBadge, 'question' | 'questionText' | 'stem' | 'photo' | 'prompt' | 'raw' | 'remark'> extends never ? true : never;
export type _ApiContractInvariants = [_AssertReadyInsightNoCause, _AssertDebugBadgeNoContent];

/** 学生拍照录入的答案：reading 转写中；done 有文字（可改）；not_found 照片里没找到这道题；failed 没转写出来。 */
export interface ItemAnswerPhoto { id: string; status: 'reading' | 'done' | 'not_found' | 'failed'; text: string | null; imageUrl: string }

/**
 * 详情页的讲解短视频（浏览器里播放；服务器只产脚本 JSON 和每句一条音频）。只在 AI 解答就绪后生成。
 * unavailable：解答没就绪 / 失败 / 当前 AI 模式不支持；none：还没生成；limit：今天 5 条用完；
 * queued/generating：排队 / 正在生成（stage 区分写脚本还是配音）；ready：可播放（script + 每句音频地址）；
 * failed：没生成出来，retryable 为 true 时可点重试（尝试次数被限时为 false）。remainingToday：今天还能生成几条（北京自然日，失败不计）。
 */
export type ItemExplainer =
  | { state: 'unavailable'; message: string; trace?: DebugTraceBadge | null }
  | { state: 'none'; remainingToday: number; trace?: DebugTraceBadge | null }
  | { state: 'limit'; remainingToday: 0; message: string; trace?: DebugTraceBadge | null }
  | { state: 'queued' | 'generating'; stage: 'script' | 'voice' | null; remainingToday: number; trace?: DebugTraceBadge | null }
  | { state: 'ready'; script: ExplainerScript; audio: Array<{ lineId: string; url: string }>; remainingToday: number; warnings: string[]; trace?: DebugTraceBadge | null }
  | { state: 'failed'; message: string; retryable: boolean; remainingToday: number; trace?: DebugTraceBadge | null };

/** 学生自己写的「我的笔记」（只含个人内容）；没记过时 text 为空串、updatedAt 为 null。
 * 旧数据里被证实为自动生成的 AI 判断块在读取时分离，原库行不改写。 */
export interface ItemRemark { text: string; updatedAt: string | null }

export interface ChapterOptions { grade: string; subject: string; chapters: string[] }

export interface ItemDetailResponse {
  item: NotebookItem;
  questionText: string;
  badge: 'ok' | 'low';
  /** 仅已确认文字可靠且无图形依赖时为 true。缺失或 false 时保留整页原图。 */
  textOnly?: boolean;
  revision: number | null;
  images: ItemImage[];
  /** 你写的：原作、订正、看不出是谁写的笔迹。 */
  work: ItemTrace[];
  /** 批改痕迹：老师的勾叉、批注。 */
  marking: ItemTrace[];
  /** 照片里资料自带的参考答案（转写）。 */
  sourceAnswers: ItemTrace[];
  /** 学生自己拍照录入的答案。 */
  answerPhotos: ItemAnswerPhoto[];
  /** 识别出的题干和笔迹能不能直接改（有识别记录时）；改的时候带上 revision。 */
  editable: boolean;
  insight: ItemInsight;
  remark: ItemRemark;
  /** #286: 只读「AI 判断」（对错 + 理由），来自本题收录批改记录；没有确认结果时为 null。不含「AI 判断：」标签。 */
  intakeJudgment: string | null;
  /** 与当前不同的历史 AI 判断（同样无前缀），新到旧；只读、标注为历史，绝不把过期/冲突判断当作当前。 */
  intakeJudgmentHistory: string[];
  canDiscard: boolean;
  /** chapterOptions：每个「学段 × 学科」可选的章节（一级标题）：学科目录里的章节加上同学段同学科已有题目用过的章节。 */
  category: { grade: string; subject: string; chapter: string; stages: string[]; subjects: string[]; chapterOptions: ChapterOptions[] };
  /** 材料流程的题：可以看整页材料与批改来源（旧页面）。 */
  materialUrl: string | null;
  trace?: DebugTraceBadge | null;
}

export interface DiscardResponse { removed: string[]; failed: { id: string; message: string }[] }

export interface SettingsResponse {
  grade: string;
  stages: string[];
  /** 邀请码网关下才有退出登录和我的邀请码。 */
  invitation: boolean;
  accountRole: string | null;
  accountRoleLabel: string | null;
  /** ISO 时间或 null：邀请码快到期提醒。 */
  inviteExpires: string | null;
  version: string;
  /** 服务端是否将该账号列入测试白名单（SEL_DEBUG_STUDENT_IDS）。 */
  debugEligible?: boolean;
}

/** 拍照上传该走哪套端点：旧识别流程（/s/capture）还是材料流程（/s/materials/*）。 */
export interface UploadModeResponse { mode: 'legacy' | 'materials'; draftNamespace: string | null }

export type IntakePhotoState = 'finding' | 'located' | 'enriching' | 'done' | 'needsPick' | 'failed' | 'unsupported';

export interface IntakeQuestion {
  /** 错题本里的题目 id（itm_…）。 */
  id: string;
  /** 题号，如「第 4 题」；旧流程没有题号时省略。 */
  label?: string;
  excerpt: string;
  chapter: string;
  thumb: string;
}

/** 学生看到的对错。confirm 表示还不能标成对或错。和识别 status 是两件事。 */
export type IntakeVerdict = 'wrong' | 'partial' | 'right' | 'confirm';

export interface IntakeCandidate {
  /** 识别出的候选题 id（旧流程为识别任务里的题 id，材料流程为 questionId:revision 或稳定的 fragmentId:sourceRevision）。 */
  id: string;
  label: string;
  excerpt: string;
  status?: 'preliminary' | 'verifying' | 'verified' | 'needs_review';
  /** Selection submitted to the server; waits for trustworthy final evidence. */
  submitted?: boolean;
  /** 裁图；材料流程没有裁图时为 null。 */
  crop: string | null;
  /** Separate diagram for the list. Keep the original stem crop for opening details. */
  figureCrop?: string;
  /** The stem references a figure, even if no separate diagram fragment was extracted. */
  requiresDiagram?: boolean;
  /** 老师的批改优先于 AI。错和部分对会预先勾上；对的题仍可见，由学生自行选择。 */
  verdict?: IntakeVerdict;
  /** Wrong and partial rows start checked until the student toggles them. */
  preselected?: boolean;
  /** True when the question has no decisive teacher mark and no student work. */
  unanswered?: boolean;
  /** Photo that owns the row when it is shown on a question card. */
  photoId?: string;
  /** #288: stable source association (source photo + primary stem fragment) that survives the
   * candidate id changing across preview → formal and revision bumps. Absent for legacy rows,
   * whose ids are already stable. Used only to carry the student's own pick decisions; the
   * submitted id is always the current full version id. */
  sourceKey?: string;
}

export interface IntakeGroupThumb {
  src: string;
  pageKind: 'paper' | 'answer_sheet';
}

/** One printed question assembled from an answer sheet and the paper pages that carry it. */
export interface IntakeGroup {
  id: string;
  title: string;
  /** For example 答题卡 + 试卷第 6、7 页. */
  status: string;
  thumbs: IntakeGroupThumb[];
  photoIds: string[];
  /** True while intake AI grading or reference-answer generation is still running for this question group. */
  grading?: boolean;
  questions: IntakeQuestion[];
  candidates: IntakeCandidate[];
}

/** 候选详情里的一段题干或图。只描述已经识别出来的内容。 */
export interface IntakeCandidateFragment {
  role: 'question' | 'diagram';
  text: string;
  number: string | null;
  check: 'passed' | 'low' | 'failed' | 'unchecked';
  uncertainties: string[];
  requiresDiagram: boolean;
}

/**
 * 还没收入错题本的候选题，只读。
 * answers / grades 为空就是还没有，不是占位。这个接口不触发生成。
 */
export interface CandidateTrace {
  text: string;
  label?: string | null;
  fragmentId?: string;
  role?: ResponseRegion['role'];
  revision?: number;
  pageKind?: 'paper' | 'answer_sheet' | null;
  page?: string;
  crop?: string;
  source?: string;
  part?: string | null;
  pending?: boolean;
}

export interface IntakeCandidateDetail {
  id: string;
  revision: number;
  label: string;
  subject: string | null;
  stem: IntakeCandidateFragment[];
  status?: IntakeCandidate['status'];
  verdict: IntakeVerdict;
  preselected?: boolean;
  unanswered?: boolean;
  /** 题目区域裁图；没有时为 null。框保持定位结果，不并入旁边的图。 */
  crop: string | null;
  /** 已关联的题目图形，各自仍是自己的裁图。没有关联图形时为空。 */
  figures: { crop: string }[];
  /** 来源整页；没有时为 null。 */
  source: string | null;
  work: (CandidateTrace & { label: string | null })[];
  marks: CandidateTrace[];
  responseNotice?: string;
  answers: {
    text: string;
    source: 'imported' | 'manual' | 'ai';
    stale: boolean;
    claimedSource: string | null;
    /** 文字来自照片上的参考答案区域。 */
    fromPhoto: boolean;
  }[];
  grades: {
    result: 'correct' | 'partial' | 'incorrect' | 'uncertain';
    findings: string[];
    score: { earned: number; total: number } | null;
    stale: boolean;
  }[];
}

export interface PaperRegion {
  fragmentId: string;
  assetId: string;
  number: string | null;
  revision: number;
  role: 'question' | 'diagram';
  subpart: string | null;
  check: 'passed' | 'low' | 'failed' | 'unchecked';
  uncertain: boolean;
  text: string;
  crop: string;
}

export type IntakePaper = PaperStructure<PaperRegion> & {
  snapshot: string;
  pages: {
    assetId: string;
    pageIndex: number;
    printedPage: number | null;
    pageKind: 'paper' | 'answer_sheet' | null;
    inferred: boolean;
    source: string;
    status: 'ready' | 'unavailable' | 'partial';
  }[];
};

export type { ResponseIssue } from '../materials/responseStructure.js';
export interface ResponseRegion extends Omit<PaperRegion, 'role'> {
  role: 'student_work' | 'diagram' | 'teacher_mark' | 'correction' | 'unknown';
}
export type IntakeResponses = ResponseStructure<ResponseRegion> & { snapshot: string };

export interface IntakePhoto {
  id: string;
  /** Same opaque ID on all photos of a multi-page submission. Absent for single pages. */
  paperSet?: string;
  number: number;
  takenAt: string;
  thumb: string;
  full: string;
  state: IntakePhotoState;
  statusText: string;
  /** True while intake AI grading or reference-answer generation is still running for this photo. */
  grading?: boolean;
  progress?: { stage: 'located' | 'enriching' | 'done'; total: number; verified: number; firstBatchCount: number; tLocateDoneMs: number; tFirstSelectableMs: number | null; tFullExtractMs: number | null };
  /** 已经在错题本里的题。 */
  questions: IntakeQuestion[];
  /** 没有批改痕迹的页：等学生勾选的候选题。 */
  candidates: IntakeCandidate[];
  failure: { title: string; detail: string; retryable: boolean } | null;
  trace?: DebugTraceBadge | null;
}

export interface IntakeResponse {
  mode: 'legacy' | 'materials';
  /** 材料流程的草稿命名空间：上传时放在 x-draft-namespace 头里。 */
  draftNamespace: string | null;
  photos: IntakePhoto[];
  /**
   * Paper + answer-sheet sets, grouped by printed question number.
   * Absent for same-page worksheets, which stay on `photos`.
   */
  groups?: IntakeGroup[];
  /** 还有照片在找题：客户端据此轮询。 */
  busy: boolean;
  /**
   * 按上传日筛选时才有。没有这些字段就是全部材料，顺序和分页与以前一样。
   * date 是新加坡自然日；from/to 是含当天的起止日。page 从 0 起，每页 8 张。
   */
  filter?: { date: string | null; from: string | null; to: string | null };
  page?: number;
  pageSize?: number;
  total?: number;
  hasMore?: boolean;
}
