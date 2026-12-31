// Compare immutable page + ink regions before ever consulting the predicted question or subpart.
// All rectangles are [x0,y0,x1,y1], EXIF-corrected coordinates normalized independently to 0..1000.
export const area = (b) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
export const intersection = (a, b) => [
  Math.max(a[0], b[0]),
  Math.max(a[1], b[1]),
  Math.min(a[2], b[2]),
  Math.min(a[3], b[3]),
];
export function overlap(a, b) {
  const i = area(intersection(a, b)),
    aa = area(a),
    ab = area(b);
  return { ofGold: i / aa, ofPred: i / ab, iou: i / (aa + ab - i), dice: (2 * i) / (aa + ab) };
}
export function coveredArea(target, boxes) {
  // x sweep of the clipped union. Duplicating a prediction adds no area.
  const bs = boxes.map((b) => intersection(target, b)).filter((b) => area(b) > 0);
  const xx = [...new Set(bs.flatMap((b) => [b[0], b[2]]))].sort((a, b) => a - b);
  let total = 0;
  for (let i = 1; i < xx.length; i++) {
    const col = bs.filter((b) => b[0] <= xx[i - 1] && b[2] >= xx[i]).sort((a, b) => a[1] - b[1]);
    let end = 0,
      height = 0;
    for (const b of col) {
      height += Math.max(0, b[3] - Math.max(b[1], end));
      end = Math.max(end, b[3]);
    }
    total += height * (xx[i] - xx[i - 1]);
  }
  return total / area(target);
}
const ranges = {
  question: ['stem'],
  diagram: ['figure', 'template'],
  student_work: ['work', 'draft', 'drawing'],
  drawing: ['drawing'],
  student_drawing: ['drawing'],
  teacher_mark: ['mark'],
  correction: ['correction'],
  reference_answer: [],
  unknown: [],
};
const contentNeeded = new Set(['question', 'student_work', 'teacher_mark', 'correction']);
const centerInside = (b, a) =>
  a[0] <= (b[0] + b[2]) / 2 && a[2] >= (b[0] + b[2]) / 2 && a[1] <= (b[1] + b[3]) / 2 && a[3] >= (b[1] + b[3]) / 2;
export const normalizeText = (t) =>
  String(t ?? '')
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[\s\u200b\\{}$，,。;；]/gu, '')
    .replace(/[−–－]/gu, '-')
    .replace(/[×·]/gu, '*');
