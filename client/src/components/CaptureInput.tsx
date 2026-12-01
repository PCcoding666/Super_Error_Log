import { useNavigate } from 'react-router-dom';
import { useEffect, useRef, type ChangeEvent, type ReactNode } from 'react';
import { commitPickedFiles } from '../lib/captureCommit';
import { type CaptureMode } from '../lib/captureSession';
import { bindPickerSession, watchChooser } from '../lib/chooserWatch';

/**
 * 拍照和相册是两个文件框，手指点在框自己身上。
 *
 * 以前只有一个不带 capture、被裁成 1×1 的输入框，按钮再用脚本 click() 去点它。
 * iOS Safari 会因此弹出「拍照 / 照片图库 / 选取文件」。安卓没有这张菜单；
 * 小米 / 红米的 Chrome 和系统 WebView 还会直接丢掉这次 click：输入框被 clip 出点击区域，
 * 或者 accept 里带了 .heic 这种扩展名（不是 MIME），选择器 Activity 解析失败后马上返回，
 * 页面上看不到任何相册。脚本 click 一个被裁掉的框在这里不可靠。
 *
 * 相册框不带 capture，accept 只用 image/*（系统相册里的 HEIC 仍然算 image/*），可多选。
 * 拍照框单独带 capture="environment"，这样相册不会被相机权限挡住。
 */
const ACCEPT = 'image/*';

function usePickFiles(explicit: CaptureMode | undefined): (event: ChangeEvent<HTMLInputElement>) => void {
  const navigate = useNavigate();
  return event => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (!files.length) return;
    void commitPickedFiles(files, explicit, navigate);
  };
}

export function PickLabel(props: {
  kind: 'album' | 'camera';
  className?: string;
  testId?: string;
  /** 同一时刻只放一个可见的：坞用 #camera-input，空错题本页身用 #home-capture-input（HomePage 在 /s/new 下仍挂着）。 */
  inputId?: string;
  /** Spoken name for this file control. Defaults to 拍照 / 从相册选择. */
  inputLabel?: string;
  /** iOS: one input. The system sheet already offers the camera and the library. */
  combined?: boolean;
  /**
   * The intended mode for this label: the sheet's chosen mode, or the remembered mode for a direct entry.
   * It is only persisted when a file actually arrives on a materials route, so cancelling does not change it.
   */
  mode?: CaptureMode;
  /** The student tapped this input. Keep it mounted until the picker finishes. */
  onArm?: () => void;
  onPicked?: () => void;
  onCancel?: () => void;
  children: ReactNode;
}): ReactNode {
  const onChange = usePickFiles(props.mode);
  const stopSession = useRef<(() => void) | null>(null);
  useEffect(() => () => { stopSession.current?.(); stopSession.current = null; }, []);
  const album = props.kind === 'album' || props.combined === true;
  return <label className={props.className} data-testid={props.testId}>
    {props.children}
    <input
      id={props.inputId}
      data-testid={props.inputId}
      data-kind={props.combined ? 'combined' : props.kind}
      className="file-hit"
      type="file"
      accept={ACCEPT}
      multiple={album}
      capture={album ? undefined : 'environment'}
      aria-label={props.inputLabel ?? (props.combined ? '拍照或从相册选择' : album ? '从相册选择' : '拍照')}
      onClick={event => {
        props.onArm?.();
        watchChooser(event.currentTarget);
        stopSession.current?.();
        stopSession.current = bindPickerSession(event.currentTarget, { onCancel: () => props.onCancel?.() });
      }}
      onChange={event => {
        const picked = (event.target.files?.length ?? 0) > 0;
        onChange(event);
        if (picked) props.onPicked?.();
        else props.onCancel?.();
      }}
    />
  </label>;
}
