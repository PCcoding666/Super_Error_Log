/**
 * Strict element-and-attribute allowlist sanitizer for server-side SVG rasterization (sharp / librsvg).
 *
 * Model-generated HTML figures can contain arbitrary markup. Rather than blacklisting known
 * dangerous constructs, we parse `<svg>…</svg>` and re-emit XML from an explicit allowlist of
 * pure vector/text elements and presentation attributes:
 * - No `<script>`, `<foreignObject>`, `<image>`, `<feImage>`, `<use>`, `<style>`, `<a>`, DOCTYPE/ENTITY/CDATA, or XML PIs.
 * - No `style`, `href`, `xlink:href`, `src`, `filter`, or `on*` attributes; all attributes must be quoted.
 * - No numeric character references (`&#…;`) or unknown named entities.
 * - Attribute values cannot contain `:`, `//`, or `url(`, except `url(#localId)` on paint/marker/clip attributes.
 */

const MAX_SVG_CHARS = 30_000;
const MAX_ROOT_DIMENSION_PX = 1200;

const ALLOWED_TAGS: Record<string, string> = {
  svg: 'svg',
  g: 'g',
  defs: 'defs',
  marker: 'marker',
  clippath: 'clipPath',
  lineargradient: 'linearGradient',
  radialgradient: 'radialGradient',
  stop: 'stop',
  path: 'path',
  circle: 'circle',
  rect: 'rect',
  line: 'line',
  polygon: 'polygon',
  polyline: 'polyline',
  ellipse: 'ellipse',
  text: 'text',
  tspan: 'tspan',
};

const DRAWABLE_TAGS = new Set([
  'path', 'circle', 'rect', 'line', 'polygon', 'polyline', 'ellipse', 'text',
]);

const TEXT_CONTAINER_TAGS = new Set(['text', 'tspan']);

const ALLOWED_ATTRS: Record<string, string> = {
  id: 'id',
  viewbox: 'viewBox',
  width: 'width',
  height: 'height',
  preserveaspectratio: 'preserveAspectRatio',
  d: 'd',
  cx: 'cx',
  cy: 'cy',
  r: 'r',
  rx: 'rx',
  ry: 'ry',
  x: 'x',
  y: 'y',
  x1: 'x1',
  y1: 'y1',
  x2: 'x2',
  y2: 'y2',
  dx: 'dx',
  dy: 'dy',
  points: 'points',
  pathlength: 'pathLength',
  fill: 'fill',
  'fill-opacity': 'fill-opacity',
  'fill-rule': 'fill-rule',
  stroke: 'stroke',
  'stroke-width': 'stroke-width',
  'stroke-opacity': 'stroke-opacity',
  'stroke-dasharray': 'stroke-dasharray',
  'stroke-dashoffset': 'stroke-dashoffset',
  'stroke-linecap': 'stroke-linecap',
  'stroke-linejoin': 'stroke-linejoin',
  'stroke-miterlimit': 'stroke-miterlimit',
  opacity: 'opacity',
  transform: 'transform',
  'clip-path': 'clip-path',
  'marker-start': 'marker-start',
  'marker-mid': 'marker-mid',
  'marker-end': 'marker-end',
  markerwidth: 'markerWidth',
  markerheight: 'markerHeight',
  markerunits: 'markerUnits',
  refx: 'refX',
  refy: 'refY',
  orient: 'orient',
  clippathunits: 'clipPathUnits',
  gradientunits: 'gradientUnits',
  gradienttransform: 'gradientTransform',
  offset: 'offset',
  'stop-color': 'stop-color',
  'stop-opacity': 'stop-opacity',
  'text-anchor': 'text-anchor',
  'dominant-baseline': 'dominant-baseline',
  'alignment-baseline': 'alignment-baseline',
  'font-size': 'font-size',
  'font-weight': 'font-weight',
  'font-style': 'font-style',
  'font-family': 'font-family',
  'letter-spacing': 'letter-spacing',
};

const LOCAL_URL_REF_ATTRS = new Set([
  'fill', 'stroke', 'clip-path', 'marker-start', 'marker-mid', 'marker-end',
]);

const LOCAL_URL_REF_RE = /^url\(#[A-Za-z][A-Za-z0-9_-]{0,63}\)$/;
const SAFE_ENTITY_RE = /^&(lt|gt|amp|quot|apos);/;

function hasUnsafeEntitiesOrControlChars(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return true;
    if (input[i] === '&') {
      if (!SAFE_ENTITY_RE.test(input.slice(i))) return true;
    }
  }
  return false;
}

function decodeSafeEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function parseAllowedAttributes(rawAttrs: string, isRootSvg: boolean): Array<[string, string]> | null {
  const out: Array<[string, string]> = [];
  const seen = new Set<string>();
  let rest = rawAttrs.trim();
  const attrRe = /^([A-Za-z][A-Za-z0-9:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')\s*/;
  while (rest.length > 0) {
    const m = attrRe.exec(rest);
    if (!m) return null; // Rejects unquoted, boolean, or malformed attributes.
    rest = rest.slice(m[0].length);
    const rawName = m[1]!;
    const rawVal = m[2] ?? m[3] ?? '';
    const lowerName = rawName.toLowerCase();

    if (lowerName === 'xmlns') {
      if (!isRootSvg) return null;
      if (rawVal.trim() !== 'http://www.w3.org/2000/svg') return null;
      continue; // Root xmlns is always emitted canonically.
    }
    if (lowerName.includes(':')) return null; // Rejects xlink:href, xml:base, etc.

    const canonical = ALLOWED_ATTRS[lowerName];
    if (!canonical) return null;
    if (seen.has(canonical)) return null;

    const decoded = decodeSafeEntities(rawVal).trim();
    if (/[\u0000-\u001f<>]/.test(decoded)) return null;

    if (/url\s*\(/i.test(decoded)) {
      if (!LOCAL_URL_REF_ATTRS.has(canonical) || !LOCAL_URL_REF_RE.test(decoded)) {
        return null;
      }
    } else if (decoded.includes(':') || decoded.includes('//') || decoded.includes('\\')) {
      return null;
    }

    if (canonical === 'id' && !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(decoded)) {
      return null;
    }

    let finalValue = decoded;
    if (isRootSvg && (canonical === 'width' || canonical === 'height')) {
      // Allow percentage (e.g. "100%") or finite px/unitless numbers clamped to MAX_ROOT_DIMENSION_PX;
      // reject physical units (cm, mm, in, pt, pc) that could inflate raster dimensions.
      if (/^\d+(?:\.\d+)?%$/.test(decoded)) {
        finalValue = decoded;
      } else {
        const pxMatch = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(decoded);
        if (!pxMatch) return null;
        const num = Number(pxMatch[1]);
        if (!Number.isFinite(num) || num <= 0) return null;
        finalValue = String(Math.min(MAX_ROOT_DIMENSION_PX, Math.round(num)));
      }
    }

    seen.add(canonical);
    out.push([canonical, finalValue]);
  }
  return out;
}

export function extractSafeInlineSvg(html: string): string | null {
  if (typeof html !== 'string' || html.length === 0) return null;
  // Reject XXE / entity declarations / XML PIs anywhere in the source payload.
  if (/<!(?:ENTITY|\[CDATA\[)|<!DOCTYPE\s+(?!html\s*>)|<\?/i.test(html)) return null;
  const match = /<svg\b[\s\S]*?<\/svg>/i.exec(html);
  if (!match) return null;
  const raw = match[0];
  if (raw.length > MAX_SVG_CHARS) return null;

  // Reject any remaining <! declaration inside <svg>.
  if (/<!(?:DOCTYPE|ENTITY|\[CDATA\[)|<\?/i.test(raw)) return null;

  // Strip benign HTML/XML comments (`<!-- ... -->`), rejecting nested/broken comment delimiters.
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/g, '');
  if (withoutComments.includes('<!--') || withoutComments.includes('-->')) return null;
  if (hasUnsafeEntitiesOrControlChars(withoutComments)) return null;

  const stack: string[] = [];
  const emitted: string[] = [];
  let hasDrawable = false;
  let cursor = 0;
  let rootClosed = false;

  const tagRe = /<(\/?)([A-Za-z][A-Za-z0-9:-]*)([\s\S]*?)>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(withoutComments)) !== null) {
    if (rootClosed) return null;
    const textBetween = withoutComments.slice(cursor, m.index);
    if (textBetween.includes('<') || textBetween.includes('>')) return null;
    if (textBetween.trim().length > 0) {
      const parent = stack[stack.length - 1];
      if (!parent || !TEXT_CONTAINER_TAGS.has(parent)) return null;
      emitted.push(escapeXmlText(decodeSafeEntities(textBetween)));
    }
    cursor = m.index + m[0].length;

    const isClosing = m[1] === '/';
    const rawTagName = m[2]!;
    if (rawTagName.includes(':')) return null;
    const canonicalTag = ALLOWED_TAGS[rawTagName.toLowerCase()];
    if (!canonicalTag) return null;

    let inner = m[3] ?? '';
    let selfClosing = false;
    if (!isClosing && /\/\s*$/.test(inner)) {
      selfClosing = true;
      inner = inner.replace(/\/\s*$/, '');
    }

    if (isClosing) {
      if (inner.trim().length > 0) return null;
      const expected = stack.pop();
      if (expected !== canonicalTag) return null;
      emitted.push(`</${canonicalTag}>`);
      if (stack.length === 0) rootClosed = true;
      continue;
    }

    const isRoot = stack.length === 0;
    if (isRoot && canonicalTag !== 'svg') return null;
    if (!isRoot && canonicalTag === 'svg') return null;
    if (isRoot && selfClosing) return null;

    const attrs = parseAllowedAttributes(inner, isRoot);
    if (!attrs) return null;

    if (DRAWABLE_TAGS.has(canonicalTag)) hasDrawable = true;

    const attrParts: string[] = [];
    if (isRoot) attrParts.push('xmlns="http://www.w3.org/2000/svg"');
    for (const [k, v] of attrs) {
      attrParts.push(`${k}="${escapeXmlAttr(v)}"`);
    }
    const attrStr = attrParts.length > 0 ? ` ${attrParts.join(' ')}` : '';
    if (selfClosing) {
      emitted.push(`<${canonicalTag}${attrStr}/>`);
    } else {
      stack.push(canonicalTag);
      emitted.push(`<${canonicalTag}${attrStr}>`);
    }
  }

  if (!rootClosed || stack.length !== 0) return null;
  if (withoutComments.slice(cursor).trim().length > 0) return null;
  if (!hasDrawable) return null;

  return emitted.join('');
}
