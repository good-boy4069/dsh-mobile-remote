# 断点记录（2025-08-16 01:16 收工快照）

> 用途：跨重启的续作指南。明天开工先读本文件，再按顺序执行。

## 今天已完成的（全部落盘 + git 已提交 41da3bf）

- **P0 协议 spike**：`docs/protocol-notes.md`（全部 wire 事实）；官方 SDK 参考源码已存档到 `docs/sdk-reference/`（/tmp 重启会清，已备份）。
- **P1 媒体底座代码全部写完**（typecheck 绿 + 既有 60 测试全绿 + dist 已重建）：
  - `src/protocol.ts`：AES-128-ECB 纯函数（encrypt/decrypt/parseAesKey 两态）、buildCdnUploadUrl/DownloadUrl、requestUploadUrl、uploadToCdn（POST octet-stream + x-encrypted-param，4xx 立即弃、最多 3 次）、sendMedia（caption 先发 + 单 item 媒体消息）。
  - `src/media.ts`（新）：DownloadLimiter(3)/downloadMedia（full_url 优先 + 4xx 回退重取一次、content-length 预检 + 流式超限 abort、明文 md5 校验）、processInboundMedia（稳定文件名 `<消毒原名>-<sha256(dedupeKey)前16hex>.<ext>` + tmp(randomUUID)+rename 原子落盘 + 存在且大小一致跳过）、resolveSendablePath（唯一出站校验：realpath 前缀判定）、validateInboxDir（越界回退默认+警告）、prepareUpload、buildMediaWireItem（出站 aes_key = base64(32位hex串)，与 SDK 逐字一致）、MediaService（sendFile 永不 throw）。
  - `src/pipeline.ts`：幂等短路删除 `&& text !== ''`；pollLoop 只 spawn 不 await（void #processOne）；MAX_PENDING=100 达阈节流；全局处理限额器 Semaphore(8) 在 #handleMessage 入口 acquire/finally 释放；语音拒识 recordExecuted 移到 send 之前（B4）；媒体下载落盘 + effectiveText 注入 `[收到文件] 路径（N 个）` / `[下载失败: 名 原因]`。
  - `src/delivery.ts`：deliver() 解析剥离 `[[send-file:路径]]` 行（空路径行剔除记日志，协议字样绝不发给用户），文本后逐文件发送；DeliveryHandle.sendFile。
  - `src/command-router.ts`：`/send <路径>` 命令（成功回「已发送: 名 (大小)」）。
  - `src/gateway.ts`：MediaService 装配 + 注入 pipeline/delivery/commands。
  - `src/index.ts`：config 增 `inboxDir`（schema 默认 ''）；resolveWorkspace 返回 {workspace, source}（workspaceBaseSource 'registry'|'resolved'|'fs'）；inboxDir 校验时机在 resolveWorkspace 后、首次写入前。
  - `src/text.ts`：extractSendFileLines、formatBytes。
  - `src/types.ts`：修正 aes_key 出站编码注释（base64(32位hex串)，非 base64(16原始字节)）。

## 明天第一件事（顺序执行）

1. 回本会话说「继续」，我 resume goal（`goal-3279f641`，update_goal action=resume，需查 get_goal 拿最新 revision）。
2. **补 P1 测试**（今天唯一欠账；计划 §9 组 1）：
   - 新建 `tests/media.test.ts`：AES 往返两态/坏 key 报错、URL 构造 encodeURIComponent、content-length 预检、流式超限 abort、tmp+rename 原子落盘 + 并发同哈希无半成品、文件名消毒+16 位哈希稳定、resolveSendablePath 矩阵（symlink 穿透/尾斜杠/../大小写/越界）、inboxDir 越界回退默认、明文 md5 校验、下载信号量超时释放槽位、MediaService.sendFile 端到端（getuploadurl 体字段、CDN POST、caption+媒体两条消息、wire 字段含 aes_key 编码断言、明文大小校验、4xx 上传失败不发消息）。
   - 新建 `tests/pipeline.test.ts`：纯媒体幂等重放不重复下载且文字不丢、慢下载不阻塞其他 chat、同 chat N 文件有界排队、语音重放不重发拒识、处理限额器并发 ≤8 且 poll 不停摆、下载失败文字照常、MAX_PENDING=100 达阈节流。
   - 命令路由 `/send` 测试（fake sendFile：成功/失败文案）。
3. 全量测试绿 → typecheck → build（重建 dist）→ git commit。
4. 继续 **P2 主动通知**（tools.ts + weixin_send 工具 + 规则 B + pushedDuringTurn + drainOutbox 重入互斥 + advanceOutbox 引用身份校验 + 通知重试上限 3）→ P3 健康面板+日志 → P4 多会话 → P5 README → P6 终验 → 红队审查循环 → 防屎山终审。

## 环境关键事实（踩过坑的，别再踩）

- **插件挂载 = 符号链接**：`~/.dsh/profiles/web/node_modules/@dsh-mobile-remote/dsh-mobile-remote` → 本目录。dsh web 直接加载本目录 `dist/`。**dist 已重建为新代码**：明天重启 dsh web 即运行 P1 代码（既有 60 测试覆盖了热路径：恰一次/per-chat 串行/命令/语音/切换；媒体新路径只在收到媒体或 /send 时触发）。
- **绝不从本会话内 kill/重启 dsh web**（会杀掉自己所在的 harness）；重启由用户在终端 Ctrl+C + `dsh web`。
- 常用命令（在本目录）：`npx vitest run` / `npx tsc -p tsconfig.json --noEmit` / `npx tsc -p tsconfig.json`（build）。
- 全局默认模型已恢复为 Pro（opencode-go/deepseek-v4-pro/effort max，settings.yaml 持久化）；主会话 = Pro（会话级选择）。
- 验收铁律（每阶段）：新增测试绿 + 既有全量绿 + typecheck + 旧 dist 加载当前 state 文件不报错。
- state 文件：`~/.dsh/mobile-remote-weixin/gateway-state.json`（0600 原子写；migrate 只增不删，v4 无新 state 字段）。
- 协议铁律：两套编号（上传 media_type IMAGE=1/VIDEO=2/FILE=3/VOICE=4 vs wire item TEXT=1/IMAGE=2/VOICE=3/FILE=4/VIDEO=5）；出站 aes_key = base64(32 位 hex 字符串字节)；-14 = 会话令牌过期（SDK 暂停 1 小时，无 24h 限制）；上传 CDN 是 POST 非 PUT。
- 新模块铁律：零 @deepseek-ai/* 值导入（仅 type-only）；media.ts 只依赖 node:* / types / protocol 纯函数。
