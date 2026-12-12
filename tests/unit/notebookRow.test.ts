import { describe, expect, it } from 'vitest';
import { notebookRowText } from '../../client/src/lib/notebookRow.js';

const item = (excerpt: string, chapter = '一元二次方程') => ({ excerpt, chapter });

describe('错题本列表行文字层级 (#294)', () => {
  it('同章节六道题：主信息各自是题干，第一眼可区分，章节只作辅助', () => {
    const stems = [
      '判别式大于零，求参数 k 的取值范围',
      '已知两根之和为 5，写出一个满足条件的方程',
      '用配方法解 x² + 6x + 5 = 0',
      '应用题：每件降价多少元时利润最大',
      '利用根与系数的关系证明两根异号',
      '换元法解分式方程，注意验根',
    ];
    const rows = stems.map(stem => notebookRowText(item(stem), 1));
    expect(rows.map(row => row.primary)).toEqual(stems);
    expect(new Set(rows.map(row => row.primary)).size).toBe(6);
    for (const row of rows) expect(row.chapter).toBe('一元二次方程');
  });

  it('长题不在数据层截断，两行截断交给 CSS；首尾空白去掉', () => {
    const long = '已知抛物线 y = ax² + bx + c 经过 A(1, 0)、B(3, 0)、C(0, 3) 三点，求它的解析式，并判断顶点是否落在直线 y = x + 1 上，说明理由。';
    expect(notebookRowText(item(long), 1).primary).toBe(long);
    expect(notebookRowText(item('  短题干 \n'), 1).primary).toBe('短题干');
  });

  it('空题干与纯空白题干回退「查看原图」，章节辅助仍在', () => {
    for (const excerpt of ['', '   ', '\n\t']) {
      const row = notebookRowText(item(excerpt), 3);
      expect(row.primary).toBe('查看原图');
      expect(row.chapter).toBe('一元二次方程');
    }
  });

  it('多选复选框读出题干而不是章节；空白题用可区分的序号', () => {
    expect(notebookRowText(item('判别式大于零，求参数 k 的取值范围'), 2).selectLabel)
      .toBe('选择 判别式大于零，求参数 k 的取值范围');
    const second = notebookRowText(item(''), 2).selectLabel;
    const fifth = notebookRowText(item(''), 5).selectLabel;
    expect(second).toContain('查看原图');
    expect(fifth).toContain('查看原图');
    expect(second).not.toBe(fifth);
    expect(second).not.toContain('一元二次方程');
  });

  it('章节缺失时辅助行回退未分类，不影响题干主信息', () => {
    const row = notebookRowText({ excerpt: '短题', chapter: '' }, 1);
    expect(row.chapter).toBe('未分类');
    expect(row.primary).toBe('短题');
  });
});
