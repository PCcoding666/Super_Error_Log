/**
 * 把讲解脚本的每个场景画成 DOM + 排好时间的动画（移植原型的组件与动效，去掉品牌与吉祥物）。
 * 场景类型：question（原题）/ steps（列式）/ options（选项判定）/ traps（避坑）/ challenge（小挑战）/ ending（3 天后）。
 * 所有脚本字符串都经 text.ts 的安全渲染（textContent / KaTeX MathML），绝不进 innerHTML。
 */
import type { ExplainerScene, ExplainerScript } from '../../../src/explainer/script';
import { createEngine, type Engine } from './engine';
import { appendCaption, appendFormula, appendRichText } from './text';
import { atTime, wordTime, type TimedLine, type Timeline } from './timeline';

const el = (tag: string, cls?: string, text?: string): HTMLElement => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
/** 只用于不含任何脚本字符串的固定骨架（SVG 等）。 */
const staticSVG = (markup: string): Element => {
  const t = document.createElement('template');
  t.innerHTML = markup;
  return t.content.firstElementChild!;
};

const CHAPTER_LABELS: Record<ExplainerScene['type'], string> = {
  question: '钩子', steps: '讲解', options: '选项', traps: '避坑', challenge: '小挑战', ending: '3 天后',
};
const ACCENT = '#ff7a1a';

/** at 指向的那一句开始的时刻（找不到那一句时退回 at 的时刻）。 */
function lineStart(tl: Timeline, at: { line: string; word?: string }): number {
  return Math.min(atTime(tl, at), tl.byId[at.line]?.start ?? Infinity);
}

