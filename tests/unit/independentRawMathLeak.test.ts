/**
 * #329 独立回归（另一路视角）：学生端参考解答/解题过程里的 $…$ 不得原文泄露。
 * 自写合成 fixture，不复用既有 badcase 字符串。
 */
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from '../../client/src/components/Markdown.js';
import { AnswerText, MAX_RENDERED_FORMULAS } from '../../src/shared/answerText.js';

// SolutionModal 用 bundler 风格的无扩展名相对导入，被根 NodeNext program 静态引入会报 TS2835；
// 用运行时动态导入，既拿到真实 TraceAnswer，又不把 client 文件拉进根 typecheck。
const SOLUTION_MODAL_SPECIFIER = '../../client/src/components/SolutionModal.js';
type TraceAnswerComponent = (props: { text: string }) => ReactNode;

/** 去掉「查看原文」兜底块、悬停原文 title 与 MathML 源码标注，只留排版后的可见文字。 */
const visibleTypeset = (html: string): string => html
  .split('<details')[0]!
  .replace(/title="[^"]*"/g, '')
  .replace(/<annotation[^>]*>[\s\S]*?<\/annotation>/g, '');

describe('#329 indep: TraceAnswer 冷缓存先显示原文，排版组件本体再排版', () => {
  it('lazy 分片未就绪时渲染 <pre> 原文且不抛错', async () => {
    const { TraceAnswer } = (await import(SOLUTION_MODAL_SPECIFIER)) as { TraceAnswer: TraceAnswerComponent };
    const text = '由 $a^2+b^2=c^2$ 得 $c=\\sqrt{a^2+b^2}$，代入即得。';
    let html = '';
    expect(() => { html = renderToStaticMarkup(TraceAnswer({ text })); }).not.toThrow();
    // Suspense fallback 逐字保留原文（此时排版 chunk 尚未解析）。
    expect(html).toContain('<pre>');
    expect(html).toContain('由 ');
    expect(html).toContain('$a^2+b^2=c^2$');
  });

  it('AnswerText 直接排版中文中的行内与独立公式，可见文字不含 $', () => {
    const text = '由勾股定理 $a^2+b^2=c^2$ 可得斜边 $$c=\\sqrt{a^2+b^2}$$，代入 $a=3$、$b=4$ 得 $c=5$。';
    const html = renderToStaticMarkup(AnswerText({ text }));
    const typeset = visibleTypeset(html);
    expect(typeset).toContain('<math');
    expect(typeset).toContain('display="block"');
    expect(typeset).not.toContain('$');
    // 中文散文在排版后仍逐字保留。
    expect(typeset).toContain('由勾股定理');
    expect(typeset).toContain('可得斜边');
  });
});

describe('#329 indep: 多行中考式解题过程，公式排版后中文逐字保留', () => {
  const LINES = [
    '（1）已知抛物线 $y=x^2-2x-3$ 与 $x$ 轴交于 $A(-1,0)$、$B(3,0)$ 两点，与 $y$ 轴交于点 $C(0,-3)$。',
    '（2）设 $P(t,t^2-2t-3)$，连接 $PB$、$PC$，求 $\\triangle PBC$ 面积的最大值。',
    '（3）把 $y=|x-1|$ 改写成分段函数 $y=\\begin{cases}x-1,&x\\ge 1\\\\1-x,&x<1\\end{cases}$。',
    '答：面积的最大值为 $\\frac{9}{2}$，此时 $t=\\frac{3}{2}$。',
  ];
  const FRAGMENTS = ['已知抛物线', '轴交于', '两点', '连接', '面积的最大值', '改写成分段函数', '此时'];

  it('排版出 <math> 且每段中文都在可见文字中原样出现', () => {
    const text = LINES.join('\n');
    const html = renderToStaticMarkup(AnswerText({ text }));
    const typeset = visibleTypeset(html);
    expect(typeset).toContain('<math');
    for (const fragment of FRAGMENTS) expect(typeset).toContain(fragment);
    // 原文逐字保留在「查看原文」里（仅作 HTML 转义），存储与作者归属不变。
    expect(html).toContain('查看原文');
    const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    expect(html).toContain(escaped);
  });
});

describe('#329 indep: 公式条数上限', () => {
  it('300 个 $a$ 只排版到 MAX_RENDERED_FORMULAS，溢出部分按原文可读', () => {
    const text = '$a$ '.repeat(300);
    const html = renderToStaticMarkup(AnswerText({ text }));
    const mathCount = (html.match(/<math/gu) ?? []).length;
    expect(mathCount).toBe(MAX_RENDERED_FORMULAS);
    // 超出预算的公式退回原文，文字不丢。
    expect(html).toContain('$a$');
  });
});

describe('#329 indep: Markdown 中文之间的行内 $…$', () => {
  it('中文语境里的行内公式排成 <math>，不残留 $', () => {
    const text = '已知 $2x+1=9$，解得 $x=4$；故 $x$ 的值为 $4$。';
    const html = renderToStaticMarkup(Markdown({ text }));
    expect(html).toContain('<math');
    expect(html).not.toContain('$');
    expect(html).toContain('已知');
    expect(html).toContain('解得');
  });
});
