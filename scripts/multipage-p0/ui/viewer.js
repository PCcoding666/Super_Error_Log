'use strict';

const $ = (id) => document.getElementById(id);
const node = (tag, text, cls) => {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
};
const unique = (entries) => [...new Set(entries)];
const tally = (rows) => rows.filter((r) => r.pass).length + ' / ' + rows.length;
const { report, photos, structureLabels } = JSON.parse($('payload').textContent);
const { checks, results } = report;
const p0 = structureLabels ? 'P0 ' : '';
const scenarios = {
  missing_first_paper_tag: '首张试卷未标页别',
  shuffle_73_untagged: '随机顺序 · 73 · 未标页别',
  tagged_all: '完整上传 · 已标页别',
  untagged_all: '完整上传 · 未标页别',
  missing_last_sheet_tag: '末张答题卡未标页别',
  paper_first_order: '试卷在前',
  sheet_first_order: '答题卡在前',
  shuffle_17: '随机顺序 · 17',
  drop_last_sheet: '缺末张答题卡',
  drop_first_paper: '缺首张试卷',
  duplicate_sheet: '重复上传答题卡',
  failed_sheet: '答题卡提取失败',
  mask_work: '清除作答题号',
  wrong_work: '标错作答题号',
  remove_work: '移除作答片段',
  ambiguous_work: '作答模糊且无题号',
  missing_part: '移除一问作答',
  swap_parts: '互换小问编号',
  swap_work: '互换作答题号',
  no_marks: '移除批改片段',
};
const kinds = {
  stem: '题干',
  work: '正式作答',
  figure: '题图',
  drawing: '学生作图',
  template: '底图',
  draft: '草稿',
  mark: '批改',
  correction: '订正',
  blank: '空白区',
};
const states = {
  answered: '已作答',
  partial: '部分作答',
  unanswered: '未作答',
  uncertain: '不确定',
  conflict: '有冲突',
  missing_material: '缺少材料',
  reviewed_blank: '已核空白',
  ok: '通过',
  page_failed: '本页提取失败',
  not_localized: '未定位',
  poor_coverage: '覆盖不足',
  wrong_or_mixed_owner: '归属错误或混题',
  not_visible: '未展示',
  wrong_value: '识别值错误',
  not_paired: '未配对',
  not_displayed: '详情缺失',
  content_unconfirmed: '内容未核实',
  part_unproven: '小问归属未证实',
  not_verified: '未核实',
  image_link_unproven: '图片关联未证实',
  not_in_item: '未入库',
  verified_path_incomplete: '核验链路不完整',
};
const warnings = {
  missing_question: '漏题',
  multiple_candidates: '候选重复',
  multiple_cards: '卡片拆分',
  multiple_records: '重复入库',
  missing_record: '未入库',
  no_source_stem: '缺少原题干',
  incorrect_primary_source: '题干来源错误',
  missing_subpart_link: '小问未关联',
  no_formal_work: '缺少正式作答',
  draft_only: '只有草稿',
  draft_formal_mixed: '草稿混入作答',
  fragmented_or_missing_pages: '入库来源页不完整',
  broken_record_link: '入库关联中断',
  missing_not_reported: '缺页未提示',
  absent_as_blank: '缺页误判为空白',
  false_blank: '误判未答',
  state_not_exposed: '未展示作答状态',
  state_mismatch: '作答状态不符',
  extraction_failed: '页面提取失败',
  missed_wrong: '漏判错题',
  false_wrong: '误判错题',
  missed_wrong_part: '漏判错小问',
  wrong_subpart: '小问错配',
  wrong_owner: '跨题错配',
  merged_parts: '小问合并',
  neighbor_contamination: '混入邻题',
  duplicate_ink: '重复识别',
  association_conflict: '关联冲突',
  ambiguous_origin: '来源不明确',
  choice_mismatch: '选项错误',
  content_mismatch: '内容不符',
  mark_value_mismatch: '批改值不符',
  unverified_score: '分数未核实',
  unverified_in_item: '未核实即入库',
  hidden_work: '作答未展示',
  hidden_mark: '批改未展示',
  illegible_without_warning: '字迹不清未提示',
  wrong_page_side: '页别错误',
  lost_segment: '丢失片段',
  wrong_title: '题号错误',
  preview_incomplete: '预览不完整',
  no_item_source: '入库缺少来源图',
  item_source_unlabelled: '入库未注明作答来源',
  work_source_unlabelled: '详情未注明作答来源',
  item_mixed_work: '入库混合草稿与作答',
  detail_stem_unverified: '详情题干未核实',
  drawing_crop_only: '仅保留图框',
  score_not_exposed: '未展示分数',
  wrong_missing_state: '缺页状态错误',
  unverified_excerpt: '列表摘录未核实',
  item_excerpt_only: '入库仅有摘要',
  reprinted_stem: '题干来自答题卡',
  item_reprinted_stem: '入库题干来自答题卡',
  unclear_item_source: '入库来源不明',
  legacy_without_work: '旧口径配对但无作答',
  orphan_unnumbered_work: '无题号作答未归属',
  unexpected_part: '多出小问',
  wrong_item_owner: '入库错配',
  filed_contamination: '入库混入无关片段',
  score_evidence_missing: '缺少给分依据',
  wrong_score: '分数错误',
  unsubstantiated_score: '分数无依据',
  invented_mark: '凭空出现批改',
  invented_work: '凭空出现作答',
  attached_identity: '混入身份区',
  attached_aggregate: '混入总分区',
  attached_margin: '混入页边',
  correction_in_answer: '订正混入答案',
  correction_as_grade: '订正误作批改',
  choice_conflict: '选项冲突',
  duplicate_choice: '重复填涂',
  conflicting_ink: '同一笔迹识别冲突',
  merged_questions: '多题合并',
  choice_block: '多道选择题合并',
  hidden_choice_block: '合并选择题未展示',
  ambiguous: '区域归属不明',
  wrong_record_link: '关联其他题目记录',
  unexpected_wrong_part: '错判小问',
  mixed_card: '不同题号混在同一卡片',
  incorrect_missing_page: '缺页位置错误',
  spurious_missing_material: '误报缺页',
  unexpected_question: '多识别题目',
  suspected_wrong_owner: '疑似归属错误',
  one_way_link: '题目与区域引用不一致',
  repeated_detail_reference: '详情重复引用',
  repeated_item_reference: '入库重复引用',
  list_detail_disagreement: '列表与详情不一致',
  unrelated_detail: '详情引用无关片段',
  unmapped_detail: '详情来源未定位',
  item_stem_unverified: '入库题干未核实',
  pending_records: '有记录未完成入库',
  orphan_record: '记录数不一致',
  unexpected_record: '多出记录',
  unlinked_record: '入库记录未关联',
  right_unconfirmed: '正确答案未确认',
  photo_instead_of_group: '以单页展示跨页题',
  duplicate_mark: '批改重复',
  conflicting_marks: '批改冲突',
  unlocated_correction: '未定位订正',
  unlocated_draft: '未定位草稿',
  unlocated_work: '未定位作答',
  unsupported_mark: '批改无依据',
  ...Object.fromEntries(Object.entries(kinds).map(([k, label]) => ['incomplete_' + k, label + '不完整'])),
};
const show = (labels, code) => (Object.hasOwn(labels, code) ? labels[code] : code);
function status(el, good, text) {
  el.className = good ? 'pass' : 'fail';
  el.textContent = text;
  return el;
}
function flags(el, codes) {
  el.hidden = !codes.length;
  el.textContent = codes.map((v) => show(warnings, v)).join(' · ');
  el.title = codes.join(' · ');
}

