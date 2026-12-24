import { describe, expect, it } from 'vitest';
import { repairLatexEscapes, validateAnswerReading, validateInsight } from '../../src/ai/evidence.js';
import { EXPLAIN_JSON_SCHEMA } from '../../src/ai/stagedProvider.js';
import { FIGURE_CSP, figureDocument, groupTraces, toItemInsight } from '../../src/web/api.js';

type JsonSchemaNode = { type?: string | string[]; additionalProperties?: boolean; required?: string[]; properties?: Record<string, JsonSchemaNode>; items?: JsonSchemaNode; maxItems?: number };
function collectObjectNodes(node: JsonSchemaNode, out: JsonSchemaNode[] = []): JsonSchemaNode[] {
  const types = Array.isArray(node.type) ? node.type : node.type ? [node.type] : [];
  if (types.includes('object')) out.push(node);
  for (const child of Object.values(node.properties ?? {})) collectObjectNodes(child, out);
  if (node.items) collectObjectNodes(node.items, out);
  return out;
}

const valid = { answer: '$x = 10$', solution: '1. 列式 $(1+x)^2 = 121$\n2. 解得 $x = 10$', uncertain: null, figures: [] };
/** #331 之前的旧模型输出 / 旧存储：单个 figure。 */
const legacyValid = { answer: '$x = 10$', solution: '1. 列式 $(1+x)^2 = 121$\n2. 解得 $x = 10$', uncertain: null, figure: null };
const partOf = (figure: Record<string, unknown>, part = '(1)') => ({ part, ...figure });

