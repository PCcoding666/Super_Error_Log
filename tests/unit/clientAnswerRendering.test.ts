/**
 * #329 badcase 回归：讲解/解答里的 $…$ 公式必须排版，不得原文泄露。
 * badcase 原文为 AI 生成讲解文字（不含学生身份信息），锁成 fixture。
 */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from '../../client/src/components/Markdown.js';
import { AnswerText, MAX_RENDERED_FORMULAS } from '../../src/shared/answerText.js';

const BADCASE_LINES = [
  '第 (3) 问，$\\triangle PBC$ 面积最大。$B(3,0)$，$C(0,-3)$，直线 $BC: y=x-3$。设 $P(t, t^2-2t-3)$（$0<t<3$）。',
  '由 $C(0,-3)$，设 $P(t, t^2-2t-3)$。由 $S_{\\triangle PAB}=10$ 得 $\\frac{1}{2} \\cdot AB \\cdot |y_P|=10$。因 $AB=4$，故 $|y_P|=5$。',
  '设 $P(t, t^2-2t-3)$，$0<t<3$。$P$ 到直线 $BC: x-y-3=0$ 的距离 $d=\\frac{|3t-t^2|}{\\sqrt{5}}$。',
  '因 $y_P=-5$，解 $t^2-2t-3=-5$，即 $t^2-2t+2=0$。判别式 $\\Delta=4-8=-4<0$，无实数解。',
];

describe('#329 client Markdown: inline $…$ among CJK renders, never leaks raw', () => {
  it.each(BADCASE_LINES)('badcase line %#', (line) => {
    const html = renderToStaticMarkup(Markdown({ text: line }));
    expect(html).toContain('<math');
    expect(html).not.toContain('$');
  });
});

describe('#329 AnswerText (reference answers / traces): typeset formulas, keep verbatim original', () => {
  it('renders inline and display LaTeX without leaking $ into the typeset content', () => {
    const text = '由 $S_{\\triangle PAB}=10$ 得 $$\\frac{1}{2} \\cdot AB \\cdot |y_P|=10$$，故 $|y_P|=5$。';
    const html = renderToStaticMarkup(AnswerText({ text }));
    const typeset = html.split('<details')[0]!;
    expect(typeset).toContain('<math');
    expect(typeset).toContain('display="block"');
    // 可见文字不得含 $（title 悬停原文与 MathML annotation 是源码标注，不算泄露）。
    const visible = typeset.replace(/title="[^"]*"/g, '').replace(/<annotation[^>]*>[\s\S]*?<\/annotation>/g, '');
    expect(visible).not.toContain('$');
    // 原文逐字保留在「查看原文」里，存储与作者归属不变。
    expect(html).toContain('查看原文');
    expect(html).toContain(text.replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
  });

  it('typesets Unicode math atoms in student work without rewriting them', () => {
    const html = renderToStaticMarkup(AnswerText({ text: 'x = √3' }));
    expect(html).toContain('<msqrt>');
    expect(html).toContain('查看原文');
  });

  it('keeps currency and plain prose verbatim (no math)', () => {
    const text = '单价 $5，合计 $10。x = 2';
    const html = renderToStaticMarkup(AnswerText({ text }));
    expect(html).not.toContain('<math');
    expect(html).toContain(text);
  });

  it('leaves overlong text verbatim', () => {
    const text = `$x=1$${'a'.repeat(20001)}`;
    const html = renderToStaticMarkup(AnswerText({ text }));
    expect(html).not.toContain('<math');
    expect(html).toContain('a'.repeat(100));
  });

  it('bounds rendered formula count; overflow stays readable verbatim（审查 #333）', () => {
    const many = '$a$ '.repeat(MAX_RENDERED_FORMULAS + 100);
    const html = renderToStaticMarkup(AnswerText({ text: many }));
    const mathCount = (html.match(/<math/gu) ?? []).length;
    expect(mathCount).toBeGreaterThan(0);
    expect(mathCount).toBeLessThanOrEqual(MAX_RENDERED_FORMULAS);
    // 超出上限的 $a$ 按原文保留，文字不丢。
    expect(html).toContain('$a$');
  });
});
