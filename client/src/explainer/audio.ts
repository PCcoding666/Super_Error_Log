/**
 * 讲解配音的加载与修剪。每句一条音频：fetch → AudioContext.decodeAudioData → 去掉首尾静音。
 * 修剪规则与原型 make.mjs trim() 一致：阈值 0.012，前面留 0.03 s、后面留 0.08 s；句间停顿由时间轴统一控制。
 */

export interface LoadedClip { lineId: string; buffer: AudioBuffer; duration: number }

const TRIM_THRESHOLD = 0.012;
const TRIM_KEEP_BEFORE = 0.03;
const TRIM_KEEP_AFTER = 0.08;

/** 去掉首尾静音（任一声道超过阈值就算有声），返回新的 AudioBuffer 和真实秒数。 */
export function trimBuffer(ctx: BaseAudioContext, buffer: AudioBuffer): AudioBuffer {
  const rate = buffer.sampleRate;
  const len = buffer.length;
  const channels: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c += 1) channels.push(buffer.getChannelData(c));
  const loud = (i: number): boolean => channels.some(data => Math.abs(data[i]!) >= TRIM_THRESHOLD);
  let a = 0;
  let b = len - 1;
  while (a < len && !loud(a)) a += 1;
  while (b > a && !loud(b)) b -= 1;
  a = Math.max(0, a - Math.round(TRIM_KEEP_BEFORE * rate));
  b = Math.min(len, b + Math.round(TRIM_KEEP_AFTER * rate));
  const frames = Math.max(0, b - a);
  const trimmed = ctx.createBuffer(buffer.numberOfChannels, Math.max(1, frames), rate);
  for (let c = 0; c < buffer.numberOfChannels; c += 1) {
    trimmed.copyToChannel(new Float32Array(channels[c]!.subarray(a, a + frames)), c);
  }
  return trimmed;
}

/** 按句子顺序加载全部配音；任何一句失败都抛错（播放器显示加载失败）。 */
export async function loadClips(ctx: BaseAudioContext, audio: Array<{ lineId: string; url: string }>): Promise<LoadedClip[]> {
  return Promise.all(audio.map(async ({ lineId, url }) => {
    const response = await fetch(url, { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`配音加载失败 HTTP ${response.status}`);
    const bytes = await response.arrayBuffer();
    const decoded = await ctx.decodeAudioData(bytes);
    const buffer = trimBuffer(ctx, decoded);
    return { lineId, buffer, duration: buffer.length / buffer.sampleRate };
  }));
}

/**
 * iOS Safari（17+）里 Web Audio API 默认走 ambient 会话，手机拨到静音模式时外放无声。
 * 在用户手势开始播放前切到 playback，表现与系统视频一致（忽略静音开关正常外放）。
 * 返回幂等的恢复函数：关闭或卸载播放器时必须恢复原会话类型（通常为 auto），
 * 否则同页「按一下说」录音（getUserMedia）在 playback 类别下可能无法采集麦克风。
 */
export function activatePlaybackAudioSession(...args: [nav?: unknown]): () => void {
  const nav = args.length > 0 ? args[0] : (typeof navigator !== 'undefined' ? navigator : undefined);
  if (!nav || (typeof nav !== 'object' && typeof nav !== 'function')) return () => {};
  try {
    const session = (nav as { audioSession?: { type?: string } | null }).audioSession;
    if (!session || typeof session !== 'object') return () => {};
    const previous = session.type;
    if (previous === 'playback') return () => {};
    session.type = 'playback';
    let restored = false;
    return () => {
      if (restored) return;
      restored = true;
      try {
        if (session.type === 'playback') session.type = previous ?? 'auto';
      } catch {
        // 受限环境静默忽略
      }
    };
  } catch {
    // 浏览器不支持 playback 枚举值或属性只读时不影响 AudioContext 正常播放
    return () => {};
  }
}
