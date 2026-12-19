import { IonButton, IonButtons, IonContent, IonHeader, IonModal, IonTextarea, IonTitle, IonToolbar } from '@ionic/react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ItemImage } from '../../../src/web/apiTypes';
import type { ImageLoadsApi } from '../lib/imageRetry';
import type { CompareSources } from '../lib/questionCompare';
import { QuestionCompare } from './QuestionCompare';

export interface TextEdit {
  /** 开弹层时绑定的题目 id：路由换题后这份编辑（含旧 save 闭包）立即收起，不会对新题呈现。 */
  itemId: string;
  title: string;
  value: string;
  /** 改之前的提醒（例如学生原作只能改回纸上写的）。 */
  hint?: string;
  maxLength: number;
  /** 编辑目标；'question' 表示题干，只有它带「对照原卷」。笔迹/批改/参考答案/拍的答案是各自的观察 id。 */
  target?: string;
  /** 保存；返回错误文字就留在弹层里给学生看，返回 null 表示成功。 */
  save: (text: string) => Promise<string | null>;
}

/** 改一段识别出的文字（题干、你写的、批改痕迹、参考答案、拍的答案）。 */
export function TextEditModal(props: {
  edit: TextEdit | null;
  onClose: () => void;
  /** #344 题干编辑的「对照原卷」来源与共用加载/查看器；非题干编辑不显示。 */
  compare?: { sources: CompareSources; loads: ImageLoadsApi; onView: (image: ItemImage) => void } | null;
  /** 当前题目 id：换题时按 key 重挂对照，重置展开/当前页。 */
  itemId?: string;
}): ReactNode {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  // 「保存中」记在发起保存的那份编辑对象上：取消后重开（同题或换题）是新对象，
  // 旧 POST 的收尾不会禁用新会话的保存，也不会清掉新会话自己的保存中状态。
  const [savingEdit, setSavingEdit] = useState<TextEdit | null>(null);
  // 当前渲染的会话，提交时同步：迟到的异步结果只认这份引用，不碰后来者的报错/关闭。
  const sessionRef = useRef<TextEdit | null>(null);
  useLayoutEffect(() => { sessionRef.current = props.edit; }, [props.edit]);
  const saving = props.edit !== null && savingEdit === props.edit;
  // 对照预览的滚动补偿作用在编辑器自己的 IonContent 上，而不是详情页。
  const [contentEl, setContentEl] = useState<HTMLIonContentElement | null>(null);
  useEffect(() => { if (props.edit) { setDraft(props.edit.value); setError(null); } }, [props.edit]);
  const save = async (): Promise<void> => {
    const edit = props.edit;
    if (!edit || saving) return;
    setSavingEdit(edit);
    try {
      const problem = await edit.save(draft);
      // 会话已取消/换开：结果丢弃（POST 本身让它自然完成），不写新会话的报错、不关新会话。
      if (sessionRef.current !== edit) return;
      if (problem) setError(problem); else props.onClose();
    } finally {
      // 只清自己这份会话的保存中标记；新会话正在保存时不受影响。
      setSavingEdit(current => (current === edit ? null : current));
    }
  };
  // 有无来源只由 QuestionCompare 自己判断一次；这里只决定题干编辑才带对照。
  const compare = props.edit?.target === 'question' && props.compare ? props.compare : null;
  return <IonModal isOpen={props.edit !== null} onDidDismiss={props.onClose} data-testid="text-edit">
    <IonHeader><IonToolbar>
      <IonButtons slot="start"><IonButton onClick={props.onClose}>取消</IonButton></IonButtons>
      <IonTitle>{props.edit?.title}</IonTitle>
      <IonButtons slot="end"><IonButton strong disabled={saving || !draft.trim()} onClick={() => void save()} data-testid="text-edit-save">保存</IonButton></IonButtons>
    </IonToolbar></IonHeader>
    <IonContent ref={(node: HTMLIonContentElement | null) => setContentEl(node)}>
      <div className="text-edit">
        {props.edit?.hint ? <p className="muted">{props.edit.hint}</p> : null}
        <IonTextarea value={draft} autoGrow rows={4} maxlength={props.edit?.maxLength} onIonInput={event => setDraft(String(event.detail.value ?? ''))} aria-label={props.edit?.title} data-testid="text-edit-input" />
        {error ? <p className="tone-red" role="alert" data-testid="text-edit-error">{error}</p> : null}
        {/* 对照放在草稿与报错之后：不遮保存（标题栏固定），也不挤掉错误提示。关闭/换题即卸载重置。 */}
        {compare ? <QuestionCompare key={props.itemId ?? ''} sources={compare.sources} loads={compare.loads}
          contentEl={contentEl} onView={compare.onView} /> : null}
      </div>
    </IonContent>
  </IonModal>;
}
