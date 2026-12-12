# 迁移预检（合并前预报，仅提示）

Issue #313。让保护触发的原因尽早可见：同一处历史迁移影响多个 UI PR 时给出同一份处理依据，
减少重复确认，避免在发布失败后才开始追溯。

**这不是审批，也不是放行。** 预检只读、只提示：不阻断原有 CI，不新增必需检查，不改变
发布授权与触发条件；服务器继续执行原有的最终独立比较（`deploy/ci/sel-ci-deploy.py`
`check_migrations`，口径未变）。证据缺失一律报「未知」，不宣称可以放行。

## CI 中的位置与权限

- `.github/workflows/ci.yml` 的 `server` job 在 Build 之后新增一个步骤
  `Migration preflight (advisory)`：`continue-on-error: true` + `timeout-minutes: 4`。
  命中保护、未知、超时都只作提示；`server` 结果与 `deploy` job 的判定完全不受影响。
- 权限只读：`server` job 声明 `contents: read`、`actions: read`（下载历史发布包必需）。
  checkout 读取两层历史，不保留凭证。PR 文件范围取合并结果与第一父提交的本地差异，无需额外 API 权限。没有任何部署凭证；发布密钥仍只经 `deploy` job 传入。
- `GH_TOKEN` 只在该步骤注入（job 的临时只读 `github.token`），脚本只调用固定的
  `gh api` / `gh run download` 只读命令；原始响应与错误文本一律不输出，只输出固定原因码。
  站点请求不带任何凭证，也不访问其他主机。时间与大小受限（见脚本常量）。
- 脚本：`scripts/ci-migration-preflight.py`（Python 标准库）。输出机器可读 JSON
  （`migration-preflight.json`，日志单行前缀 `SEL_MIGRATION_PREFLIGHT `，含受保护文件完整 SHA 清单与候选集合摘要）与 `GITHUB_STEP_SUMMARY` 摘要。

## 证据链（任何一环缺失 → 未知）

1. 只读固定站点 `GET https://study.pccoding666.com/s/version`，严格校验 `commit`
   （40 位十六进制）与 `run`（`<run_id>-<attempt>`）。
2. 用 GitHub 只读接口核对该 run：来自本仓库、`main` 分支的 push，ID、SHA 与指定 attempt 匹配。运行挂在调用者 `.github/workflows/ci.yml` 下。
   例如 #311 的自动部署失败后手工使用了同一份归档，不能用 CI 总结论判断哪一版在线。
3. 检查该 run 的 `production-release-<run>` 产物未过期，`gh run download` 下载。
   内层发布包**只当数据在内存里读**：不解包到磁盘、不执行其中任何代码或安装脚本；
   安全规则与服务器 `safe_unpack` 一致（固定顶层目录、拒绝绝对路径/`..`/链接/特殊文件/
   重复条目/白名单外路径，条目数与展开大小受限）。
4. 验证包内 `deploy/ci-release.json` 的 commit/run 与站点一致，再读一次公网版本。前后不一致时返回未知。
5. 按服务器规则比较受保护产物的相对路径 + SHA-256（含增删）：
   `dist/db/` 与 `dist/studentHost/registry.js`。

未知情形（原因码）：`version-unavailable`（站点不可达/非法/字段缺失）、`run-unverified`
（身份漂移、元数据不符、接口失败）、`artifact-unavailable`（产物缺失/过期/下载失败/
手工版无对应包）、`archive-unsafe`（不安全或畸形归档）、`manifest-mismatch`（包内清单
不符或缺必需文件）、`dist-missing`、`internal-error`。重跑导致产物缺失、push 父提交
不可确定等，都按未知处理。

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
