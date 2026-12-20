import type { Box } from '../media/images.js';
import type { StageRun } from '../ai/chatClient.js';
import type { TeacherMarkKind } from './markText.js';
export type MaterialRole = 'question' | 'diagram' | 'student_work' | 'correction'
  | 'teacher_mark' | 'reference_answer' | 'unknown';
export type CaptureMode = 'single' | 'multi';
/** paper = 试卷, answer_sheet = 答题卡. Omitted means the student did not tag the page. */
export type CapturePageKind = 'paper' | 'answer_sheet';
export type CaptureHints = {
  roles?: MaterialRole[]; marking?: 'unmarked' | 'marked' | 'partial';
  label?: string; documentId?: string; questionId?: string; attemptId?: string;
  /** single: one page, extracted on its own. multi: these pages are one submission. */
  captureMode?: CaptureMode;
  /** 1-based position in a multi-page submission. */
  pageIndex?: number;
  /** How many pages the student submitted together. At most MAX_SET_PAGES (15, see setLimits.ts). */
  pageCount?: number;
  pageKind?: CapturePageKind;
};
export type SourceRegion = { assetId: string; fragmentId: string; revision: number; box: Box; sourceHash: string };
export type Fragment = SourceRegion & {
  role: MaterialRole; text: string; number: string | null; subpart: string | null;
  page: number | null; order: number; requiresDiagram: boolean;
  check: 'passed' | 'low' | 'failed' | 'unchecked'; uncertainties: string[];
  /** Fast intake only (#209): the red-pen mark kind on teacher_mark fragments. Absent on legacy fragments. */
  markKind?: TeacherMarkKind;
  /** Fast intake only (#209): chapter and knowledge points on question fragments. Absent on legacy fragments. */
  chapter?: string | null;
  knowledgePoints?: string[];
};
export type DocumentClues = { title: string | null; subject: string | null;
  date: string | null; printedCode: string | null; page: number | null };
export type Extraction = { assetId: string; revision: number; document: DocumentClues;
  fragments: Fragment[]; warnings: string[]; runs: StageRun[] };
export type MaterialJobKind = 'extract' | 'answer' | 'grade';
export type JobTicket = { id: string; kind: MaterialJobKind;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted' | 'stale' };
export type ReferenceAnswer = {
  id: string; questionId: string; subpart: string | null; revision: number;
  source: 'imported' | 'manual' | 'ai'; text: string; claimedSource: string | null;
  fragmentIds: string[]; basisKey: string; stale: boolean; run: StageRun | null;
};
export type Grade = { id: string; attemptId: string; answerIds: string[]; basisKey: string;
  result: 'correct' | 'partial' | 'incorrect' | 'uncertain';
  findings: { fragmentIds: string[]; text: string }[];
  score: { earned: number; total: number; rubricFragmentIds: string[] } | null;
  stale: boolean; run: StageRun;
  /** Present only on grades started from intake. Workspace grades omit it and can still auto-file. */
  source?: 'intake' };
export type QuestionBundle = {
  id: string; documentId: string | null; revision: number; basisKey: string;
  number: string | null; subject: string | null; tags: string[];
  stem: Fragment[]; attempts: { id: string; revision: number; fragments: Fragment[] }[];
  teacherMarks: Fragment[]; answers: ReferenceAnswer[]; grades: Grade[];
  missing: ('stem' | 'diagram' | 'work')[]; unresolved: string[];
  answerConflict: boolean; itemId: string | null;
};
export type LinkTarget = { questionId: string; attemptId: string | null };
export type LinkChange = { id: string; questionId: string; revision: number };
export type BatchRequest = { requestId: string; questionIds: string[]; documentId?: never }
  | { requestId: string; documentId: string; questionIds?: never };
export type BatchAction = { jobs: JobTicket[]; skipped: { questionId: string; reason: string }[] };
