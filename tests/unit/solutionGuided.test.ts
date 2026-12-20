/**
 * #359 回归：SolutionModal 引导/完整两种模式。逐问引导按题序出现、理由折叠不抢先；
 * 有引导时完整模式先过程后答案，旧解答（无 nextSteps）保持答案在前的原顺序；
 * 参考答案仍走 TraceAnswer 排版（#329），照片卡片不丢。合成数据，不碰 DOM/音频。
 */
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ItemAnswerPhoto, ItemInsight, ItemTrace } from '../../src/web/apiTypes.js';

// IonModal 在 SSR 里把 children 收进 <template> 不输出；只把它换成透传容器，其余 Ionic 组件用真的。
vi.mock('@ionic/react', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { createElement } = await import('react');
  return { ...actual, IonModal: (props: { children?: ReactNode }) => createElement('div', { className: 'solution-modal' }, props.children) };
});

// SolutionModal 用 bundler 风格的无扩展名相对导入，被根 NodeNext program 静态引入会报 TS2835；
// 与 independentRawMathLeak 相同，用运行时动态导入。
const SOLUTION_MODAL_SPECIFIER = '../../client/src/components/SolutionModal.js';
type ModalComponent = (props: Record<string, unknown>) => ReactNode;

const STEPS = [
  { part: '第（1）问', start: '已经配方成完全平方。', question: '平方项取零时最小值是多少？', why: '平方项非负，取零即得最小值。' },
  { part: '第（2）问', start: '已求出对称轴 x=2。', question: '点 A 关于对称轴的对称点是哪个？', why: '对称点到对称轴的距离相等。' },
];
const READY: Extract<ItemInsight, { state: 'ready' }> = {
  state: 'ready', answer: '最小值 $3$；对称点 $B(3,0)$', solution: '1. 配方\n2. 用对称性', warnings: ['请对照原题核实'],
  figureUrl: null, nextSteps: STEPS, figures: [
    { part: '第（1）问', caption: '纯代数，只需配方。', url: null },
    { part: '第（2）问', caption: '比较两个点到对称轴的距离。', url: '/s/synthetic-figure/2' },
  ],
};
const TRACES: ItemTrace[] = [
  { id: 'trc_a', label: null, text: '参考答案：最小值 $3$。' },
  { id: 'trc_b', label: null, text: '对称点 $B(3,0)$，对称轴 $x=2$。' },
];
const PHOTOS: ItemAnswerPhoto[] = [{ id: 'pho_1', status: 'done', text: '拍照答案：$x=2$', imageUrl: '/synthetic/answer.jpg' }];
const IMAGE_LOADS = { resource: (_surface: string, url: string) => ({ attempt: 0, status: 'ready', ratio: 1, src: url, key: url, onLoad: () => {}, onError: () => {}, retry: () => {} }) };

const props = (guided: boolean, insight: ItemInsight = READY) => ({
  open: true, guided, onContinue: () => {}, onClose: () => {}, insight,
  sourceAnswers: TRACES, answerPhotos: PHOTOS, imageLoads: IMAGE_LOADS,
  onViewPhoto: () => {}, onEditPhoto: () => {}, onRetryPhoto: () => {}, onDeletePhoto: () => {}, onRetryInsight: () => {},
});
const indexOf = (html: string, needle: string): number => {
  const at = html.indexOf(needle);
  expect(at, `应包含「${needle}」`).toBeGreaterThanOrEqual(0);
  return at;
};

