# 迁移人工发布：可复用审批范围与单次执行记录

Issue #313。预检（[migration-preflight.md](migration-preflight.md)）只提示，不授权。
本文单独记录两件事：**可复用的风险复核范围**（多个 PR 共用一份依据）与**单次人工发布
执行**（另绑唯一目标）。参照既有实践：`docs/quality/2026-11-01-manual-release-4806d18/release.py`
（prepare / rehearse / execute / status 四阶段）与 `docs/WECHAT_MINIPROGRAM_LAUNCH.md` §1。
不复用已删除的检查清单；服务器迁移保护不放宽，生产凭证不交给 PR 或机器人。

## 1. 可复用审批范围（一次复核，多个 PR 共用）

同一线上来源与同一受保护产物摘要可共用一份风险复核。记录模板（存入当次 issue/PR）：

```text
reviewKey:        sha256:…（预检 JSON 的 protected.reviewKey）
线上来源:         commit <40hex> / run <run_id>-<attempt>（已按证据链验证）
受保护产物差异:   dist/db：…；dist/studentHost/registry.js：…（增/删/改 + SHA-256）
迁移类别:         account-registry / business-db（不同类别不得并入同一份批准）
复核证据:         合成演练输出（rehearse-registry-migration.mjs / schema-check.mjs）、
                  结构增量逐行审查、旧版重开兼容结论
限制与未覆盖项:   业务库变化、未覆盖变更、不兼容操作逐条列明
复核人/日期:      维护者（人工复核；机器人只读，不参与授权）
重新复核触发:     线上来源变化、受保护产物差异变化、迁移调用或风险被其他变更改变
```

**不在这份批准内**：不同类别的迁移、不兼容变更、凭证修改、生产数据清理。
复核通过不代表自动授权，也不替代服务器的最终比较。

## 2. 单次执行绑定（每次实际发布唯一）

实际执行必须另绑唯一目标，记录模板：

```text
目标提交 SHA:     <40hex>（main 上的已验证提交）
来源 run:         <run_id>-<attempt>（CI 构建该提交的发布工作流运行）
发布包校验和:     sha256:<64hex>（production-release-<run> 内 tar.gz，与服务器 submit 核对值一致）
包内清单:         deploy/ci-release.json 的 commit/run 与上面一致
线上当前版本:     previous 发布目录 + 其 commit/run（执行前再核对 /s/version 未漂移）
关联复核:         reviewKey（第 1 节）；执行授权人/日期
```

## 3. 手工发布步骤（服务器上由管理员执行）

沿用四阶段，每阶段单独执行、可停下来看结果；都要拿发布锁，不并发第二个发布。

1. **prepare**：核对发布包 sha256 与包内清单身份；解包到 `releases/manual-<标识>`；
   核对基础设施文件（Caddyfile、systemd 单元、发布程序）与线上逐字节相同；按白名单
   审查 `dist/db` / `registry.js` 的实际差异；`npm ci --omit=dev --ignore-scripts` 装
   Linux 生产依赖。不碰服务。
2. **rehearse**：合成演练（账号库用 `scripts/rehearse-registry-migration.mjs`，业务库
   参照 `schema-check.mjs` 对每个 app.db 做一致在线副本）：旧数据不变、精确增量、幂等、
   完整性/外键、旧版重开兼容。只在临时目录，不碰生产数据。
3. **execute**：
   - **活动任务**：等待识别/材料/打印任务空闲（`busy` 口径；材料任务只数近 2 小时有
     动静的排队/进行中任务）；归档照片期间再来新任务则放弃切换。
   - **备份校验**：停服后整份备份（数据 + env + 单元），逐字节核对每个文件的 SHA-256
     与大小，写入 verification.json；备份不含 TLS 私钥以外的密钥外泄路径。
   - **迁移与版本校验**：对真实库应用已演练的增量；切换 `current` 后启动，健康检查含
     `GET /s/version` 的 commit 与 run 必须等于本次发布（缺该接口的旧版按原健康检查）。
   - **失败切回原程序**：任何一步失败，把 `current` 指回 previous 并重启、等健康检查；
     代码回退不自动恢复数据库。
4. **status**：打印 status.json；失败时读私有 failure.log，不把学生内容贴进公开 issue。

## 4. 数据恢复与回退期间的账号操作边界

- **禁止直接还原数据库覆盖新写入。** 数据恢复必须另行确认：停服后按备份清单恢复，
  且只用于误操作/误发布场景；代码回退与数据恢复是两件事。
- 旧版不会清理 `wechat_bindings`：回退到 #277 之前的版本后，日常登录与学习不受影响，
  但**有绑定账号的删除会因外键被拒绝，无绑定账号正常**（离线单测覆盖）。
- 回退期间，受影响账号的**停用、重置、删除一律暂停**，先前滚修复（发布认识绑定表的
  版本）再执行；不得为了删号手工清绑定表绕过外键。
- 本次不修改微信凭证；凭证变更属于单独授权事项。
