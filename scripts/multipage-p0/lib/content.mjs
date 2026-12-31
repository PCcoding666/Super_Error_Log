// Short, manually transcribed anchors. A match is a content check on a localized
// snippet; it is deliberately not an assertion of full transcription or mathematical equivalence.
import { normalizeText } from './geometry.mjs';
export function canon(s) {
  let t = String(s ?? '')
    .replace(/(?:\\(?:begin|end)\{(?:cases|aligned|array|matrix)\})/g, '')
    .replace(/\\(?:text|mathrm|mathbf|mathit|left|right|displaystyle|quad|qquad|circ\b|,|;|!)/g, '')
    .replace(/\\(?:times|cdot)/gu, '*')
    .replace(/\\(?:longrightarrow|rightarrow|to)\b|⟶|→/gu, '=')
    .replace(/\\(?:leq?|leqslant)\b|<=/gu, '≤')
    .replace(/\\(?:geq?|geqslant)\b|>=/gu, '≥')
    .replace(/\\(?:triangle|Delta)|△|Δ/gu, '△')
    .replace(/\\angle|∠/gu, '∠')
    .replace(/\\pi\b/gu, 'π')
    .replace(/\\sqrt/gu, '√')
    .replace(/\\pm/gu, '±')
    .replace(/\\(?:dfrac|tfrac|frac)\s*\{([^{}]*)\}\s*\{([^{}]*)\}/gu, '$1/$2')
    .replace(/\\(?:dfrac|tfrac|frac)\s*([0-9])\s*([0-9])/gu, '$1/$2');
  return normalizeText(
    t
      .replaceAll('+/-', '±')
      .replace(/\\ne(q)?\b/gu, '≠')
      .replace(/\\geqslant/gu, '≥')
      .replace(/\\leqslant/gu, '≤'),
  )
    .replace(/[◦°]/gu, '')
    .replace(/[‘'’′]/gu, "'")
    .replace(/[﹣–‐]/gu, '-')
    .replace(/[、：:!！?？“”"^_()[\]【】|~`]/gu, '')
    .replace(/[÷／⁄∕]/gu, '/')
    .replace(/≈/gu, '=');
}
// A newline is a real boundary between written lines. Normalisation strips it
// (so an anchor may still span a wrapped line), but we remember where it was so
// the adjacent-number guard does not fuse the last digit of one line with the
// first digit of the next (e.g. "…=16.9" + "(1+x)²=1.69" must not read as 16.91).
const LINE_MARK = '\u2424'; // ␤ survives canon: not whitespace, not stripped punctuation.
function canonMarked(s) {
  return canon(String(s ?? '').replace(/\r\n|\r|\n/gu, LINE_MARK));
}
// Split the marked canonical text into the plain canonical string plus a mask:
// boundary[i] is true when a line break preceded character i.
function withBoundaries(marked) {
  let t = '', pending = false;
  const boundary = [];
  for (const ch of marked) {
    if (ch === LINE_MARK) { pending = true; continue; }
    t += ch;
    boundary.push(pending);
    pending = false;
  }
  return { t, boundary };
}
// A transcription may split at an operator or a line break. Join only adjacent,
// non-overlapping pieces inside this same physical region, in reading order.
function joined(g, observations) {
  const allowed = observations.filter(
    (f) => g.box && f.page === g.page && f.box && f.text && (!f.part || f.part === g.part),
  );
  if (allowed.length < 2) return [];
  const follows = (a, b) => {
    if (a.role !== b.role || (a.number != null && b.number != null && a.number !== b.number)) return false;
    const [l, t, r, d] = a.box,
      [x, y, u, v] = b.box;
    const horizontal = Math.min(v, d) - Math.max(t, y) >= 0.55 * Math.min(d - t, v - y);
    const vertical = Math.min(u, r) - Math.max(l, x) >= 0.35 * Math.min(r - l, u - x);
    return (
      (horizontal && x >= r && x - r <= 0.12 * (g.box[2] - g.box[0])) ||
      (vertical && y >= d && y - d <= 0.14 * (g.box[3] - g.box[1]))
    );
  };
  const result = [];
  // Each piece needs a unique next neighbor. Do not try arbitrary permutations of snippets.
  for (const f of allowed) {
    const visited = new Set([f]);
    let last = f,
      s = f.text;
    while (visited.size < allowed.length) {
      const choices = allowed.filter((a) => !visited.has(a) && follows(last, a));
      if (choices.length !== 1) break;
      const n = choices[0];
      if (allowed.filter((a) => follows(a, n)).length !== 1) break;
      last = n;
      visited.add(last);
      // Separate fragments are separate written lines; keep the boundary so the
      // adjacent-number guard treats their junction like a line break.
      s += '\n' + last.text;
      result.push({ text: s });
    }
  }
  return result;
}
export function contentHit(g, observations) {
  if (!g.tokens) return null;
  return observations.concat(joined(g, observations)).some((f) => {
    const { t, boundary } = withBoundaries(canonMarked(f.text));
    return g.tokens.some((raw) => {
      const key = canon(raw);
      if (!key) return false;
      let pos = t.indexOf(key);
      while (pos !== -1) {
        const l = t[pos - 1] ?? '',
          r = t[pos + key.length] ?? '';
        const after = t[pos + key.length + 1] ?? '';
        // A digit on the far side of a line break is not part of the same number.
        const adjacentNumber =
          (/^\d/.test(key) && /[\d.+±-]/.test(l) && !boundary[pos]) ||
          (/\d$/.test(key) && (/\d/.test(r) || (r === '.' && /\d/.test(after))) && !boundary[pos + key.length]);
        const isolated = /^\d+(?:\.\d+)?$/u.test(key) && (/[=<>≥≤+*/−-]/u.test(l) || /[<>≥≤+*/−-]/u.test(r));
        const letters = /^[A-Z]+$/u.test(key) && (/[A-Z]/.test(l) || /[A-Z\d]/.test(r));
        // NFKC turns ½ into 1⁄2 and ² into 2. Do not then accept a linear
        // expression as the prefix of a power, e.g. v=-½t versus v=-½t².
        const exponent = /[=<>≤≥].*[A-Z]$/u.test(key) && /^\d/u.test(r);
        const negated = !key.startsWith('不') && /^(能|有|含|是|可)/u.test(key) && /[不未无非]/u.test(l);
        const inequality = /^[<>]$/.test(key) && r === '=';
        const altered = key === '直角三角形' && t.slice(0, pos).endsWith('等腰');
        if (!adjacentNumber && !isolated && !letters && !exponent && !negated && !inequality && !altered) return true;
        pos = t.indexOf(key, pos + 1);
      }
      return false;
    });
  });
}
