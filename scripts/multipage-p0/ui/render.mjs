import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const asset = (name) => readFileSync(new URL(name, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const hash = (text) => "'sha256-" + createHash('sha256').update(text).digest('base64') + "'";
const css = asset('./report.css');
const js = asset('./viewer.js');
const policy = `default-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; img-src data:; style-src ${hash(css)}; script-src ${hash(js)}`;

// Shared by the Markdown summary and the offline viewer.
export const structureLabels = {
  extra_question: '多出题号',
  pending_region: '有待核片段',
  paper_warning: '整卷存在未解决的异常',
  question_warning: '本题存在未解决的异常',
  missing_question: '未找到该题号',
  duplicate_question: '同一题号出现多次',
  missing_paper: '缺少原卷页或该页提取失败',
  invalid_reference: '片段来源无法核对',
  invalid_page: '页面来源、页别或可用状态与输入不符',
  wrong_order: '跨页题干或小问顺序错误',
  sheet_reference: '混入答题卡内容',
  duplicate_reference: '多次引用同一片段',
  duplicate_region: '原卷区域重复',
  unassigned_region: '片段与原卷区域不符',
  wrong_number: '题号与原卷区域不符',
  uncertain_region: '片段未通过核验',
  incomplete_stem: '题干未核全',
  incomplete_diagram: '配图未核全',
  unexpected_part: '多出小问',
  duplicate_part: '小问重复',
  wrong_part: '小问与原卷区域不符',
  incomplete_part: '小问未核全',
  unassessed_part: '缺少原卷小问标注框，无法核验',
};

const layers = (prefix = '') => `<div class="layers" role="group" aria-label="图片标注">
  <label><input type="checkbox" id="${prefix}gold" checked>标准框</label>
  <label><input type="checkbox" id="${prefix}recognized" checked>识别框</label>
</div>`;

// Browser contract: select #scene by scenario, #questions [data-number] and
// #evidence [data-evidence] by id. #page-list [data-status] describes the run,
// #photos .photo-card[data-page][data-state] describes the local photo viewer.
// Ready canvas opens #zoom, failures expose [data-retry]. #gold / #recognized
// redraw the same canvases. #product and #checks are independent verdicts.
export function renderHtml(report, photos) {
  const hasStructure = report.results.some((s) => s.structure);
  const hasResponses = report.results.some(s => s.responses);
  // Errors are renderable metadata only. Do not leak rejected bytes if a caller
  // accidentally leaves them on a blocked entry.
  const safePhotos = Object.fromEntries(
    Object.entries(photos).map(([id, p]) => {
      const error = p.error || report.photos?.[id]?.error;
      return [id, error ? { error } : p];
    }),
  );
  // Keep untrusted JSON out of executable JS and escape raw-text end tags.
  const data = { report, photos: safePhotos, structureLabels: hasStructure ? structureLabels : undefined };
  const payload = JSON.stringify(data).replace(
    /[<>&\u2028\u2029]/g,
    (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>试卷与答题卡核验 · 多页评测</title>
<style>${css}</style>
</head>
<body>
<main>
  <header class="row">
    <div><div class="eyebrow">${hasResponses ? 'P0 + P1 + P2' : hasStructure ? 'P0 + P1' : 'P0'}　/　多页评测　·　离线报告</div>
      <h1>试卷与答题卡核验</h1><p id="sample"></p>
    </div>
    <div class="summary"><div id="product"></div><div id="structure-outcome" hidden></div>
      <div id="response-outcome" hidden></div>
      <details><summary id="checks">评分器自检</summary><ul id="check-list"></ul></details>
    </div>
  </header>
  <noscript>请启用浏览器的 JavaScript，重新打开此离线报告。</noscript>
  <section aria-label="场景与题号" class="controls">
    <div class="row">
      <label class="scene">场景<select id="scene"></select></label>
      <div class="line">${hasStructure ? '<span class="hint">P0 逐题</span>' : ''}
        <nav id="questions" aria-label="选择题号"></nav>
      </div>
    </div>
    <div class="line"><span id="scene-status"></span><div id="page-list"></div><span id="run-counts"></span></div>
    <p id="scene-flags" class="warning" hidden></p>
    <div id="structure-scene" hidden>
      <div class="row">
        <div class="line"><strong id="structure-status"></strong><span id="structure-totals"></span></div>
        <button id="structure-next" hidden>查看下一道未核实题</button>
      </div>
      <p id="structure-metrics"></p>
      <p id="structure-parts"></p>
      <p id="structure-alerts" class="warning" hidden></p>
      <p class="hint">原题号只计唯一命中。小问编号命中要求编号和层级一致，且有原卷片段。取证核实还要核对原卷区域及归属。文字只检查已标注的片段。</p>
    </div>
  </section>
  <section aria-label="逐题核验">
    <div class="row">
      <div class="line"><h2 id="question" aria-live="polite"></h2><span id="verdict"></span></div>
      ${layers()}
    </div>
    <p id="counts"></p><p id="flags" class="warning" hidden></p>
    <div id="structure-question" aria-live="polite" hidden>
      <div class="line"><strong id="structure-verdict"></strong><span id="structure-detail"></span></div>
      <p id="structure-question-parts"></p>
      <p class="warning" id="structure-reasons" hidden></p>
    </div>
    <div id="photos"></div>
    <section id="response-review" aria-label="P2 作答关联核验" hidden>
      <div class="row"><h3>P2 作答关联</h3><button id="response-next">下一道作答未核全的题</button></div>
      <p id="response-scene" class="hint"></p>
      <div class="line"><strong id="response-verdict"></strong><span id="response-counts"></span></div>
      <p class="warning" id="response-reasons" hidden></p>
      <p class="hint">点选下方区域查看照片。待核片段不计入已核实的作答。</p>
      <div id="response-areas"></div>
      <p id="response-unplaced" class="warning" hidden></p>
    </section>
    <div class="row"><h3>${hasStructure ? 'P0 ' : ''}证据明细</h3><span class="hint">点选一行聚焦对应区域，再点恢复</span></div>
    <div id="evidence"></div>
    <div id="parts"></div>
  </section>
  <footer id="source"></footer>
</main>
<dialog id="zoom" aria-labelledby="page-title">
  <div class="row"><h2 id="page-title"></h2>${layers('zoom-')}
    <div class="line"><button id="zoom-toggle">原始尺寸</button><button id="close">关闭</button></div>
  </div>
  <div class="viewport"><canvas></canvas></div>
</dialog>
<script id="payload" type="application/json">${payload}</script>
<script>${js}</script>
</body></html>`;
}
