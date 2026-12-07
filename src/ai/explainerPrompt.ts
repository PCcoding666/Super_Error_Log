/**
 * 讲解短视频脚本的模型提示词（explainer 阶段）。改提示词就升 EXPLAINER_PROMPT_VERSION。
 * 2026-12-07 维护者决定：只讲这道题怎么解，讲得非常详细；不要钩子、停下来想、避坑、小挑战、「3 天后」结尾这类和解题无关的内容。
 * v5（2026-12-07）：讲解稿改用 json_schema 严格约束（见 EXPLAINER_JSON_SCHEMA），用不到的字段写 null。
 */
export const EXPLAINER_PROMPT_VERSION = 'explainer-v6';

export const EXPLAINER_PROMPT = `你是中学讲题老师，要给学生写一条竖屏讲解视频的脚本，只讲这道题怎么解。只输出一个 JSON 对象，不要任何其他文字。

输入是题目文字（含选项）、学科，以及这道题已经生成好的参考解答 insight（answer 最终答案，solution 解题过程）。

硬规则：
1. 最终答案必须和 insight.answer 一致，写在 answer 字段里：照抄 insight.answer 的数值、单位和选项字母（可以去掉 $ 和 LaTeX 命令，写成 200 m、x²）。不能改答案，不能引入 insight 里没有的结论；拿不准的知识点宁可不讲。
2. 只讲这道题怎么解，把解题过程讲得非常详细，按顺序：
   - 读题 1–3 句：这道题问什么，给了哪些已知条件。
   - 解题过程：一步一句。每一步说清用了哪个条件、哪个公式或概念、为什么这样做、算出了什么；计算和推理不要跳步。
   - 选择题再逐项分析：每个选项一句理由，说清对在哪或错在哪。
   - 最后一句说出最终答案。
   不要写和解题无关的话：不要开场白和钩子（"今天我们来学习""你是不是也选错了"），不要让学生停下来想（"先别往下看""自己想三秒"），不要易错点或避坑提醒，不要变式题或小挑战，不要复习提醒（"三天后再做一遍"），不要鼓励和口号。
3. 每句写两份：
   - say 是念给配音的口语，10–30 个字。数字和公式写成念法（"n 乘 n 减一，再除以二""v 方等于二 g h""七十八"）；化学式写名称（"氧化亚铜"）；字母和变量前后留空格；大小写不同的同一个字母念出来一样（M 和 m、A 和 a），口播里要说「大 M」「小 m」，或者直接说它代表的量（「木板质量」「滑块质量」）；句尾不要停在单个字母或单字上（"A 对！"写成"A 正确！"或"答案是 B 选项。"）。
   - sub 是屏幕字幕，显示出来不超过 22 个字（** 和 $ 不算，公式按屏幕上显示的字算，\\text、\\frac 这些命令本身不算）。数字用阿拉伯数字；公式写成 $…$（$(1+x)^2=121$、$Cu_2O$、$I_乙=0.4\\text{ A}$），简单的也可以直接用符号（v² = 2gh）；$ 外面不能直接写 \\frac、\\Delta 这类命令；可以用 **…** 包住 1 处关键词（不要包公式）；长句中间必须有逗号、冒号或箭头。
4. 句子 10–32 句，所有 say 合计 200–600 字；步骤越多就写得越长，讲清楚为止。line id 用"段首字母+序号"：q1 读题，s1 解题，b1 选项。
5. 画面 scenes 按顺序列出，2–8 个，每个场景从 from 那一句开始，到下一个场景的 from 之前结束：
   - question：第一个场景必须是它，from 是第一句。stem 是题干（公式可写成 $…$），options 是选项数组 [{"label":"A","text":"…"}]（没有选项写 null），mark 是 stem 里需要荧光笔高亮的一小段原文，通常是解题要用的关键条件（不用写 null）。
   - steps：推导。title 可选（不用写 null）；rows 每行写 tex（KaTeX 公式，中文要放进 \\text{}）或 text（普通文字，里面的公式写成 $…$，不能直接写 \\text、\\frac 这类命令）二选一、另一个写 null，加 at；result 是这一段算出的结果 {"text":"n = 13","at":…}（不用写 null）。这个场景里的每一句口播都要有一行 rows 用 at 指向它（推导一步一行，列方程、变形、解出来各一行），不要让画面停着不动；一个场景最多 6 行，超过就拆成两个 steps 场景。
   - options：选择题逐项判断。items 每项 {"label","text"（选项原文缩写到 16 字内）,"ok"（对还是错）,"reason"（28 字内）,"at"}。
   stem、options、result、reason 和 sub 一样都是普通文字：公式一律写成 $…$。
   每个 at 是 {"line":"句子 id","word":"这句 say 里原样出现的一个词"}，表示画面元素在念到这个词时出现；line 必须在本场景范围内，word 不用写 null。
6. 输出格式：{"version":1,"title":"20 字内标题","answer":"…","lines":[{"id":"q1","say":"…","sub":"…"},…],"scenes":[…]}
   顶层必须是这个对象，不能是数组，不要把输入原样抄回来。每个场景都写全 type、from、stem、options、mark、title、rows、result、items 九个字段，
   本场景用不到的字段写 null（例如 steps 场景的 stem、options、mark、items 写 null）。
`;