describe('详情页 AI 解答的契约', () => {
  it('合法输出原样通过', () => {
    expect(validateInsight(valid)).toEqual(valid);
  });

  it('逐问引导只保留起点、问题和理由，旧解答可读，已完成的题可无引导', () => {
    const step = { part: '第（2）问', start: '已列出平方关系。', question: '哪些数平方后是 121？', why: '先把括号看成一个数，再用题目条件判断正负。' };
    const insight = validateInsight({ ...valid, nextSteps: [{ ...step, cause: '不得转发', remark: '不得转发' }] });
    expect(insight.nextSteps).toEqual([step]);
    expect(toItemInsight({ state: 'ready', insight, images: 1, requiresDiagram: false }, false)).toMatchObject({ nextSteps: [step] });
    expect(validateInsight({ ...valid, nextSteps: [] }).nextSteps).toEqual([]);
    expect(() => validateInsight({ ...valid, nextSteps: [{ ...step, why: ' ' }] })).toThrow();
  });

  it('逐问引导最多 10 条：10 条原样保留、11 条拒绝，strict schema 只约束形状 (#359)', () => {
    // 讲解脚本最多 40 句且末句不能带 hint，每条引导要占提问+理由两句：引导上限与 #331 每小问预算一致。
    const steps = (n: number) => Array.from({ length: n }, (_, i) => ({
      part: `第（${i + 1}）问`, start: `R359 起点 ${i + 1}`, question: `R359 第 ${i + 1} 问先动哪一步？`, why: `R359 理由 ${i + 1}`,
    }));
    const ten = steps(10);
    expect(validateInsight({ ...valid, nextSteps: ten }).nextSteps).toEqual(ten);
    expect(() => validateInsight({ ...valid, nextSteps: steps(11) })).toThrow();
    const root = EXPLAIN_JSON_SCHEMA as JsonSchemaNode;
    const nextSteps = root.properties?.nextSteps;
    // 仓库约定（同 fastExtractSchema / materialLegacySchema）：strict schema 只编码形状，条数上限归 validateInsight 与提示词。
    expect(nextSteps?.type).toBe('array');
    expect(nextSteps?.items?.type).toBe('object');
    expect(Object.hasOwn(nextSteps ?? {}, 'maxItems'), 'strict schema must not encode maxItems').toBe(false);
    // 旧缓存没有 nextSteps、空数组仍合法；超限是拒绝，不是静默截断。
    expect(validateInsight(valid).nextSteps).toBeUndefined();
    expect(validateInsight({ ...valid, nextSteps: [] }).nextSteps).toEqual([]);
  });

  it('答案或解题过程为空、超长都判失败', () => {
    expect(() => validateInsight({ ...valid, answer: ' ' })).toThrow();
    expect(() => validateInsight({ ...valid, solution: '' })).toThrow();
    expect(() => validateInsight({ ...valid, solution: 'x'.repeat(20001) })).toThrow();
    expect(() => validateInsight({ ...valid, answer: 42 })).toThrow();
  });

  it('AI 不推测错因：模型（旧提示词）多给的 mistake / cause 直接丢掉，不作废解答', () => {
    const value = validateInsight({ ...valid, mistake: '你把两轮写成了一轮。', cause: '审题遗漏' });
    expect(value).not.toHaveProperty('mistake');
    expect(value).not.toHaveProperty('cause');
    expect(value.answer).toBe(valid.answer);
    expect(validateInsight({ answer: 'a', solution: 'b' })).toEqual({ answer: 'a', solution: 'b', uncertain: null, figures: [] });
  });

  it('旧单图输出归一为 [{part:整题}]：旧回放轨迹、旧存储照常可用（#331）', () => {
    const html = '<svg viewBox="0 0 10 10"></svg>';
    expect(validateInsight({ ...legacyValid, figure: { kind: 'html', html } }).figures).toEqual([{ part: '整题', kind: 'html', html, caption: null }]);
    expect(validateInsight(legacyValid).figures).toEqual([]);
    expect(validateInsight({ ...legacyValid, figure: { kind: 'html', html: '就是一段话' } }).figures).toEqual([]);
    expect(validateInsight({ ...legacyValid, figure: 42 }).answer).toBe('$x = 10$');
    // 新旧同时给时以新数组为准。
    expect(validateInsight({ ...legacyValid, figure: { kind: 'html', html }, figures: [{ part: '(1)', kind: 'none', caption: '纯计算' }] }).figures).toEqual([{ part: '(1)', kind: 'none', caption: '纯计算' }]);
  });

  it('交互图：HTML 要像 HTML、不超长，脚本里的制表符原样保留；结构不对就不要它，不作废解答', () => {
    const html = '<svg viewBox="0 0 10 10"></svg><script>\tlet t = 1;</script>';
    expect(validateInsight({ ...valid, figures: [partOf({ kind: 'html', html })] }).figures).toEqual([{ part: '(1)', kind: 'html', html, caption: null }]);
    expect(validateInsight({ ...valid, figures: [partOf({ kind: 'html', html: '就是一段话' })] }).figures).toEqual([]);
    expect(validateInsight({ ...valid, figures: [partOf({ kind: 'html', html: `<svg>${'x'.repeat(30001)}</svg>` })] }).figures).toEqual([]);
    expect(validateInsight({ ...valid, figures: [partOf({ kind: 'html', html }, '(1)'), partOf({ kind: 'html', html: '坏图' }, '(2)')] }).figures).toEqual([{ part: '(1)', kind: 'html', html, caption: null }]);
  });

  it('立体图：只收坐标、棱、强调线和面；引用了不存在的点、点太多、坐标不是数就不要', () => {
    const solid = { kind: 'solid', points: { A: [0, 0, 0], B: [2, 0, 0], C: [2, 2, 0], A1: [0, 0, 2] }, edges: [['A', 'B'], ['B', 'C'], ['A', 'A1']], highlights: [{ from: 'A1', to: 'C', label: 'A₁C' }, { from: 'A', to: 'Z' }], faces: [['A', 'B', 'C'], ['A', 'B']], caption: '红线是 A₁C' };
    expect(validateInsight({ ...valid, figures: [partOf(solid)] }).figures).toEqual([{ part: '(1)', ...solid, highlights: [{ from: 'A1', to: 'C', label: 'A₁C' }], faces: [['A', 'B', 'C']] }]);
    expect(validateInsight({ ...valid, figures: [partOf({ ...solid, edges: [['A', 'Z']] })] }).figures).toEqual([]);
    expect(validateInsight({ ...valid, figures: [partOf({ ...solid, points: { ...solid.points, B: [1, 'x', 0] } })] }).figures).toEqual([]);
    expect(validateInsight({ ...valid, figures: [partOf({ ...solid, points: { '<b>': [0, 0, 0], B: [1, 0, 0] }, edges: [['<b>', 'B']] })] }).figures).toEqual([]);
    expect(validateInsight({ ...valid, figures: [partOf({ ...solid, edges: [] })] }).figures).toEqual([]);
  });

  it('立体图：兼容 strict json_schema 的 [{name,x,y,z}] 顶点数组，重复点名或非法坐标丢弃', () => {
    const solidArray = {
      kind: 'solid',
      html: null,
      points: [{ name: 'A', x: 0, y: 0, z: 0 }, { name: 'B', x: 2, y: 0, z: 0 }, { name: 'A1', x: 0, y: 0, z: 2 }],
      edges: [['A', 'B'], ['A', 'A1']],
      highlights: [{ from: 'A1', to: 'B', label: 'A₁B' }],
      faces: [['A', 'B', 'A1']],
      caption: '斜边 A₁B',
    };
    expect(validateInsight({ ...valid, figures: [partOf(solidArray)] }).figures).toEqual([{
      part: '(1)',
      kind: 'solid',
      points: { A: [0, 0, 0], B: [2, 0, 0], A1: [0, 0, 2] },
      edges: [['A', 'B'], ['A', 'A1']],
      highlights: [{ from: 'A1', to: 'B', label: 'A₁B' }],
      faces: [['A', 'B', 'A1']],
      caption: '斜边 A₁B',
    }]);
    const dupPoints = { ...solidArray, points: [{ name: 'A', x: 0, y: 0, z: 0 }, { name: 'A', x: 1, y: 0, z: 0 }, { name: 'B', x: 2, y: 0, z: 0 }] };
    expect(validateInsight({ ...valid, figures: [partOf(dupPoints)] }).figures).toEqual([]);
  });

  it('按小问数组（#331，复核宽容化）：未知 kind、非数组、非对象条目才作废；空 part、重复 part、none 无理由只丢该张', () => {
    expect(validateInsight({ ...valid, figures: [{ part: '(2)', kind: 'none', caption: '纯代数计算，看图无益' }] }).figures).toEqual([{ part: '(2)', kind: 'none', caption: '纯代数计算，看图无益' }]);
    expect(() => validateInsight({ ...valid, figures: [{ part: '(1)', kind: 'video', html: '<svg/>' }] })).toThrow(/kind/);
    expect(() => validateInsight({ ...valid, figures: '不是数组' })).toThrow();
    expect(() => validateInsight({ ...valid, figures: ['不是对象'] })).toThrow();
    // 空 part / 缺 part：丢该张，解答照常。
    expect(validateInsight({ ...valid, figures: [{ kind: 'none', caption: '纯计算' }, { part: '  ', kind: 'none', caption: '纯计算' }, { part: '(1)', kind: 'none', caption: '留下' }] }).figures).toEqual([{ part: '(1)', kind: 'none', caption: '留下' }]);
    // none 没写理由：丢该张。
    expect(validateInsight({ ...valid, figures: [{ part: '(1)', kind: 'none', caption: ' ' }, { part: '(2)', kind: 'none', caption: '纯计算' }] }).figures).toEqual([{ part: '(2)', kind: 'none', caption: '纯计算' }]);
    // 重复 part：丢后者。
    expect(validateInsight({ ...valid, figures: [{ part: '(1)', kind: 'none', caption: '先' }, { part: '(1)', kind: 'none', caption: '后' }] }).figures).toEqual([{ part: '(1)', kind: 'none', caption: '先' }]);
    // html 的 caption 可选：给了就带上（trim、限长），没给为 null。
    expect(validateInsight({ ...valid, figures: [{ part: '(1)', kind: 'html', html: '<svg/>', caption: ' 拖动滑块 ' }] }).figures).toEqual([{ part: '(1)', kind: 'html', html: '<svg/>', caption: '拖动滑块' }]);
  });

  it('输出预算与数量上限（#331 复核）：11 张保留前 10；html 超过 3 张丢后者；解答仍 ready', () => {
    const none = (i: number) => ({ part: `(${i})`, kind: 'none' as const, caption: `第 ${i} 问纯计算` });
    const eleven = Array.from({ length: 11 }, (_, i) => none(i + 1));
    const kept = validateInsight({ ...valid, figures: eleven }).figures;
    expect(kept).toHaveLength(10);
    expect(kept[0]).toEqual(none(1));
    expect(kept.at(-1)).toEqual(none(10));
    // html 全题最多 3 张：第 4 张 html 丢掉，solid 与 none 不受影响。
    const html = (i: number) => ({ part: `h${i}`, kind: 'html' as const, html: `<svg id="s${i}"/>`, caption: null });
    const solid = { part: 's', kind: 'solid' as const, points: { A: [0, 0, 0], B: [1, 0, 0], C: [0, 1, 0] } as Record<string, [number, number, number]>, edges: [['A', 'B'], ['B', 'C'], ['C', 'A']] as Array<[string, string]>, highlights: [], faces: [], caption: null };
    const figures = validateInsight({ ...valid, figures: [html(1), html(2), html(3), html(4), solid, none(9)] }).figures;
    expect(figures.map(f => f.part)).toEqual(['h1', 'h2', 'h3', 's', '(9)']);
    expect(figures.filter(f => f.kind === 'html')).toHaveLength(3);
  });

  it('explain strict json_schema：顶层强制为对象、所有对象节点闭合、拒绝数组与回显输入 (#235)', () => {
    const root = EXPLAIN_JSON_SCHEMA as JsonSchemaNode;
    expect(root.type).toBe('object');
    expect(root.required).toEqual(['nextSteps', 'solution', 'answer', 'uncertain', 'figures']);
    const nodes = collectObjectNodes(root);
    expect(nodes.length).toBeGreaterThanOrEqual(4);
    for (const node of nodes) {
      expect(node.additionalProperties).toBe(false);
      expect([...(node.required ?? [])].sort()).toEqual(Object.keys(node.properties ?? {}).sort());
    }
    // #331：figures 是按小问的数组，每项带 part，kind 允许 none；上限与校验器一致（复核）。
    const figures = root.properties!.figures!;
    expect(figures.type).toBe('array');
    expect(figures.maxItems).toBe(10);
    expect(figures.items!.properties!.part).toEqual({ type: 'string' });
    expect(figures.items!.properties!.kind).toEqual({ type: 'string', enum: ['solid', 'html', 'none', 'motion'] });
    // 线上故障形态：外包数组、回显输入数组，必须被校验器拒绝。
    expect(() => validateInsight([valid])).toThrow();
    expect(() => validateInsight([{ questionNumber: '1', questionText: 'echoed' }])).toThrow();
  });

  it('答案只写了 LaTeX 没包 $ 的，整句当公式', () => {
    expect(validateInsight({ ...valid, answer: '\\frac{\\sqrt{2}}{2}' }).answer).toBe('$\\frac{\\sqrt{2}}{2}$');
    expect(validateInsight({ ...valid, answer: 'x = 10' }).answer).toBe('x = 10');
  });

  it('拍的答案：找到了要有文字，没找到文字为空', () => {
    expect(validateAnswerReading({ found: true, text: ' $x=1$ ' })).toEqual({ found: true, text: '$x=1$' });
    expect(validateAnswerReading({ found: false, text: '随便' })).toEqual({ found: false, text: null });
    expect(() => validateAnswerReading({ found: true, text: '' })).toThrow();
    expect(() => validateAnswerReading({ found: 'yes' })).toThrow();
  });
});

