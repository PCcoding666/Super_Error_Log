import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AnswerText } from '../../src/shared/answerText.js';

// #329 用相同的四行回放记录弹层和参考答案的真实排版路径。
// 一行已有其它 <math> 时，漏掉其中一个不等式也必须能测出来。
const examples = [
  ['第 (3) 问，$\\triangle PBC$ 面积最大。$B(3,0)$，$C(0,-3)$，直线 $BC: y=x-3$。设 $P(t, t^2-2t-3)$（$0<t<3$）。', 6],
  ['由 $C(0,-3)$，设 $P(t, t^2-2t-3)$。由 $S_{\\triangle PAB}=10$ 得 $\\frac{1}{2} \\cdot AB \\cdot |y_P|=10$。因 $AB=4$，故 $|y_P|=5$。', 6],
  ['设 $P(t, t^2-2t-3)$，$0<t<3$。$P$ 到直线 $BC: x-y-3=0$ 的距离 $d=\\frac{|3t-t^2|}{\\sqrt{5}}$。', 5],
  ['因 $y_P=-5$，解 $t^2-2t-3=-5$，即 $t^2-2t+2=0$。判别式 $\\Delta=4-8=-4<0$，无实数解。', 4],
] as const;

function typeset(text: string) {
  const html = renderToStaticMarkup(AnswerText({ text }));
  // 排除折叠的「查看原文」、MathML 源码标注、title 等属性。
  const content = html.split('<details')[0]!.replace(/<annotation\b[^>]*>[\s\S]*?<\/annotation>/g, '');
  const visible = content.replace(/<[^>]*>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>');
  return { visible, formulas: content.match(/<math\b/g) ?? [], display: /<math\b[^>]*\bdisplay="block"/.test(content) };
}

describe('#329 参考答案和记录中的数字起始公式', () => {
  it.each(examples)('用例 %# 中的每个公式都要排版', (line, count) => {
    const { visible, formulas } = typeset(line);
    expect(visible).not.toContain('$');
    expect(formulas).toHaveLength(count);
  });

  it.each(['4', ' 4 ', '-2.5', '2x', '3-1', '0<t<3'])('数学式 %s 的内容完整，界符不可见', tex => {
    const { visible, formulas } = typeset('结果为 $' + tex + '$。');
    expect(visible.replaceAll('−', '-')).toBe('结果为 ' + tex.trim() + '。');
    expect(formulas).toHaveLength(1);
  });

  it.each(['单价 $5，合计 $10。', '$5, then $10', '第一件 $3.50，第二件 $4.20。',
    '$5, $10', '$5-$10', '$3.50–$4.20', '$5 + $10', '$5，$10，$15',
    '价格 $1,200, $1,500。', '价格 $1,200.50, $2,300.75。', '价格 $.50, $.75。',
    '价格 $-5, $-10。', '价格 $5, $ 10。'])('价格用例 %# 逐字保留', text => {
    const { visible, formulas } = typeset(text);
    expect(visible).toBe(text);
    expect(formulas).toHaveLength(0);
  });

  it.each([
    ['价格 $5，解方程 $x=2$。', '价格 $5，解方程 x=2。'],
    ['价格 $5，结果为 $4$。', '价格 $5，结果为 4。'],
    ['标价 $5，$10，计算 $0<t<3$。', '标价 $5，$10，计算 0<t<3。'],
    ['代入 $x=2$，票价 $5-$10。', '代入 x=2，票价 $5-$10。'],
    ['单价 $5，列式 $$x=1$$。', '单价 $5，列式 x=1。'],
    ['价格 $5, $x=2$。', '价格 $5, x=2。'],
    ['总价 $5，$$x=1$$。', '总价 $5，x=1。'],
  ])('价格与公式混排用例 %# 只处理公式', (text, expected) => {
    const { visible, formulas, display } = typeset(text);
    expect(visible).toBe(expected);
    expect(display).toBe(text.includes('$$'));
    expect(formulas).toHaveLength(1);
  });
});
