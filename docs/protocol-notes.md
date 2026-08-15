# 协议核对笔记（P0 spike，2025-08-15）

> 依据：官方 SDK `@tencent-weixin/openclaw-weixin@2.4.6` 源码（/tmp/official-sdk/package/dist/src/）+ dsh 宿主包类型（dsh-tools/dsh-agent/dsh-session/dsh-fs）。实现期代码注释以此为准。

## 1. 媒体 wire 格式（与 SDK 逐字核对）

### 入站下载（media-download.js / pic-decrypt.js / cdn-url.js）
- URL 选择：`media.full_url` 优先直接 fetch（无鉴权头）；否则 `cdnBase + '/download?encrypted_query_param=' + encodeURIComponent(media.encrypt_query_param)`。SDK 只在构造期回退；本项目增加运行期 4xx→回退重取一次。
- 密钥来源按 item 类型区分：
  - image：优先 `item.image_item.aeskey`（16 字节 hex）→ `Buffer.from(aeskey,'hex').toString('base64')`；否则 `media.aes_key`（base64）。
  - file/video：直接用 `media.aes_key`（base64）。
- 密钥解析（parseAesKey 两态）：base64 解码 → 16 原字节直接用；32 字节且全 hex → hex 解码；否则**报错**（官方无截断降级）。
- 解密：AES-128-ECB + PKCS7（`createDecipheriv('aes-128-ecb', key, null)`）。
- md5：入站 `file_item.md5` 为**明文** md5——本项目增强：解密后校验（SDK 本身不校验）。
- 上限：`WEIXIN_MEDIA_MAX_BYTES = 100MB`（SDK 常量，入站）。
- 语音（type 3）同一套加密下载流程，但我们维持拒识，不触达。

### 出站上传（api.js getUploadUrl / upload.js / cdn-upload.js / aes-ecb.js）
- 端点：`POST /ilink/bot/getuploadurl`（**无 /msg/**）。
- 请求体：`{ base_info, filekey: randomBytes(16).hex, media_type, to_user_id(必填=chatId), rawsize: 明文长度, rawfilemd5: 明文 MD5 hex, filesize: aesEcbPaddedSize(rawsize)（密文长度）, no_need_thumb: true, aeskey: 16B hex }`
- `media_type` 枚举（UploadMediaType）：IMAGE=1 / VIDEO=2 / FILE=3 / VOICE=4——**与 wire item type 是两套，严禁混用**。
- 响应：`upload_full_url` 优先；否则 `upload_param` 按 cdn-url.js 规则拼（实现期照抄，勿臆造）。
- CDN 上传：**POST**（非 PUT），body=密文（明文 AES-128-ECB），`Content-Type: application/octet-stream`，无鉴权头；成功标志=响应头 **`x-encrypted-param`**（作为下载参数）；4xx 读 `x-error-message`。
- 上传 URL 不缓存，每次现取。

### 出站发送（send.js sendMediaItems/sendImage/Video/File）
- 带文字：先发一条 TEXT caption（独立 client_id），再发一条媒体消息——**item_list 只装一个 item**。
- image：`{ type:2, image_item:{ media:{ encrypt_query_param, aes_key, encrypt_type:1 }, mid_size: 密文长度 } }`
- file：`{ type:4, file_item:{ media:{…}, file_name, len: String(rawsize) } }`
- video：`{ type:5, video_item:{ media:{…}, video_size: 密文长度 } }`
- **aes_key 出站编码与 SDK 逐字一致**：`Buffer.from(uploaded.aeskey).toString('base64')`——uploaded.aeskey 是 32 字符 hex **字符串**，Buffer.from 无编码参数 → 对 hex 串字节做 base64（= parseAesKey 第二态）。**不要**用 base64(16 原始字节)。
- 信封：复用 protocol.ts 现有 sendmessage 结构（`{base_info, msg:{from_user_id:'', to_user_id, client_id, message_type:BOT, message_state:FINISH, item_list, context_token, run_id}}`，与官方 send.js 一致）。

### 会话失效（session-guard.js）
- `STALE_TOKEN_ERRCODE = -14` → SDK 暂停所有请求 1 小时（SESSION_PAUSE_DURATION_MS=60*60*1000）。**无「24h context_token」硬限制**（24h 只是配置缓存 TTL）。推送失败文案按实测错误码定稿。

## 2. dsh 宿主契约（spike 确认）

### 工具 execute 上下文（dsh-tools ToolExecutionInput）
- `exec.agent?: Agent`；`Agent`（dsh-agent runtime-types）= `{ id: SessionId, options, session: Session, inbox, status, ctx: Context, cancel(...) }`。
- `Session`（dsh-session）= `{ header: SessionHeader { id, version, createdAt, cwd?, parentSession?, seedLength }, get id(), events, seq }`。
- → tools 目标解析用 `exec.agent?.session?.header?.id` 取 sessionId（vision-analyze 同款 `header?.cwd` 用法已验证）。

### 工具注册作用域（dsh-tools register/restrict）
- `ctx.tools.register(def)`：全局注册；在 **agent.ctx** 上调用 = **per-agent 作用域**（scoped tools shadow globals；同层重名注册会 fail——注意幂等）。
- `ctx.tools.restrict(filter)`：仅限 agent.ctx 调用，约束该 agent 可见的全局工具。
- **结论**：wechat 会话的 per-agent 注册走 harness 现有 `setup(agentCtx)` 钩子（create/resume 都过 setup，每 agent 恰好一次）；`notifyChatId` 配置了才需要全局注册（Web 未绑定会话要用工具推到 notifyChatId）。

### fs 服务（dsh-fs）
- **无全局 root 访问器**：`fs.resolve(path, {cwd})` 按调用方 cwd 解析，模型文件工具的基座 = session.header.cwd = 工作区。→ inboxDir 默认 `<workspace>/.wechat-inbox` 天然可达；workspaceBaseSource 仅 'registry' | 'resolved' 两态会实际出现（'fs' 态保留为枚举预留，spike 结论：不会触发）。

## 3. spike 新发现（计划外，必须纳入 P1）

**harness.ts 的 CHANNEL_INSTRUCTIONS 已向模型承诺 `[[send-file:路径]]` 约定**（「要在电脑文件回复微信时，请在最终回复中独占一行写 [[send-file:相对或绝对路径]]（该指令不会发给微信）」）——当前 delivery 并未解析它，模型按约定输出会把字面 `[[send-file:...]]` 发给用户。P1 必须实现：delivery 从回复文本中解析并剥离 `[[send-file:<路径>]]` 行，逐文件走上传发送；解析失败时把该行从发送文本中剔除并记日志（不让用户看到协议字样）。
