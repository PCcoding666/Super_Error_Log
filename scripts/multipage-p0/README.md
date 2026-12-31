# 多页试卷离线评测 · P0、P1 与 P2

想知道同一道题在几张照片之间有没有串题，先看原题，再沿着题干和作答区域检查候选详情、选中后的记录及记录详情。这个工具按人工登记的原题和最末级小问计数。系统漏掉整道题时，报告里仍然能找到它。

## 跑一次

在仓库根目录使用 Node.js 24 或更高版本，支持 macOS 和 Linux。首次运行先执行 `npm ci`。依赖装好后可以断网，不需要账号、API 密钥或运行中的服务。

```sh
npm run bench:multipage
```

默认使用四张程序绘制的合成页，共五道原题。打开终端打印的 `index.html`。第 2 题包含草稿、两小问、批改和得分，第 3 题的题干和作答各跨两页。第 4 题留白，第 5 题检查答题底图能否与学生作图区分。

1. 先看右上角的三个结论。**P0 评分器自检**检查正确对照与人为错误。**P0 产品结果**检查匹配、候选和收录。**P1 原卷结构**单独检查原题及其来源。一道题可以有完整的原卷结构，同时缺少正式作答。
2. 选择场景和题号，对照原题和答题页。绿色实线是人工框，橙色虚线是识别框。点证据明细聚焦局部，点图片放大全页。遮挡在导出时已经写进像素，关闭标注不会恢复被遮挡内容。
3. 对照定位、配对、展示、核实、入库五个环节。相同文字可能出现在多页，无法唯一对应时保留歧义。缺页、页面提取失败、已核空白、未标注对错分别显示。一个场景还可能有不属于已知题号的异常，例如多出的记录。

## P1 怎么核实一道原题

学生端在多页录入页点「原卷目录」，展开题号可看题干、小问、配图及对应照片。待核片段和整页照片保留在目录下方。目录按当前可用的提取结果生成，独立于候选勾选、作答配对和评分。重新读取只会更新目录。

评测在选择、收录之前，从同一个只读接口取得整组原题。人工清单只交给评分器。先按原卷页和物理区域核对来源，再查题号、层级和证据。

| 指标 | 如何理解 |
| --- | --- |
| 题号命中 | 每个人工题号在目录里只出现一次。题号一致仍可能漏图或串题。 |
| 小问编号命中 | 末级路径唯一且有属于该题的原卷题干引用。父层只组织层级。没有小问的整题不占此分母。 |
| 原卷取证核实 | 该小问有独立人工题干框，路径和来源均正确。只有整题框或答题卡框的末级小问计入「缺少原卷标注框」，仍保留在分母里。 |
| 结构核实 | 题干、配图、末级小问和印刷页顺序全部通过，且没有未核实的来源。跨页题按同一标准单列。框覆盖不能证明转写的每个字都正确。 |

以合成样卷的第 3 题为例，题干在首页，两小问在次页。乱序上传后应仍能查看两页。删除首页后，续题和答题卡都不能单独补成原题。此场景应显示缺页，整卷结构检查应失败。

## P2 怎么核实作答归属

候选详情可能从原题展开到分问或续页。回放逐条检查照片、裁图、版本、原文和小问是否与作答目录一致，之后才把新展示的片段计入候选。原始数据库关联保留在 `direct`，明确标为待核的片段单列在 `pending`，不计作正式作答。P0 仍独立检查候选和收录，P2 只评价勾选之前的作答目录。

在离线报告里选一道题，照片下方的「P2 作答关联」单独列出人工标注区域、系统归属和待核原因。点区域行可对照实拍和识别框，也可跳到下一道作答未核全的题。文件地址末尾加 `#scenario=tagged_all&q=3` 可直达指定场景和题号。

在 `summary.md` 看 P2 总表，在 `questions.csv` 选题号。回放在勾选前读取学生端同一张照片的 `/paper` 和 `/responses`，要求快照一致并逐条核对来源、版本、文字和裁图引用。先按照片和人工框定位，再检查原题、作答类型和末级小问。文字作答有人工选项或短文本时还要核对内容。作图和批改只核对图片来源及归属，无法据此确认作图对错或批改分数。

| 指标 | 如何理解 |
| --- | --- |
| 作答召回、关联精度 | 召回按人工必需的文字作答和作图区域计，精度按接口展示的每条正式关联计。多块拼成一处只提高一次召回。重复使用同一片段或重复框不得分。分母为零时显示「—」。 |
| 整题、跨页题、错题覆盖 | 只统计人工标出作答的题。整题要核全必需区域和小问，且无多余错误关联。跨页按作答页数判断，错题按人工确认的错题统计。人工核过的空白不贡献命中。 |
| 小问 | 每个有作答的末级小问须有独立人工框。父层或整题框不能证明其中任一问。 |
| 串题、错问、草稿混入、待核 | 前三项按已展示的正式关联计错。待核片段单列，不能提高召回。缺页、提取失败、图片无法核验、未检测、未展示分别保留原因，不会缩小分母。 |

