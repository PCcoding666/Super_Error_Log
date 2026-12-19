import { IonButton, IonIcon } from '@ionic/react';
import { expandOutline } from 'ionicons/icons';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import type { ItemImage } from '../../../src/web/apiTypes';
import { naturalRatio, type ImageLoadsApi } from '../lib/imageRetry';
import { usePhotoZoomPan } from '../lib/usePhotoZoomPan';

/**
 * #303 原图加载失败的一致交互：失败保留稳定占位（无破图图标），预览给并列的「重试」「查看高清图」，
 * 全屏黑底用浅色提示且始终可关闭。重试只重发这一张，成功后按原比例展开；图片在视口上方时补偿位移，
 * 保持学生正在读的内容位置。不嵌套按钮，不调用 reload()，不重挂详情或重开查看器。
 */

const FALLBACK_TEXT = '图片没加载出来，检查网络后再试。';

/** 整页原图预览（原卷优先分支）。未加载过预留 4∶3，有已知宽高比则沿用。 */
export function ItemPhotoPreview(props: {
  image: ItemImage;
  loads: ImageLoadsApi;
  onOpen: () => void;
  openLabel: string;
  contentEl: HTMLIonContentElement | null;
}): ReactNode {
  const { image, loads, onOpen, openLabel, contentEl } = props;
  const res = loads.resource('preview', image.url);
  const ready = res.status === 'ready';
  const failed = res.status === 'failed';
  const retrying = res.status === 'loading' && res.attempt > 0;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const grow = useRef<{ height: number; above: boolean } | null>(null);

  const startRetry = (): void => {
    const el = containerRef.current;
    if (el) grow.current = { height: el.offsetHeight, above: el.getBoundingClientRect().top < 0 };
    res.retry();
  };
  // 重试成功展开后按整块高度差补偿滚动（含失败提示块的收起）；图片在视口上方时保持当前阅读内容位置。
  useLayoutEffect(() => {
    if (res.status === 'loading') return; // 加载中保留重试前记录的高度
    const pending = grow.current;
    grow.current = null;
    const el = containerRef.current;
    if (res.status === 'ready' && pending && pending.above && el) {
      const delta = el.offsetHeight - pending.height;
      if (Math.abs(delta) > 0.5) void contentEl?.scrollByPoint(0, delta, 0);
    }
  }, [res.status, contentEl]);

  return <div className="item-photo" data-testid="item-photo" ref={containerRef}>
    <div className="item-photo-frame" style={{ aspectRatio: ready ? undefined : res.ratio ? `${res.ratio}` : '4 / 3' }}>
      <img key={res.key} src={res.src} alt={image.title} style={{ display: ready ? 'block' : 'none' }}
        onLoad={event => res.onLoad(naturalRatio(event.currentTarget))} onError={res.onError} />
      {!failed ? <button type="button" className="item-photo-hit" onClick={onOpen} aria-label={openLabel} /> : null}
    </div>
    {failed ? <div className="item-photo-fallback">
      <p className="item-photo-fallback-text" data-testid="item-photo-error">{FALLBACK_TEXT}</p>
      <div className="item-photo-actions">
        <IonButton size="small" fill="outline" onClick={startRetry} data-testid="item-photo-retry">重试</IonButton>
        <IonButton size="small" fill="outline" onClick={onOpen} data-testid="item-photo-full">查看高清图</IonButton>
      </div>
    </div> : retrying ? <div className="item-photo-fallback">
      <p className="item-photo-fallback-text" data-testid="item-photo-loading">加载中…</p>
      <div className="item-photo-actions"><IonButton size="small" fill="outline" disabled data-testid="item-photo-retry">重试</IonButton></div>
    </div> : null}
  </div>;
}

