# @dsh-mobile-remote/dsh-mobile-remote

**手机微信 = 你的 DeepSeek Harness 电脑遥控器。**

微信扫码绑定机器人后，在任何网络（4G/任何 WiFi）通过微信指挥你的 dsh agent：
发命令、发任务、收结果、让 agent 用全部工具干活、`/ls` 看电脑文件夹目录。

- 全权限模式：agent 全部工具可用，不弹确认直接执行（permissionMode 可切 strict 逃生舱）
- 语音消息：不存不转写，回复「无法识别语音消息」
- 消息经腾讯 iLink 服务器中转（微信没有第三方 API），**非端到端加密**——见文末说明

## 安装

```bash
# 1. 安装插件到 web profile
npx @deepseek-ai/dsh plugin --profile web add /path/to/dsh-mobile-remote

# 2. 启动 dsh web（或重启）
dsh web
```

## 配置（可选，全部有默认值）

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `WEIXIN_BOT_TOKEN` | 无 | 登录 token（扫码登录后自动保存到 credentials，无需手动设置） |
| `WEIXIN_ALLOWED_USERS` | 扫码者自动加入 | 允许使用 bot 的用户 id，逗号分隔 |
| `WEIXIN_ALLOWED_GROUPS` | 空 | 允许的群 id（群聊需 user+group 双命中） |
| `WEIXIN_BOT_API_BASE` | `https://ilinkai.weixin.qq.com` | iLink 网关地址 |
| `WEIXIN_CDN_BASE` | `https://novac2c.cdn.weixin.qq.com/c2c` | 媒体 CDN 地址 |
| `WEIXIN_MAX_MESSAGE_CHARS` | 3500 | 单条回复分块长度 |
| `WEIXIN_MAX_MEDIA_BYTES` | 100MiB | 媒体大小上限 |
| `WEIXIN_PERMISSION_MODE` | `full` | `full`=全权限；`strict`=工具白名单+审批（预留） |
| `WEIXIN_REPLY_PROGRESS` | 关 | 设 `1` 开启工具进度消息 |

## 扫码登录

1. `dsh web` 运行后，本机浏览器打开 `http://127.0.0.1:3080/mobile-remote-weixin/login`
2. 手机微信扫码，按提示确认（若手机要求输入数字验证码，页面会提示输入）
3. 登录成功后即可在微信里给机器人发消息

## 命令

| 命令 | 作用 |
|---|---|
| `/status` | 当前会话状态 |
| `/new` | 断开当前会话，下条消息开新会话 |
| `/workspace [名称]` | 查看/切换默认工作区 |
| `/model [provider model]` | 切换模型 |
| `/mode` `/thoughtLevel [值]` | 运行时参数 |
| `/reply <文本>` | 追问当前任务 |
| `/stop` | 停止运行中任务 |
| `/ls [路径]` | 看电脑文件夹目录 |
| `/toggle-debug` | 调试耗时统计 |

其他文本/图片/文件直接作为消息交给 agent 执行；回复中的 `[[send-file:路径]]` 可把电脑文件发到微信。

## 安全与隐私说明

- 微信渠道内容经腾讯 iLink 服务器中转，**非端到端加密**（微信协议所限）
- 全权限模式下，被授权用户可指挥 agent 执行任意工具——这是有意的「释放全部性能」设计；白名单（谁能用 bot）仍是边界
- 登录 token 存于 dsh credentials 服务；日志脱敏

## 开发

```bash
npm install
npm run typecheck
npm test
npm run build
```

## License

MIT
