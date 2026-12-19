/**
 * 讲解稿改用 json_schema 严格约束（2026-12-07：qwen4-max 在 json_object 模式下常回数组）。
 * - schema 满足 strict 模式：每个对象写全 required、不许多余字段；
 * - 按 schema 写全字段、用不到的写 null 的讲解稿，去掉 null 后照常通过校验；
 * - 讲解稿请求带 json_schema，其他阶段不受影响。
 * 合成数据，不调真实模型、不连网络。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatClient } from '../../src/ai/chatClient.js';
import { StagedProvider } from '../../src/ai/stagedProvider.js';
import { MockAiProvider } from '../../src/ai/mockProvider.js';
import { EXPLAINER_JSON_SCHEMA, EXPLAINER_RESPONSE_FORMAT } from '../../src/ai/explainerPrompt.js';
import { validateLearningContext, type Evidence } from '../../src/ai/evidence.js';
import { normalizeExplainerScript, validateExplainerScript, type ExplainerScript } from '../../src/explainer/script.js';

afterEach(() => { vi.unstubAllGlobals(); });

const QUESTION = '有 n 家公司，每两家公司握一次手，一共握了 78 次手，求 n。';
function evidence(): Evidence {
  return {
    version: 1, questionNumber: '1', questionText: QUESTION, subject: '数学', chapter: '', knowledgeTags: ['方程'], questionType: '计算',
    questionRegion: { x: 0, y: 0, width: 1, height: 1 }, requiresDiagram: false, regions: [],
    observations: [{ id: 'o1', kind: 'student_work', text: 'n=13', regionId: null, confidence: 0.9 }], uncertainties: [],
  };
}
const context = () => validateLearningContext(evidence());
async function mockScript(): Promise<ExplainerScript> {
  return (await new MockAiProvider().writeExplainerScript({ context: context(), insight: { answer: '13', solution: '1. 列式\n2. 求解' }, background: true })).value as ExplainerScript;
}

/** 选择题写法：question 带选项和 mark，加一个 options 场景（ok 有 true 有 false），at 带 word。mock 讲解稿没有这些，单独补上。 */
async function choiceScript(): Promise<ExplainerScript> {
  const base = await mockScript();
  const question = base.scenes[0] as Extract<ExplainerScript['scenes'][number], { type: 'question' }>;
  return {
    ...base,
    lines: [...base.lines,
      { id: 'o1', say: '再看选项，A 选项写的是四，和结果一致。', sub: 'A：4，和结果一致' },
      { id: 'o2', say: 'B 选项写的是八，代回去不成立。', sub: 'B：8，代回不成立' }],
    scenes: [
      { ...question, options: [{ label: 'A', text: '4' }, { label: 'B', text: '8' }], mark: 'A' },
      base.scenes[1]!,
      { type: 'options', from: 'o1', items: [
        { label: 'A', text: '4', ok: true, reason: '和结果一致', at: { line: 'o1', word: '一致' } },
        { label: 'B', text: '8', ok: false, reason: '代回不成立', at: { line: 'o2' } },
      ] },
    ],
  };
}

/** 按 schema 的写法：每个场景写全九个字段、用不到的写 null；at.word、rows 的 tex/text 不用的也写 null。 */
function schemaShaped(script: ExplainerScript): unknown {
  const at = (a: { line: string; word?: string }) => ({ line: a.line, word: a.word ?? null });
  return {
    ...script,
    lines: script.lines.map(line => ({ ...line, hint: line.hint ?? null })),
    scenes: script.scenes.map(scene => {
      const full: Record<string, unknown> = { type: scene.type, from: scene.from, stem: null, options: null, mark: null, title: null, rows: null, result: null, items: null, diagram: null, patterns: null, knowledge: null };
      if (scene.type === 'question') Object.assign(full, { stem: scene.stem, options: scene.options ?? null, mark: scene.mark ?? null });
      if (scene.type === 'steps') {
        Object.assign(full, {
          title: scene.title ?? null,
          rows: scene.rows.map(row => ({ tex: row.tex ?? null, text: row.text ?? null, at: at(row.at) })),
          result: scene.result ? { text: scene.result.text, at: at(scene.result.at) } : null,
        });
      }
      if (scene.type === 'options') Object.assign(full, { items: scene.items.map(item => ({ ...item, at: at(item.at) })) });
      return full;
    }),
  };
}