`report.json` 的 `results[].responses` 含独立的 `counts`、`pass` 和快照检查结果。`questions[].area` 中的 `id`、`page`、`box` 对应人工标注，`refs` 列出定位到此处的片段，`matched` 为核实通过的片段，`pending` 为待核片段。用这些匿名编号查同一场景的 `regions`、`responses.claims` 和 `responses.pending`，可追到原图坐标、实际归属及原因。P0 和 P1 仍可在原 HTML 中查图。

合成样卷第 5 题只提取出低置信度底图。第 3 题跨页作答可核实，第 5 题的手绘线段仍待核，标准场景的作答召回为 5/6。运行 `node --test scripts/multipage-p0/checks/responses.test.mjs` 可单独复查 P2 评分器的正反例。

## 常用命令

每次使用新的输出目录。省略 `--out` 会在已被 Git 忽略的 `artifacts/multipage-p0/` 下按时间创建目录。工具拒绝覆盖已有目录。

```sh
npm run bench:multipage -- --self-check
npm run bench:multipage -- --out artifacts/multipage-p0/demo --scenarios tagged_all,duplicate_sheet
npm run bench:multipage -- --verify-export artifacts/multipage-p0/demo
npm run bench:multipage -- --scenarios tagged_all --strict
npm run bench:multipage -- --scenarios tagged_all,shuffle_17 --strict-structure
npm run bench:multipage -- --scenarios tagged_all --strict-responses
```

| 退出码 | 含义 |
| --- | --- |
| `0` | 请求的命令成功。默认回放时只要求自检、回放和导出校验成功，请另看产品结果和图片状态。 |
| `1` | `--strict` 检查 P0，`--strict-structure` 检查 P1，`--strict-responses` 检查 P2，可组合。选定的检查有场景未通过或图片无法核验，报告仍保留。 |
| `2` | 参数、清单、评分器自检、应用回放或导出校验失败。检查报错阶段，修正后使用新目录重跑。 |

`--init`、`--self-check`、`--verify-export`、`--help` 是独立命令。`--scenarios` 按给定顺序选择场景。重复、未知或对本输入不适用的场景会报错。

### 场景

工具先根据已观察到的片段生成场景，不用人工答案补题号。合成样例有 19 个场景，其他输入按实际条件生成。若需要作答目标，优先选有多个小问的首个可用题号，其次选首个可用题号。改动仅作用于本次回放的副本。

| 场景 | 检查内容 |
| --- | --- |
| `tagged_all` | 按清单原顺序提交，页别齐全 |
| `untagged_all`、`missing_first_paper_tag`、`missing_last_sheet_tag` | 全部或局部移除页别提示 |
| `sheet_first_order` 或 `paper_first_order`、`shuffle_17`、`shuffle_73_untagged` | 更换页序、固定种子乱序、乱序并移除页别 |
| `drop_last_sheet`、`drop_first_paper`、`failed_sheet` | 移除答题页或试卷页、保留页面但模拟提取失败 |
| `duplicate_sheet` | 重复末张答题卡，保持相同内容指纹和不同片段 ID，已达 15 页时省略 |
| `mask_work`、`wrong_work`、`swap_work` | 抹去、改错或互换作答题号 |
| `remove_work`、`ambiguous_work`、`missing_part`、`swap_parts`、`no_marks` | 丢失作答、模糊无题号、丢失一问、互换小问或移除批改 |

同时选择 `tagged_all` 后，换序、页别和重复页场景会额外列出相对它有变化的题号。变化可能来自产品本身的运行差异。场景有意删改片段时，照片保留原貌，报告标出改动数量。

## 用自己的离线清单

```sh
npm run bench:multipage -- --init artifacts/multipage-p0/example
npm run bench:multipage -- --input artifacts/multipage-p0/example/manifest.json --scenarios tagged_all
```

`--init` 生成可编辑的 `manifest.json` 和四张虚构图片。`--input` 只读指定的一份清单，相应报告统一标为“本地样本”。**自己的材料请在仓库外保管。** 输入可能含有原文。报告即使遮挡了姓名，仍含笔迹、题目区域和答题情况，请勿上传、提交或发布。

