import { formatInlinePlain } from './markdownMath.js';
import type { At, DiagramSpec, ExplainerScene, ExplainerScript } from './types.js';

export interface TimedLine { id: string; say: string; sub: string; start: number; end: number }
export interface Timeline { total: number; lines: TimedLine[]; byId: Record<string, TimedLine> }

const round3 = (n: number): number => +n.toFixed(3);
const CHAPTER_LABELS: Record<ExplainerScene['type'], string> = {
  question: '速览',
  steps: '解题',
  options: '逐项分析',
  diagram: '画图分析',
  summary: '套路总结',
};

/** 音频尚未加载完时的句长估算（约 4.4 字/秒，最短 0.8s）。 */
export function estimateLineDurations(script: ExplainerScript): number[] {
  return script.lines.map(line => {
    const chars = [...line.say.replace(/[\s，。！？、：；“”"（）]/g, '')].length;
    return round3(Math.max(0.8, chars / 4.4));
  });
}

export function buildTimeline(script: ExplainerScript, durations: number[]): Timeline {
  const sceneStarts = new Set(script.scenes.map(scene => scene.from));
  let t = 0.45;
  const lines: TimedLine[] = script.lines.map((line, i) => {
    if (i > 0 && sceneStarts.has(line.id)) t += 0.35;
    const start = t;
    const end = start + (durations[i] ?? 0.8);
    t = end + 0.2;
    return { id: line.id, say: line.say, sub: line.sub, start: round3(start), end: round3(end) };
  });
  const byId: Record<string, TimedLine> = {};
  for (const line of lines) byId[line.id] = line;
  return { total: round3(t + 2.4), lines, byId };
}

export function lineAt(tl: Timeline, t: number): TimedLine | null {
  for (const line of tl.lines) {
    if (t >= line.start && t < line.end) return line;
  }
  return null;
}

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

export function atTime(tl: Timeline, at: At): number {
  const line = tl.byId[at.line];
  if (!line) return 0;
  return at.word && line.say.includes(at.word) ? wordTime(tl, at.line, at.word) : line.start;
}

function lineStart(tl: Timeline, at: At): number {
  return Math.min(atTime(tl, at), tl.byId[at.line]?.start ?? Infinity);
}

export interface EvaluatedPill { label: string; state: 'pending' | 'active' | 'done' }

export interface EvaluatedSceneView {
  type: ExplainerScene['type'];
  title?: string;
  stem?: string;
  options?: Array<{ label: string; text: string }>;
  rows?: Array<{ text: string; visible: boolean }>;
  result?: { text: string; visible: boolean };
  optionItems?: Array<{ label: string; text: string; ok: boolean; reason: string; chipVisible: boolean; verdictVisible: boolean; reasonVisible: boolean }>;
  diagram?: { spec: DiagramSpec; sceneStart: number };
  patterns?: Array<{ trigger: string; action: string; visible: boolean }>;
  knowledge?: Array<{ chapter: string; point: string; role: string; visible: boolean }>;
}

export interface ExplainerFrame {
  t: number;
  total: number;
  progressRatio: number;
  pills: EvaluatedPill[];
  caption: string;
  showAnswerBar: boolean;
  answerText: string;
  scene: EvaluatedSceneView | null;
}

export function evaluateExplainerFrame(script: ExplainerScript, tl: Timeline, rawT: number): ExplainerFrame {
  const t = Math.max(0, Math.min(tl.total, rawT));
  const chapters: Array<{ label: string; at: string }> = [];
  for (const scene of script.scenes) {
    const label = CHAPTER_LABELS[scene.type];
    if (!chapters.some(c => c.label === label)) chapters.push({ label, at: scene.from });
  }
  const starts = chapters.map(c => (tl.byId[c.at]?.start ?? 0) - 0.25);
  const pills: EvaluatedPill[] = chapters.map((c, i) => {
    const s = starts[i] ?? 0;
    const nextS = starts[i + 1];
    if (t < s) return { label: c.label, state: 'pending' };
    if (nextS !== undefined && t >= nextS) return { label: c.label, state: 'done' };
    return { label: c.label, state: 'active' };
  });

  let caption = '';
  for (let i = 0; i < tl.lines.length; i += 1) {
    const line = tl.lines[i]!;
    const next = tl.lines[i + 1];
    const out = next && next.start - line.end < 0.9 ? next.start - 0.02 : line.end + 0.35;
    if (t >= line.start - 0.06 && t <= out) {
      caption = formatInlinePlain(line.sub);
      break;
    }
  }

  let activeScene: ExplainerScene | null = null;
  let activeIndex = -1;
  for (let i = 0; i < script.scenes.length; i += 1) {
    const sc = script.scenes[i]!;
    const first = tl.byId[sc.from];
    if (!first) continue;
    const t0 = i === 0 ? 0 : Math.max(0, first.start - 0.3);
    const next = script.scenes[i + 1];
    const t1 = next ? (tl.byId[next.from]?.start ?? first.end) - 0.3 : tl.total + 1;
    if (t >= t0 && t < t1) {
      activeScene = sc;
      activeIndex = i;
      break;
    }
  }
  if (!activeScene && script.scenes.length > 0) {
    activeScene = script.scenes[script.scenes.length - 1]!;
    activeIndex = script.scenes.length - 1;
  }

  let sceneView: EvaluatedSceneView | null = null;
  if (activeScene) {
    const first = tl.byId[activeScene.from];
    const sceneStart = first?.start ?? 0;
    if (activeScene.type === 'question') {
      sceneView = {
        type: 'question',
        stem: formatInlinePlain(activeScene.stem),
        options: activeScene.options?.map(o => ({ label: o.label.endsWith('.') ? o.label : `${o.label}.`, text: formatInlinePlain(o.text) })),
      };
    } else if (activeScene.type === 'steps') {
      sceneView = {
        type: 'steps',
        title: activeScene.title,
        rows: activeScene.rows.map(r => ({
          text: formatInlinePlain(r.tex ? `$${r.tex}$` : r.text ?? ''),
          visible: t >= lineStart(tl, r.at),
        })),
        result: activeScene.result ? { text: formatInlinePlain(activeScene.result.text), visible: t >= atTime(tl, activeScene.result.at) } : undefined,
      };
    } else if (activeScene.type === 'options') {
      sceneView = {
        type: 'options',
        optionItems: activeScene.items.map(item => {
          const shown = lineStart(tl, item.at);
          const verdictT = Math.max(atTime(tl, item.at), shown + 0.3);
          return {
            label: item.label,
            text: formatInlinePlain(item.text),
            ok: item.ok,
            reason: formatInlinePlain(item.reason),
            chipVisible: t >= shown,
            verdictVisible: t >= verdictT,
            reasonVisible: t >= verdictT + 0.15,
          };
        }),
      };
    } else if (activeScene.type === 'diagram') {
      sceneView = {
        type: 'diagram',
        title: activeScene.title,
        diagram: { spec: activeScene.diagram, sceneStart },
        rows: activeScene.rows?.map(r => ({
          text: formatInlinePlain(r.tex ? `$${r.tex}$` : r.text ?? ''),
          visible: t >= lineStart(tl, r.at),
        })),
        result: activeScene.result ? { text: formatInlinePlain(activeScene.result.text), visible: t >= atTime(tl, activeScene.result.at) } : undefined,
      };
    } else if (activeScene.type === 'summary') {
      sceneView = {
        type: 'summary',
        title: activeScene.title,
        patterns: activeScene.patterns.map(p => ({ trigger: formatInlinePlain(p.trigger), action: formatInlinePlain(p.action), visible: t >= lineStart(tl, p.at) })),
        knowledge: activeScene.knowledge.map(k => ({ chapter: k.chapter, point: k.point, role: formatInlinePlain(k.role), visible: t >= lineStart(tl, k.at) })),
      };
    }
  }

  const lastLine = tl.lines[tl.lines.length - 1];
  const answerAt = lastLine ? lastLine.start : Math.max(0, tl.total - 3);
  const showAnswerBar = !!script.answer && activeIndex >= 0 && t >= answerAt;

  return {
    t,
    total: tl.total,
    progressRatio: tl.total > 0 ? Math.min(1, t / tl.total) : 0,
    pills,
    caption,
    showAnswerBar,
    answerText: formatInlinePlain(script.answer),
    scene: sceneView,
  };
}