type Node = Record<string, unknown>;
/** 收集 schema 里所有 object 节点（含 ['object','null']）。 */
function objectNodes(node: unknown, path = '$', out: Array<[string, Node]> = []): Array<[string, Node]> {
  if (!node || typeof node !== 'object') return out;
  const n = node as Node;
  const types = Array.isArray(n.type) ? n.type : [n.type];
  if (types.includes('object')) out.push([path, n]);
  if (n.properties) for (const [k, v] of Object.entries(n.properties as Node)) objectNodes(v, `${path}.${k}`, out);
  if (n.items) objectNodes(n.items, `${path}[]`, out);
  return out;
}

describe('EXPLAINER_JSON_SCHEMA 满足 strict 模式', () => {
  it('每个对象：additionalProperties 为 false，required 正好是全部字段', () => {
    const nodes = objectNodes(EXPLAINER_JSON_SCHEMA);
    expect(nodes.length).toBeGreaterThan(5);
    for (const [path, node] of nodes) {
      expect(node.additionalProperties, path).toBe(false);
      expect([...(node.required as string[])].sort(), path).toEqual(Object.keys(node.properties as Node).sort());
    }
  });

  it('请求格式是 strict json_schema，带的就是这个 schema', () => {
    expect(EXPLAINER_RESPONSE_FORMAT).toEqual({ type: 'json_schema', json_schema: { name: 'explainer_script', strict: true, schema: EXPLAINER_JSON_SCHEMA } });
    const scene = (EXPLAINER_JSON_SCHEMA.properties.scenes as { items: { properties: Record<string, { enum?: unknown[] }> } }).items;
    expect(scene.properties.type!.enum).toEqual(['question', 'steps', 'options', 'diagram', 'summary']);
    expect(Object.keys(scene.properties).sort()).toEqual(['diagram', 'from', 'items', 'knowledge', 'mark', 'options', 'patterns', 'result', 'rows', 'stem', 'title', 'type']);
  });
});

describe('按 schema 写全字段、用不到的写 null', () => {
  it('去掉 null 后和原写法一样通过校验，脚本内容不变', async () => {
    const script = await mockScript();
    expect(validateExplainerScript(normalizeExplainerScript(script)).ok).toBe(true);
    const checked = validateExplainerScript(normalizeExplainerScript(schemaShaped(script)));
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const plain = validateExplainerScript(normalizeExplainerScript(script));
    if (!plain.ok) return;
    expect(checked.script).toEqual(plain.script);
    expect(JSON.stringify(checked.script)).not.toContain('null');
  });

  it('选择题：question 的选项和 mark、options 场景（ok 为 false 也保留）、at.word 去掉 null 后都不变', async () => {
    const script = await choiceScript();
    const plain = validateExplainerScript(normalizeExplainerScript(script));
    expect(plain.ok).toBe(true);
    if (!plain.ok) return;
    const shaped = schemaShaped(script) as { scenes: Array<Record<string, unknown>> };
    expect(shaped.scenes[2]!.stem).toBeNull();
    const checked = validateExplainerScript(normalizeExplainerScript(shaped));
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.script).toEqual(plain.script);
    expect(checked.script.scenes[0]).toMatchObject({ options: [{ label: 'A', text: '4' }, { label: 'B', text: '8' }], mark: 'A' });
    expect(checked.script.scenes[2]).toEqual({ type: 'options', from: 'o1', items: [
      { label: 'A', text: '4', ok: true, reason: '和结果一致', at: { line: 'o1', word: '一致' } },
      { label: 'B', text: '8', ok: false, reason: '代回不成立', at: { line: 'o2' } },
    ] });
  });

  it('steps 场景的 rows 写成 null 仍然判不合格（null 只当没写，不放过缺字段）', async () => {
    const shaped = schemaShaped(await mockScript()) as { scenes: Array<Record<string, unknown>> };
    const steps = shaped.scenes.find(scene => scene.type === 'steps')!;
    steps.rows = null;
    const checked = validateExplainerScript(normalizeExplainerScript(shaped));
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(checked.errors.join('\n')).toContain('rows');
  });

  it('question 场景的 stem 写成 null 判不合格', async () => {
    const shaped = schemaShaped(await mockScript()) as { scenes: Array<Record<string, unknown>> };
    shaped.scenes[0]!.stem = null;
    expect(validateExplainerScript(normalizeExplainerScript(shaped)).ok).toBe(false);
  });
});

