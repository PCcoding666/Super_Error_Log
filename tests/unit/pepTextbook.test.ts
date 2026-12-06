import { describe, expect, it } from 'vitest';
import { matchPepChapter, pepSectionsOf, pepTextbookPromptText, PEP_JUNIOR_TEXTBOOK } from '../../src/classification/pepTextbook.js';
import { chapterOf } from '../../src/classification/itemCategories.js';

describe('人教版 textbook catalog (#209)', () => {
  it('resolves an exact title or a name without its prefix, within the subject', () => {
    expect(matchPepChapter('化学', '第四单元 自然界的水')?.title).toBe('第四单元 自然界的水');
    expect(matchPepChapter('化学', ' 自然界的水 ')?.title).toBe('第四单元 自然界的水');
    expect(matchPepChapter('数学', '二次函数')?.title).toBe('第二十六章 二次函数');
    expect(matchPepChapter('物理', '欧姆定律')?.title).toBe('第十七章 欧姆定律');
  });

  it('rejects a section name, a made-up chapter and a chapter from another subject', () => {
    expect(matchPepChapter('化学', '水的净化')).toBeNull();
    expect(matchPepChapter('化学', '水的组成')).toBeNull();
    expect(matchPepChapter('数学', '自然界的水')).toBeNull();
    expect(matchPepChapter('化学', null)).toBeNull();
  });

  it('with no subject, matches across subjects only when unambiguous', () => {
    expect(matchPepChapter(null, '自然界的水')?.title).toBe('第四单元 自然界的水');
    expect(matchPepChapter('', '浮力')?.title).toBe('第十章 浮力');
  });

  it('keeps only sections of the matched chapter, in catalog spelling, deduplicated, at most three', () => {
    const water = matchPepChapter('化学', '自然界的水')!;
    expect(pepSectionsOf(water, ['课题2 水的组成', '水的净化', '水的组成', '微粒模型', '水资源及其利用', '物质组成的表示'])).toEqual(['水的组成', '水资源及其利用', '物质组成的表示']);
    const circle = matchPepChapter('数学', '圆')!;
    expect(pepSectionsOf(circle, ['29.3 弧长和扇形面积', '直线与圆'])).toEqual(['弧长和扇形面积']);
  });

  it('chapter titles are unique and every subject appears in the prompt text', () => {
    const titles = PEP_JUNIOR_TEXTBOOK.flatMap(s => s.chapters.map(c => `${s.subject}:${c.title}`));
    expect(new Set(titles).size).toBe(titles.length);
    const text = pepTextbookPromptText();
    for (const s of ['【数学】', '【物理】', '【化学】', '第四单元 自然界的水：水资源及其利用；水的组成；物质组成的表示']) expect(text).toContain(s);
  });

  it('a stored textbook chapter is displayed as is, not folded into a short catalog topic', () => {
    expect(chapterOf('数学', '第二十九章 圆', [], '初中')).toBe('第二十九章 圆');
    expect(chapterOf('化学', '第四单元 自然界的水', [], '初中')).toBe('第四单元 自然界的水');
    // Older free-text chapters keep the existing normalization.
    expect(chapterOf('数学', '一元二次方程的根的判别式', [])).toBe('一元二次方程');
  });
});
