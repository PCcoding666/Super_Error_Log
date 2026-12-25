/**
 * #393：录入页「什么时候再读一次列表」的调度。
 *
 * 旧实现是 busy 时无条件 setInterval(reload, 3000)：上一份 GET 还没回来（慢读约 8 秒）下一 tick 又发，
 * useLoad 按 generation 丢弃过期结果，于是每一份响应都被更晚的 tick 作废，busy 永远不清，
 * 越积越多的读请求还和串行上传的 POST 抢带宽，最终超时。这里把调度收进一个可单测的小控制器：
 *
 * - 任何一份读在途（首屏 / 换筛选 / 学生动作触发的显式 reload）时，定时刷新让路，绝不叠加；
 * - 串行上传阶段（queued / preparing / uploading，哪怕只剩一张）定时刷新让路给 POST；
 *   backoff / failed 不算占线，早已传完、还没进列表的照片不会在重试间隙被饿死；
 * - 上传拿到回执（uploadSettled）要一份新读：线路空闲立即读；否则记一个「待新读」，
 *   等上传阶段结束 / busy 变化 / 下一个 tick 补上，且只补一份——多张回执、busy 抖动、
 *   一份长响应期间都不会叠出重复读。若列表已含新照片（服务器找题特别快）busy 转 false，待新读直接作废；
 * - 页面在后台（hidden）时不做定时刷新，回到前台（foreground）按需补一份；卸载（dispose）后绝不再读。
 *
 * 学生动作（重试 / 删除 / 加入 / 完成）仍直接调 reload，本控制器不拦它们，只约束「定时」刷新。
 * 约定：deps.reload 必须走同一个会上报 loadStarted / loadEnded 的加载包装（见 IntakePage 的 useLoad），
 * 这样控制器才能数清在途的读。控制器自己触发的读也经这条包装，因此不会在一份读在途时再发第二份。
 */

export interface IntakeRefreshState {
  /** 列表 / 上传是否仍在忙（data.busy || uploading || awaitingUpload），决定是否保持轮询。 */
  busy: boolean;
  /** 串行上传是否占线（queued / preparing / uploading）。backoff / failed 不算。 */
  sending: boolean;
}

export interface IntakeRefreshDeps {
  reload: () => Promise<void>;
  /** 定时刷新间隔，默认 3000ms。 */
  intervalMs?: number;
  /** 页面是否在后台。默认读 document.visibilityState；node 单测里注入。 */
  hidden?: () => boolean;
}

const defaultHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden';

export class IntakeRefresh {
  private busy = false;
  private sending = false;
  private inFlight = 0;
  private pendingFresh = false;
  private disposed = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly intervalMs: number;
  private readonly hidden: () => boolean;

  constructor(private readonly deps: IntakeRefreshDeps) {
    this.intervalMs = deps.intervalMs ?? 3000;
    this.hidden = deps.hidden ?? defaultHidden;
  }

  /** 页面每次渲染后同步 busy / sending。StrictMode 重挂载会再调一次，这里顺带解除 dispose。 */
  update(state: IntakeRefreshState): void {
    this.disposed = false;
    this.busy = state.busy;
    this.sending = state.sending;
    if (this.busy) this.startTimer();
    else { this.stopTimer(); this.pendingFresh = false; }
    this.flush();
  }

  /** 一份读开始（首屏 / 筛选 / 显式 / 定时都算）。 */
  loadStarted(): void { this.inFlight += 1; }

  /** 一份读结束。只减计数；补读交给 update / tick，避免在 useLoad 落数据前抢跑 generation。 */
  loadEnded(): void { this.inFlight = Math.max(0, this.inFlight - 1); }

  /** 一张照片拿到服务器回执：要一份新读。空闲立即读，否则记一份待补。 */
  uploadSettled(): void {
    if (this.disposed) return;
    this.pendingFresh = true;
    this.flush();
  }

  /** 回到前台：空闲就立即补一份，不等下一个 tick。 */
  foreground(): void {
    if (!this.canReadNow()) return;
    this.pendingFresh = false;
    void this.deps.reload();
  }

  /** 卸载：停表、清待补，之后任何回调都不再触发读。 */
  dispose(): void {
    this.disposed = true;
    this.stopTimer();
    this.pendingFresh = false;
  }

  private canReadNow(): boolean {
    return !this.disposed && this.busy && this.inFlight === 0 && !this.sending && !this.hidden();
  }

  /** 有待新读且线路空闲就补一份；busy 已转 false 则作废。只补一份，天然去重。 */
  private flush(): void {
    if (!this.pendingFresh) return;
    if (!this.busy) { this.pendingFresh = false; return; }
    if (!this.canReadNow()) return;
    this.pendingFresh = false;
    void this.deps.reload();
  }

  private startTimer(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => { this.tick(); }, this.intervalMs);
  }

  private stopTimer(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    if (!this.canReadNow()) return;
    this.pendingFresh = false;
    void this.deps.reload();
  }
}

export function createIntakeRefresh(deps: IntakeRefreshDeps): IntakeRefresh {
  return new IntakeRefresh(deps);
}