/** 文字题缩略入口（#295 stemFirst 分支）：沿用原行高，失败保留占位，行内并列「重试」，整行仍可点开大图。 */
export function ItemPhotoThumb(props: {
  image: ItemImage;
  label: string;
  note?: ReactNode;
  loads: ImageLoadsApi;
  onOpen: () => void;
  openLabel: string;
}): ReactNode {
  const { image, label, note, loads, onOpen, openLabel } = props;
  const res = loads.resource('preview', image.url);
  const failed = res.status === 'failed';
  const retrying = res.status === 'loading' && res.attempt > 0;
  return <div className="item-photo item-photo-thumb" data-testid="item-photo">
    <button type="button" className="item-photo-thumb-open" onClick={onOpen} aria-label={openLabel}>
      <span className="item-photo-thumb-media">
        {failed ? <span className="item-photo-thumb-fallback" aria-hidden="true" />
          : <img key={res.key} src={res.src} alt={image.title} onLoad={event => res.onLoad(naturalRatio(event.currentTarget))} onError={res.onError} />}
      </span>
      <span className="item-photo-thumb-label">{label}{note}</span>
      <IonIcon aria-hidden="true" icon={expandOutline} />
    </button>
    {failed || retrying ? <button type="button" className="item-photo-thumb-retry" onClick={res.retry}
      disabled={res.status === 'loading'} data-testid="item-photo-retry">{res.status === 'loading' ? '加载中…' : '重试'}</button> : null}
  </div>;
}

/** 答案照片缩略图（正确答案弹层里）：失败保留占位并可单独重试，点开进共用查看器。 */
export function AnswerPhotoThumb(props: { imageUrl: string; loads: ImageLoadsApi; onOpen: () => void }): ReactNode {
  const { imageUrl, loads, onOpen } = props;
  const res = loads.resource('preview', imageUrl);
  const failed = res.status === 'failed';
  const retrying = res.status === 'loading' && res.attempt > 0;
  return <span className="answer-photo-media">
    <button type="button" className="answer-photo-thumb" onClick={onOpen} aria-label="查看答案照片">
      {failed ? <span className="answer-photo-fallback" aria-hidden="true" />
        : <img key={res.key} src={res.src} alt="答案照片" onLoad={event => res.onLoad(naturalRatio(event.currentTarget))} onError={res.onError} />}
    </button>
    {failed || retrying ? <button type="button" className="answer-photo-retry" onClick={res.retry}
      disabled={res.status === 'loading'} data-testid="answer-photo-retry">{res.status === 'loading' ? '加载中…' : '重试'}</button> : null}
  </span>;
}

/** 共用全屏查看器主体（含答案照片）：黑底浅色提示，加载中禁用重试，失败可手动重试，返回始终在标题栏。
 * #345 已加载图片支持本地缩放/平移（双击 1x↔2x、捏合 1–4x、单指平移），手势只作用于图片表面；
 * open 来自查看器弹层开关：关闭退场动画期间保持当前画面（resetKey 传 null），重开/换图/重试重挂再复位缩放。 */
export function PhotoViewerBody(props: { viewing: ItemImage | null; loads: ImageLoadsApi; open: boolean }): ReactNode {
  const { viewing, loads, open } = props;
  const res = viewing ? loads.resource('full', viewing.fullUrl) : null;
  const ready = res?.status === 'ready';
  // 关闭（open=false）时传 null：退场动画里不复位、不接新手势；下一次打开绘制前才复位。
  const resetKey = open ? `${viewing?.fullUrl ?? ''}|${res?.key ?? ''}` : null;
  const { surfaceRef, imgRef } = usePhotoZoomPan(ready, resetKey, viewing !== null);
  if (!viewing || !res) return null;
  const failed = res.status === 'failed';
  const retrying = res.status === 'loading' && res.attempt > 0;
  return <div className="photo-viewer-body">
    <div className={`photo-zoom${ready ? ' is-ready' : ''}`} ref={surfaceRef}>
      <img key={res.key} ref={imgRef} src={res.src} alt={viewing.title} draggable={false} style={{ display: ready ? 'block' : 'none' }}
        onLoad={event => res.onLoad(naturalRatio(event.currentTarget))} onError={res.onError} />
    </div>
    {!ready ? <div className="photo-viewer-status">
      {failed ? <>
        <p data-testid="photo-viewer-error">{FALLBACK_TEXT}</p>
        <IonButton fill="outline" className="photo-viewer-retry" onClick={res.retry} data-testid="photo-viewer-retry">重试</IonButton>
      </> : <>
        <p data-testid="photo-viewer-loading">加载中…</p>
        {retrying ? <IonButton fill="outline" className="photo-viewer-retry" disabled data-testid="photo-viewer-retry">重试</IonButton> : null}
      </>}
    </div> : null}
  </div>;
}
