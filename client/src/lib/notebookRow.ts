import type { NotebookItem } from '../../../src/web/apiTypes.js';

/** #294: 错题本列表行的文字层级——题干是主信息，章节降为辅助索引。浏览与多选复用同一套。 */
export interface NotebookRowText {
  /** 主文本：题干（两行截断交给 CSS）；没有可读文字时回退原图入口提示。 */
  primary: string;
  /** 辅助索引：章节，单行省略。 */
  chapter: string;
  /** 多选复选框读屏：读出题干；空白题用「查看原图」加可区分的序号。 */
  selectLabel: string;
}

export function notebookRowText(item: Pick<NotebookItem, 'excerpt' | 'chapter'>, ordinal: number): NotebookRowText {
  const stem = item.excerpt.trim();
  return {
    primary: stem || '查看原图',
    chapter: item.chapter || '未分类',
    selectLabel: stem ? `选择 ${stem}` : `选择 第${ordinal}题（查看原图）`,
  };
}
