/**
 * 「我的笔记」串行保存器（#302，沿用 #286 的独立笔记区域）。
 *
 * 学生停笔 1 秒、失焦、语音追加或点「重试」都走 flush：一次只发一个请求，按顺序存。
 * 每次编辑递增一个版本号；响应必须同时匹配题目 ID、编辑版本和最新草稿才更新状态，
 * 旧响应绝不把新草稿标为已保存、也不覆盖输入框里的文字（文字只由学生编辑驱动）。
 * 同一版本的失焦 / 定时器 / 重试合并成一次尝试；失败后保留草稿，重试取最新原文，不用先改字。
 * 离页（含切到另一题）时对尚未提交或已明确失败的最新草稿最多补发一次，已排队或在途的不再发。
 * 不做本地持久化，不跨设备保留草稿。
 */

export type RemarkStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'failed';

export const REMARK_DEBOUNCE_MS = 1000;

export interface RemarkSaverOptions {
  /** 提交一道题的笔记原文，返回服务器确认存下的文字。 */
  save: (id: string, text: string) => Promise<{ remark: { text: string } }>;
  onStatus: (status: RemarkStatus) => void;
  debounceMs?: number;
}

interface Attempt { id: string; version: number; text: string }

export class RemarkSaver {
  private id = '';
  private version = 0;
  private savedVersion = 0;
  private latest = '';
  private saved: string | null = '';
  private status: RemarkStatus = 'idle';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Attempt | null = null;
  private queued: Attempt | null = null;
  private readonly pending = new Set<Attempt>();
  private chain: Promise<void> = Promise.resolve();
  private readonly save: RemarkSaverOptions['save'];
  private readonly onStatus: RemarkSaverOptions['onStatus'];
  private readonly debounceMs: number;

  constructor(options: RemarkSaverOptions) {
    this.save = options.save;
    this.onStatus = options.onStatus;
    this.debounceMs = options.debounceMs ?? REMARK_DEBOUNCE_MS;
  }

  /** 当前草稿原文（语音追加、重试都取它）。 */
  get latestText(): string { return this.latest; }

  /**
   * 绑定一道题。同一题的 refetch / 重渲染返回 false，不覆盖学生正在编辑的草稿；
   * 换题时先按离页规则把旧题草稿补发一次，再重置为新题的服务器原文。返回是否真的换了绑定。
   */
  bind(id: string, text: string): boolean {
    if (this.id === id) return false;
    // 已排队的请求仍保留自己的题目与快照，不让新题改写它。
    this.leave();
    this.queued = null;
    this.id = id;
    this.version += 1;
    this.savedVersion = this.version;
    this.latest = text;
    // 从甲换到乙再回来时，刚读到的甲题可能先于旧写入。只在学生继续编辑时重新确认。
    this.saved = [...this.pending].some(attempt => attempt.id === id) ? null : text;
    this.setStatus('idle');
    return true;
  }

  /** 学生打字 / 删除 / 语音追加：草稿立即生效，状态马上改「未保存」，停笔后再存。 */
  edit(text: string): void {
    this.latest = text;
    this.version += 1;
    this.setStatus('dirty');
    if (this.queued) Object.assign(this.queued, this.snapshot());
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, this.debounceMs);
  }

  /** 失焦、停笔定时器、重试、语音追加后的立即保存都走这里；同一版本只合并成一次尝试。 */
  flush(): void {
    this.clearTimer();
    if (!this.id || this.queued || this.status === 'idle' || this.status === 'saved') return;
    const active = this.inFlight?.id === this.id;
    if (active && this.inFlight?.version === this.version) return;
    // 旧请求可能稍后才写入。即使学生已改回原文，也要在它完成后再核对。
    if (!active && this.latest === this.saved) {
      if (this.status === 'dirty') this.setStatus('saved');
      return;
    }
    const attempt = this.snapshot();
    this.queued = attempt;
    this.pending.add(attempt);
    this.chain = this.chain.then(async () => {
      if (this.queued === attempt) this.queued = null;
      try { await this.run(attempt); } finally { this.pending.delete(attempt); }
    });
  }

  leave(): void { this.flush(); }

  private clearTimer(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  private snapshot(): Attempt { return { id: this.id, version: this.version, text: this.latest }; }

  /** 响应只有在题目、版本、最新草稿三者都匹配时才能更新状态。 */
  private matches(attempt: Attempt): boolean {
    return attempt.id === this.id && attempt.version === this.version && attempt.text === this.latest;
  }

  private async run(attempt: Attempt): Promise<void> {
    // 排队期间学生又把文字改回已存下的内容，就不必再发。
    if (this.matches(attempt) && attempt.text === this.saved) {
      this.setStatus('saved');
      return;
    }
    this.inFlight = attempt;
    if (this.matches(attempt)) this.setStatus('saving');
    try {
      const result = await this.save(attempt.id, attempt.text);
      // 只认本题、且不早于已确认版本的响应，旧响应不能回退已存内容。
      if (attempt.id === this.id && attempt.version >= this.savedVersion) {
        this.saved = result.remark.text;
        this.savedVersion = attempt.version;
      }
      if (this.matches(attempt)) this.setStatus('saved');
    } catch {
      // 丢失响应无法证明写入失败，不再把旧的本地副本当成服务器现值。
      if (attempt.id === this.id && attempt.version >= this.savedVersion) this.saved = null;
      if (this.matches(attempt)) this.setStatus('failed');
    } finally {
      this.inFlight = null;
    }
  }

  private setStatus(status: RemarkStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.onStatus(status);
  }
}
