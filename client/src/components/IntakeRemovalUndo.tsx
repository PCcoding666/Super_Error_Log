import type { ReactNode } from 'react';

/**
 * #304：「从录入页移出 N 道 · 撤销」页内提示。录入页放在底栏、首页放在列表上方，
 * 同一份待撤销集合，只有当前可见页渲染；与 #290 的底部 Toast 互不替换。
 */
export function IntakeRemovalUndo({ count, onUndo }: { count: number; onUndo: () => void }): ReactNode {
  return <div className="intake-removal-undo" role="status" data-testid="intake-removal-undo">
    <span>从录入页移出 {count} 道</span>
    <span aria-hidden="true">·</span>
    <button type="button" className="intake-removal-undo-button" data-testid="intake-removal-undo-button"
      aria-label="撤销移出错题本" onClick={onUndo}>撤销</button>
  </div>;
}