$('sample').textContent = report.synthetic
  ? '合成样本，评测提取后的产品流程，未调用识图模型。'
  : '本地样本，评测提取后的产品流程，未调用识图模型。';
if (report.photoReady === false) $('sample').append(' 部分来源照片无法核验。');
const product = p0 + '产品结果' + (report.productPass ? '通过' : '未通过');
status($('product'), report.productPass, product + '　场景通过 ' + tally(results));
if (structureLabels) {
  const papers = results.map((r) => r.structure);
  $('structure-outcome').hidden = false;
  status($('structure-outcome'), papers.every((s) => s.pass), 'P1 原卷结构　场景通过 ' + tally(papers));
}
if (results.length && results.every(r => r.responses)) {
  const responses = results.map(r => r.responses);
  $('response-outcome').hidden = false;
  status($('response-outcome'), responses.every(r => r.pass), 'P2 作答关联　场景通过 ' + tally(responses));
}
const tests = [...checks.positives, ...checks.negatives];
status($('checks'), checks.pass, p0 + '评分器自检' + (checks.pass ? '通过' : '未通过') + '　' + tally(tests));
for (const t of tests) {
  const name = t.name ? '反例 · ' + t.name : '正例 · ' + t.id;
  $('check-list').append(
    status(node('li'), t.pass, (t.pass ? '✓ ' : '× ') + name + (t.expected ? ' · ' + show(warnings, t.expected) : '')),
  );
}
$('source').textContent = [
  '仅在本页读取内嵌图片',
  report.inputDigest && '输入 ' + report.inputDigest.slice(0, 12),
  report.toolDigest && '工具 ' + report.toolDigest.slice(0, 12),
]
  .filter(Boolean)
  .join('　·　');

