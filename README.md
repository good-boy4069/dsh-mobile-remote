# @dsh-mobile-remote/dsh-mobile-remote

**手机微信 = 你的 DeepSeek Harness 电脑遥控器。**

微信扫码绑定机器人后，在任何网络（4G/任何 WiFi）通过微信指挥你的 dsh agent：
发命令、发任务、收结果、`/ls` 看电脑文件夹目录、**双向收发文件**、**主动推送通知**、**多会话切换**。

- 全权限模式：agent 全部工具可用，不弹确认直接执行（permissionMode 可切 strict 逃生舱）
- 语音消息：不存不转写，回复「无法识别语音消息」
- 消息经腾讯 iLink 服务器中转（微信没有第三方 API），**非端到端加密**——见「风险与边界」

## 安装

```bash
# 1. 安装插件到 web profile
npx @deepseek-ai/dsh plugin --profile web add /path/to/dsh-mobile-remote

# 2. 启动 dsh web（或重启）
dsh web
```

## 扫码登录

1. `dsh web` 运行后，本机浏览器打开 `http://127.0.0.1:3080/mobile-remote-weixin/login`
2. 手机微信扫码，按提示确认（若手机要求输入数字验证码，页面会提示输入）
3. 登录成功后即可在微信里给机器人发消息

登录页顶部有网关状态条（绿=运行中 / 黄=缺凭据 / 红=未启动+原因）；
`GET /mobile-remote-weixin/health` 返回健康快照（仅本机可访问，无内部标识字段）。

## 命令

| 命令 | 作用 |
|---|---|
| `/status` | 会话状态 + 会话标识 + 工作区 |
| `/new` | 断开当前会话，下条消息开新会话 |
| `/stop` | 停止运行中任务 |
| `/reply <文本>` | 追问当前任务 |
| `/sessions` | 最近 10 个会话（当前绑定标 ⭐） |
| `/switch <编号或标题>` | 切换会话：纯数字先按 `/sessions` 编号，越界/无列表回退标题匹配 |
| `/切换聊天窗口：<标题>` | 恒按标题匹配切换（标题恰为纯数字时用它直达） |
| `/send <文件路径>` | 把工作区/收件目录内的文件发到微信 |
| `/ls [路径]` | 看电脑文件夹目录 |
| `/workspace` | 查看当前工作区 |
| `/help` | 再次显示命令清单 |

## 文件收发

- **收**：微信发来的图片/文件/视频自动下载解密，落盘到 `<工作区>/.wechat-inbox/<日期>/`
  （文件名 = 原名 + 消息哈希，稳定命名防崩溃重放重复落盘；大小上限 `maxMediaBytes`，默认 100MiB）。
  模型会看到 `[收到文件] <绝对路径>` 提示，可用 vision 等工具继续处理。
- **发**：`/send <路径>` 直接发；agent 回复中独占一行写 `[[send-file:路径]]` 也会把文件发到微信
  （该指令行不会发给用户）。路径必须落在工作区或收件目录内（同一校验函数，symlink 穿透/越界一律拒绝）。
- 语音消息维持拒识，不下载不落盘。

## 主动通知

- **weixin_send 工具**：微信会话的 agent 可用它把文本/文件推送到微信（绑定的聊天窗口；
  未绑定时回落到 `notifyChatId` 通知目标）。`enableWeixinSendTool`（默认开）可整体关闭。
- **完成通知**：配置 `notifyChatId` + `notifyOnTurnEnd: true` 后，**未绑定微信的**会话任务完成时
  会推送 `✅ 任务完成：会话「标题」` 到通知目标（绑定会话不重复通知；同 turn 已由工具推过则去重）。

## 配置（可选，全部有默认值）

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `WEIXIN_BOT_TOKEN` | 无 | 登录 token（扫码登录后自动保存，无需手动设置） |
| `WEIXIN_ALLOWED_USERS` | 扫码者自动加入 | 允许使用 bot 的用户 id，逗号分隔 |
| `WEIXIN_ALLOWED_GROUPS` | 空 | 允许的群 id（群聊需 user+group 双命中） |
| `WEIXIN_BOT_API_BASE` | `https://ilinkai.weixin.qq.com` | iLink 网关地址 |
| `WEIXIN_CDN_BASE` | `https://novac2c.cdn.weixin.qq.com/c2c` | 媒体 CDN 地址 |
| `WEIXIN_MAX_MESSAGE_CHARS` | 3500 | 单条回复分块长度 |
| `WEIXIN_MAX_MEDIA_BYTES` | 100MiB | 媒体大小上限 |
| `WEIXIN_PERMISSION_MODE` | `full` | `full`=全权限；`strict`=工具白名单+审批（预留） |
| `WEIXIN_REPLY_PROGRESS` | 关 | 设 `1` 开启工具进度消息 |
| `WEIXIN_DSH_WORKSPACE` | 自动 | 微信新会话默认工作区（优先级：本变量 > 显式配置 > dsh 当前工作区 > 进程目录） |

cordis 配置项（config 键）：

| 键 | 默认 | 说明 |
|---|---|---|
| `inboxDir` | 空（=工作区/.wechat-inbox） | 收件目录；越界自动回退默认并警告 |
| `enableWeixinSendTool` | `true` | weixin_send 工具总开关 |
| `notifyChatId` | 空 | 完成通知/工具兜底目标（配置后 Web 会话也可用 weixin_send 推送） |
| `notifyOnTurnEnd` | `false` | 未绑定会话完成时推送通知 |
| `logDir` | 空（=state 同目录） | 网关日志目录（gateway.log，1MB 轮转） |
| `statePath` | `~/.dsh/mobile-remote-weixin/gateway-state.json` | 网关状态文件 |

## 健康与日志

- 健康快照（`/health`）：运行状态、轮询活动、连续错误数、绑定数、积压数、凭据、启动失败原因等——
  白名单字段，绝不包含 chatId/sessionId/进度等内部标识。
- 文件日志：`gateway.log`（append-only、0600、1MB 轮转只留一代、写失败静默降级），同时 tee 到 dsh 日志。

## 风险与边界（务必阅读）

- **全权限模式**：无人在环确认；白名单是唯一防线，**只能放你自己的微信号**。
- **weixin_send 外发面**：工具对作用域内 agent 可见，被注入的入站消息可诱导模型把工作区文本/文件推到微信；
  `filePath` 受 `/send` 同一白名单（工作区/收件目录）约束，但文本内容不受路径校验——不要在不信任的群里使用。
- **隐私**：消息经腾讯 iLink 服务器中转（非端到端加密）；媒体解密后落盘于工作区 `.wechat-inbox`。
- **账号共存**：同一微信账号被 OpenClaw 等其他 iLink 客户端驱动会抢消息，需停用其一。
- **凭据**：token 存本机（credentials 服务 + 自管回退文件 0600），泄露等同账号控制权。
- **平台风险**：iLink 非公开稳定 API，可能协议漂移；违规使用有封号风险，自担。

## 开发

```bash
npm install
npm run typecheck
npm test
npm run build
```

## License

MIT