describe('JSON 里少写一个反斜杠的 LaTeX 命令', () => {
  // JSON.parse('"\\frac"') 得到换页符 + rac；这里直接用解析后的结果。
  const parsed = (json: string): string => JSON.parse(`"${json}"`) as string;

  it('换页、退格、制表、回车被吃掉的命令改回来', () => {
    expect(repairLatexEscapes(parsed('$\\frac{1}{2} \\times 3 \\beta \\right)$'))).toBe('$\\frac{1}{2} \\times 3 \\beta \\right)$');
  });

  it('换行只在公式里、后面是常见命令时才改回 \\n…', () => {
    expect(repairLatexEscapes(parsed('$a \\neq b$'))).toBe('$a \\neq b$');
    expect(repairLatexEscapes(parsed('$$\\nexists x$$'))).toBe('$$\\nexists x$$');
    expect(repairLatexEscapes('$$\nx \u000aeq 1\n$$')).toBe('$$\nx \\neq 1\n$$');
  });

  it('正常的换行、制表和写对的命令不动', () => {
    const text = '1. 第一步\neq 是一个字母组合\n2. $\\frac{1}{2}$\n\t缩进';
    expect(repairLatexEscapes(text)).toBe(text);
    expect(validateInsight({ ...valid, solution: parsed('$\\frac{a}{b}$') }).solution).toBe('$\\frac{a}{b}$');
  });
});