describe('讲解稿请求带 json_schema', () => {
  it('只在提问句保留可选提示，拒绝空提示和末句停顿', async () => {
    const script = await mockScript();
    script.lines[0] = { id: script.lines[0]!.id, say: '每家公司要和几家握手呢？', sub: '每家要握几次手？', hint: '先排除自己。' };
    const check = () => validateExplainerScript(normalizeExplainerScript(schemaShaped(script)));
    const result = check();
    expect(result.ok && result.script.lines[0]?.hint).toBe('先排除自己。');
    script.lines[0]!.hint = ' ';
    expect(check().ok).toBe(false);
    delete script.lines[0]!.hint;
    Object.assign(script.lines.at(-1)!, { say: '每家握几次手？', hint: '想一想。' });
    expect(check().ok).toBe(false);
  });

  it('StagedProvider.writeExplainerScript 发出的 response_format 是讲解稿的 strict schema；同一个客户端的其他阶段仍是 json_object', async () => {
    const script = await mockScript();
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      bodies.push(body);
      const content = body.model === 'explainer-model' ? JSON.stringify(schemaShaped(script)) : '{"ok":true}';
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }));
    }));
    const client = new ChatClient({ baseUrl: 'https://synthetic.example/v1', apiKey: 'synthetic', timeoutMs: 1000, bailianOnly: false, models: { explainer: 'explainer-model', followup: 'followup-model' } });
    const input = context();
    for (const kind of ['teacher_note', 'reference_answer', 'correction', 'unknown', 'student_work'] as const) {
      input.observations.push({ id: kind, kind, text: '不可信-' + kind, regionId: null, confidence: kind === 'student_work' ? .4 : 1 });
    }
    const provider = new StagedProvider(client);
    const result = await provider.writeExplainerScript({ context: input, insight: { answer: '13', solution: 's' }, background: false });
    await client.call('followup', [{ role: 'user', content: 'x' }]);
    const nextSteps = [{ part: '本题', start: '已数出每家的握手次数。', question: '两人握一次手，数了几次？', why: '两人都记录了同一次握手。' }];
    await provider.writeExplainerScript({ context: input, insight: { answer: '13', solution: 's', nextSteps }, background: false });
    const material = (i: number) => JSON.parse((bodies[i]!.messages as { content: { text: string }[] }[])[1]!.content[0]!.text);
    expect(material(0).studentWork).toEqual(['n=13']);
    expect(material(2).insight.nextSteps).toEqual(nextSteps);
    expect(material(2)).not.toHaveProperty('studentWork');
    expect(JSON.stringify(material(2))).not.toContain('不可信');
    expect(JSON.stringify(bodies[2]!.messages)).toContain('为什么能想到下一步');
    expect(bodies[0]!.model).toBe('explainer-model');
    expect(bodies[0]!.response_format).toEqual(EXPLAINER_RESPONSE_FORMAT);
    expect(bodies[0]!.max_tokens).toBe(12288); // 结构化输出被截断就是坏 JSON，上限给足
    expect(bodies[1]!.response_format).toEqual({ type: 'json_object' });
    expect(result.run.promptVersion).toBe('explainer-v8');
    expect(validateExplainerScript(normalizeExplainerScript(result.value)).ok).toBe(true);
  });
});
