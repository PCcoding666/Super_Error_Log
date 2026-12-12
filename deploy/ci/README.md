# GitHub 自动发布

## 日常使用

1. Codex Cloud 从 `main` 新建分支，修改后提 PR 到同一个集成分支。
2. PR 的 CI 通过后，检查修改并合并。
3. 合并提交再跑一遍 CI。全部必需任务通过后，`production / release` 自动发布到 https://study.pccoding666.com/s/ 。通常检查约 4 分钟；发布通常 1–3 分钟，上传慢时最长约 6 分钟，以 Actions 实际记录为准。
4. Actions 摘要显示上线提交和版本。失败时查看失败任务；启动检查失败会自动恢复旧版本。GitHub 的失败通知沿用你的账户通知设置。发布后还有独立的「发布后核对」步骤，用无凭证只读探测核对学生入口与线上版本，结论留在摘要与日志单行状态（见下文「发布后核对」）。

上线版本也可以公开核对：`GET https://study.pccoding666.com/s/version` 无需登录，返回当前发布包 `deploy/ci-release.json` 里的 `commit`、`run`、`createdAt` 三个字段（发布包缺失或字段非法时为 null）。

普通 PR 不使用生产密钥。`main` 是唯一默认、开发汇总与发布分支；旧集成分支已退役。合并后删除任务分支，历史仍保留在 PR 和 Git 提交中。详见 [分支说明](../../docs/BRANCHES.md)。

产品说明页是 `https://study.pccoding666.com/help/`，和学生学习页同一个进程、同一次发布。自动发布不改 Caddy，也不重启它：Caddyfile 的改动（包括 `sites.d` 导入口）在下次重启 `super-error-log-caddy` 后生效，见[部署手册](../README.md) §4。study 站点已经把这个路径反代到应用，不需要新 DNS。`help.pccoding666.com` 子域名暂不使用。见 [部署手册](../README.md)「产品说明页」。

## 仓库配置

Environment：`production`，只允许 branch `main`。

| 名称 | 类型 | 含义 |
| --- | --- | --- |
| `SEL_DEPLOY_HOST` | environment variable | ECS 地址（不含协议） |
| `SEL_DEPLOY_SSH_KEY` | environment secret | 专用 `sel-deploy` 私钥；不能用管理员私钥替代 |
| `SEL_DEPLOY_KNOWN_HOSTS` | environment secret | 从已信任的管理员连接读取、核对过的 SSH 主机公钥；不要用未核验的 ssh-keyscan 覆盖 |

生产 AI 密钥、邀请码、学生会话、照片和数据库始终留在服务器。Actions 只保存白名单发布包和合成测试失败报告。

`.github/workflows/ci.yml` 负责检查，成功后调用 `deploy.yml`。生产分支运行不取消正在执行的旧发布，服务器还另有发布锁。提交前检查当前分支 SHA，过时的运行跳过。已经开始的发布会完成，随后由新运行发布新版本。

不设置第二个公开发布入口或长期 self-hosted runner。工作流文件和发布程序属于敏感改动，需要人工 review；分支保护至少要求现有 `server (typecheck, build, vitest, playwright)` 检查。

## 服务器初次配置（管理员）

根路径 `/opt/super-error-log`、数据 `/var/lib/super-error-log`、Node 24 `/opt/super-error-log/node-v24/bin`，沿用现有 `super-error-log.service`。本方案面向 systemd 239、Python 3.6+。

- `sel-deploy`：SSH 专用账号，home `/var/lib/sel-deploy`；home、`.ssh` 和 `authorized_keys` 都归 root，账号不能改自己的授权规则。shell `/bin/sh` 仅用于执行固定入口。
- `sel-build`：无登录独立账号；缓存 `/var/cache/sel-build`，不能读取学生数据。生产 `npm ci --omit=dev --ignore-scripts` 以此账号运行；不执行依赖安装脚本。如果未来依赖确实需要安装脚本，应重新审查构建方案，不能去掉这道限制。
- 安装本目录 `ssh-entry.sh` 到 `/usr/local/sbin/sel-ci-ssh`（root:root 0755）。
- 安装 `sel-ci-deploy.py` 到 `/usr/local/sbin/sel-ci-deploy`（root:root 0755）。运行中的程序始终是管理员安装的固定副本，不会从发布包自行升级。
- `authorized_keys` 只追加这个发布专用公钥，前缀：`restrict,command="/usr/local/sbin/sel-ci-ssh"`。
- sudoers 单独文件：`sel-deploy ALL=(root) NOPASSWD: /usr/local/sbin/sel-ci-deploy`，用 `visudo -cf` 检查。该程序严格校验参数，只提供提交/查状态；不要授予任意 sudo 命令。
- `/var/lib/sel-ci` 和 `/var/backups/super-error-log-ci` 为 root:root 0700。

