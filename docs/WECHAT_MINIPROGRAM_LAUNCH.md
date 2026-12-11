# 微信小程序上线指南（个人主体 · 超级错题本）

本手册面向维护者，记录如何将共用后端发布到广州 ECS（`study.pccoding666.com`），以及如何构建、上传和提审微信小程序。

---

## 1. 后端人工发布（必须由维护者确认后执行）

本次改动修改了 `src/studentHost/registry.ts`（新增 `wechat_bindings` 表，只存 `sha256(openid)`），因此合并到 `main` 后自动发布会触发 `dist/studentHost/registry.js` 迁移保护并拒绝覆盖。需走人工发布：

1. 在服务器上编辑 `/etc/super-error-log/env`，加入微信小程序配置（切勿把密钥提交到 Git）：
   ```ini
   SEL_WECHAT_APPID=你的小程序AppID
   SEL_WECHAT_APPSECRET=你的小程序AppSecret
   ```
2. 按现有发布手册（`deploy/README.md` / `docs/quality/RELEASE_CHECKLIST.md`）将最新构建产物发布到生产并重启 `super-error-log.service`。
3. 验证网关接口可用：
   ```bash
   curl -sS -X POST https://study.pccoding666.com/s/native/wechat/login \
     -H 'content-type: application/json' \
     -d '{"jsCode":"invalid_probe"}'
   ```
   预期返回 `400 {"error":{"code":"invalid_js_code",...}}`（如果返回 `503 wechat_not_configured`，说明 env 里的 `SEL_WECHAT_APPID` / `SEL_WECHAT_APPSECRET` 未生效）。
4. **版本回退注意事项**：
   - `registry.db` 开启了 `PRAGMA foreign_keys = ON`，新表 `wechat_bindings(student_id)` 引用 `students(id)`。若生产回退到不认识 `wechat_bindings` 的旧版本，日常登录与学习不受影响，但管理员 CLI 的 `delete <studentId>` 会因旧版未先清理 `wechat_bindings` 触发外键约束拒绝删除（若需在回退态删号，需先在维护窗口清理该学生的 `wechat_bindings` 行或升级回新版再执行删除）。

---

## 2. 微信公众平台后台一次性配置（mp.weixin.qq.com）

1. **服务器域名**（开发管理 → 开发设置 → 服务器域名）：
   - `request` 合法域名：`https://study.pccoding666.com`
   - `uploadFile` 合法域名：`https://study.pccoding666.com`
   - `downloadFile` 合法域名：`https://study.pccoding666.com`
2. **小程序备案**（必须完成，否则微信审核不通过且无法发布上线）：
   - 在公众平台首页按指引提交**微信小程序备案**（注意：小程序备案与域名 ICP 备案是两套独立流程，哪怕 `pccoding666.com` 已做过网站 ICP 备案，小程序主体/AppID 仍需单独走一次微信端小程序备案，通常需 3–7 个工作日）。
3. **服务类目（个人主体）**：
   - 个人主体不能选「K12 学科培训 / 在线教育课程」类目；建议选择 **`工具 -> 效率` / `工具 -> 备忘录` / `教育 -> 学习工具`**（以当前微信公众平台个人主体可选类目为准）。
   - 小程序名称与简介聚焦「个人错题整理工具、拍照记录复习笔记」，避免「培训、辅导班、AI 批改作业」等容易触发资质驳回的措辞。
4. **用户隐私保护指引**（设置 → 服务内容声明 → 用户隐私保护指引）：
   - 必须声明以下用到的信息/接口及用途（小程序已内置 `privacy-popup` 组件配合弹出）：
     - **微信登录标识（`wx.login` 获取的 `openid`）**：仅在服务端计算 `SHA-256` 单向摘要用于绑定你的学习空间实现免输码登录，不存储明文 `openid`，导出个人信息（`account.json`）仅含绑定时间
     - **摄像头 / 相册（`chooseMedia`）**：用于拍摄或选取错题及答案照片
     - **麦克风（`RecorderManager`）**：用于录入个人错因语音备注
     - **剪贴板**：用于复制邀请码或网页查看链接