describe('详情页的笔迹分组', () => {
  it('两段原作合在「你写的」一处，订正、看不出是谁写的另外标出；老师批注进批改痕迹；资料答案单列', () => {
    const grouped = groupTraces([
      { id: 'u1', kind: 'unknown', text: '旁边的小字' },
      { id: 'w1', kind: 'student_work', text: '(1+x)² = 121' },
      { id: 't1', kind: 'teacher_note', text: '✗' },
      { id: 'c1', kind: 'correction', text: 'x = 10' },
      { id: 'w2', kind: 'student_work', text: '10 个人' },
      { id: 'r1', kind: 'reference_answer', text: '10' },
      { id: 'w3', kind: 'student_work', text: '   ' },
    ]);
    expect(grouped.work).toEqual([
      { id: 'w1', label: null, text: '(1+x)² = 121' },
      { id: 'w2', label: null, text: '10 个人' },
      { id: 'c1', label: '订正', text: 'x = 10' },
      { id: 'u1', label: '看不出是谁写的', text: '旁边的小字' },
    ]);
    expect(grouped.marking).toEqual([{ id: 't1', label: null, text: '✗' }]);
    expect(grouped.sourceAnswers).toEqual([{ id: 'r1', label: null, text: '10' }]);
  });
});

describe('解答状态给学生看的样子', () => {
  const insight = { answer: 'x = 10', solution: '…', uncertain: '参考答案写的是 11，和推导不一致。', figures: [] };

  it('就绪时附上认字、没看到图和模型自己的提醒', () => {
    const ready = toItemInsight({ state: 'ready', insight, requiresDiagram: true, images: 0 }, true);
    expect(ready).toMatchObject({ state: 'ready', answer: 'x = 10', figureUrl: null, figures: [] });
    // 详情接口不给 AI 推测的错因（#213）。
    expect(ready).not.toHaveProperty('mistake');
    expect(ready).not.toHaveProperty('cause');
    expect(ready.state === 'ready' && ready.warnings).toEqual([
      '识别出的题目文字可能有错，解答以照片为准。',
      '这题有图，但 AI 没看到照片，只看了文字。',
      '参考答案写的是 11，和推导不一致。',
    ]);
    expect(toItemInsight({ state: 'ready', insight: { ...insight, uncertain: null }, requiresDiagram: true, images: 1 }, false)).toMatchObject({ warnings: [] });
    expect(toItemInsight({ state: 'ready', insight: { ...insight, figures: [{ part: '整题', kind: 'html', html: '<svg/>', caption: null }] }, requiresDiagram: false, images: 1 }, false, (figure, index) => `/fig/${index}?${figure.kind}`)).toMatchObject({ figureUrl: '/fig/0?html', figures: [{ part: '整题', caption: null, url: '/fig/0?html' }] });
  });

  it('按小问下发（#331）：每小问各自的 part 与地址，kind none 只有理由没有地址', () => {
    const figures = [
      { part: '(1)', kind: 'html' as const, html: '<svg id="a"/>', caption: null },
      { part: '(2)', kind: 'solid' as const, points: { A: [0, 0, 0], B: [1, 0, 0], C: [0, 1, 0] } as Record<string, [number, number, number]>, edges: [['A', 'B'], ['B', 'C'], ['C', 'A']] as Array<[string, string]>, highlights: [], faces: [], caption: '三角形' },
      { part: '(3)', kind: 'none' as const, caption: '纯计算，看图无益' },
    ];
    const view = toItemInsight({ state: 'ready', insight: { ...insight, figures }, requiresDiagram: false, images: 1 }, false, (figure, index) => `/fig/${index}?v=${figure.kind}`);
    if (view.state !== 'ready') throw new Error('expected ready');
    expect(view.figures).toEqual([
      { part: '(1)', kind: 'html', caption: null, url: '/fig/0?v=html' },
      { part: '(2)', kind: 'solid', caption: '三角形', url: '/fig/1?v=solid' },
      { part: '(3)', kind: 'none', caption: '纯计算，看图无益', url: null },
    ]);
    // 兼容字段指向第一张可渲染的图。
    expect(view.figureUrl).toBe('/fig/0?v=html');
  });

  it('失败区分能不能重试；没法生成的给出原因；排队中原样给出', () => {
    expect(toItemInsight({ state: 'failed', rateLimited: false }, false)).toMatchObject({ state: 'failed', retryable: true });
    expect(toItemInsight({ state: 'failed', rateLimited: true }, false)).toMatchObject({ state: 'failed', retryable: false, message: expect.stringContaining('一小时') });
    expect(toItemInsight({ state: 'unavailable' }, false)).toMatchObject({ state: 'unavailable', message: expect.stringContaining('识别完整') });
    expect(toItemInsight({ state: 'queued' }, false)).toEqual({ state: 'queued' });
    expect(toItemInsight({ state: 'generating' }, false)).toEqual({ state: 'generating' });
  });
});