- 顶层为 `schema: 1`、`subject`、`pages`、`questions`。`unmarked: true` 表示人工确认未批改的对照。可用 `exclusions` 标出身份、总分和页边区域，每项含 `page`、`kind`（`identity`、`aggregate` 或 `margin`）和 `box`。
- `pages` 按输入顺序列出 2 至 15 页，至少含一张原卷和一张答题卡。每页有唯一的 `id`（`p1`、`s1` 等）、`side`（`paper` 或 `answer_sheet`）、独立登记的 `questions` 题号数组及 `fragments`。试卷按必需题干登记，答题卡按必需作答、作图或空白区域登记，跨页题在各页分别列出。页索引与人工标注不符时停止。`printedPage` 是可选的印刷页码。`failed: true` 的页应提供空片段列表。
- `fragments` 是已有提取结果，按观察顺序放入 `role`、`number`、`part`、`text`、`box`、`check`，可附 `requiresDiagram` 和 `uncertainties` 字符串数组。无号填 `null`。角色取 `question`、`diagram`、`student_work`、`teacher_mark`、`correction`、`reference_answer` 或 `unknown`。检查状态取 `passed`、`low`、`failed` 或 `unchecked`。保留 `role_mismatch`、`missing_diagram` 等原始不确定性标记，以及页级 `warnings`。
- 顶层 `questions` 每题一条，`n` 是唯一正整数，`type` 取 `choice`、`fill` 或 `long`。`parts` 键为最末级小问路径（如 `1.2`，整题用空字符串），值取 `answered`、`partial`、`unanswered` 或 `uncertain`。已答和部分作答须有正式作答或作图区域，未答须有人工核过的空白区域。`wrong`、`knownRight`、`red`、`wrongParts` 分别表示确认错、确认对、批改明确指错、错误小问。两种对错标记都缺省时保留未知。
- `evidence` 列出每题的人工区域，含 `page`、`part`、`kind`、`box`。类型为 `stem`、`figure`、`work`、`drawing`、`draft`、`mark`、`correction`、`template` 或 `blank`。按需加 `optional`、可替代的短文本 `tokens`、选择值 `value`、批改符号 `symbol` 或分数字符串 `markValue`。订正指定 `ink`，可加 `inkAnchor`。题目得分记录用 `score.earned`、`score.total` 和 `score.basis`（`written`、`slip`、`deduction`、`tick`、`inferred`）。
- 所有框均在按 EXIF 方向摆正的整页上，左上为原点，顺序为 `[左, 上, 右, 下]`，横纵坐标分别归一到 0 至 1000。小块识别框先由几何重叠和角色分配到区域，随后才看题号、作答内容和归属。通常要求覆盖人工区域的并集比例至少为 45%，单选填涂和批改按紧框单独处理。文本锚点仅检查局部内容，无法证明数学等价或转录完全正确。

**实得分核验**只统计 `written`，须在必需区域中标出整题实得分（`part` 为空、`markValue` 等于 `score.earned`）。同一候选还须有独立的题头满分。批注 `3/5`、`３／５` 或 `得 3 分 / 5 分` 会同时核对实得分与满分。只见局部扣分、对勾、成绩条或推算结果时，仍检查批注本身，系统若据此展示整题结构化得分，会标为“分数无依据”。

小问批注另用该小问的满分。例如整题满分 5 分，第二小问批注为 `2/3` 时，人工区域应填写 `"part": "2", "markValue": "2", "markTotal": 3`。小问分母没有人工依据时，这条分数批注无法通过核验。单独写的 `2分` 无需提供 `markTotal`。

### 图片与隐私

每页可指定 `image.file`、`image.sha256`（源文件的 64 位小写十六进制摘要）、`image.reviewed: true` 与 `image.masks`。仅接受清单同目录的普通 JPEG、PNG 或 WebP 单帧文件，大小不超过 32 MiB 和 4000 万像素。清单限 24 MiB。

人工检查身份栏、二维码、学校和其他身份信息后才能设置 `reviewed`。`masks` 是遮挡框数组，无需遮挡时才使用空数组。工具也会强制覆盖 `identity` 区。导出前会移除元数据、重新编码，并把预览长边限制在 2000 像素。**工具无法自行发现未标出的身份信息。**

未审核、缺图、摘要不符或解码失败时，问题图像不会嵌入 HTML。文字、关联和评分继续保留。浏览器逐图校验，单图超过 10 秒可重试，其他图不受影响。重试只重新校验内嵌副本。若生成时源文件有问题，修复源文件或清单后要重新导出。

## 报告与边界

| 文件 | 用途 |
| --- | --- |
| `index.html` | 本地独立查看，包含已遮挡的整页图片，不依赖旁边的照片目录 |
| `summary.md`、`scenarios.csv`、`questions.csv` | 人读摘要和批量筛查 |
| `report.json` | 各场景的 `events`、逐题 `flags`、区域 `area`、小问 `leaves`、候选 `trace` 和收录 `saved`。用区域 ID 对照 `regions`，候选的 `item` 对应已收录记录的 ID。 |
| `digests.json` | 检查文件丢失和意外编辑。校验还会核对明细、摘要与 HTML 数据是否一致。摘要无法证明作者身份。 |

`counts` 每项是 `[计数, 分母]`。例如 `linkRecall` 统计已正确配对的正式作答区域，`visibleWork` 检查候选详情是否展示，`filedWork` 检查记录详情，`completeWorkPath` 要求同一条可核验证据贯穿各环节。`extraRecords` 是多余记录数，越少越好。不同场景反复使用同一套题，不能把各场景题数相加当成独立题量。

程序在临时目录运行，隔离应用环境变量，使用全新 SQLite 数据库和本机 Unix 套接字，不访问学生数据库。回放从已提取的片段开始，调用仓库的匹配、收录与详情逻辑，逐个选中所有可见候选以检查记录数量。照片仅用于本地复核。最终进度来自已保存的片段快照。上传、实时进度、模型识图、在线登录、真实裁图请求、耗时和模型成本不在评测范围内。