const photoErrors = {
  missing: '报告缺少此照片',
  unreadable: '无法读取照片',
  unmasked: '未确认脱敏，已阻止显示',
  mismatch: '照片校验不符，已阻止显示',
  timeout: '照片加载超过 10 秒',
  unsupported: '浏览器无法校验照片，请直接打开本地报告',
};
async function verifyPhoto(id) {
  const photo = photos[id];
  const meta = report.photos?.[id];
  if (!photo || photo.error || meta?.error) throw new Error(photo?.error || meta?.error || 'missing');
  if (photo.mime !== 'image/webp' || !photo.data) throw new Error('unreadable');
  if (!crypto.subtle) throw new Error('unsupported');
  const raw = atob(photo.data);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(digest, (n) => n.toString(16).padStart(2, '0')).join('');
  if (hex !== photo.sha256 || (meta?.sha256 && meta.sha256 !== hex)) throw new Error('mismatch');
  if (!raw.startsWith('RIFF') || raw.slice(8, 12) !== 'WEBP') throw new Error('unreadable');
  const image = new Image();
  image.src = 'data:image/webp;base64,' + photo.data;
  await image.decode();
  if (image.naturalWidth !== photo.width || image.naturalHeight !== photo.height) throw new Error('mismatch');
  return image;
}

