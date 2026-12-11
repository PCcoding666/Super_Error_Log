import type { MaterialStore } from '../materials/store.js';
/**
 * 把服务器上已有的状态交给 WeekPlan（只读，不新增任何持久化字段）：
 * 周视图、本周照片的识别任务、练习列表 / 当前详情 / 回报、打印快照状态、cookie 里的两种本机标记与本次打开的「跳过」。
 * 与 iOS `TodayPlan.input` 同一套取数口径；网页版的照片拍完立刻上传登记，所以没有「还在手机上」的照片。
 */
import type { RecognitionJob } from '../mobile/contracts.js';
import type { MobileRecognitionService } from '../mobile/service.js';
import type { LearningWeek as V2WeekResponse } from '../learning/contracts.js';
import type { LearningPracticeDetail as PracticeDetail } from '../learning/contracts.js';
import { photoFailurePlan, photoState, type PhotoFailurePlan } from './photoPlan.js';
import { type PhotoMarks, type SkipState } from './session.js';
import { type LocalPhotoState, type NextStepAction, type Practice, type Result } from './weekPlan.js';

export interface WebContext {
  mobileDataDir: string;
  materials?: MaterialStore;
  service: MobileRecognitionService;
  timeZone: string;
  now: () => Date;
}

export interface PhotoView {
  number: number;
  jobId: string;
  /** 服务器登记这张照片的时间（v2_photo.registered_at）。 */
  registeredAt: string;
  job: RecognitionJob | null;
  state: LocalPhotoState | null;
  failure: PhotoFailurePlan | null;
  pickDone: boolean;
  dismissed: boolean;
  itemCount: number;
  unselectedCount: number;
}

export interface TodayState {
  plan: Result;
  week: V2WeekResponse;
  photos: PhotoView[];
  practices: Practice[];
  latestDetail: PracticeDetail | null;
  marks: PhotoMarks;
  skips: SkipState;
  /** 最近一份练习的练习纸正在准备时是它的 ID（等待中的页面要局部轮询）；否则 null。 */
  preparingPrintID: string | null;
}

export async function loadPhotos(ctx: WebContext, week: V2WeekResponse, marks: PhotoMarks): Promise<PhotoView[]> {
  return Promise.all(week.photos.map(async (photo, index) => {
    let job: RecognitionJob | null = null;
    try { job = await ctx.service.getJob(photo.jobId); } catch { job = null; }
    const flags = { pickDone: marks.pickDone.has(photo.jobId), dismissed: marks.dismissed.has(photo.jobId) };
    return {
      number: index + 1, jobId: photo.jobId, registeredAt: photo.registeredAt, job, state: photoState(job, flags), failure: photoFailurePlan(job),
      pickDone: flags.pickDone, dismissed: flags.dismissed, itemCount: photo.itemCount, unselectedCount: photo.unselectedCount,
    };
  }));
}

/** 动作在网页上去哪：GET 能到的页面（清单行、链接用）。 */
export function actionHref(action: NextStepAction): string {
  switch (action.kind) {
    case 'scan': case 'rescan': return '/s/#connect';
    case 'capture': case 'uploadPending': return '/s/capture';
    case 'openPick': return `/s/photos/${action.taskID}`;
    case 'materials': return '/s/materials';
    case 'choose': return '/s/choose';
    case 'why': case 'skipWhy': return `/s/why/${action.practiceID}`;
    case 'print': return `/s/print/${action.practiceID}`;
    case 'record': return `/s/record/${action.practiceID}`;
    case 'summary': return `/s/results/${action.practiceID}`;
    case 'skipShoot': case 'skipRecord': case 'goHome': return '/s/';
  }
}
