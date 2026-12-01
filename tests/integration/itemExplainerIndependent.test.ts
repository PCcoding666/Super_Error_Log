/**
 * issue #206 独立补充回归测试（整合层，不与 itemExplainer.test.ts / Caps / Challenge 重复）：
 * - 同一天两道题各自播放自己的音频（e1 文本相同，用每道题不同的配音字节分辨归属）；
 * - 生成过程中题目被删：不留 item_explainer_audio 行，drainExplainerQueue 不抛错；
 * - 音频路由拒绝路径穿越和怪 id，且不会读到别的题的音频。
 * 合成学习记录 + 确定性模型/配音桩（配音字节带每题前缀），不调真实模型、不连网络、不读 .env 与 data/。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Evidence, Insight } from '../../src/ai/evidence.js';
import type { AnswerPhotoRequest, ChallengeCheckRequest, ExplainerProvider, ExplainerRequest, InsightProvider, InsightRequest } from '../../src/ai/provider.js';
import { MockAiProvider } from '../../src/ai/mockProvider.js';
import { getDb, now } from '../../src/db/connection.js';
import { ensureStudentProfile } from '../../src/services/studentService.js';
import { MobileRecognitionService } from '../../src/mobile/service.js';
import { MobileRecognitionStore } from '../../src/mobile/store.js';
import { createStudentApi } from '../../src/web/api.js';
import { drainInsightQueue, insightState, resetInsightQueueForTest, startInsightQueue } from '../../src/v2/insightService.js';
import {
  drainExplainerQueue, explainerState, requestExplainer, resetExplainerQueueForTest, startExplainerQueue,
} from '../../src/v2/explainerService.js';
import type { ExplainerScript } from '../../src/explainer/script.js';
import { clearPracticeFixtures, seedPracticeItems } from '../helpers/practiceTask.js';

const INSIGHT: Insight = { answer: '13', solution: '1. 列式\n2. 求解', mistake: null, cause: null, uncertain: null, figure: null };
const QUESTION = '有 n 家公司，每两家公司握一次手，一共握了 78 次手，求 n。';

function evidence(questionText = QUESTION): Evidence {
  return {
    version: 1, questionNumber: '1', questionText, subject: '数学', chapter: '', knowledgeTags: ['方程'], questionType: '计算',
    questionRegion: { x: 0, y: 0, width: 1, height: 1 }, requiresDiagram: false, regions: [],
    observations: [{ id: 'o1', kind: 'student_work', text: 'n=13', regionId: null, confidence: 0.9 }], uncertainties: [],
  };
}
function seed(questionText = QUESTION): string {
  const [item] = seedPracticeItems(1);
  getDb().prepare('INSERT INTO evidence_record (item_id, content_json, confidence_badge, updated_at) VALUES (?,?,?,?)').run(item!, JSON.stringify(evidence(questionText)), 'ok', now());
  return item!;
}
function countRows(table: string, itemId?: string): number {
  const stmt = itemId ? getDb().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE item_id = ?`) : getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`);
  return ((itemId ? stmt.get(itemId) : stmt.get()) as { n: number }).n;
}
const lineSay = (script: { lines: Array<{ id: string; say: string }> }, id: string): string => script.lines.find(line => line.id === id)!.say;

const RUN = { model: 'stub', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 0, thinking: false as const, promptVersion: 'stub' };
class StubInsight implements InsightProvider {
  insight: Insight = INSIGHT;
  async explainItem(_request: InsightRequest) {
    return { value: this.insight, run: { stage: 'explain' as const, ...RUN } };
  }
  async readAnswerPhoto(_request: AnswerPhotoRequest) {
    return { value: { found: true, text: 'x' }, run: { stage: 'answer_read' as const, ...RUN } };
  }
}
class StubExplainer implements ExplainerProvider {
  calls: ExplainerRequest[] = [];
  fallback: unknown;
  /** 每次写脚本前调用（用于「生成过程中题目被删」）。 */
  beforeReturn: ((request: ExplainerRequest) => void) | null = null;
  constructor(fallback: unknown) { this.fallback = fallback; }
  async writeExplainerScript(request: ExplainerRequest) {
    this.calls.push(request);
    this.beforeReturn?.(request);
    return { value: this.fallback, run: { stage: 'explainer' as const, ...RUN } };
  }
  async checkChallenge(request: ChallengeCheckRequest) {
    return { value: { solved: request.challenge.answer, correct: true, reason: 'stub' }, run: { stage: 'explainer_check' as const, ...RUN } };
  }
}

