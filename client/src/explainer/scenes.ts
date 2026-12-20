/**
 * 把讲解脚本的每个场景画成 DOM + 排好时间的动画（移植原型的组件与动效，去掉品牌与吉祥物）。
 * 场景类型：question（原题）/ steps（列式）/ options（选项判定）；只讲这道题怎么解，最后一句时底部亮出最终答案。
 * 所有脚本字符串都经 text.ts 的安全渲染（textContent / KaTeX MathML），绝不进 innerHTML。
 */
import type { ExplainerScene, ExplainerScript } from '../../../src/explainer/script';
import { renderDiagram } from './diagram';
import { createEngine, type Engine } from './engine';
import { appendCaption, appendFormula, appendRichText } from './text';
import { atTime, wordTime, type TimedLine, type Timeline } from './timeline';

const el = (tag: string, cls?: string, text?: string): HTMLElement => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const CHAPTER_LABELS: Record<ExplainerScene['type'], string> = { question: '速览', steps: '解题', options: '逐项分析', diagram: '画图分析', summary: '套路总结' };
const ACCENT = '#ff7a1a';

/** at 指向的那一句开始的时刻（找不到那一句时退回 at 的时刻）。 */
function lineStart(tl: Timeline, at: { line: string; word?: string }): number {
  return Math.min(atTime(tl, at), tl.byId[at.line]?.start ?? Infinity);
}

