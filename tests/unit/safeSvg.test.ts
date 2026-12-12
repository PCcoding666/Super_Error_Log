import { describe, expect, it } from 'vitest';
import { extractSafeInlineSvg } from '../../src/web/safeSvg.js';

describe('extractSafeInlineSvg allowlist sanitizer', () => {
  it('accepts pure vector/text SVG with local marker url(#id), comments, and safe XML entities', () => {
    const html = `
      <div>
        <svg viewBox="0 0 200 120" width="200" height="120">
          <!-- coordinate axes -->
          <defs>
            <marker id="arrow-1" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
              <path d="M0,0 L6,3 L0,6 Z" fill="#333"/>
            </marker>
          </defs>
          <line x1="10" y1="60" x2="180" y2="60" stroke="#333" stroke-width="2" marker-end="url(#arrow-1)"/>
          <circle cx="95" cy="60" r="4" fill="#e86a17"/>
          <text x="100" y="50" font-size="12" fill="#222">x &lt; 2 &amp; y &gt; 0</text>
        </svg>
      </div>
    `;
    const out = extractSafeInlineSvg(html);
    expect(out).not.toBeNull();
    expect(out).toContain('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120"');
    expect(out).toContain('marker-end="url(#arrow-1)"');
    expect(out).toContain('x &lt; 2 &amp; y &gt; 0');
    expect(out).not.toContain('<!--');
  });

  it('rejects disallowed elements: script, foreignObject, image, feImage, use, style, a', () => {
    const cases = [
      '<svg viewBox="0 0 10 10"><script>alert(1)</script><circle cx="5" cy="5" r="3"/></svg>',
      '<svg viewBox="0 0 10 10"><foreignObject><div>hi</div></foreignObject><circle cx="5" cy="5" r="3"/></svg>',
      '<svg viewBox="0 0 10 10"><image href="file:///etc/passwd" width="10" height="10"/><circle cx="5" cy="5" r="3"/></svg>',
      '<svg viewBox="0 0 10 10"><feImage href="https://evil.example/a.png"/><circle cx="5" cy="5" r="3"/></svg>',
      '<svg viewBox="0 0 10 10"><use href="#x"/><circle cx="5" cy="5" r="3"/></svg>',
      '<svg viewBox="0 0 10 10"><style>@import url("https://evil.example/x.css");</style><circle cx="5" cy="5" r="3"/></svg>',
      '<svg viewBox="0 0 10 10"><a href="https://evil.example"><circle cx="5" cy="5" r="3"/></a></svg>',
    ];
    for (const c of cases) {
      expect(extractSafeInlineSvg(c)).toBeNull();
    }
  });

  it('rejects unquoted attributes, event handlers, inline style, external/file URLs, and namespaced attributes', () => {
    const cases = [
      '<svg viewBox="0 0 10 10" onload="alert(1)"><circle cx="5" cy="5" r="3"/></svg>',
      '<svg viewBox="0 0 10 10" onload=alert(1)><circle cx="5" cy="5" r="3"/></svg>',
      '<svg viewBox="0 0 10 10"><circle cx=5 cy="5" r="3"/></svg>',
      '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="3" style="fill:url(https://evil.example/p)"/></svg>',
      '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="3" fill="url(https://evil.example/p)"/></svg>',
      '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="3" fill="url(file:///etc/passwd)"/></svg>',
      '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="3" fill="url(//evil.example/p)"/></svg>',
      '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="3" xlink:href="https://evil.example"/></svg>',
      '<svg viewBox="0 0 10 10" xml:base="file:///etc/"><circle cx="5" cy="5" r="3"/></svg>',
    ];
    for (const c of cases) {
      expect(extractSafeInlineSvg(c)).toBeNull();
    }
  });

  it('rejects DOCTYPE/ENTITY XXE, processing instructions, numeric entities, unbalanced tags, and empty SVGs', () => {
    const cases = [
      '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg viewBox="0 0 10 10"><text x="1" y="5">&xxe;</text></svg>',
      '<svg viewBox="0 0 10 10"><!ENTITY x "1"><circle cx="5" cy="5" r="3"/></svg>',
      '<?xml-stylesheet type="text/xsl" href="file:///etc/passwd"?><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="3"/></svg>',
      '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="3" fill="&#x75;rl(http://evil.example)"/></svg>',
      '<svg viewBox="0 0 10 10"><text x="1" y="5">&#60;script&#62;</text></svg>',
      '<svg viewBox="0 0 10 10"><g><circle cx="5" cy="5" r="3"/></svg>',
      '<svg viewBox="0 0 10 10"><defs></defs></svg>',
      '<svg viewBox="0 0 10 10">stray text outside text element<circle cx="5" cy="5" r="3"/></svg>',
    ];
    for (const c of cases) {
      expect(extractSafeInlineSvg(c)).toBeNull();
    }
  });

  it('clamps oversized root SVG dimensions to 1200px and rejects physical units or non-positive sizes', () => {
    const clamped = extractSafeInlineSvg('<svg width="99999" height="4800px" viewBox="0 0 100 100"><circle cx="50" cy="50" r="20"/></svg>');
    expect(clamped).toContain('width="1200"');
    expect(clamped).toContain('height="1200"');
    expect(extractSafeInlineSvg('<svg width="100%" height="240"><circle cx="10" cy="10" r="5"/></svg>')).toContain('width="100%"');
    expect(extractSafeInlineSvg('<svg width="500cm" height="500cm"><circle cx="10" cy="10" r="5"/></svg>')).toBeNull();
    expect(extractSafeInlineSvg('<svg width="0" height="100"><circle cx="10" cy="10" r="5"/></svg>')).toBeNull();
  });
});
