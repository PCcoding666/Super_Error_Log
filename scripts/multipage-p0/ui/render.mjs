import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const asset = (name) => readFileSync(new URL(name, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const hash = (text) => "'sha256-" + createHash('sha256').update(text).digest('base64') + "'";
const css = asset('./report.css');
const js = asset('./viewer.js');
const policy = `default-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; img-src data:; style-src ${hash(css)}; script-src ${hash(js)}`;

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
  // Errors are renderable metadata only. Do not leak rejected bytes if a caller
  // accidentally leaves them on a blocked entry.
  const safePhotos = Object.fromEntries(
    Object.entries(photos).map(([id, p]) => {
      const error = p.error || report.photos?.[id]?.error;
      return [id, error ? { error } : p];
    }),
  );
  // Keep untrusted JSON out of executable JS and escape raw-text end tags.
  const payload = JSON.stringify({ report, photos: safePhotos }).replace(
    /[<>&\u2028\u2029]/g,
    (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>试卷与答题卡核验 · P0 多页评测</title>
<style>${css}</style>
</head>
<body>
<main>
  <header class="row">
    <div><div class="eyebrow">P0　/　多页评测　·　离线报告</div>
      <h1>试卷与答题卡核验</h1><p id="sample"></p>
    </div>
    <div class="summary"><div id="product"></div>
      <details><summary id="checks">评分器自检</summary><ul id="check-list"></ul></details>
    </div>
  </header>
  <noscript>请启用浏览器的 JavaScript，重新打开此离线报告。</noscript>
  <section aria-label="场景与题号" class="controls">
    <div class="row">
      <label class="scene">场景<select id="scene"></select></label>
      <nav id="questions" aria-label="选择题号"></nav>
    </div>
    <div class="line"><span id="scene-status"></span><div id="page-list"></div><span id="run-counts"></span></div>
    <p id="scene-flags" class="warning" hidden></p>
  </section>
  <section aria-label="逐题核验">
    <div class="row">
      <div class="line"><h2 id="question" aria-live="polite"></h2><span id="verdict"></span></div>
      ${layers()}
    </div>
    <p id="counts"></p><p id="flags" class="warning" hidden></p>
    <div id="photos"></div>
    <div class="row"><h3>证据明细</h3><span class="hint">点选一行聚焦对应区域，再点恢复</span></div>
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