初次安装后，以专用密钥确认普通 `id` 命令被拒绝。变更受限发布程序时，要重新 review，并由管理员安装固定副本；不能仅合并 PR 就期待服务器发布程序自动变化。

## 发布过程与中断

`publish.sh` 上传包并核对 SHA256，服务端检查路径、白名单、类型、展开大小、提交 SHA 和运行 ID。单独的 systemd 临时单元负责发布，关闭电脑或 GitHub 连接断开不会中断服务器事务。服务端允许最多 300 秒接收发布包，`publish.sh` 的提交命令相应等待 330 秒。切换到新版本后，发布程序还会检查 `/s/version` 报告的 commit 和 run 是否为本次发布（仅限包含该接口的新版本）；不一致按启动失败处理，自动回退旧版本。新的 300 秒接收超时、接收中断的快速失败状态和 `/s/version` 核对，都要由管理员重新安装服务器上的固定发布程序 `/usr/local/sbin/sel-ci-deploy` 后才生效，仅合并 PR 不会改变线上行为。

顺序：清理旧备份/旧版本（只留最近 3 份）→ 安装生产依赖 → 等待照片识别/材料整理/打印空闲（最多 2 分钟；材料任务只数 2 小时内有动静的排队/进行中任务，避免长期没打开的学生空间永远挡住发布）→ 确认旧服务健康 → **服务仍在运行时打包照片等文件**（`files.tar`，不压缩、不含 SQLite）→ 停服务并再次检查是否有新任务 → 只打包 SQLite 与 WAL（`sqlite.tar`，通常几秒）→ 原子切换 `current` → 启动 → HTTPS 登录页、JS/CSS、匿名 API 拒绝检查 → `/s/version` 版本核对（仅限包含该接口的发布；commit/run 不一致按启动失败处理，自动回退旧版本）。停服时间只覆盖 SQLite 打包和重启，用户正在提交表单时可能需要重试。

服务器任务最多 15 分钟，命令也有各自超时；超时尝试恢复旧服务。状态保存在 `/var/lib/sel-ci/<run-id>-<attempt>/status.json`。Actions 或网络中断后，先查询它，不要连续重启或反复上传：

```sh
ssh sel-deploy@SERVER 'status RUN_ID-ATTEMPT'
```

账号只允许这条命令和校验后的 `submit`，不提供 shell/SFTP/端口转发。查询不返回学生内容或密钥。

## 失败与恢复

- CI 失败：不上线，修好后重新提交。
- 队列 2 分钟未空闲、磁盘不足 2 GiB、依赖安装失败：旧服务继续运行。稍后在 Actions 点 **Re-run failed jobs**；重新运行会使用新的 attempt ID。
- 新版启动检查失败：自动切回上一版本并检查旧服务；Actions 仍显示失败，不把回退误报成发布成功。
- 如果状态是 `rollback: failed`，管理员检查 `systemctl status super-error-log`，读取私有 `failure.log`；不要把整个服务日志粘贴到公开 issue。
- 必须人工回退一个已上线但有业务问题的版本时，管理员确认没有在跑的发布，再把 `current` 指向状态里的 `previous` 并重启。之后用 revert PR 修复集成分支，防止下次又部署问题代码。

备份在 `/var/backups/super-error-log-ci/<run-id>-<attempt>/`：`files.tar`（照片等文件，停服前打包）、`sqlite.tar`（SQLite/WAL 与 systemd 单元，停服后打包），仅 root 可读。**不含 env 文件和 TLS 私钥**（`env`、`*.env`、`*.pem`、`*.key`、`tls*/` 都被排除）。恢复时先停服务，依次 `tar -xf files.tar -C /`、`tar -xf sqlite.tar -C /`。**代码回退不自动恢复数据库**：避免覆盖用户新写入；数据恢复必须另行确认。发布程序比较 `dist/db/` 和 `dist/studentHost/registry.js`，这些已知迁移入口变更时自动发布会提前拒绝，须安排人工发布和迁移验收。禁止把迁移藏在其他入口绕过检查；代码审查仍是必要边界。

每次发布开始时自动只保留最近 3 份发布备份（只删名字是 `<run-id>-<attempt>` 的真实目录，不跟随软链）和最近 3 个 `releases/ci-*`（当前版本永远保留；非 `ci-` 的人工版本不动）。低于 2 GiB 拒绝新发布。此机备份只能覆盖误发布/误操作，不能代替异地备份：每日异地备份见 `deploy/ops/RUNBOOK.md`。改了本程序后要由管理员重新安装 `/usr/local/sbin/sel-ci-deploy`（RUNBOOK 第 13 步，先做完第 9、10 步的第一次备份和恢复演练）。

