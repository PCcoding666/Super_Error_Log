/**
 * A5：学生主动要的讲解视频排在后台解答回填之前。
 * 走真实单进程装配（assembleCloudService）的「不忙」接线：有讲解在排队或正在跑时，
 * drainInsightQueue 一道解答都不做（断言模型 explainItem 调用次数）；讲解就绪后才回填。
 * 合成学习记录 + 确定性模型桩；不调真实模型、不连网络、不读 .env 与 data/。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 两个队列都不开定时器（intervalMs=0），只手动 drain；回填天数 0，只做主动请求的题。
vi.hoisted(() => {
  process.env.SEL_INSIGHT_QUEUE_INTERVAL_MS = '0';
  process.env.SEL_INSIGHT_BACKFILL_DAYS = '0';
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Evidence, Insight } from '../../src/ai/evidence.js';
import type { AiProvider, AnswerPhotoRequest, ChallengeCheckRequest, ExplainerRequest, InsightRequest } from '../../src/ai/provider.js';
import { MockAiProvider } from '../../src/ai/mockProvider.js';
import { MockTranscriber } from '../../src/ai/asr.js';
import { setAiProviderForTest } from '../../src/ai/index.js';
import { getDb, now } from '../../src/db/connection.js';
import { assembleCloudService, type CloudAssembly } from '../../src/mobile/cloudAssembly.js';
import type { MobileConfiguration } from '../../src/mobile/configuration.js';
import type { InventoryCandidate, MobileVisionBoundary, VisionContext, VisionInventoryResult, VisionQuestionResult } from '../../src/mobile/vision.js';
import { drainInsightQueue, insightState, requestInsight, resetInsightQueueForTest } from '../../src/v2/insightService.js';
import { drainExplainerQueue, explainerQueueBusy, explainerState, requestExplainer, resetExplainerQueueForTest } from '../../src/v2/explainerService.js';
import { clearPracticeFixtures, seedPracticeItems } from '../helpers/practiceTask.js';

const INSIGHT: Insight = { answer: '13', solution: '1. 列式\n2. 求解', mistake: null, cause: null, uncertain: null, figure: null };
const QUESTION = '有 n 家公司，每两家公司握一次手，一共握了 78 次手，求 n。';
const RUN = { model: 'stub', durationMs: 0, promptTokens: null, completionTokens: null, maxTokens: 0, thinking: false as const, promptVersion: 'stub' };

/** 计数 + 可闸住脚本调用的模型桩。 */
class StubAll {
  explains: InsightRequest[] = [];
  scripts: ExplainerRequest[] = [];
  gate: Promise<void> | null = null;
  async explainItem(request: InsightRequest) { this.explains.push(request); return { value: INSIGHT, run: { stage: 'explain' as const, ...RUN } }; }
  async readAnswerPhoto(_request: AnswerPhotoRequest) { return { value: { found: true, text: 'x' }, run: { stage: 'answer_read' as const, ...RUN } }; }
  async writeExplainerScript(request: ExplainerRequest) {
    this.scripts.push(request);
    if (this.gate) await this.gate;
    return { value: (await new MockAiProvider().writeExplainerScript(request)).value, run: { stage: 'explainer' as const, ...RUN } };
  }
  /** 验算桩：默认认可给出的答案（本文件只考排队优先级）。 */
  async checkChallenge(request: ChallengeCheckRequest) {
    return { value: { solved: request.challenge.answer, correct: true, reason: 'stub' }, run: { stage: 'explainer_check' as const, ...RUN } };
  }
}

const box = { x: 0, y: 0, width: 1, height: 1 };
class FixtureVision implements MobileVisionBoundary {
  async inventory(_source: Buffer, _context: VisionContext): Promise<VisionInventoryResult> {
    return { candidates: [{ number: '1', box, selectionEvidence: 'unmarked', partial: false }], warnings: [] };
  }
  async recognizeQuestion(source: Buffer, candidate: InventoryCandidate, _context: VisionContext): Promise<VisionQuestionResult> {
    return { evidence: { version: 1, questionNumber: candidate.number, questionText: QUESTION, subject: '数学', chapter: '', knowledgeTags: [], questionType: '计算', questionRegion: box, requiresDiagram: false, regions: [], observations: [], uncertainties: [] }, verification: { textComplete: true, questionCropComplete: true, questionCropPure: true, transcriptionMatches: true, diagramSafe: true, issues: [] }, questionCrop: source, diagramCrops: [] };
  }
}

