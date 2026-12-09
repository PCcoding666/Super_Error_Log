export interface ApiError {
  error: {
    code: string;
    message: string;
    requestId?: string;
  };
}

export interface DebugTraceBadge {
  traceId: string;
  outcome: 'succeeded' | 'model_failed' | 'rule_failed' | 'degraded' | 'blocked';
  ruleCode?: string | null;
  ruleDetail?: string | null;
  errorCode?: string | null;
  lastFailureRule?: string | null;
}

export type NotebookStatusGroup = 'todo' | 'practicing' | 'mastered' | 'stable';

export interface NotebookItem {
  id: string;
  shortId: string | null;
  subject: string;
  grade: string | null;
  chapter: string;
  knowledgeTags: string[];
  excerpt: string;
  status: NotebookStatusGroup;
  statusLabel: string;
  thumb: string;
  intakeDay: string | null;
}

export interface NotebookGroup {
  key: 'today' | 'week' | 'earlier';
  title: string;
  items: NotebookItem[];
}

export interface NotebookResponse {
  subject: string;
  subjects: string[];
  grade: string;
  stages: string[];
  chapter: string;
  chapters: string[];
  status: NotebookStatusGroup | '';
  tag: string;
  tags: string[];
  q: string;
  total: number;
  shown: number;
  todo: number;
  groups: NotebookGroup[];
  finding: number;
  pendingIntake: number;
}

export interface ItemImage {
  url: string;
  fullUrl: string;
  title: string;
}

export interface ItemTrace {
  id: string;
  label: string | null;
  text: string;
}

export type ItemInsight =
  | { state: 'none'; trace?: DebugTraceBadge | null }
  | { state: 'queued'; trace?: DebugTraceBadge | null }
  | { state: 'generating'; trace?: DebugTraceBadge | null }
  | { state: 'unavailable'; message: string; trace?: DebugTraceBadge | null }
  | { state: 'failed'; message: string; retryable: boolean; trace?: DebugTraceBadge | null }
  | {
    state: 'ready';
    answer: string;
    solution: string;
    warnings: string[];
    figureUrl: string | null;
    trace?: DebugTraceBadge | null;
  };

export interface SolidFigureData {
  kind: 'solid';
  points: Record<string, [number, number, number]>;
  edges: Array<[string, string]>;
  highlights: Array<{ from: string; to: string; label: string | null }>;
  faces: string[][];
  caption: string | null;
}

export interface HtmlFigureData {
  kind: 'html';
  svgPngUrl: string | null;
  webPath: string;
}

export type FigureDataResponse = SolidFigureData | HtmlFigureData;

export interface ItemAnswerPhoto {
  id: string;
  status: 'reading' | 'done' | 'not_found' | 'failed';
  text: string | null;
  imageUrl: string;
}

export interface ExplainerLine { id: string; say: string; sub: string }
export interface At { line: string; word?: string }
export type DiagramColor = 'ink' | 'orange' | 'blue' | 'green' | 'red';
export interface DiagramCurve {
  kind: 'quadratic' | 'linear' | 'polyline';
  a?: number; b?: number; c?: number;
  domain?: [number, number];
  points?: Array<[number, number]>;
  color?: DiagramColor;
  label?: string;
  at?: At;
}
export interface DiagramSegment {
  from: [number, number];
  to: [number, number];
  style?: 'solid' | 'dashed' | 'arrow';
  color?: DiagramColor;
  label?: string;
  at?: At;
}
export interface DiagramPoint { x: number; y: number; label: string; color?: DiagramColor; at?: At }
export interface DiagramLabel { x: number; y: number; text: string; color?: DiagramColor; at?: At }
export interface DiagramSpec {
  xRange: [number, number];
  yRange: [number, number];
  showAxes: boolean;
  curves: DiagramCurve[];
  segments: DiagramSegment[];
  points: DiagramPoint[];
  labels: DiagramLabel[];
}
export interface SummaryPattern { trigger: string; action: string; at: At }
export interface SummaryKnowledge { chapter: string; point: string; role: string; at: At }
export type ExplainerScene =
  | { type: 'question'; from: string; stem: string; options?: Array<{ label: string; text: string }>; mark?: string }
  | { type: 'steps'; from: string; title?: string; rows: Array<{ tex?: string; text?: string; at: At }>; result?: { text: string; at: At } }
  | { type: 'options'; from: string; items: Array<{ label: string; text: string; ok: boolean; reason: string; at: At }> }
  | { type: 'diagram'; from: string; title?: string; diagram: DiagramSpec; rows?: Array<{ tex?: string; text?: string; at: At }>; result?: { text: string; at: At } }
  | { type: 'summary'; from: string; title?: string; patterns: SummaryPattern[]; knowledge: SummaryKnowledge[] };
export interface ExplainerScript { version: 1; title: string; answer: string; lines: ExplainerLine[]; scenes: ExplainerScene[] }