describe('交互图页面', () => {
  it('自带 CSP：只许内联脚本和样式，不许网络、表单，强制沙箱，只许本站嵌入；高度报给父页面', () => {
    expect(FIGURE_CSP).toContain("default-src 'none'");
    expect(FIGURE_CSP).toContain("script-src 'unsafe-inline'");
    expect(FIGURE_CSP).toContain("form-action 'none'");
    expect(FIGURE_CSP).toContain("frame-ancestors 'self'");
    expect(FIGURE_CSP).toMatch(/sandbox allow-scripts$/);
    expect(FIGURE_CSP).not.toMatch(/connect-src|https?:/);
    const page = figureDocument({ kind: 'html', html: '<svg id="g"></svg>' });
    expect(page).toMatch(/^<!doctype html>/);
    expect(page).toContain('<svg id="g"></svg>');
    expect(page).toContain('selFigureHeight');
  });

  it('立体图页面：数据当 JSON 放进去（< 转义，点名不会变成标签），用我们自己的旋转脚本', () => {
    const page = figureDocument({ kind: 'solid', points: { A: [0, 0, 0], B: [1, 0, 0] }, edges: [['A', 'B']], highlights: [], faces: [], caption: '</script><b>x</b>' });
    expect(page).toContain('type="application/json"');
    expect(page).not.toContain('</script><b>');
    expect(page).toContain('\\u003c/script>');
    expect(page).toContain('pointermove');
  });
});
