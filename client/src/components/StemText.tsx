import type { ReactNode } from 'react';
import { stemBlocks } from '../../../src/text/stemBlocks.js';

/** 题干：普通文字保留换行，GFM 表格画成真表格（窄屏可横向滑动）。
 * #360 候选题详情可开 looseBlanks：没有分隔行的宽松表格也认空格（含首尾空格）。 */
export function StemText(props: { text: string; looseBlanks?: boolean }): ReactNode {
  return <>{stemBlocks(props.text, { looseBlanks: props.looseBlanks }).map((block, index) => block.kind === 'text'
    ? <div key={index} className="stem-text">{block.text}</div>
    : <div key={index} className="stem-table-wrap">
      <table className="stem-table">
        <thead><tr>{block.head.map((cell, column) => <th key={column} style={block.align[column] ? { textAlign: block.align[column] } : undefined}>{cell}</th>)}</tr></thead>
        <tbody>{block.rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, column) => <td key={column} style={block.align[column] ? { textAlign: block.align[column] } : undefined}>{cell}</td>)}</tr>)}</tbody>
      </table>
    </div>)}</>;
}
