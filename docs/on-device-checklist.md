# 真机验收清单（P6，重启 dsh web 后执行）

> 自动测试 161/161 已绿，但以下项目需要真实微信 + 真机 + 运行中的 dsh web 才能验证。
> 执行前提：终端重启 dsh web（`Ctrl+C` 后 `dsh web`）加载新 dist；插件日志在
> `~/.dsh/mobile-remote-weixin/gateway.log`（1MB 轮转，同目录 `.1` 为上一代）。

## 1. 入站图片（双向文件收发 · 收）

1. 手机微信给 bot 发一张图片。
2. 预期：bot 回复（内容由 agent 生成）中不含下载路径原文；电脑上
   `<工作区>/.wechat-inbox/<今天日期>/` 出现一个文件，文件名 = `<原名>-<16位哈希>.<扩展名>`。
3. 打开文件确认内容与所发图片一致。
4. 再发一个 PDF 文件，确认落盘 + agent 回复正常。
5. 发一条语音，预期回复「无法识别语音消息」，且收件目录不新增文件。

## 2. /send 出站（双向文件收发 · 发）

1. 微信发 `/send <工作区内某文件绝对路径>`（先用 `/ls` 确认路径存在）。
2. 预期：先收到该文件（微信文件消息），随后收到「已发送: <文件名> (<大小>)」。
3. 微信发 `/send /etc/passwd`（越界路径）：预期「发送失败: 路径不在允许范围内…」，不收到文件。
4. 让 agent 干一个「把文件发给微信」的任务（如「把 README.md 发给我」），
   预期回复文本中无 `[[send-file:` 字样，且微信收到 README.md。

## 3. Web 派活 → 完成通知（未绑定会话 + notifyChatId）

> 前置：cordis.patch.yml 已加 `notifyChatId`（你自己的微信 userId）与 `notifyOnTurnEnd`（env `WEIXIN_NOTIFY_CHAT_ID` / `WEIXIN_NOTIFY_ON_TURN_END=1`），重启生效。

1. 在 dsh Web 里开一个**不与微信绑定**的会话，派一个短任务。
2. 任务完成后，预期微信收到 `✅ 任务完成：会话「<标题>」`（每个 turn 至多一条）。
3. 在绑定会话里派任务，预期**不**收到完成通知（规则 A）。

## 4. weixin_send 工具

1. 微信给 bot 发「用工具给你自己推一条测试消息」（agent 应调用 weixin_send）。
2. 预期：微信收到该消息，且工具返回 `sent: true`。
3. 若会话令牌过期（长时间无互动后），工具应返回「会话令牌过期，约 1 小时后自动恢复…」文案。

## 5. 多会话（/sessions、/switch）

1. 微信发 `/sessions`：预期列表按最近时间排序，当前绑定项带 ⭐。
2. `/switch 2`：切到编号 2 的会话（回复「已切换到会话「标题」」）。
3. `/switch 999`（越界）：预期按标题匹配「999」或提示未找到（回退行为）。
4. `/切换聊天窗口：3`：即使存在编号 3，也按**标题**「3」匹配（两命令语义分离）。

## 6. 健康页 + 日志

1. 本机浏览器打开 `http://127.0.0.1:3080/mobile-remote-weixin/login`：
   顶部状态条绿色「✅ 微信网关运行中」。
2. `curl http://127.0.0.1:3080/mobile-remote-weixin/health`：返回 JSON 含
   running/boundChatCount/pendingCount/workspaceBaseSource 等，**不含** chatId/sessionId/sentSeq。
3. `gateway.log` 权限应为 0600，有轮询/投递记录。

## 7. 重启凭据恢复

1. 再重启一次 dsh web（保持凭据不变）。
2. 微信发一条消息：预期立即有回复（凭据从 credentials 服务或回退文件恢复，无需重新扫码）。
3. `gateway-state.json` 未被重建（helpSent 生效：重启后不重发命令清单）。