describe('#359: 引导模式只给逐问起点，理由折叠，答案不抢先', () => {
  it('两问按题序出现，各自的起点/问题/理由互不串值，无答案与过程卡片', async () => {
    const { SolutionModal } = (await import(SOLUTION_MODAL_SPECIFIER)) as { SolutionModal: ModalComponent };
    const html = renderToStaticMarkup(SolutionModal(props(true)));
    expect(html).toContain('下一步怎么想？');
    expect(indexOf(html, STEPS[0]!.part)).toBeLessThan(indexOf(html, STEPS[1]!.part));
    for (const step of STEPS) {
      expect(html).toContain(step.start);
      expect(html).toContain(step.question);
      // 理由在折叠块里，静态标记中位于该问的 <details> 之后。
      const details = html.indexOf('<details', indexOf(html, step.part));
      expect(details).toBeGreaterThan(-1);
      expect(indexOf(html, step.why)).toBeGreaterThan(details);
    }
    expect(html).toContain('查看完整推导和答案');
    expect(html).not.toContain('data-testid="solution-answer"');
    expect(html).not.toContain('data-testid="solution-steps"');
    expect(html).not.toContain('照片里的参考答案');
    expect(html).not.toContain('solution-figure-card');
  });
});

describe('#359: 完整模式保留主分支内容，顺序按有无引导区分', () => {
  it('有 nextSteps：来源答案、照片、过程在前，答案最后', async () => {
    const { SolutionModal } = (await import(SOLUTION_MODAL_SPECIFIER)) as { SolutionModal: ModalComponent };
    const html = renderToStaticMarkup(SolutionModal(props(false)));
    expect(html).toContain('正确答案');
    const steps = indexOf(html, 'data-testid="solution-steps"');
    const answer = indexOf(html, 'data-testid="solution-answer"');
    expect(steps).toBeLessThan(answer);
    expect(indexOf(html, '纯代数，只需配方。')).toBeLessThan(steps);
    expect(indexOf(html, '比较两个点到对称轴的距离。')).toBeLessThan(steps);
    expect(html.match(/data-testid="solution-figure-card"/g)).toHaveLength(2);
    expect(indexOf(html, '照片里的参考答案')).toBeLessThan(steps);
    expect(indexOf(html, 'data-testid="answer-photos"')).toBeLessThan(steps);
    expect(html).toContain('请对照原题核实');
    expect(html).toContain('拍照答案：');
  });

  it('旧解答无 nextSteps：答案仍在过程之前（主分支顺序），两条来源与照片都在', async () => {
    const { SolutionModal } = (await import(SOLUTION_MODAL_SPECIFIER)) as { SolutionModal: ModalComponent };
    const { nextSteps: _omit, ...legacy } = READY;
    const html = renderToStaticMarkup(SolutionModal(props(false, legacy)));
    expect(indexOf(html, 'data-testid="solution-answer"')).toBeLessThan(indexOf(html, 'data-testid="solution-steps"'));
    for (const trace of TRACES) expect(html).toContain(trace.text);
    expect(html).toContain('data-testid="answer-photo"');
    expect(html).not.toContain('查看完整推导和答案');
  });

  it('参考答案走 TraceAnswer 排版：预载后公式排成 MathML，不再 <pre> 直显 $…$', async () => {
    const { SolutionModal, preloadAnswerText } = (await import(SOLUTION_MODAL_SPECIFIER)) as { SolutionModal: ModalComponent; preloadAnswerText: () => void };
    // 首次渲染触发 lazy 分片；预载并等分片解析后再渲染，lazy 已缓存结果。
    renderToStaticMarkup(SolutionModal(props(false)));
    preloadAnswerText();
    await import('../../src/shared/answerText.js');
    await new Promise(resolve => setTimeout(resolve, 0));
    const html = renderToStaticMarkup(SolutionModal(props(false)));
    // 「查看原文」兜底块与悬停 title 本就保留原文（#329），只检查排版后的可见部分。
    const typeset = html.replace(/<details class="answer-original">[\s\S]*?<\/details>/g, '').replace(/title="[^"]*"/g, '');
    expect(typeset).toContain('<math');
    expect(typeset).not.toContain('参考答案：最小值 $3$。');
    expect(typeset).not.toContain('对称点 $B(3,0)$，对称轴 $x=2$。');
    expect(typeset).toContain('参考答案：最小值');
    expect(typeset).toContain('对称点');
  });
});