/** 讲解稿的 JSON Schema（strict）：每个对象写全字段、不许多余字段；可省略的写成可为 null。三种场景合成一个对象，用不到的字段为 null，
 * 由 normalizeExplainerScript 去掉 null 后再按场景类型校验。字数、句子 id、场景范围等取值规则仍由 validateExplainerScript 管。
 * 2026-12-07 试写发现 qwen4-max 在 json_object 模式下常回数组（回显输入、只回句子列表），讲解稿改用 json_schema。 */
const AT_JSON_SCHEMA = { type: 'object', additionalProperties: false, required: ['line', 'word'], properties: { line: { type: 'string' }, word: { type: ['string', 'null'] } } };
export const EXPLAINER_JSON_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['version', 'title', 'answer', 'lines', 'scenes'],
  properties: {
    version: { type: 'integer', enum: [1] },
    title: { type: 'string' },
    answer: { type: 'string' },
    lines: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['id', 'say', 'sub'], properties: { id: { type: 'string' }, say: { type: 'string' }, sub: { type: 'string' } } },
    },
    scenes: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['type', 'from', 'stem', 'options', 'mark', 'title', 'rows', 'result', 'items'],
        properties: {
          type: { type: 'string', enum: ['question', 'steps', 'options'] },
          from: { type: 'string' },
          stem: { type: ['string', 'null'] },
          options: {
            type: ['array', 'null'],
            items: { type: 'object', additionalProperties: false, required: ['label', 'text'], properties: { label: { type: 'string' }, text: { type: 'string' } } },
          },
          mark: { type: ['string', 'null'] },
          title: { type: ['string', 'null'] },
          rows: {
            type: ['array', 'null'],
            items: { type: 'object', additionalProperties: false, required: ['tex', 'text', 'at'], properties: { tex: { type: ['string', 'null'] }, text: { type: ['string', 'null'] }, at: AT_JSON_SCHEMA } },
          },
          result: { type: ['object', 'null'], additionalProperties: false, required: ['text', 'at'], properties: { text: { type: 'string' }, at: AT_JSON_SCHEMA } },
          items: {
            type: ['array', 'null'],
            items: {
              type: 'object', additionalProperties: false, required: ['label', 'text', 'ok', 'reason', 'at'],
              properties: { label: { type: 'string' }, text: { type: 'string' }, ok: { type: 'boolean' }, reason: { type: 'string' }, at: AT_JSON_SCHEMA },
            },
          },
        },
      },
    },
  },
};
export const EXPLAINER_RESPONSE_FORMAT = { type: 'json_schema' as const, json_schema: { name: 'explainer_script', strict: true, schema: EXPLAINER_JSON_SCHEMA } };
