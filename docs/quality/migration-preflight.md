# 迁移预检（合并前预报，仅提示）

Issue #313。让保护触发的原因尽早可见：同一处历史迁移影响多个 UI PR 时给出同一份处理依据，
减少重复确认，避免在发布失败后才开始追溯。

**这不是审批，也不是放行。** 预检只读、只提示：不阻断原有 CI，不新增必需检查，不改变
发布授权与触发条件；服务器继续执行原有的最终独立比较（`deploy/ci/sel-ci-deploy.py`
`check_migrations`，口径未变）。证据缺失一律报「未知」，不宣称可以放行。

## CI 中的位置与权限

1. PR 构建后，`server` 用本地合并结果和第一父提交比较源文件范围。检出两层历史，关闭凭证留存。PR 的脚本只收集两处产物指纹、范围和身份，生成 `fingerprints.json`，不向 PR 代码注入 `GH_TOKEN`。上传以这次 CI run 和 attempt 命名的小型清单，保留三天。
2. 该 CI 成功后，默认分支的 [Migration advisory](../../.github/workflows/migration-advisory.yml) 在独立 runner 上运行。仅检出默认分支的三个可信文件（比对脚本 `scripts/ci-migration-preflight.py`、共享固定源站读取器 `deploy/ci/origin_version.py`、仓库固定的公开 IP 证书 `iOS/StudentApp/Resources/cloud-ip-cert.pem`），不检出 PR，不运行依赖安装、不复用构建缓存。按事件中的 run、attempt、PR head 核对候选身份，按 GitHub 元数据校验 ZIP 大小和 SHA-256。只在内存里读一个名称固定、解压后不超过 64 KiB 的 JSON 文件。路径、摘要、键集合与类型都要通过检查，重复键或身份不符时报告未知。PR 提交的指纹和范围仍属外部输入，可靠性受 PR 构建本身限制。可参考 [GitHub 的工作流安全指南](https://docs.github.com/en/actions/reference/security/secure-use)。
3. 合并后，`main` push 在服务器构建后直接复算。生产发布不依赖 PR 清单或预检结论。默认分支首次安装该流程前的 PR 没有独立比对结果，重跑未生成当次清单也会得到未知。
4. 仅在独立比对步骤和已合入主干的 push 比对步骤使用临时只读令牌，权限为 `contents: read` 与 `actions: read`。只执行固定的 `gh api` 和 `gh run download` 读取，不传给站点。服务器发布密钥仍限定在 `deploy`。预检限定四分钟，失败或超时不修改发布条件。缺失回执按未知处理。
5. 比对步骤在 `GITHUB_STEP_SUMMARY` 写摘要，在日志中以 `SEL_MIGRATION_PREFLIGHT ` 开头输出单行 JSON，含受保护文件与集合摘要。只输出固定失败码。查 PR 看独立流程的 CI 编号与 head，查主干看 `server` 的 `Migration preflight (advisory)` 步骤。

## 证据链（任何一环缺失 → 未知）

1. 只读固定站点 `GET https://study.pccoding666.com/s/version`，严格校验 `commit`
   （40 位十六进制）与 `run`（`<run_id>-<attempt>`）。
2. 用 GitHub 只读接口核对该 run：来自本仓库、`main` 分支的 push，ID、SHA 与指定 attempt 匹配。运行挂在调用者 `.github/workflows/ci.yml` 下。
   例如 #311 的自动部署失败后手工使用了同一份归档，不能用 CI 总结论判断哪一版在线。
3. 检查该 run 的 `production-release-<run>` 产物未过期，`gh run download` 下载。
   内层发布包**只当数据在内存里读**：不解包到磁盘、不执行其中任何代码或安装脚本；
   安全规则与服务器 `safe_unpack` 一致（固定顶层目录、拒绝绝对路径/`..`/链接/特殊文件/
   重复条目/白名单外路径，条目数与展开大小受限）。
4. 验证包内 `deploy/ci-release.json` 的 commit/run 与站点一致，再从首次采样的同一入口读取一次版本。前后不一致时返回未知。
5. 按服务器规则比较受保护产物的相对路径 + SHA-256（含增删）：
   `dist/db/` 与 `dist/studentHost/registry.js`。

未知情形（原因码）：`version-unavailable`（站点不可达/非法/字段缺失）、`run-unverified`
（身份漂移、元数据不符、接口失败）、`artifact-unavailable`（产物缺失/过期/下载失败/
手工版无对应包）、`archive-unsafe`（不安全或畸形归档）、`manifest-mismatch`（包内清单
不符或缺必需文件）、`dist-missing`、`internal-error`。重跑导致产物缺失、push 父提交
不可确定等，都按未知处理。

### 域名不可达时的固定源站旁证（#319）

正常学生域名仍是首选。只有**域名传输失败、拿不到任何可信 HTTP 响应**（DNS/超时/握手
中断/EOF）时，才允许用共享读取器 `deploy/ci/origin_version.py` 额外只读核对同一个服务的
固定入口 `GET /s/version`，作为「服务端是否切到这个包」的旁证：

- 目标主机、端口、路径全部固定，不接受环境或调用方传入的 URL/证书参数；只信任仓库里
  早已固定的公开证书 `iOS/StudentApp/Resources/cloud-ip-cert.pem`，先核对其 DER 的 SHA-256
  等于已复核摘要，再以它（且仅以它）为唯一信任根建立 TLS（`CERT_REQUIRED` + 主机名校验，
  按 IP 连接不发 SNI，靠 IP SAN 校验）。握手后、发 GET 前逐字节核对叶子证书 DER 并校验
  IP SAN。不走代理、不跟随重定向、只读 `/s/version`、不发凭证，限量且总时长受限（慢响应
  也受限）。两个脚本都用绝对 `__file__` 路径 + importlib 加载该模块，不注入 `sys.path`，
  并在隔离的 `python3 -I` 下运行。
- 证书及其他不明确的 TLS 错误、HTTP 非 200、响应头或正文中断、重复字段、长度不符和身份冲突一律保留未知。收到 HTTP 首字节后不再切换入口。
- 首次采样后核对 GitHub 主干 push、工作流、attempt、归档与包内身份，再从**同一来源**
  读取第二次。两次身份必须一致。第二次读取失败时保留未知。
- 兜底成功时报告含稳定字段 `baselineSource: "pinned-origin"`，并把公开域名不可达单列为
  `domainVersion: "unavailable"`；摘要写明源站版本已核对、**学生域名可访问性仍待核实**。
  域名健康时 `baselineSource` 为 `public-domain`。状态词汇与 `reviewKey` 不变：同一线上
  身份 + 同一受保护产物差异，无论来源都得到同一个 `reviewKey`。
- 不允许从最近一次 CI 成功推测线上基准。PR 作业不拿生产密钥，独立可信预检不执行 PR
  内容；PR 导出路径永远拿不到固定源站读取器，也不获得任何额外访问。

固定源站旁证只回答源站版本，绝不回答「学生能否通过正常域名访问」；后者仍以域名探测为准。

## 结论分类与处理路由

| 结论 | 含义 | 路由 |
| --- | --- | --- |
| `unchanged` | 受保护产物与已验证线上一致 | 自动：走现有发布流程（服务器仍做最终比较） |
| `protected-changed` + `account-registry` | 仅 `dist/studentHost/registry.js` 累积差异 | 共用一次人工处理（见下） |
| `protected-changed` + `business-db` | `dist/db` 累积差异 | 单独审批：业务库迁移须单独验收，不能并入账号库复核 |
| `unknown` | 证据不足 | 不宣称放行；补齐证据或按人工发布流程处理 |

**本次源文件范围**与**相对生产的产物累计差异**分开表述：源范围（PR 合并前后本地差异或
push 的 `before..HEAD`）仅供参考；保护判定只看产物。#277 的账号注册表变化尚未发布时，
后续未改数据库的 #311 等 UI PR 源范围为空，但产物累计差异相同——这正是历史积压，
不是这些 PR 引入了迁移。

### reviewKey：同一份处理依据

`reviewKey = sha256(线上来源{commit,run} + 受保护产物差异{增/删/改/基准缺失})`。

- 同一个线上来源与同一受保护产物摘要 → 同一个 reviewKey，多个 PR 可**共用一份风险复核**，
  不必重复确认。
- 其他变更若改变迁移调用或风险（受保护产物差异变化、线上来源变化）→ reviewKey 变化，
  必须重新复核。
- 复核不代表自动授权：实际执行另绑唯一目标 SHA、run、包校验和（见
  [migration-manual-release.md](migration-manual-release.md)）。
- 不同类别的迁移、不兼容变更、凭证、生产清理都不在共用复核的批准范围内。

## 本地合成演练（账号库）

`scripts/rehearse-registry-migration.mjs`（Node ≥ 24，仅本地操作者）：

```bash
# 两个明确复核过的本地发布根目录，各含真实构建产物 dist/studentHost/registry.js
node scripts/rehearse-registry-migration.mjs --old <#277 之前的发布目录> --new <待发布目录>
```

全程只在现场新建的临时合成目录里建库，不读取真实数据、不打开生产库。用**旧版代码**
合成账号、邀请码与会话，再用新版升级，核对：既有数据逐行不变；结构差异精确等于预期
增量（`wechat_bindings` 表 + 索引）；重复打开幂等；`integrity_check` / `foreign_key_check`
通过；旧版重开兼容且旧会话/旧邀请码仍可用；**有绑定账号用旧版删除被外键拒绝、无绑定
账号正常**；新版删除会先清理绑定。故意破坏升级（删行/删表）会被捕获（离线回归覆盖）。

局限：样本成功不等于授权。业务库（`dist/db`）变化、未覆盖的变更、不兼容操作必须单独
列明限制并单独审批。回退期间的账号操作边界（停用/重置/删除受影响账号需暂停并前滚修复，
禁止直接还原数据库覆盖新写入）见 [migration-manual-release.md](migration-manual-release.md)
与 `docs/WECHAT_MINIPROGRAM_LAUNCH.md` §1.4。本次不修改微信凭证。

## 离线回归

```bash
python3 -m unittest discover -s tests/deploy -p 'test_*.py'
```

`test_migration_preflight.py`：无变化、仅账号库变化、业务库增删改、历史积压与 reviewKey
复用、版本不可确定、畸形清单、不可用基准、不安全归档、源范围未知、与服务器
`check_migrations` 的口径一致性、工作流权限与非阻断约束。
`test_registry_rehearsal.py`：合成替身全量核对 + 破坏捕获；本地有 tsc 与完整 git 历史时
另用 #277 前后真实构建产物复演（浅克隆 CI 自动跳过）。全部合成数据，不触网、不读令牌。
`test_origin_version.py`（#319）：固定证书摘要与仅信任固定证书、叶子 DER/IP SAN 校验、
固定目标/路径、无代理/重定向、限量与慢响应总时长、各类失败原因码；预检仅在域名传输失败
才兜底、证书/HTTP/正文异常不兜底、前后同一来源、`baselineSource` 与域名失败单列、
`reviewKey` 不变、PR 导出路径不获得读取器；发布跟进独立 `origin` 字段不擦掉原判；以及
工作流稀疏检出仅可信文件与隔离调用的安全约束。全部假连接/合成数据，不触网。