let VALID_SCRIPT: ExplainerScript;
let insightStub: StubInsight;
let explainerStub: StubExplainer;
/** 配音字节前缀：生成哪道题就换成哪道题的标记，这样即使 e1 文本相同，字节也能区分归属。 */
let ttsTag = 'A';
const ttsStub = async (text: string) => ({ mime: 'audio/wav', audio: Buffer.from(`${ttsTag}|${text}`) });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'explainer-independent-'));
let scheduler: MobileRecognitionService;
let server: ReturnType<express.Express['listen']>;
let base = '';

beforeAll(async () => {
  ensureStudentProfile();
  const mock = new MockAiProvider();
  const ctx = { questionNumber: '1', questionText: QUESTION, subject: '数学' as const, chapter: '', knowledgeTags: ['方程'], questionType: '计算', requiresDiagram: false, observations: [], uncertainties: [] };
  VALID_SCRIPT = (await mock.writeExplainerScript({ context: ctx, insight: { answer: '13', solution: 's', mistake: null }, background: true })).value as ExplainerScript;
  scheduler = new MobileRecognitionService(await MobileRecognitionStore.open(dir), {
    inventory: async () => ({ candidates: [], warnings: [], capacityReached: false }),
    recognizeQuestion: async () => { throw new Error('unused'); },
  });
  const app = express();
  app.use('/s/api', createStudentApi(
    { mobileDataDir: dir, service: scheduler, timeZone: 'Asia/Singapore', now: () => new Date() },
    { studentHostWorker: true, service: scheduler, accountRoleOf: () => 'student', inviteExpiresOf: () => null },
  ));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  if (scheduler) await scheduler.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  clearPracticeFixtures();
  resetInsightQueueForTest();
  resetExplainerQueueForTest();
  insightStub = new StubInsight();
  explainerStub = new StubExplainer(VALID_SCRIPT);
  ttsTag = 'A';
  startInsightQueue({ busy: () => false, intervalMs: 0, provider: insightStub, backfillDays: 30 });
  startExplainerQueue({ busy: () => false, provider: explainerStub, tts: ttsStub, intervalMs: 0 });
});
afterEach(() => {
  resetExplainerQueueForTest();
  resetInsightQueueForTest();
  vi.useRealTimers();
});

/** 把这道题的 AI 解答生成到就绪（讲解只依赖解答就绪）。 */
async function readyInsight(item: string): Promise<void> {
  await drainInsightQueue();
  expect(insightState(item).state).toBe('ready');
}

/** 用指定前缀生成讲解并等到就绪。 */
async function generate(item: string, tag: string): Promise<void> {
  ttsTag = tag;
  expect(requestExplainer(item).state).toBe('queued');
  await drainExplainerQueue();
  expect(explainerState(item).state).toBe('ready');
}

/** 取 HTTP 音频路由的字节。 */
async function fetchAudio(item: string, lineId: string): Promise<{ status: number; bytes: Buffer }> {
  const response = await fetch(`${base}/s/api/items/${item}/explainer/audio/${lineId}`);
  return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
}

/** 发原始 path 的 GET（fetch 的 URL 解析会把 .. 规范化掉，测不到路由本身）。 */
function rawGet(pathname: string): Promise<{ status: number; bytes: Buffer }> {
  const address = new URL(base);
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: address.hostname, port: address.port, path: pathname, method: 'GET' }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk as Buffer));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, bytes: Buffer.concat(chunks) }));
    });
    request.on('error', reject);
    request.end();
  });
}