export function sameInk(a, b) {
  if (a.page !== b.page || a.role !== b.role || overlap(a.box, b.box).iou < 0.72) return false;
  const x = normalizeText(a.text),
    y = normalizeText(b.text);
  if (!x || !y) return false;
  if (x === y) return true;
  if (Math.min(x.length, y.length) < 7) return false;
  const grams = (s) => new Set(Array.from({ length: s.length - 2 }, (_, i) => s.slice(i, i + 3)));
  const A = grams(x),
    B = grams(y);
  return (2 * [...A].filter((x) => B.has(x)).length) / (A.size + B.size) >= 0.74;
}
export function assignRegion(f, inventory, { imageOnly = false } = {}) {
  // A diagram on its own shows a crop, not who drew on it.
  const rows = inventory.filter((g) => g.page === f.page && ranges[f.role]?.includes(g.kind));
  if (!imageOnly && contentNeeded.has(f.role) && !f.text?.trim()) return { status: 'empty', targets: [] };
  const hits = rows
    .map((g) => {
      const o = overlap(g.box, f.box),
        inside = centerInside(f.box, g.box);
      const small = !!g.value || g.kind === 'mark';
      // Allow a tightly cut bubble, short number or part of a split solution; require a useful union later.
      const admissible =
        o.iou >= 0.19 ||
        (o.ofPred >= 0.62 && inside && o.ofGold >= (small ? 0.018 : 0.04)) ||
        (o.ofGold >= 0.6 && o.ofPred >= 0.145);
      return { g, ...o, inside, admissible };
    })
    .filter((d) => d.iou > 0)
    .sort((a, b) => b.dice - a.dice || a.g.id.localeCompare(b.g.id));
  const spans = hits.filter((h) => h.ofGold >= 0.5);
  const mcq = spans.filter((h) => h.g.type === 'choice' && h.g.kind === 'work');
  if (mcq.length >= 2) return { status: 'choice_block', targets: mcq.map((t) => t.g.id) };
  if (['student_work', 'teacher_mark', 'question', 'diagram', 'correction'].includes(f.role)) {
    const parents = new Set(spans.filter((h) => h.ofPred >= 0.12 || h.ofGold > 0.78).map((h) => h.g.n));
    if (parents.size > 1) return { status: 'merged_questions', targets: spans.map((t) => t.g.id) };
  }
  const candidates = hits.filter((h) => h.admissible);
  const first = candidates[0],
    runner = candidates[1];
  if (!first) return { status: 'unmatched', targets: hits.filter((h) => h.ofGold > 0.5).map((h) => h.g.id) };
  if (
    runner &&
    runner.dice > 0.9 * first.dice &&
    (first.g.n !== runner.g.n || first.g.part !== runner.g.part) &&
    runner.inside === first.inside
  ) {
    return { status: 'ambiguous', targets: [first.g.id, runner.g.id] };
  }
  // A student's drawing may share a template with another part. Only count the
  // portion of the second annotation that is not inherently inside the first.
  const multicontent = spans.filter((h) => {
    if (h.g.n !== first.g.n || h.g.kind !== first.g.kind || !h.g.part) return false;
    if (h.g === first.g) return h.ofGold >= 0.65;
    const shared = intersection(h.g.box, first.g.box),
      outside = area(h.g.box) - area(shared);
    return outside > 0 && (area(intersection(h.g.box, f.box)) - area(intersection(shared, f.box))) / outside >= 0.65;
  });
  const mergedParts = new Set(multicontent.map((h) => h.g.part)).size > 1;
  return {
    status: first.g.ignore ? 'boundary' : 'assigned',
    gold: first.g,
    quality: first.iou,
    targets: [first.g.id],
    mergedParts,
  };
}
export function covered(g, fs, threshold = 0.45) {
  if (!fs.length) return false;
  if (g.value || g.kind === 'mark') return true;
  return (
    coveredArea(
      g.box,
      fs.map((f) => f.box),
    ) +
      1e-8 >=
    threshold
  );
}
export function choiceValue(t) {
  const s = normalizeText(t);
  // Transcribed option labels without any explicit selection are not answers.
  if (/未选|未涂|没选|无选|不选|改选|改为|或|多选|放弃|取消|擦除|空白|存疑|不清|[?？]/u.test(s)) return null;
  const filled = [
    ...s.matchAll(
      /(?:\[([ABCD])\](?:填涂|涂黑|填黑|已填涂|已涂黑|实心)|(?:涂黑|填涂|选择|选中|答案)[:为]?\[?([ABCD])\]?)/gu,
    ),
  ].map((m) => m[1] || m[2]);
  if (/均填|全选|都填|皆涂|两项|均涂|同时|多处|两个/u.test(s)) return null;
  if (filled.length === 1) {
    const labels = s.replace(/\[[ABCD]\](?!填涂|涂黑|填黑|已填涂|已涂黑|实心)/gu, '');
    if ((labels.match(/[ABCD]/gu) ?? []).length <= 1) return filled[0];
  }
  return /^(?:第?\d+[题.、:]?)?[(\[]?([ABCD])[)\]]?$/.exec(s)?.[1] ?? null;
}
// An earned/total reading is meaningful only against the expected maximum.
// The printed header remains a separate source of evidence in the scorer.
export function markValue(t, expectedTotal) {
  const s = normalizeText(t);
  const fraction = /^得?[+]?(\d+(?:\.\d+)?)(?:分|['’′])?[/⁄](\d+(?:\.\d+)?)(?:分|['’′])?$/u.exec(s);
  if (fraction) {
    const earned = Number(fraction[1]);
    const total = Number(fraction[2]);
    if (!Number.isFinite(total) || total <= 0 || earned > total) return null;
    return expectedTotal === undefined || total === expectedTotal ? earned : null;
  }
  const m = /^(?:得|扣)?([+-]?\d+(?:\.\d+)?)(?:分|['’′])?$/.exec(s);
  if (!m || !Number.isFinite(Number(m[1]))) return null;
  return s.startsWith('扣') ? -Math.abs(Number(m[1])) : Number(m[1]);
}
export function nearExcluded(f, box) {
  const o = overlap(box, f.box);
  return o.iou >= 0.25 || (o.ofPred >= 0.65 && centerInside(f.box, box));
}

export function markSymbol(t) {
  const s = String(t ?? '')
    .normalize('NFKC')
    .replace(/\s/g, '');
  if (!s || /不清|疑似|可能|不确定|未见|不是|非对|纠正|半对/u.test(s)) return null;
  const categories = [
    [/[√✓✔☑]|打勾|打钩|红勾|对勾|^正确$|^对$/u, 'tick'],
    [/[×✗✘❌╳☒]|打叉|红叉|^错误$|^错$|^[xX]$/u, 'cross'],
    [/[○◯⭕〇]|圈|圆形/u, 'circle'],
  ];
  const hits = categories.filter(([re]) => re.test(s));
  return hits.length === 1 ? hits[0][1] : null;
}