// Each retry starts a fresh check. Only the winner of the race may reach a canvas.
async function loadPhoto(id) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), 10_000);
  });
  try {
    return await Promise.race([verifyPhoto(id), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

let result, question, focusArea, full;
const cards = new Map();
const zoom = $('zoom');
const pageTitle = (id) => (id.startsWith('p') ? '试卷' : '答题卡') + ' · ' + id;
const areaLabel = (area) => show(kinds, area.kind) + (area.part ? ' · 小问 ' + area.part : '');
const mentions = (r, area) => area.refs?.includes(r.id) || r.targets?.includes(area.id);

// Convert both sets of normalized coordinates with the same physical page dimensions.
// Cropping never depends on which overlays are checked.
function draw(card, whole = false) {
  const { image, gold, recognized, id } = card;
  if (!image) return;
  const canvas = whole ? zoom.querySelector('canvas') : card.canvas;
  const w = image.naturalWidth,
    h = image.naturalHeight;
  const selected = focusArea?.page === id;
  const boxes = selected ? [focusArea] : gold;
  const predictions = selected ? recognized.filter((r) => mentions(r, focusArea)) : recognized;
  const all = [...boxes, ...predictions].map((item) => item.box);
  let x = 0,
    y = 0,
    width = w,
    height = h;
  if (!whole) {
    const bounds = (axis, size, margin) => {
      const start = Math.min(...all.map((b) => b[axis]));
      const end = Math.max(...all.map((b) => b[axis + 2]));
      const pad = Math.max(margin, (margin * 7 - end + start) / 2);
      const lo = Math.max(0, Math.floor(((start - pad) * size) / 1000));
      return [lo, Math.min(size, Math.ceil(((end + pad) * size) / 1000)) - lo];
    };
    [x, width] = bounds(0, w, 35);
    [y, height] = bounds(1, h, 18);
    card.el.classList.toggle('focused', selected);
    card.el.querySelector('strong').textContent = pageTitle(id) + (selected ? '　' + areaLabel(focusArea) : '');
  }
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, x, y, width, height, 0, 0, width, height);
  const pen = Math.max(2, width / 260);
  ctx.lineWidth = pen;
  function outline(regions, color) {
    ctx.strokeStyle = color;
    for (const {
      box: [l, t, r, b],
    } of regions) {
      ctx.strokeRect((l * w) / 1000 - x, (t * h) / 1000 - y, ((r - l) * w) / 1000, ((b - t) * h) / 1000);
    }
  }
  if ($('gold').checked) outline(boxes, '#04746c');
  ctx.setLineDash([pen * 4, pen * 3]);
  if ($('recognized').checked) outline(predictions, '#cc5010');
}

function redraw() {
  for (const card of cards.values()) draw(card);
  if (zoom.open) draw(full, true);
}
for (const layer of ['gold', 'recognized']) {
  const main = $(layer),
    modal = $('zoom-' + layer);
  for (const input of [main, modal])
    input.onchange = () => {
      main.checked = modal.checked = input.checked;
      redraw();
    };
}
function openPage(card) {
  full = card;
  $('page-title').textContent = pageTitle(card.id) + '　全页';
  zoom.classList.remove('natural');
  $('zoom-toggle').textContent = '原始尺寸';
  draw(card, true);
  zoom.showModal();
}
$('close').onclick = () => zoom.close();
$('zoom-toggle').onclick = () => {
  $('zoom-toggle').textContent = zoom.classList.toggle('natural') ? '适合窗口' : '原始尺寸';
};
zoom.onclose = () => {
  full = null;
};

function pageStatus(id) {
  if (result.removed.includes(id)) return 'removed';
  const pages = result.pages.filter((p) => p.page === id);
  if (!pages.length) return 'absent';
  if (pages.some((p) => p.failed)) return 'failed';
  if (result.duplicate === id || pages.length > 1) return 'duplicate';
  return 'present';
}
const pageStates = { present: '', removed: '场景移除', absent: '结果缺页', failed: '提取失败', duplicate: '重复上传' };

function makeCard(id, gold, recognized) {
  const el = node('article', null, 'photo-card');
  const header = node('div', null, 'row');
  const state = pageStatus(id);
  const note = node('span', pageStates[state]);
  header.append(node('strong', pageTitle(id)), note);
  const frame = node('div', null, 'frame');
  frame.setAttribute('aria-live', 'polite');
  el.dataset.page = id;
  el.append(header, frame);
  $('photos').append(el);
  if (state === 'removed' || state === 'absent') {
    el.dataset.state = state;
    frame.textContent = state === 'removed' ? '本场景有意移除此页' : '评测结果未包含此页';
    return;
  }
  const card = { el, id, gold, recognized, canvas: node('canvas') };
  cards.set(id, card);
  async function load() {
    el.dataset.state = 'loading';
    note.textContent = pageStates[state];
    frame.textContent = '正在校验照片…';
    try {
      const image = await loadPhoto(id);
      if (!el.isConnected) return;
      card.image = image;
      const button = node('button', null, 'expand');
      button.setAttribute('aria-label', '查看' + pageTitle(id) + '全页');
      button.onclick = () => openPage(card);
      button.append(card.canvas);
      draw(card);
      note.textContent = [pageStates[state], '点击查看全页'].filter(Boolean).join(' · ');
      frame.replaceChildren(button);
      el.dataset.state = 'ready';
    } catch (err) {
      if (!el.isConnected) return;
      note.textContent = '照片不可用';
      const retry = node('button', '重试');
      retry.dataset.retry = id;
      retry.onclick = load;
      const reason = Object.hasOwn(photoErrors, err.message) ? photoErrors[err.message] : photoErrors.unreadable;
      const affected = gold.length ? gold.map((a) => a.id + ' ' + areaLabel(a)) : recognized.map((r) => r.id);
      frame.replaceChildren(node('span', reason), node('span', '受影响区域　' + affected.join('、')), retry);
      el.dataset.state = 'error';
    }
  }
  void load();
}

function showPhotos() {
  cards.clear();
  $('photos').replaceChildren();
  const responses = result.responses;
  const extra = new Set(responses?.claims.filter(r => r.n === question.n).map(r => r.id));
  for (const area of responses?.questions.find(q => q.n === question.n)?.area ?? [])
    for (const id of area.refs) extra.add(id);
  const regions = Object.entries(result.regions)
    .map(([id, r]) => ({ ...r, id }))
    .filter((r) => extra.has(r.id) || r.assigned.includes(question.n) || question.area.some((a) => mentions(r, a)));
  const pages = unique([...question.area, ...regions].map((r) => r.page)).sort((a, b) =>
    a.localeCompare(b, 'en', { numeric: true }),
  );
  for (const id of pages) {
    makeCard(
      id,
      question.area.filter((a) => a.page === id),
      regions.filter((r) => r.page === id),
    );
  }
  if (!pages.length) $('photos').textContent = '本题无可定位的照片区域。';
}

function focusEvidence(row, area) {
  row.dataset.evidence = area.id;
  row.setAttribute('aria-pressed', 'false');
  if (!cards.has(area.page)) row.disabled = true;
  row.onclick = () => {
    focusArea = focusArea?.id === area.id ? null : area;
    for (const button of document.querySelectorAll('[data-evidence]'))
      button.setAttribute('aria-pressed', String(button.dataset.evidence === focusArea?.id));
    redraw();
    if (focusArea) cards.get(area.page).el.scrollIntoView({ block: 'nearest' });
  };
}

function showEvidence() {
  const list = $('evidence');
  list.replaceChildren();
  for (const area of question.area) {
    const row = node('button');
    const label = areaLabel(area) + (area.optional ? '（选看）' : '');
    const values = [area.extracted, area.paired, area.shown, area.safe, area.filed];
    const stages = ['定位', '配对', '展示', '核实', '入库'];
    const route = node('span', null, 'route');
    values.forEach((v, i) => {
      if (v != null) route.append(status(node('span'), v, (v ? '✓ ' : '× ') + stages[i]));
    });
    const owners = area.owners?.length ? '第 ' + area.owners.join('、') + ' 题' : '—';
    row.append(
      node('strong', area.page + '　' + label),
      node('span', '归属 ' + owners),
      route,
      status(node('strong'), ['ok', 'reviewed_blank'].includes(area.status), show(states, area.status)),
    );
    focusEvidence(row, area);
    list.append(row);
  }
  const statesText = question.leaves.map(
    (t) =>
      (t.part ? '小问 ' + t.part : '整题') +
      '　预期' +
      show(states, t.expected) +
      ' / ' +
      (t.observed ? '显示' + show(states, t.observed) : '未展示状态'),
  );
  $('parts').textContent = statesText.join('　·　');
}

function paperMetrics(s) {
  const values = [];
  const metrics = [['题干', s.stems], ['配图', s.diagrams]];
  if (typeof s.continued !== 'boolean') metrics.push(['跨页题', s.continued]);
  for (const [label, group] of metrics) {
    if (group.expected) values.push(node('span', label + ' ' + group.verified + '/' + group.expected));
  }
  return values;
}

function showPaperParts(el, { detected, expected, matched, verified, unassessed }) {
  el.replaceChildren();
  if (!expected && !detected) return;
  const ratio = (count) => expected ? count + '/' + expected : '—';
  el.append(
    node('span', '识别末级小问 ' + detected),
    node('span', '小问编号命中 ' + ratio(matched)),
    node('span', '原卷取证核实 ' + ratio(verified)),
  );
  if (unassessed) el.append(node('span', unassessed + ' 问缺少原卷标注框', 'fail'));
}

function showStructure(s) {
  $('structure-scene').hidden = !s;
  if (!s) return;
  status($('structure-status'), s.pass, 'P1 原卷结构' + (s.pass ? '通过' : '未通过'));
  $('structure-totals').textContent = [
    '识别 ' + s.detected + ' 题',
    '题号命中 ' + s.matched + '/' + s.expected,
    '结构核实 ' + s.verified + '/' + s.expected,
  ].join('　·　');
  $('structure-metrics').replaceChildren(...paperMetrics(s));
  showPaperParts($('structure-parts'), s.parts);
  const notes = s.issues.map((code) => {
    if (code === 'extra_question') return '额外题号 ' + s.extra.map((n) => n ?? '不明').join('、');
    if (code === 'pending_region') return s.pending + ' 个片段待核';
    return show(structureLabels, code);
  });
  const failed = s.questions.filter((q) => !q.verified).map((q) => q.n);
  if (failed.length) notes.push('未核实第 ' + failed.join('、') + ' 题');
  $('structure-alerts').hidden = !notes.length;
  $('structure-alerts').textContent = notes.join(' · ');
  $('structure-next').onclick = () => {
    const i = failed.indexOf(question.n);
    const next = failed[(i + 1) % failed.length];
    chooseQuestion(result.questions.find((q) => q.n === next));
  };
}

function showPaperQuestion(q) {
  const item = result.structure?.questions.find((p) => p.n === q.n);
  $('structure-question').hidden = !item;
  if (!item) return;
  $('structure-next').hidden = result.structure.questions.every((p) => p.verified || p.n === q.n);
  status($('structure-verdict'), item.verified, 'P1 原卷结构' + (item.verified ? '已核实' : '未核实'));
  const number = item.matched ? '题号唯一命中' : item.flags.includes('duplicate_question') ? '题号重复' : '题号未命中';
  $('structure-detail').replaceChildren(node('span', number), ...paperMetrics(item));
  showPaperParts($('structure-question-parts'), item.parts);
  if (item.continued) $('structure-detail').append(node('span', '跨页题'));
  const notes = item.flags.map((code) => {
    if (code === 'incomplete_part') return '未核实小问 ' + item.failedParts.join('、');
    if (code === 'unassessed_part') return '缺少原卷标注框，无法核验小问 ' + item.unassessedParts.join('、');
    return show(structureLabels, code);
  });
  const failed = q.area.filter((a) => item.failedRegions.includes(a.id));
  if (failed.length) notes.push('待核区域 ' + failed.map((a) => a.page + ' ' + areaLabel(a)).join('、'));
  $('structure-reasons').hidden = !notes.length;
  $('structure-reasons').textContent = notes.join(' · ');
}

const responseLabels = {
  ...states, ...structureLabels,
  missing_sheet: '缺答题卡', missing_work: '未找到正式作答', missing_page: '缺页', missing_photo: '照片不可用',
  unavailable_page: '页面不可用', partial_page: '只读出部分内容', unknown_side: '页别不明',
  missing_number: '缺题号', unknown_number: '原卷无此题号', number_conflict: '题号冲突', part_conflict: '小问冲突',
  competing_work: '作答有冲突', page_conflict: '页码或试卷有冲突', subject_conflict: '学科不一致', stale_region: '片段已失效',
  stale_snapshot: '快照已变更', unconfirmed_drawing: '作图待核', unscoped_work: '仍缺小问作答', unknown_role: '用途不明',
  pending: '待核', not_detected: '未检出', not_exposed: '未展示', unanchored: '原题未核实',
  duplicate: '重复关联', draft_leak: '混入草稿', excluded: '命中排除区域', uncertain: '证据不足',
  unmatched: '没有匹配区域', ambiguous: '归属不明', template: '仅有底图', merged_parts: '多问混框',
  wrong_owner: '错题号', wrong_part: '错小问', wrong_kind: '类型不符', content_mismatch: '内容不符',
  choice_block: '多题混框', lost_segment: '遗漏部分笔迹', empty: '缺少内容', unassessed_part: '小问未核实',
};
function showResponses(q) {
  const s = result.responses;
  const item = s?.questions.find(row => row.n === q.n);
  $('response-review').hidden = !item;
  if (!item) return;
  const count = key => s.counts[key].join('/');
  const label = code => show(responseLabels, code);
  $('response-scene').textContent = [
    '本场景　正式作答核实 ' + count('recall') + ' 区', '关联核准 ' + count('precision') + ' 段',
    '作答完整 ' + count('allWork') + ' 题', '学生作图 ' + count('drawingRecall') + ' 区',
    '批改 ' + count('marks') + ' 区', '待核 ' + s.pending.length + ' 段',
  ].join('　·　');
  const work = item.area.filter(a => !a.optional && ['work', 'drawing'].includes(a.kind));
  const total = work.filter(a => a.verified).length;
  const verdict = !work.length ? '无必核作答区域' : item.complete ? '作答已核全' : '作答未核全';
  status($('response-verdict'), work.length ? item.complete : !item.flags.length, verdict);
  $('response-counts').textContent = '本题已核实 ' + total + '/' + work.length + ' 区' +
    (item.missingParts.length ? '　缺少小问 ' + item.missingParts.join('、') : '');
  const failed = s.questions.filter(r => !r.complete && r.area.some(a => !a.optional && ['work', 'drawing'].includes(a.kind)));
  $('response-next').hidden = !failed.some(r => r.n !== q.n);
  $('response-next').onclick = () => {
    const next = failed.find(r => r.n > q.n) ?? failed[0];
    chooseQuestion(result.questions.find(row => row.n === next.n));
    $('question').scrollIntoView({ block: 'start' });
  };
  $('response-reasons').hidden = !item.flags.length;
  $('response-reasons').textContent = unique(item.flags.map(label)).join(' · ');
  const list = $('response-areas');
  list.replaceChildren();
  for (const a of item.area) {
    const row = node('button');
    const owners = s.claims.filter(r => r.targets.includes(a.id)).map(r =>
      '第 ' + r.n + ' 题' + (r.part ? '（' + r.part + '）' : '') + ' · ' + r.id);
    const held = s.pending.filter(r => a.pending.includes(r.id)).map(r => label(r.reason));
    row.append(node('strong', a.page + '　' + areaLabel(a) + (a.optional ? '（选看）' : '')),
      node('span', a.id), node('span', unique([...owners, ...held]).join('、') || '未关联', 'route'),
      status(node('strong'), a.verified, label(a.status)));
    focusEvidence(row, a);
    list.append(row);
  }
  const unplaced = s.claims.filter(r => r.n === q.n && !r.verified && !r.targets.some(id => item.area.some(a => a.id === id)));
  $('response-unplaced').hidden = !unplaced.length;
  $('response-unplaced').textContent = '其他未核实关联　' + unplaced.map(r => r.id + ' ' + r.flags.map(label).join('、')).join(' · ');
}

function chooseQuestion(q) {
  question = q;
  focusArea = null;
  for (const b of $('questions').children) b.setAttribute('aria-pressed', String(b.dataset.number === String(q.n)));
  const type = {
    choice: '选择题',
    fill: '填空题',
    long: '解答题',
    solution: '解答题',
    drawing: '作图题',
    proof: '证明题',
  };
  $('question').textContent = '第 ' + q.n + ' 题　' + show(type, q.type);
  status($('verdict'), q.pass, p0 + (q.pass ? '通过' : q.flags.length + ' 项异常'));
  const sources = unique(q.trace.map((t) => t.source).filter(Boolean));
  const expected = q.expectedWrong == null ? '无对错标注' : q.expectedWrong ? '预期错题' : '预期正确';
  $('counts').textContent = [
    '题干来源 ' + (sources.join('、') || '未找到'),
    expected + ' / ' + (q.predictedWrong ? '判错' : '未判错'),
    '卡片 ' + q.cards,
    '候选 ' + q.candidates,
    '入库 ' + q.records,
    '正式作答 ' + q.rawWork,
    '草稿 ' + q.drafts,
    '批改 ' + q.marks,
  ].join('　·　');
  flags($('flags'), q.flags);
  showPaperQuestion(q);
  showPhotos();
  showEvidence();
  showResponses(q);
}

function chooseScene() {
  result = results.find((r) => r.scenario === $('scene').value);
  const { questions, pages, removed } = result;
  $('questions').replaceChildren();
  for (const q of questions) {
    const btn = node('button', null, q.pass ? 'pass' : 'fail');
    btn.setAttribute('aria-label', '第 ' + q.n + ' 题 ' + p0 + (q.pass ? '通过' : '未通过'));
    btn.append(node('span', '第 '), String(q.n), node('span', ' 题'), q.pass ? ' ✓' : ' ×');
    btn.dataset.number = q.n;
    btn.onclick = () => chooseQuestion(q);
    $('questions').append(btn);
  }
  status($('scene-status'), result.pass, p0 + (result.pass ? '场景通过' : '场景未通过') + '　逐题通过 ' + tally(questions));
  const runCounts = ['候选 ' + result.candidates, '入库 ' + result.recordCount];
  if (result.changed) runCounts.push('改动 ' + result.changed + ' 处识别结果，照片保持原样');
  if (result.changedQuestions)
    runCounts.push(
      result.changedQuestions.length
        ? '与完整标页场景相比有变化的题号 ' + result.changedQuestions.join('、')
        : '与完整标页场景逐题一致',
    );
  $('run-counts').textContent = runCounts.join('　·　');
  flags(
    $('scene-flags'),
    unique(result.events.filter((e) => !questions.some((q) => e.questions.includes(q.n))).map((e) => e.code)),
  );
  $('page-list').replaceChildren();
  const all = unique([...pages.map((p) => p.page), ...removed, ...questions.flatMap((q) => q.area.map((a) => a.page))]);
  for (const id of all) {
    const state = pageStatus(id);
    const label = node('span', id + (pageStates[state] ? ' ' + pageStates[state] : ''));
    label.dataset.page = id;
    label.dataset.status = state;
    $('page-list').append(label);
  }
  showStructure(result.structure);
  chooseQuestion(questions.find((q) => q.n === question?.n) || questions[0]);
}

for (const r of results) {
  const verdicts = r.structure
    ? '　P0 ' + (r.pass ? '✓' : '×') + ' · P1 ' + (r.structure.pass ? '✓' : '×')
    : r.pass ? '　✓' : '　×';
  const p2 = r.responses ? ' · P2 ' + (r.responses.pass ? '✓' : '×') : '';
  const option = node('option', show(scenarios, r.scenario) + verdicts + p2);
  option.value = r.scenario;
  $('scene').append(option);
}
$('scene').onchange = chooseScene;
function locate() {
  const target = new URLSearchParams(location.hash.slice(1));
  if (results.some(r => r.scenario === target.get('scenario'))) $('scene').value = target.get('scenario');
  chooseScene();
  const q = result.questions.find(q => String(q.n) === target.get('q'));
  if (q && q !== question) chooseQuestion(q);
}
if (results.length) {
  locate();
  window.addEventListener('hashchange', locate);
} else $('scene-status').textContent = '本次没有可核验的场景。';
