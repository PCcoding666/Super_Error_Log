# AI PROVIDER CONTRACT — AI 服务契约

版本：v1.0（2026-09-05）

## 原则

- 业务逻辑只依赖 `AiProvider` 接口；mock 与真实服务可互换。
- 所有 AI 输出都是「建议 + 置信度」，永不直接写入学生反思。
- 无 API Key 时自动使用 deterministic mock，全部功能与测试可运行。
- 日志与 `ai_run` 审计只记录元数据，不记录图片内容、反思文本、API Key。

## 配置

| 环境变量 | 说明 |
|---|---|
| `SEL_AI_MODE` | `mock`（默认）/ `openai` |
| `SEL_AI_BASE_URL` | OpenAI-compatible endpoint（如 `https://api.example.com/v1`） |
| `SEL_AI_API_KEY` | Key（仅从环境读取，不显示、不记录、不持久化到库） |
| `SEL_AI_MODEL` | 模型名（真实模式） |
| `SEL_AI_TIMEOUT_MS` | 默认 30000 |

模式解析：`SEL_AI_MODE=openai` 但缺少 BASE_URL/KEY/MODEL → 自动降级 mock 并在 UI 与启动日志提示（不打印 Key）。

## 接口（src/ai/provider.ts）

```ts
interface AiProvider {
  readonly name: string;
  extractItems(input: ExtractInput): Promise<ExtractResult>;
  suggestFields(input: SuggestInput): Promise<FieldSuggestion>;
  matchReturnSheet(input: MatchInput): Promise<MatchResult>;
}
```

### extractItems — 从资产切分错题
输入：资产 ID、mime、存储路径、（mock）fixture 清单。
输出：
```ts
{
  items: Array<{
    itemIndex: number;
    textExcerpt: string;           // 题目文本摘要
    subject?: '数学'|'物理'|'化学';
    chapter?: string;
    knowledgeTags: string[];
    questionType?: string;          // 选择/填空/计算/证明/实验...
    hasTeacherNote: boolean;
    hasAnswer: boolean;
    confidence: number;             // 0..1 整体
    fieldConfidence: Record<string, number>; // 字段级
  }>
}
```
低置信度规则：整体 < 0.8 或任一关键字段 < 0.6 → `needs_correction=1`。

### suggestFields — 字段与复习价值建议
输出：学科/知识点/题型/可能错因/复习价值的建议值 + 置信度。仅展示，不入库为事实。

### matchReturnSheet — 完成页匹配
输入：`imagePath`（服务器上的真实文件路径，视觉模型读取用）+ `originalName`（客户端原始文件名，启发式/mock 匹配用）+ 候选短 ID 列表。输出：`{ shortId, confidence }`；< 0.8 → 需人工确认。

## 错误分类（AiError.kind）

`timeout` | `invalid_json` | `rate_limited` | `provider_error` | `unsupported`

服务层策略：timeout/provider_error 可重试（最多 2 次，指数退避）；invalid_json 重试 1 次后转人工；全部失败 → 文件/条目标记「识别失败」，UI 提供重试与手动录入，不阻塞批次。

## Mock 行为（deterministic）

1. 若资产文件名命中 fixture 清单（`fixtures/manifest.json`）→ 返回清单中的精确结果（用于 E2E 断言 20 道确定题目）。
2. 否则用内容哈希派生稳定伪随机结果：1–3 道题/文件，学科轮换，约 1/5 条目低置信度，输出对同一输入永远一致。
3. mock 也会按注入开关模拟 `timeout` / `invalid_json`（测试用，env `SEL_MOCK_FAULT`）。

## 调用记录、原始输出与回放（2026-11）

模型返回了 JSON 不等于能用：材料抽取的定位、精读、校验和详情页解答都还要过一层结构和来源校验。以前这层被拒的调用在 `ai-usage.db` 里算「成功」，原文也不存，查原因只能重放。现在：

- `ChatClient` 每次 HTTP 调用照旧写 `ai-usage.db`（元数据），同时写 `ai-raw.db`（`src/observability/aiRaw.ts`）：发出去的文字部分（图片只留大小和 sha256，系统提示词按哈希只存一份）和模型原文，密钥替换成 `[REDACTED]`，默认保留 14 天（`SEL_AI_RAW_RETENTION_DAYS`，0 关闭并清空已存的）。过期清理有两处：写入时每个目录每小时一次；网关 `startAiRawSweep` 启动后和之后每小时扫所有学生目录，学生不再调用模型也会按时过期。只写在 `SEL_STUDENT_DATA_DIR`，没设就不写。没拿到 HTTP 回答的调用（`provider_error`、`timeout`）另记运行时的错误码 `error_cause`（`ECONNRESET`、`UND_ERR_SOCKET`……，拿不到就记错误类名），不记错误信息，错误信息里可能带地址或请求内容。
- 调用方用 `checkStageResult(result, validate)` 或 `client.callChecked(stage, messages, validate)` 跑校验：通过记 `parse_status = ok`；抛错记 `rejected`、错误码（`invalid_output`、`invalid_json`……）和抛错的代码位置（`ai-raw.db` 的 `parse_site`，如 `optionalList@provider.ts:61 < inventory@provider.ts:140`）。返回值和抛出的错误不变。模型正文不是 JSON（`invalid_json`）时 `ChatClient` 自己记 rejected。
- 已接入：材料抽取全部阶段（locate、locate-set、read、verify、answer、grade）、`StagedProvider`（layout、transcribe、diagnose、coach、explain、answer_read、match、followup、correct）、旧手机识别 `vision.ts`。还没接：`cropAuditor`、`handwriting`、`practiceReview`，它们的 `parse_status` 保持空，后台按「没有记录」处理。
- 管理后台「调用性能 → 输出没通过校验」按功能显示「被拒 / 已校验」和原因。
- `npm run ai:replay -- <学生数据目录>`（生产上 `node dist/cli/aiReplay.js`）用当前代码重跑存下的原文，不调用模型：列出现在仍不通过的、以及和当时结论不同的调用；`--show <编号>` 看原文。回放器在 `src/observability/aiReplay.ts`，材料阶段复用 `materialReplayValidator()`，和线上用的是同一组校验函数。
- `npm run ai:regression` 用真实模型把 `tests/ai-regression/manifest.json` 这组固定页跑一遍材料抽取，输出可对比的指标，见 `docs/quality/AI_REGRESSION.md`。
