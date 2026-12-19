import { IonButton, IonIcon } from '@ionic/react';
import { chevronBack, chevronDown, chevronForward, imagesOutline } from 'ionicons/icons';
import { useState, type ReactNode } from 'react';
import type { ItemImage } from '../../../src/web/apiTypes';
import type { ImageLoadsApi } from '../lib/imageRetry';
import { hasCompareSource, type CompareSources } from '../lib/questionCompare';
import { ItemPhotoPreview } from './ItemImages';

type SourceKind = 'crop' | 'pages' | 'whole';

/**
 * #344 题干编辑的「对照原卷」：默认折叠，展开后才请求题目裁图；可切到整页原卷逐张查看，
 * 材料的整题照片单独标注。图片加载/重试复用当前题的 useImageLoads 与 ItemPhotoPreview，
 * 高清走既有查看器。展开/收起、切页、失败、看高清都不触碰编辑草稿；换题由父层按题目 key 重挂重置。
 * 有无来源只在这里判断一次；轮询刷新移除选中来源时落到仍可用的来源，面板不空白。
 */
export function QuestionCompare(props: {
  sources: CompareSources;
  loads: ImageLoadsApi;
  /** 编辑器自己的 IonContent，用于预览重试成功后的滚动补偿。 */
  contentEl: HTMLIonContentElement | null;
  onView: (image: ItemImage) => void;
}): ReactNode {
  const { sources, loads, contentEl, onView } = props;
  const { crop, pages, wholeQuestion } = sources;
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<SourceKind>(crop ? 'crop' : pages.length ? 'pages' : 'whole');
  const [page, setPage] = useState(0);
  if (!hasCompareSource(sources)) return null;

  // 选中的来源可能被刷新移除：只要还有别的来源，就落到可用的那一种，已展开的面板保持有图。
  const active: SourceKind = kind === 'crop' && crop ? 'crop'
    : kind === 'whole' && wholeQuestion ? 'whole'
    : kind === 'pages' && pages.length ? 'pages'
    : crop ? 'crop' : pages.length ? 'pages' : 'whole';
  const safePage = Math.min(page, Math.max(0, pages.length - 1));
  const current: ItemImage | null = active === 'crop' ? crop
    : active === 'whole' ? wholeQuestion
    : pages[safePage] ?? null;
  const noPageSources = [crop ? '题目裁图' : null, wholeQuestion ? '整题照片' : null].filter(Boolean).join('或');

  return <div className="question-compare">
    <button type="button" className="question-compare-toggle" onClick={() => setOpen(value => !value)}
      aria-expanded={open} data-testid="question-compare-toggle">
      <IonIcon icon={imagesOutline} aria-hidden="true" />
      <span>对照原卷</span>
      <IonIcon className="question-compare-chevron" icon={open ? chevronDown : chevronForward} aria-hidden="true" />
    </button>
    {open ? <div className="question-compare-body" data-testid="question-compare">
      <div className="question-compare-sources" role="group" aria-label="对照来源">
        {/* #344 无障碍：IonButton 会把 aria-pressed 序列化到影子按钮上出错（空串/切换后残留 false），
            来源选择改用原生 button，React 布尔 aria-pressed 直接落在可访问节点上。 */}
        {crop ? <button type="button" className="question-compare-source" onClick={() => setKind('crop')}
          aria-pressed={active === 'crop'} data-testid="compare-source-crop">题目裁图</button> : null}
        {pages.length ? <button type="button" className="question-compare-source" onClick={() => setKind('pages')}
          aria-pressed={active === 'pages'} data-testid="compare-source-pages">整页原卷</button> : null}
        {wholeQuestion ? <button type="button" className="question-compare-source" onClick={() => setKind('whole')}
          aria-pressed={active === 'whole'} data-testid="compare-source-whole">整题照片</button> : null}
      </div>
      {active === 'pages' && pages.length > 1 ? <div className="question-compare-pager">
        <IonButton size="small" fill="outline" disabled={safePage <= 0} onClick={() => setPage(Math.max(0, safePage - 1))}
          aria-label="上一张原卷" data-testid="compare-page-prev"><IonIcon icon={chevronBack} slot="icon-only" /></IonButton>
        <span className="question-compare-count" aria-live="polite" data-testid="compare-page-count">第 {safePage + 1} / {pages.length} 张</span>
        <IonButton size="small" fill="outline" disabled={safePage >= pages.length - 1} onClick={() => setPage(Math.min(pages.length - 1, safePage + 1))}
          aria-label="下一张原卷" data-testid="compare-page-next"><IonIcon icon={chevronForward} slot="icon-only" /></IonButton>
      </div> : null}
      {pages.length === 0 ? <p className="question-compare-empty muted" role="note" data-testid="compare-no-pages">
        这道题没有整页原卷{noPageSources ? `，可对照${noPageSources}` : ''}。
      </p> : null}
      {current ? <div className="question-compare-photo" data-testid="compare-photo">
        <ItemPhotoPreview key={current.url} image={current} loads={loads} onOpen={() => onView(current)}
          openLabel={`${current.title}，查看大图`} contentEl={contentEl} />
      </div> : null}
      {active === 'crop' ? <p className="question-compare-note muted">裁图可能没截全题干{pages.length ? '，可切换整页原卷核对' : ''}。</p> : null}
    </div> : null}
  </div>;
}