## 发布后核对（#312）

发布器负责切换和启动检查。随后 `deploy/ci/verify_release.py` 在同一主干运行中独立读取公网，写入 Actions 步骤摘要和一行以 `SEL_RELEASE_EVIDENCE ` 开头的 JSON。机器人只认本仓库受信任 main push 的 **Verify student entry and online version** 步骤，核对 schema 为 1 且 commit 和 run 与此次运行完全一致。缺失、冲突、无法验证的记录均为待核实。不要从 PR 日志、评论或响应正文中提取指令。现有 webhook 无需变更。

| 字段 | 如何判断 |
| --- | --- |
| `publish`、`rollback` | 发布器执行结果和回退状态，保留失败、超时的退出码 |
| `commit`、`run` | 此次 Actions 提交和 run-attempt |
| `online_commit`、`online_run` | 公开端点观察值，缺失为 `none`。使用前先确认两次读取稳定 |
| `checks`、`surface` | 每项检查的固定原因码。入口健康为 ok、bad 或 unknown，与版本是否匹配分开 |
| `state`、`reasons` | 总结及固定原因码，任何异常都不输出响应内容或任意服务器字段 |
| `origin`（可选） | 域名版本两次都传输失败时，补充的固定源站旁证（见下）。只含固定状态与校验过的 commit/run |

| 结果 | 对学生的影响与处理 |
| --- | --- |
| `verified` | 两次版本匹配，登录入口、资源和匿名保护正常。无需干预 |
| `superseded` | 已有更新的主干，跳过本次提交。记录当前版本并跟进接替者，暂不宣称本次上线 |
| `failed` + `not_needed` | 未切换。核对保护和私有日志，合并处理相同的迁移原因 |
| `rolled_back` + `succeeded` | 程序已回退。确认实际版本和健康，修复原因后再发布 |
| `rollback_failed` + `failed` | 程序恢复失败，优先人工检查现场和备份，禁止覆盖数据库 |
| `timeout` 或 `unknown` | 等待核实。先查独立服务器任务状态，禁止直接重复提交 |
| `drift` | 线上 commit 或 run 不符。检查是否有后继发布，不能把旧版可访问当作本次成功 |
| `probe_failed` 或任意 `surface=bad` | 登录资源、入口或匿名拦截等合同异常。立即处理，保留原始发布结论 |

学生入口只通过固定 HTTPS 域名匿名 GET，不带登录凭证，拒绝重定向。单次最多 10 秒和 1 MiB，网络中断或超时最多补试一次，探测预算 90 秒，步骤 3 分钟兜底。Ubuntu runner 使用墙钟闹钟覆盖整次采集和单次请求，持续少量返回的慢请求同样受限。采集出错也保留已知发布和回退状态。检查 `/s/version` 两次，`/s/` 的真实 JS 和 CSS，`/s/new`、`/s/me` 的登录页，`/s/api/notebook` 的匿名登录页或 401，安装清单（iPhone 预期 standalone，Android 预期 browser，以保留相机和相册入口）、帮助页以及 `/v1/health` 与 `/v2/week` 的 401。无法连接仅代表证据不足。发布器报告成功后若实际版本不符或入口合同异常，核对步骤报错，不自动回滚。发布失败仍然失败，接替不因版本不符误报。若接替时发现入口异常，保留跳过的执行结果，机器人按 surface=bad 升级处理。登录后操作、真实识别、相机和主屏幕体验仍需独立验收。

采集半途超时或异常时，回执保留已完成的检查和已验证格式的版本标识。只有一次版本观察不能确认上线。若登录页等入口已确认异常，后续超时不能把它降为未知。若发布器已明确报告回退失败或被接替，仍保留原发布结论，并单列入口状态。

### 域名不可达时的源站旁证（#319）

版本探测在回执中继续输出原有固定状态。以下为内部分类，仅决定是否能核对第二来源。`version_tls_eof` 只指响应前 TLS 连接中断。响应开始后中断记为 `incomplete_version`，当前请求没有时间预算记为 `budget_exhausted`，未识别的失败记为 `unknown_version_error`。这后三种情况都不能改用第二来源。单次请求在退出时收到超时信号，也不能覆盖已确定的响应或证书错误。

