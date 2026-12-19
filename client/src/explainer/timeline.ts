/**
 * 讲解视频的时间轴（纯函数，不碰 DOM、不碰音频设备）。
 * 规则与原型 make.mjs「2. 时间轴」完全一致：
 * - 第一句 0.45 s 开始；句间 0.2 s；
 * - 每个场景的第一句（第一个场景除外）前再多 0.35 s；
 * - 两种模式共用同一条时间轴，交互模式只把配音排到下一个提问结束；
 * - 总时长 = 最后一句结束后的间隙 + 2.4 s。
 * 时长用每句配音去掉首尾静音后的真实秒数。
 */
import type { ExplainerScript } from '../../../src/explainer/script.js';

export interface TimedLine { id: string; say: string; sub: string; start: number; end: number }
export interface Timeline { total: number; lines: TimedLine[]; byId: Record<string, TimedLine> }

const round3 = (n: number): number => +n.toFixed(3);

/** durations 与 script.lines 一一对应（每句配音的真实秒数）。 */
export function buildTimeline(script: ExplainerScript, durations: number[]): Timeline {
  const sceneStarts = new Set(script.scenes.map(scene => scene.from));
  let t = 0.45;
  const lines: TimedLine[] = script.lines.map((line, i) => {
    if (i > 0 && sceneStarts.has(line.id)) t += 0.35;
    const start = t;
    const end = start + (durations[i] ?? 0);
    t = end + 0.2;
    return { id: line.id, say: line.say, sub: line.sub, start: round3(start), end: round3(end) };
  });
  const byId: Record<string, TimedLine> = {};
  for (const line of lines) byId[line.id] = line;
  return { total: round3(t + 2.4), lines, byId };
}

/** t 时刻正在念的那一句（ start ≤ t < end ）；在间隙 / 开头 / 结尾返回 null。 */
export function lineAt(tl: Timeline, t: number): TimedLine | null {
  for (const line of tl.lines) if (t >= line.start && t < line.end) return line;
  return null;
}

export interface ScheduledClip { lineId: string; when: number; offset: number }

export interface ThinkingPoint { start: number; end: number; hint: string }

/** 新讲稿显式标出提问句。老视频优先用原有问句，没有问句时只在读题结束后停一次。 */
export function thinkingPoints(script: ExplainerScript, tl: Timeline): ThinkingPoint[] {
  const candidates = script.lines.slice(0, -1);
  const marked = candidates.filter(line => line.hint);
  if (marked.length) return marked.map(line => ({ start: tl.byId[line.id]!.start, end: tl.byId[line.id]!.end, hint: line.hint! }));
  const questions = candidates.filter(line => /[?？]$/.test(line.say.trim()));
  const intro = script.scenes[0];
  const next = script.scenes[1]?.from;
  const lastIntro = candidates[script.lines.findIndex(line => line.id === next) - 1];
  const stops = questions.length ? questions : lastIntro ? [lastIntro] : [];
  return stops.map(line => ({
    start: tl.byId[line.id]!.start,
    end: tl.byId[line.id]!.end,
    hint: line === lastIntro && intro?.type === 'question' && intro.mark
      ? '看看标出的条件能帮你确定哪个量。' : '从要求的量往回想一步，还缺哪个条件或关系？',
  }));
}

/**
 * 从时间轴 t 处开始播放时，每句配音怎么排：
 * - 已念完的（end ≤ t）不排；
 * - 还没开始的排在 when = start - t 秒后，从头播（offset 0）；
 * - 正念到一半的立刻播（when 0），从 offset = t - start 秒处接着播。
 * when 是相对「现在」的秒数（调用方换算成 AudioContext 的绝对时间）。
 */
export function playbackPlan(tl: Timeline, t: number, until = tl.total): ScheduledClip[] {
  const clips: ScheduledClip[] = [];
  for (const line of tl.lines) {
    if (line.start >= until) break;
    if (line.end <= t) continue;
    if (line.start >= t) clips.push({ lineId: line.id, when: round3(line.start - t), offset: 0 });
    else clips.push({ lineId: line.id, when: 0, offset: round3(t - line.start) });
  }
  return clips;
}

/** 某个词在这句话里被念到的时刻：按字数估计，标点按停顿加权（与原型 engine.js wordTime 一致）。 */
function weightOf(ch: string): number {
  if (/[，、；：]/.test(ch)) return 1.3;
  if (/[。！？]/.test(ch)) return 1.9;
  if (/\s/.test(ch)) return 0.15;
  if (/[A-Za-z]/.test(ch)) return 0.7;
  if (/[0-9]/.test(ch)) return 0.8;
  return 1;
}

export function wordTime(tl: Timeline, id: string, needle: string, offset = 0): number {
  const line = tl.byId[id];
  if (!line) return 0;
  const idx = line.say.indexOf(needle);
  if (idx < 0) return line.start + offset;
  let before = 0;
  let total = 0;
  [...line.say].forEach((ch, i) => {
    const w = weightOf(ch);
    total += w;
    if (i < idx) before += w;
  });
  return line.start + (line.end - line.start) * (before / total) + offset;
}

/** at（某句 + 可选的词）对应的秒数；词不在那句里时退回句子开头。 */
export function atTime(tl: Timeline, at: { line: string; word?: string }): number {
  const line = tl.byId[at.line];
  if (!line) return 0;
  return at.word && line.say.includes(at.word) ? wordTime(tl, at.line, at.word) : line.start;
}