export function buildStage(root: HTMLElement, script: ExplainerScript, tl: Timeline): Engine {
  const engine = createEngine();
  root.textContent = '';

  // ---------- 页面骨架：进度条（最顶）→ 章节胶囊 → 白卡片 → 字幕 → 答案条 ----------
  const progress = el('div', 'progress');
  const progressBar = el('i');
  progress.appendChild(progressBar);
  const pills = el('nav', 'pills');
  const card = el('main', 'card');
  const stage = el('div', 'stage');
  card.appendChild(stage);
  const captions = el('div', 'captions');
  const noteBox = el('div', 'note');
  root.append(progress, pills, card, captions, noteBox);

  // 章节胶囊：按场景类型去重（保持顺序）。
  const chapters: Array<{ label: string; at: string }> = [];
  for (const scene of script.scenes) {
    const label = CHAPTER_LABELS[scene.type];
    if (!chapters.some(c => c.label === label)) chapters.push({ label, at: scene.from });
  }
  const pillEls = chapters.map(c => { const p = el('span', 'pill', c.label); pills.appendChild(p); return p; });
  const starts = chapters.map(c => (tl.byId[c.at]?.start ?? 0) - 0.25);
  pillEls.forEach((p, i) => {
    engine.anim(p, [{ backgroundColor: 'rgba(47,42,36,.08)', color: '#8a8177' }, { backgroundColor: ACCENT, color: '#fff' }], starts[i]!, 0.3);
    if (i + 1 < pillEls.length) engine.anim(p, [{ backgroundColor: ACCENT, color: '#fff' }, { backgroundColor: 'rgba(47,42,36,.16)', color: '#5f574d' }], starts[i + 1]!, 0.3);
  });
  engine.anim(progressBar, [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], 0, tl.total, 'linear');

  // ---------- 字幕：一句一条，只在标点处换行，**加粗** 高亮 ----------
  tl.lines.forEach((line, i) => {
    const next = tl.lines[i + 1];
    const cap = el('div', 'cap');
    const span = el('span');
    appendCaption(span, line.sub);
    cap.appendChild(span);
    captions.appendChild(cap);
    // #359：极短句（<0.11s）的渐入/渐隐必须在 line.end 前收完，否则停在提问处会把上句半渐隐的字幕冻在当前问题后面。
    // 渐隐起点收进 next.end - 0.13（0.12s 时长恰在 next.end 前 0.01s 收完）；渐入仅对极短句缩短。
    // 时间轴保证句间 ≥0.2s，故渐隐仍晚于本句渐入结束（单调）；正常长度字幕时序不变。
    const out = next && next.start - line.end < 0.9 ? Math.min(next.start - 0.02, next.end - 0.13) : line.end + 0.35;
    engine.anim(cap, [{ opacity: 0, transform: 'translateY(14px) scale(.97)' }, { opacity: 1, transform: 'none' }], line.start - 0.06, Math.min(0.16, line.end - line.start + 0.05), 'out');
    engine.anim(cap, [{ opacity: 1 }, { opacity: 0 }], out, 0.12, 'linear');
  });

  // ---------- 答案条：最后一句开口时亮出最终答案（script.answer 已和 AI 解答核对过） ----------
  const answerBar = (t: number, text: string): void => {
    const sticky = el('div', 'sticky');
    sticky.appendChild(el('em', undefined, '答案'));
    const span = el('span');
    appendRichText(span, text);
    sticky.appendChild(span);
    noteBox.appendChild(sticky);
    engine.anim(sticky, [{ opacity: 0, transform: 'translateY(40px) scale(.9)' }, { opacity: 1, transform: 'none' }], t, 0.45, 'pop');
  };

  // ---------- 场景 ----------
  const sceneEl = (t0: number, t1: number | null, cls = ''): HTMLElement => {
    const s = el('section', `scene ${cls}`.trim());
    stage.appendChild(s);
    if (t0 > 0.05) engine.show(s, t0, { dur: 0.5, y: 60 });
    else engine.anim(s, [{ opacity: 0 }, { opacity: 1 }], 0, 0.25);
    if (t1 !== null) engine.hide(s, t1, { dur: 0.35, y: -50 });
    return s;
  };
  const wSafe = (line: TimedLine, needle: string, fallback: number): number =>
    line.say.includes(needle) ? wordTime(tl, line.id, needle) : fallback;

  script.scenes.forEach((scene, i) => {
    const first = tl.byId[scene.from];
    if (!first) return;
    const next = script.scenes[i + 1];
    const t0 = Math.max(0, first.start - 0.3);
    const t1 = next ? (tl.byId[next.from]?.start ?? first.end) - 0.3 : null;

    if (scene.type === 'question') {
      const s = sceneEl(t0, t1);
      const qcard = el('div', 'qcard');
      qcard.appendChild(el('span', 'tag', '原题'));
      const p = el('p');
      const markEls: HTMLElement[] = [];
      if (scene.mark && scene.stem.includes(scene.mark)) {
        scene.stem.split(scene.mark).forEach((part, j) => {
          if (j > 0) { const mk = el('span', 'mk'); appendRichText(mk, scene.mark!); p.appendChild(mk); markEls.push(mk); }
          appendRichText(p, part);
        });
      } else appendRichText(p, scene.stem);
      qcard.appendChild(p);
      if (scene.options?.length) {
        const opts = el('ol', 'opts');
        for (const opt of scene.options) {
          const li = el('li');
          li.appendChild(el('b', undefined, opt.label.endsWith('.') ? opt.label : `${opt.label}.`));
          const span = el('span');
          appendRichText(span, opt.text);
          li.appendChild(span);
          opts.appendChild(li);
        }
        qcard.appendChild(opts);
      }
      s.appendChild(qcard);
      engine.show(qcard, t0 + 0.05);
      if (scene.mark && markEls.length) {
        const t = wSafe(first, scene.mark, first.start + 0.3);
        for (const mk of markEls) engine.mark(mk, t, 0.6);
      }
    } else if (scene.type === 'steps') {
      const s = sceneEl(t0, t1, 'mid');
      const solve = el('div', 'solve');
      if (scene.title) { const title = el('div', 'g-title', scene.title); solve.appendChild(title); engine.show(title, first.start); }
      scene.rows.forEach((row, j) => {
        const r = el('div', j === 0 ? 'r1' : 'r2');
        if (row.tex !== undefined) appendFormula(r, row.tex, true);
        if (row.text !== undefined) appendRichText(r, row.text);
        solve.appendChild(r);
        // 推导行在它那一句开口时出现（和字幕同步），不等念到句中的词，免得卡片空着。
        engine.show(r, lineStart(tl, row.at), { y: 24 });
      });
      if (scene.result) {
        const answer = el('div', 'answer');
        const ans = el('div', 'ans');
        appendRichText(ans, scene.result.text);
        answer.appendChild(ans);
        solve.appendChild(answer);
        engine.stamp(ans, atTime(tl, scene.result.at), { rot: -6 });
      }
      s.appendChild(solve);
    } else if (scene.type === 'options') {
      const s = sceneEl(t0, t1, 'mid');
      for (const item of scene.items) {
        const block = el('div', 'optblock');
        const chip = el('div', 'optchip');
        chip.appendChild(el('b', undefined, item.label));
        const span = el('span');
        appendRichText(span, item.text);
        chip.appendChild(span);
        const verdict = el('div', `verdict ${item.ok ? 'good' : 'bad'}`, `${item.label} ${item.ok ? '✓' : '✗'}`);
        const reason = el('p', 'optreason');
        appendRichText(reason, item.reason);
        block.append(chip, verdict, reason);
        s.appendChild(block);
        // 选项条在那一句开口时出现；对错章和理由落在关键词上。
        const t = atTime(tl, item.at);
        const shown = lineStart(tl, item.at);
        engine.show(chip, shown, { y: 20 });
        engine.stamp(verdict, Math.max(t, shown + 0.3), { rot: -8 });
        engine.show(reason, Math.max(t, shown + 0.3) + 0.15, { y: 10 });
      }
    } else if (scene.type === 'diagram') {
      const s = sceneEl(t0, t1, 'diagram-scene');
      // #331：标题标明小问——title 不以 part 开头就补在前面（复核：恰好含 label 文本但不在开头时仍要标小问）。
      const titleText = scene.part && !(scene.title ?? '').startsWith(scene.part) ? `${scene.part} ${scene.title ?? ''}`.trim() : scene.title;
      if (titleText) { const title = el('div', 'g-title', titleText); s.appendChild(title); engine.show(title, first.start); }
      const box = el('div', 'diagram-box');
      const svg = renderDiagram(scene.diagram, engine, tl, first.start);
      box.appendChild(svg);
      s.appendChild(box);
      engine.show(box, t0 + 0.05, { y: 16 });
      if (scene.rows?.length || scene.result) {
        const solve = el('div', 'solve diagram-solve');
        scene.rows?.forEach((row, j) => {
          const r = el('div', j === 0 ? 'r1' : 'r2');
          if (row.tex !== undefined) appendFormula(r, row.tex, true);
          if (row.text !== undefined) appendRichText(r, row.text);
          solve.appendChild(r);
          engine.show(r, lineStart(tl, row.at), { y: 20 });
        });
        if (scene.result) {
          const answer = el('div', 'answer');
          const ans = el('div', 'ans');
          appendRichText(ans, scene.result.text);
          answer.appendChild(ans);
          solve.appendChild(answer);
          engine.stamp(ans, atTime(tl, scene.result.at), { rot: -6 });
        }
        s.appendChild(solve);
      }
    } else if (scene.type === 'summary') {
      const s = sceneEl(t0, t1, 'summary-scene');
      const title = el('div', 'g-title', scene.title || '套路与知识点总结');
      s.appendChild(title);
      engine.show(title, first.start);

      const patSec = el('div', 'sum-sec');
      patSec.appendChild(el('div', 'sum-head pat', '解题套路'));
      scene.patterns.forEach(p => {
        const card = el('div', 'sum-card pat');
        const trig = el('div', 'sum-trig');
        appendRichText(trig, p.trigger);
        const arrow = el('div', 'sum-arrow', '→');
        const act = el('div', 'sum-act');
        appendRichText(act, p.action);
        card.append(trig, arrow, act);
        patSec.appendChild(card);
        engine.show(card, lineStart(tl, p.at), { y: 20 });
      });
      s.appendChild(patSec);

      const knSec = el('div', 'sum-sec');
      knSec.appendChild(el('div', 'sum-head kn', '对应知识点'));
      scene.knowledge.forEach(k => {
        const card = el('div', 'sum-card kn');
        const path = el('div', 'sum-path');
        const ch = el('span', 'sum-ch');
        appendRichText(ch, k.chapter);
        const pt = el('span', 'sum-pt');
        appendRichText(pt, k.point);
        path.append(ch, el('span', 'sum-sep', '▸'), pt);
        const role = el('div', 'sum-role');
        appendRichText(role, k.role);
        card.append(path, role);
        knSec.appendChild(card);
        engine.show(card, lineStart(tl, k.at), { y: 20 });
      });
      s.appendChild(knSec);
    }
  });

  const last = tl.lines[tl.lines.length - 1];
  if (last) answerBar(last.start, script.answer);

  fitWidths(root);
  engine.finalize();
  engine.seek(0);
  return engine;
}

/** 公式行、结论放不下一行时整体缩小字号（最多缩到原来的 50%），不溢出卡片，也不折行。 */
const FIT_SELECTOR = '.solve .r1, .solve .r2, .solve .ans';
export function fitWidths(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>(FIT_SELECTOR).forEach(node => {
    const available = node.parentElement?.clientWidth ?? 0;
    if (!available) return;
    const base = parseFloat(getComputedStyle(node).fontSize);
    if (!base) return;
    let size = base;
    while (node.scrollWidth > available && size > base * 0.5) {
      size -= 2;
      node.style.fontSize = `${size}px`;
    }
  });
}