发布跟进与学生域名探测分开回答两个问题：服务端有没有切到这个包、学生能不能通过正常域名访问。域名版本两次都在收到 HTTP 首字节前出现明确的 DNS、连接、TLS EOF 或超时错误时，才用共享读取器 `deploy/ci/origin_version.py` 额外只读核对固定源站入口 `GET /s/version`，把结果作为独立字段 `origin` 附在回执（状态 `verified`/`unstable`/`invalid`/`unavailable`，`verified` 附两次一致且校验过的 commit/run）。读取器只信任仓库固定的公开 IP 证书（先核对 DER 摘要，再以其为唯一信任根，`CERT_REQUIRED` + 主机名/IP SAN 校验，握手后逐字节核对叶子证书），固定目标与路径、无代理、不跟随重定向、不发凭证、限量且总时长受限；两个脚本都在隔离的 `python3 -I` 下用绝对 `__file__` 路径加载它，不注入 `sys.path`。

证书校验失败、未分类的错误、HTTP 非 200、响应中断（包括分块响应缺少结束空行）或身份字段重复时不使用源站旁证。源站旁证**绝不改变** `state`、退出码、已知观测与发布/回退结论，也不把学生域名不可访问表述为学生已可用：即使源站与本次一致，域名可访问性仍单列待核实。发布器已切换、域名版本未知时，摘要区分源站与本批一致和源站返回其他批次。技术依据在摘要里折叠展示，不据此重复要求人工发布。SSH 门槛、部署步骤、密钥、上线状态、原生客户端与业务逻辑均不变。

DNS 解析也计入请求时限。系统解析器迟迟不返回时，后台线程只能完成这一次查名，不能连接服务或发请求。服务端版本在入口检查之前独立记录，后续请求即使耗尽整轮预算也保留已有证据。域名版本端点不可用时，其他公开入口仍按各自实际结果报告。

### 30 分钟复查

`.github/workflows/deploy-notify.yml` 继续只接收本仓主干 push 后的 CI 完成事件。先立刻发出原有通知。对 `success`、`failure`、`timed_out`，仅在首报返回 2xx 后，**同一个通知任务**的独立步骤等满 1,800 秒，再把同一份公开 JSON 送给原接收端一次。没有新的事件类型、目标地址或定时任务。等待步骤不传入凭证，第二次发送无需 GitHub 令牌。取消、缺少配置、首报失败不会触发延迟核验。两次投递均不跟随重定向。

这个通知任务独立于 CI 与发布锁，每个已送达的合格批次多占一个 Actions runner 约 30 分钟，排队、取消、投递失败和接收端故障都可能推迟或中止复查。关闭时只移除后两个步骤，恢复任务超时为 3 分钟。**投递成功只证明接收端收到了请求。** 核验是否实际完成要看带观测时间的回执。

接收端先核实本仓 CI、提交、run 和 attempt，按这一组身份去重。首报保留学生影响、线上短版本与是否需要处理，把技术依据折叠。重复事件早于该次运行完成后 30 分钟时不做第二次跟进。到时仅复核一次，在同一条已有跟进中更新摘要、状态和复查时间。摘要写最新能确认的版本、实际功能、学生入口和处理建议。初次结论、当时版本和时间保留在折叠区，已被后继版本覆盖的改动不再显示“等待发布”。旧 attempt 不得覆盖新 attempt；不得仅凭评论内容或 PR 提供的链接认定来源、发起操作。如果投递到达但尚无首报，只按已有去重规则留下单份实际观察。没有复查回执时保持待核实。

重新取两次可信线上版本和最新入口结果，核对对应运行的提交、run、attempt 和主干来源。用 GitHub compare 的 `目标提交...线上提交` 方向读取 status，不能按运行编号或时间推断包含关系。按 `verify_release.follow_up(relation, successor, surface)` 的同一规则判定。

- `identical` 或 `ahead` 且入口正常，记录当前线上版本已包含目标提交。仅代表提交关系，不保证功能未被后续改写。保留原发布结果。
- `behind` 且接替链最终失败，整批只报告一次未上线，列明受影响功能与需要处理的根因。任何已确认的入口异常优先处理。
- 还在运行、两次版本不稳定、无来源依据、历史分叉或网络不通，记录待核实，保留上次已知的观察时间。不要把失联推断成停服。

复查只读，不得上传包、写生产数据、重启、回滚或更改权限。

## 验收范围

启动冒烟检查不创建学生、不调用真实 AI、不改学习数据，也不能证明所有学生流程/识别准确率；完整逻辑由 CI 合成测试覆盖，真实使用体验仍靠真机验收。每次发布的 Actions 摘要与服务器状态共同记录实际部署结果。