5. **代码上传密钥与 IP 白名单**（开发管理 → 开发设置 → 小程序代码上传）：
   - 生成并下载代码上传私钥 `private.<appid>.key` 到本机安全目录（例如 `~/.secrets/wechat-upload.key`，切勿放进 Git 仓库）。
   - 若开启了上传 IP 白名单，将你执行上传脚本机器的公网 IP 加入白名单（或临时关闭 IP 白名单）。

---

## 3. 一键构建与上传体验版

在仓库根目录（或当前 worktree 根目录）执行：

```bash
# 安装小程序编译与 CI 依赖（仅首次）
npm --prefix miniprogram install

# 构建（可指定 --origin 覆盖后端地址，默认 https://study.pccoding666.com）
node scripts/mp-build.mjs --origin https://study.pccoding666.com

# 一键上传体验版到微信公众平台
WECHAT_APPID=wx你的AppID \
WECHAT_PRIVATE_KEY=~/.secrets/wechat-upload.key \
node scripts/mp-upload.mjs --version 1.0.0 --desc "超级错题本小程序初版"
```

---

## 4. 提审前准备与真机验收清单

### 创建微信审核专用测试账号
微信审核员必须能进入完整主界面，请在生产主机上用管理员 CLI 创建一个审核专用邀请码：
```bash
node /opt/super-error-log/current/dist/studentHost/admin-cli.js create --role student
```
将生成的 12 位邀请码填进公众平台「提交审核 → 测试账号 / 审核备注」中（说明：首次微信登录如未绑定，输入该邀请码即可进入完整功能；不要使用真实学生账号）。

### 真机体验版验收清单
- [ ] **微信一键登录与绑定**：
  - 首次打开小程序 → 提示绑定邀请码 → 扫码或输入测试邀请码 → 成功进入错题本首页；
  - 杀掉小程序重开 → 自动微信一键登录直接进首页；
  - 已绑定学生 A 的微信号尝试绑定学生 B 的邀请码时，网关返回 `409` 拒绝静默改绑；
  - 在网页端 `https://study.pccoding666.com/s/` 用同一邀请码登录，确认两侧错题列表实时同步；在网页端重新生成邀请码或找回重置后，旧微信免密绑定同步失效。
- [ ] **拍照 / 多页录入与异常重试**：
  - 右下角拍单页 & 多页托盘（标记试卷/答题卡）上传 → 录入页实时看到进度 → 勾选并「加入并完成」回首页；
  - 多页上传中途断网导致部分页失败 → 点击单张「重试」或恢复网络后重试成功并正常汇入。
- [ ] **详情页全量能力与前后台恢复**：
  - 查看整张原图并点击放大；改题干、查看与修改「你写的 / 批改痕迹」、改章节分类；
  - 查看「正确答案」（资料答案 + 拍照录答案 + AI 解答数学排版 + 3D 立体图拖动旋转 / 安全白名单 SVG 转 PNG 图形）；
  - AI 解答或讲解视频生成中切微信到后台再切回 → 自动恢复轮询并刷出就绪状态；
  - 生成并播放「讲解视频」（iPhone 开启静音键仍可正常外放；加载中途点关闭不会在后台偷播声音）；
  - 备注框打字 1s 自动保存（断网保存失败时显示明确错误提示且不丢本地文字）+ 59s 语音录入转写。
- [ ] **设置页与退出隔离**：
  - 修改学段、绑定当次会话复制邀请码（二次微信免密登录会话按设计不暴露明文邀请码）、解绑微信 / 重新绑定当前微信、版本号连点 5 次解锁开发者模式；
  - 点击「退出登录」→ 清空待传照片队列与缓存，停留在邀请码登录页（不会自动微信重登弹回首页），可切换其他邀请码或手动点「改用微信一键登录」。