export function buildStage(root: HTMLElement, script: ExplainerScript, tl: Timeline): Engine {
  const engine = createEngine();
  root.textContent = '';

  // ---------- 页面骨架：进度条（最顶）→ 章节胶囊 → 白卡片 → 字幕 → 便利贴 ----------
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
    const out = next && next.start - line.end < 0.9 ? next.start - 0.02 : line.end + 0.35;
    engine.anim(cap, [{ opacity: 0, transform: 'translateY(14px) scale(.97)' }, { opacity: 1, transform: 'none' }], line.start - 0.06, 0.16, 'out');
    engine.anim(cap, [{ opacity: 1 }, { opacity: 0 }], out, 0.12, 'linear');
  });

  // ---------- 倒计时（pause 句之后，让学生自己想 3 秒） ----------
  const countdown = (t: number, label: string): void => {
    const box = el('div', 'countdown');
    box.appendChild(staticSVG('<svg viewBox="0 0 120 120"><circle class="track" cx="60" cy="60" r="50"/><circle class="ring" cx="60" cy="60" r="50"/></svg>'));
    const nums = el('div', 'nums');
    for (let i = 0; i < 3; i += 1) nums.appendChild(el('i', undefined, String(3 - i)));
    box.append(nums, el('div', 'lbl', `⏸ ${label}`));
    captions.appendChild(box);
    engine.show(box, t, { dur: 0.3, y: 20 });
    engine.hide(box, t + 3.05, { dur: 0.25, y: 10 });
    const ring = box.querySelector('.ring') as SVGCircleElement;
    const len = 2 * Math.PI * 50;
    ring.style.strokeDasharray = `${len}`;
    engine.anim(ring, [{ strokeDashoffset: 0 }, { strokeDashoffset: len }], t, 3, 'linear');
    [...nums.children].forEach((n, i) => {
      engine.anim(n, [{ opacity: 0, transform: 'scale(1.6)' }, { opacity: 1, transform: 'scale(1)' }], t + i, 0.25, 'out');
      if (i < 2) engine.anim(n, [{ opacity: 1 }, { opacity: 0 }], t + i + 0.92, 0.08, 'linear');
    });
  };

  // ---------- 便利贴（本题关键） ----------
  const note = (t: number, text: string): void => {
    const sticky = el('div', 'sticky');
    sticky.appendChild(el('em', undefined, '本题关键'));
    const span = el('span');
    appendRichText(span, text);
    sticky.appendChild(span);
    noteBox.appendChild(sticky);
    engine.anim(sticky, [{ opacity: 0, transform: 'translateY(40px) rotate(6deg) scale(.8)' }, { opacity: 1, transform: 'translateY(0) rotate(2deg) scale(1)' }], t, 0.55, 'pop');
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
  const spanLines = (i: number): TimedLine[] => {
    const scene = script.scenes[i]!;
    const startIdx = tl.lines.findIndex(l => l.id === scene.from);
    const next = script.scenes[i + 1];
    const endIdx = next ? tl.lines.findIndex(l => l.id === next.from) : tl.lines.length;
    return startIdx < 0 ? [] : tl.lines.slice(startIdx, endIdx < 0 ? tl.lines.length : endIdx);
  };
  const countdownFor = (i: number): void => {
    const pause = spanLines(i).find(l => l.pause === 3);
    if (pause) countdown(pause.end + 0.15, '先自己想一想');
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
      countdownFor(i);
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
    } else if (scene.type === 'traps') {
      const s = sceneEl(t0, t1, 'mid');
      for (const item of scene.items) {
        const trap = el('div', 'trap');
        trap.appendChild(el('div', 'trap-h', item.title));
        let strikeEl: HTMLElement | null = null;
        if (item.tex !== undefined) {
          const eq = el('div', 'trap-eq strike-wrap');
          appendFormula(eq, item.tex, true);
          strikeEl = el('i', 'strike');
          eq.appendChild(strikeEl);
          trap.appendChild(eq);
        }
        const why = el('p');
        appendRichText(why, item.why);
        trap.appendChild(why);
        s.appendChild(trap);
        // 卡片在那一句一开口就出现（不等句尾的词，免得卡片空着），划线和理由落在关键词上。
        const t = atTime(tl, item.at);
        const shown = Math.min(t, tl.byId[item.at.line]?.start ?? t);
        engine.show(trap, shown, { y: 24 });
        if (strikeEl) engine.strike(strikeEl, Math.max(t, shown + 0.4));
        engine.show(why, Math.max(t, shown + 0.3), { y: 10 });
      }
    } else if (scene.type === 'challenge') {
      const s = sceneEl(t0, t1, 'mid');
      const cardEl = el('div', 'challenge');
      cardEl.appendChild(el('span', 'tag big', '小挑战'));
      const p = el('p');
      appendRichText(p, scene.question);
      cardEl.appendChild(p);
      s.appendChild(cardEl);
      engine.show(cardEl, first.start);
      countdownFor(i);
      const reveal = el('div', 'reveal');
      const ans2 = el('div', 'ans2');
      appendRichText(ans2, scene.answer);
      reveal.appendChild(ans2);
      if (scene.work !== undefined) {
        const why = el('div', 'why');
        appendFormula(why, scene.work, true);
        why.appendChild(el('span', 'okmark', '✓'));
        reveal.appendChild(why);
        engine.show(why, atTime(tl, scene.at) + 0.2, { y: 16 });
      }
      s.appendChild(reveal);
      // 揭晓前整块（含绿色底框）都不出现，免得倒计时时先露出一个空框。
      engine.show(reveal, atTime(tl, scene.at) - 0.05, { y: 0, dur: 0.2 });
      engine.stamp(ans2, atTime(tl, scene.at), { rot: -4 });
    } else if (scene.type === 'ending') {
      const s = sceneEl(t0, t1);
      const idx = tl.lines.findIndex(l => l.id === scene.from);
      const a1 = tl.lines[idx], a2 = tl.lines[idx + 1], a3 = tl.lines[idx + 2];
      if (!a1 || !a2 || !a3) return;
      const calRow = el('div', 'cal-row');
      const today = el('div', 'today');
      today.append(el('b', undefined, '今天'), el('span', undefined, '看懂了'));
      const dash = el('div', 'dash');
      dash.appendChild(el('span', undefined, '3 天后'));
      dash.appendChild(staticSVG('<svg viewBox="0 0 220 60"><path d="M10 34 C70 4 150 4 200 30 M182 14 L202 31 L180 44" stroke-dasharray="14 12"/></svg>'));
      const cal = el('div', 'cal');
      cal.append(el('div', 'cal-top', '+3 天'), el('div', 'cal-body', '这道题\n回来找你'));
      calRow.append(today, dash, cal);
      const rules = el('div', 'rules');
      const r1 = el('div', 'rule r1', '✓ 不看视频');
      const r2 = el('div', 'rule r2', '✓ 独立做对');
      const r3 = el('div', 'rule r3', '= 真的会了');
      rules.append(r1, r2, r3);
      const write = el('div', 'write');
      write.appendChild(el('div', 'write-h', '✍️ 用你自己的话写一句'));
      const writeQ = el('div', 'write-q', scene.prompt);
      const lines = el('div', 'write-lines');
      const caret = el('i', 'caret');
      lines.appendChild(caret);
      const writeFoot = el('div', 'write-foot', '写进错题本，3 天后重做时对照看');
      write.append(writeQ, lines, writeFoot);
      const outro = el('div', 'xp-outro', '3 天后，我们重做见');
      s.append(calRow, rules, write, outro);
      engine.show(today, a1.start);
      engine.show(dash, a1.start + 0.35, { y: 0, x: -30 });
      engine.pop(cal, wSafe(a1, '回来', a1.start + 0.6));
      engine.pop(r1, wSafe(a2, '不看视频', a2.start));
      engine.pop(r2, wSafe(a2, '独立做对', a2.start + 0.3));
      engine.pop(r3, wSafe(a2, '才算', a2.start + 0.6));
      engine.show(write, a3.start);
      engine.show(writeQ, wSafe(a3, scene.prompt.slice(0, 3), a3.start + 0.2), { y: 12 });
      engine.show(writeFoot, a3.end - 0.2, { y: 8 });
      const t0caret = a3.start + 0.3;
      engine.onSeek(t => { caret.style.opacity = t < t0caret ? '0' : Math.floor((t - t0caret) * 2.2) % 2 === 0 ? '1' : '0.05'; });
      engine.show(outro, a3.end + 0.35, { y: 60, dur: 0.6 });
    }
  });

  if (script.keyPoint) note(atTime(tl, script.keyPoint.at), script.keyPoint.text);

  fitWidths(root);
  engine.finalize();
  engine.seek(0);
  return engine;
}

/** 公式行、结论、变式算式放不下一行时整体缩小字号（最多缩到原来的 50%），不溢出卡片，也不折行。 */
const FIT_SELECTOR = '.solve .r1, .solve .r2, .solve .ans, .trap-eq, .reveal .ans2, .reveal .why';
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