describe('同一天两道题：各自播放自己的音频', () => {
  it('e1 文本相同，但两道题返回的字节不同且各带自己的前缀', async () => {
    const first = seed('第一道题：握手问题。');
    const second = seed('第二道题：还是握手问题。');
    await readyInsight(first);
    await readyInsight(second);
    await generate(first, 'A');
    await generate(second, 'B');

    // 两道题同一天就绪（北京自然日相同）。
    const days = getDb().prepare('SELECT item_id, ready_day, status FROM item_explainer ORDER BY item_id').all() as Array<{ item_id: string; ready_day: string; status: string }>;
    expect(days.map(row => row.status)).toEqual(['ready', 'ready']);
    expect(new Set(days.map(row => row.ready_day)).size).toBe(1);

    const stateA = explainerState(first);
    const stateB = explainerState(second);
    expect(stateA.state).toBe('ready');
    expect(stateB.state).toBe('ready');
    if (stateA.state !== 'ready' || stateB.state !== 'ready') return;
    const e1Say = lineSay(stateA.script, 'e1');
    expect(lineSay(stateB.script, 'e1')).toBe(e1Say); // 系统结尾相同，靠配音字节区分

    const a = await fetchAudio(first, 'e1');
    const b = await fetchAudio(second, 'e1');
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.bytes).toEqual(Buffer.from(`A|${e1Say}`));
    expect(b.bytes).toEqual(Buffer.from(`B|${e1Say}`));
    expect(a.bytes.equals(b.bytes)).toBe(false);
  });
});

describe('生成过程中题目被删', () => {
  it('不留 item_explainer_audio 行，drainExplainerQueue 正常结束', async () => {
    const item = seed();
    await readyInsight(item);
    explainerStub.beforeReturn = () => { getDb().prepare('DELETE FROM error_item WHERE id = ?').run(item); };
    requestExplainer(item);

    await expect(drainExplainerQueue()).resolves.toBeUndefined();
    expect(countRows('item_explainer_audio')).toBe(0);
    expect(countRows('item_explainer', item)).toBe(0);
    expect(countRows('item_explainer_attempt', item)).toBe(0);
  });
});

describe('音频路由：路径穿越与怪 id', () => {
  it('.. / e1.mp3 / E1 / a123 都 404，且 A 的 e1 不会读到 B 的音频', async () => {
    const first = seed('第一道题。');
    const second = seed('第二道题。');
    await readyInsight(first);
    await readyInsight(second);
    await generate(first, 'A');
    await generate(second, 'B');

    const stateA = explainerState(first);
    expect(stateA.state).toBe('ready');
    if (stateA.state !== 'ready') return;
    const e1Say = lineSay(stateA.script, 'e1');

    // 字面 .. / %2e%2e 用原始 HTTP 请求发送（fetch 的 URL 解析会把它们规范化掉）。
    for (const encoded of ['..', '%2e%2e']) {
      const result = await rawGet(`/s/api/items/${first}/explainer/audio/${encoded}`);
      expect(result.status, `lineId=${encoded}`).toBe(404);
    }
    for (const bad of ['e1.mp3', 'E1', 'a123', '%2e%2e%2f%2e%2e%2fexplainer']) {
      const result = await fetchAudio(first, bad);
      expect(result.status, `lineId=${bad}`).toBe(404);
    }

    const own = await fetchAudio(first, 'e1');
    expect(own.status).toBe(200);
    expect(own.bytes).toEqual(Buffer.from(`A|${e1Say}`));
    const other = await fetchAudio(second, 'e1');
    expect(other.bytes).toEqual(Buffer.from(`B|${e1Say}`));
    expect(own.bytes.equals(other.bytes)).toBe(false);
  });
});