function evidence(): Evidence {
  return { version: 1, questionNumber: '1', questionText: QUESTION, subject: '数学', chapter: '', knowledgeTags: ['方程'], questionType: '计算', questionRegion: box, requiresDiagram: false, regions: [], observations: [{ id: 'o1', kind: 'student_work', text: 'n=13', regionId: null, confidence: 0.9 }], uncertainties: [] };
}
function seed(): string {
  const [item] = seedPracticeItems(1);
  getDb().prepare('INSERT INTO evidence_record (item_id, content_json, confidence_badge, updated_at) VALUES (?,?,?,?)').run(item!, JSON.stringify(evidence()), 'ok', now());
  return item!;
}
async function waitFor(predicate: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error('waitFor 超时');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

let stub: StubAll;
let cloud: CloudAssembly | null = null;
let root = '';
beforeEach(async () => {
  stub = new StubAll();
  setAiProviderForTest(stub as unknown as AiProvider);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-explainer-priority-'));
  const configuration: MobileConfiguration = {
    mode: 'cloud', host: '127.0.0.1', port: 0, dataDir: root, pairingToken: '',
    vision: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKey: 'synthetic', timeoutMs: 1000, bailianOnly: true, models: { inventory: 'm', transcribe: 'm', verify: 'm', ground: 'm' } },
  };
  cloud = await assembleCloudService(configuration, { vision: new FixtureVision(), transcriber: new MockTranscriber(), adminServer: false });
});
afterEach(async () => {
  await cloud?.close();
  cloud = null;
  setAiProviderForTest(null);
  resetExplainerQueueForTest();
  resetInsightQueueForTest();
  clearPracticeFixtures();
  getDb().prepare('DELETE FROM item_insight').run();
  getDb().prepare('DELETE FROM item_explainer_attempt').run();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('讲解视频优先于后台解答回填', () => {
  it('讲解排队 / 正在跑时 drainInsightQueue 不做解答；讲解就绪后才回填', async () => {
    const a = seed();
    const b = seed();
    // 先把 A 的解答做好（此时没有讲解，回填不受阻）。backfillDays=0 → 只做主动请求的 A。
    requestInsight(a);
    await drainInsightQueue();
    expect(insightState(a).state).toBe('ready');
    expect(stub.explains.length).toBe(1);
    expect(insightState(b).state).not.toBe('ready');

    // B 也请求了解答（排着，还没做）；A 请求讲解 → 排队（无定时器，不自动跑）。
    requestInsight(b);
    expect(insightState(b).state).toBe('queued');
    expect(requestExplainer(a).state).toBe('queued');
    expect(explainerQueueBusy()).toBe(true);

    // 讲解排着：解答队列让路，排着的 B 一道都不做。
    await drainInsightQueue();
    expect(stub.explains.length).toBe(1);
    expect(insightState(b).state).not.toBe('ready');

    // 讲解正在跑（脚本调用被闸住）：解答队列仍然让路。
    let release!: () => void;
    stub.gate = new Promise<void>(resolve => { release = resolve; });
    const running = drainExplainerQueue();
    await waitFor(() => stub.scripts.length >= 1);
    expect(explainerState(a).state).toBe('generating');
    await drainInsightQueue();
    expect(stub.explains.length).toBe(1);
    expect(insightState(b).state).not.toBe('ready');

    // 放行 → 讲解就绪。
    release();
    await running;
    expect(explainerState(a).state).toBe('ready');
    expect(explainerQueueBusy()).toBe(false);

    // 现在没有讲解在跑/排着：解答回填恢复，排着的 B 被处理。
    await drainInsightQueue();
    expect(stub.explains.length).toBe(2);
    expect(insightState(b).state).toBe('ready');
  });
});