export type ItemExplainer =
  | { state: 'unavailable'; message: string; trace?: DebugTraceBadge | null }
  | { state: 'none'; remainingToday: number; trace?: DebugTraceBadge | null }
  | { state: 'limit'; remainingToday: 0; message: string; trace?: DebugTraceBadge | null }
  | { state: 'queued' | 'generating'; stage: 'script' | 'voice' | null; remainingToday: number; trace?: DebugTraceBadge | null }
  | { state: 'ready'; script: ExplainerScript; audio: Array<{ lineId: string; url: string }>; remainingToday: number; warnings: string[]; trace?: DebugTraceBadge | null }
  | { state: 'failed'; message: string; retryable: boolean; remainingToday: number; trace?: DebugTraceBadge | null };

export interface ItemRemark { text: string; updatedAt: string | null }
export interface ChapterOptions { grade: string; subject: string; chapters: string[] }

export interface ItemDetailResponse {
  item: NotebookItem;
  questionText: string;
  badge: 'ok' | 'low';
  revision: number | null;
  images: ItemImage[];
  work: ItemTrace[];
  marking: ItemTrace[];
  sourceAnswers: ItemTrace[];
  answerPhotos: ItemAnswerPhoto[];
  editable: boolean;
  insight: ItemInsight;
  remark: ItemRemark;
  canDiscard: boolean;
  category: { grade: string; subject: string; chapter: string; stages: string[]; subjects: string[]; chapterOptions: ChapterOptions[] };
  materialUrl: string | null;
  trace?: DebugTraceBadge | null;
}

export interface DiscardResponse { removed: string[]; failed: { id: string; message: string }[] }

export interface SettingsResponse {
  grade: string;
  stages: string[];
  invitation: boolean;
  accountRole: string | null;
  accountRoleLabel: string | null;
  inviteExpires: string | null;
  version: string;
  debugEligible?: boolean;
}

export interface NativeAccountResponse {
  wechatBound: boolean;
  inviteCode: string | null;
  inviteExpires: string | null;
  accountRole: string;
  accountRoleLabel: string;
}

export interface UploadModeResponse { mode: 'legacy' | 'materials'; draftNamespace: string | null }
export type IntakePhotoState = 'finding' | 'located' | 'enriching' | 'done' | 'needsPick' | 'failed' | 'unsupported';
export type IntakeVerdict = 'wrong' | 'partial' | 'right' | 'confirm';

export interface IntakeQuestion {
  id: string;
  label?: string;
  excerpt: string;
  chapter: string;
  thumb: string;
}

export interface IntakeCandidate {
  id: string;
  label: string;
  excerpt: string;
  status?: 'preliminary' | 'verifying' | 'verified' | 'needs_review';
  submitted?: boolean;
  crop: string | null;
  verdict?: IntakeVerdict;
  preselected?: boolean;
  photoId?: string;
}

export interface IntakeGroupThumb {
  src: string;
  pageKind: 'paper' | 'answer_sheet';
}

export interface IntakeGroup {
  id: string;
  title: string;
  status: string;
  thumbs: IntakeGroupThumb[];
  photoIds: string[];
  questions: IntakeQuestion[];
  candidates: IntakeCandidate[];
}

export interface IntakeCandidateFragment {
  role: 'question' | 'diagram';
  text: string;
  number: string | null;
  check: 'passed' | 'low' | 'failed' | 'unchecked';
  uncertainties: string[];
  requiresDiagram: boolean;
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
  crop: string | null;
  figures: { crop: string }[];
  source: string | null;
  work: { text: string; label: string | null }[];
  marks: { text: string }[];
  answers: {
    text: string;
    source: 'imported' | 'manual' | 'ai';
    stale: boolean;
    claimedSource: string | null;
    fromPhoto: boolean;
  }[];
  grades: {
    result: 'correct' | 'partial' | 'incorrect' | 'uncertain';
    findings: string[];
    score: { earned: number; total: number } | null;
    stale: boolean;
  }[];
}

export interface IntakePhoto {
  id: string;
  number: number;
  takenAt: string;
  thumb: string;
  full: string;
  state: IntakePhotoState;
  statusText: string;
  progress?: { stage: 'located' | 'enriching' | 'done'; total: number; verified: number; firstBatchCount: number; tLocateDoneMs: number; tFirstSelectableMs: number | null; tFullExtractMs: number | null };
  questions: IntakeQuestion[];
  candidates: IntakeCandidate[];
  failure: { title: string; detail: string; retryable: boolean } | null;
  trace?: DebugTraceBadge | null;
}

export interface IntakeResponse {
  mode: 'legacy' | 'materials';
  draftNamespace: string | null;
  photos: IntakePhoto[];
  groups?: IntakeGroup[];
  busy: boolean;
  filter?: { date: string | null; from: string | null; to: string | null };
  page?: number;
  pageSize?: number;
  total?: number;
  hasMore?: boolean;
}
