/**
 * #360 候选题详情：你写的保留换行与表格；候选答案里没有分隔行的宽松表格允许空格（含首尾空格）。
 * 全部为合成数据。只测渲染行为，不读源码字符串。
 */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { IntakeCandidateDetail } from '../../src/web/apiTypes.js';
import { Recognized } from '../../client/src/components/CandidateDetailModal.js';

function detail(overrides: Partial<IntakeCandidateDetail>): IntakeCandidateDetail {
  return {
    id: 'q-1', revision: 1, label: '第 1 题', subject: null, stem: [], verdict: 'confirm',
    crop: null, figures: [], source: null, work: [], marks: [], answers: [], grades: [],
    ...overrides,
  };
}

function render(detailValue: IntakeCandidateDetail): string {
  return renderToStaticMarkup(Recognized({ detail: detailValue }));
}

/** 只取「你写的」区块，避免答案/题干里的同名标记混进来。 */
function workSection(html: string): string {
  const start = html.indexOf('data-testid="candidate-work"');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = html.indexOf('data-testid="candidate-mark"');
  return html.slice(start, end === -1 ? html.indexOf('已有的答案和判断') : end);
}

const WORK_TABLE = ['设 y=kx+b，列表：', '| x | 1 | 2 | 3 |', '| y |  | 5 |  |'].join('\n');

describe('#360 你写的：换行与表格原样保留', () => {
  it('keeps line breaks in the pre-wrap stem text, not a collapsed paragraph', () => {
    const html = render(detail({ work: [{ text: '第一步：设未知数\n第二步：列方程\n第三步：求解', label: null }] }));
    const work = workSection(html);
    expect(work).toContain('class="stem-text"');
    expect(work).toContain('第一步：设未知数\n第二步：列方程\n第三步：求解');
  });

  it('draws a delimiter-less pipe table with blank cells, keeping every real cell', () => {
    const html = render(detail({ work: [{ text: WORK_TABLE, label: null }] }));
    const work = workSection(html);
    expect(work).toContain('<table');
    expect(work).toContain('<th>x</th>');
    expect(work).toContain('<td>5</td>');
    // 首尾空格都是真格子：y 行 4 格，其中两格为空。
    expect(work).toContain('<tr><td>y</td><td></td><td>5</td><td></td></tr>');
    expect(work).toContain('设 y=kx+b，列表：');
    expect(work).not.toContain('| x | 1 | 2 | 3 |');
  });

  it('keeps the 订正 label and student authorship next to the typeset text', () => {
    const html = render(detail({ work: [{ text: WORK_TABLE, label: '订正' }] }));
    const work = workSection(html);
    expect(work).toContain('订正：');
    expect(work).toContain('<table');
  });

  it('leaves absolute-value prose as text, never a table', () => {
    const html = render(detail({ work: [{ text: '由 |x-1| = |y+2| 得\nx-1 = y+2 或 x-1 = -(y+2)', label: null }] }));
    const work = workSection(html);
    expect(work).not.toContain('<table');
    expect(work).toContain('由 |x-1| = |y+2| 得\nx-1 = y+2 或 x-1 = -(y+2)');
  });
});

describe('#360 候选答案：宽松表格允许空格，标签与过期提示不变', () => {
  const ANSWER_TABLE = ['| 时段 | 周一 | 周二 |', '| 上午 | 语文 |  |', '| 下午 |  | 数学 |'].join('\n');

  it('renders blank cells as real cells and keeps source/stale wording', () => {
    const html = render(detail({ answers: [{ text: ANSWER_TABLE, source: 'manual', stale: true, claimedSource: '照片第 2 页', fromPhoto: false }] }));
    expect(html).toContain('你手填的');
    expect(html).toContain('依据已过期');
    expect(html).toContain('来源：照片第 2 页');
    expect(html).toContain('<th>时段</th>');
    expect(html).toContain('<tr><td>上午</td><td>语文</td><td></td></tr>');
    expect(html).toContain('<tr><td>下午</td><td></td><td>数学</td></tr>');
    expect(html).not.toContain('| 上午 | 语文 |');
  });

  it('renders single-letter and symbolic answer cells as a real table without swallowing prose', () => {
    const text = 'x | 1 | 2\ny | 2 | m\nz | a+b | 5\n当 x ≥ 2 时 | x - 2 | = x - 2';
    const html = render(detail({ answers: [{ text, source: 'manual', stale: false, claimedSource: null, fromPhoto: false }] }));
    expect(html).toContain('<th>x</th>');
    expect(html).toContain('<tr><td>y</td><td>2</td><td>m</td></tr>');
    expect(html).toContain('<tr><td>z</td><td>a+b</td><td>5</td></tr>');
    expect(html).toContain('当 x ≥ 2 时 | x - 2 | = x - 2');
    expect(html).not.toContain('<td>当 x ≥ 2 时</td>');
  });

  it('still renders a GFM table with a delimiter row', () => {
    const html = render(detail({ answers: [{ text: '| a | b |\n|---|---|\n| 1 |  |', source: 'ai', stale: false, claimedSource: null, fromPhoto: false }] }));
    expect(html).toContain('AI 给的');
    expect(html).toContain('<tr><td>1</td><td></td></tr>');
  });

  it('keeps prose answers as plain text', () => {
    const html = render(detail({ answers: [{ text: 'x = 2 或 x = -3', source: 'imported', stale: false, claimedSource: null, fromPhoto: true }] }));
    expect(html).toContain('照片里的');
    expect(html).toContain('x = 2 或 x = -3');
    expect(html).not.toContain('<table');
  });
});
