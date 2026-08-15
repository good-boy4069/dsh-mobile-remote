# dsh-mobile-remote 全面升级实施计划（v4）

> 目标：补齐四大短板（文件收发 / 主动通知 / 健康面板+日志 / 多会话管理），短板五（全权限风险）写入 README。
> 原则：恰一次管线、outbox、绑定互斥等既有可靠性机制**不动**；新增能力沿「contracts ← 子模块 ← gateway」单向依赖架构扩展。
> 依据：v1 两路审查（19+12 条）+ v2 复审（16 架构 + 2 协议）+ v3 终审（6 P1 + 6 P2，无 P0）+ v4 终审（5 条 P2/P3 文档级问题已修，无 P0/P1）。协议 wire 细节一律以官方 SDK @tencent-weixin/openclaw-weixin@2.4.6 源码（/tmp/official-sdk/package）为准。

## 修订记录 v3 → v4

| v3 审查发现 | v4 处置 |
| --- | --- |
| [P1] /switch N「先标题后编号」与「标题为3时编号仍可达」自相矛盾 | §4 规则定死（终审后两命令语义分离）：**`/switch X` 纯数字先按编号、越界/无编号回退标题匹配**；**`/切换聊天窗口：X` 恒按标题匹配**；歧义文档化 |
| [P1] pollLoop 顺序 await 限额器槽位 → 下载时长耦合 poll 节奏 | §1.1：限额器 acquire 移入 `#handleMessage` 入口（per-chat 队列内），finally 释放；pollLoop 只 spawn 不接触槽位，永不因下载停摆 |
| [P1] dedupeKey 前 8 哈希（32 位）碰撞可跳过真实下载 | §1.1：哈希提到 **16 hex（64 位）**；机制作用域写明：仅保证「同 dedupeKey 崩溃重放」防重下，跨消息重发会重复落盘（内容级去重不在范围） |
| [P1] tmp 文件名未定义唯一性，并发同哈希写同一 tmp 损坏 | §1.1：tmp 名 = `<最终名>-<randomUUID>.tmp`，rename 原子；补「并发同哈希落盘无半成品」测试 |
| [P1] inboxDir 校验基准在 registry 缺失时回退 process.cwd() 未 realpath 且可能≠模型文件工具基座 | §1.1：基准链定死 = `realpath(workspaceRegistry 解析根)` > `realpath(resolveWorkspace 结果)`；registry 缺失时以 realpath 结果为准并在健康面板标注 `workspaceBaseSource`；P0 spike 顺带确认 fs 服务可读写根与基准一致 |
| [P1] drainOutbox 互斥只防 drain×drain，防不了 deliver() 的 setOutbox 中途替换 | §2.2：`advanceOutbox` 改为**引用身份校验**（entry 仍为当前才推进，否则重读重试）+ per-chat drain 互斥双保险；测试覆盖「drain 中 setOutbox 替换不错位」 |
| [P2] 单条 N 文件消息独占限额器槽 N×60s，与「不拖后续文字」措辞矛盾 | §1.1 措辞改实：同 chat 串行、每文件 60s、整消息 ≤N×60s 为**有界排队语义**（不承诺插队）；§9 断言按此修正 |
| [P2] pushedDuringTurn 清空与在途 weixin_send 的竞态 | §2.2：文档化为已知残余竞态（通知为提示性信息非命令，偶发双发可接受）；生命周期=每 onTurnEnd 处理末尾清空 |
| [P2] 修订记录表 17 行 vs 声称 18 条（两套幂等机制合并入一行） | v4 补回完整「修订记录 v2 → v3」存档表（18 行，见文末附录），第 18 行为「[P1] 两套媒体幂等机制矛盾 → 收敛为单一机制」 |
| [P2] §9 缺 R4 错误文案测试 + inboxDir 校验测试 | §9 组 2/组 1 补齐（-14 文案断言；inboxDir 越界回退+registry 缺失回退） |
| [P2] 启动期 drain 顺序 await 使媒体积压时启动缓慢 | §1.1 注明：启动 drain 保持顺序 await（崩溃恢复语义优先），媒体积压下启动耗时增加为已知代价 |
| [P2]（终审）R14 编号重名：删除说明与现行风险表同号 | 删除说明改为「markTurnOrigin/onTurnStart 及其 v2 版 R14 spike」字样，与新 R14（workspace 基准）区分 |
| [P2]（终审）/切换聊天窗口 消歧措辞张力 | §4 定死：`/切换聊天窗口：X` **恒按标题匹配**；`/switch X` 纯数字先编号——两命令语义分离，不再共用一个模糊规则 |
| [P2]（终审）workspaceBaseSource 枚举缺 fs 根覆盖态 | 枚举改为 `'registry' | 'resolved' | 'fs'`：P0 确认 fs 服务根与基准不一致时以 fs 根为准并上报 `'fs'` |
| [P2]（终审）R14 基准链缺直接测试 + R13 背压缺具名测试 | §9 组 1/组 3/组 4 补齐（基准链优先级断言、MAX_PENDING 达阈节流断言、/切换标题路径断言） |

## 核心设计变更说明（v3 确立，v4 保留）

- **绑定会话的 turn 输出本来就无条件投递到微信**（gateway.onTurnEnd → deliver，与发起方无关）——因此删除 turn 来源判定（markTurnOrigin/onTurnStart 及其 v2 版 R14 spike）、删除 `/notify on|off` 命令与 state.notifyOn 字段。主动通知收敛为两个入口：① 模型工具 `weixin_send`；② `notifyChatId` + `notifyOnTurnEnd`（仅针对**未绑定**会话的完成通知）。
- **媒体幂等**：消息级去重落盘点保持「下载+文字投递完成后、followup 前」（与文本 B5 同窗口）；防重复下载唯一机制 = 稳定文件名 + tmp+rename 原子落盘 + 存在即跳过。绝不下载前落 dedupe。

## 0. 现状事实核对（已逐一读码验证）

| 事实 | 位置 | 含义 |
| --- | --- | --- |
| item 类型仅处理 TEXT/语音拒识 | `pipeline.ts #handleMessage` | 图片(2)/文件(4)/视频(5) 静默忽略 |
| 协议层有 sendText/sendTyping 与 sendmessage 信封（与官方 send.js 结构一致） | `protocol.ts` | 媒体发送只需扩展 item_list 构造 |
| types.ts 已有 WireItemType 与 UploadMediaType（IMAGE=1/VIDEO=2/FILE=3/VOICE=4）两套枚举 | `types.ts` | 严禁混用：wire type 与 upload media_type 是两套 |
| 工具注册范式 | 本机 vision-analyze：`ctx.tools.register({...})` | 结构完全本地定型，零 @deepseek-ai/* 值导入 |
| tools 服务是 dsh-base 的插件行，非常驻核心服务 | 本部署组成 | 必须 `ctx.get('tools')` 可选 |
| turn/end 已有钩子，绑定会话输出无条件投递 | `gateway.start() onTurnEnd → deliver` | 通知设计的事实基础 |
| 会话目录已有 | `harness.listSessionTitles()` | /sessions 复用 |
| 登录路由 per-instance + loopback-only | `web-route.ts` | /health 在此扩展 |
| state 三处同步（emptyState/validate 键表/migrate 回填） | `state.ts` | v4 无新 state 字段 |
| 幂等短路条件带 `&& message.text !== ''` | `pipeline.ts:127` | 纯媒体消息绕过去重——v4 修复 |
| 官方 SDK v2.4.6 事实 | /tmp/official-sdk/package | §1 全部 wire 细节以此为准 |

## 1. 升级一：双向文件收发

### 1.1 入站（微信 → 电脑）

**协议事实（官方 SDK v2.4.6）**：
- URL：`media.full_url` 优先直接 fetch（无鉴权头）；缺省回退 `cdnBase + '/download?encrypted_query_param=' + encodeURIComponent(media.encrypt_query_param)`。
- 密钥：image 优先 `item.image_item.aeskey`（16 字节 hex → `Buffer.from(hex,'hex').toString('base64')`）；否则（含 file/video）`media.aes_key`（base64）。解析只认官方两态（base64→16 原字节 / base64→32-hex→hex 解码），不匹配直接报错（无截断降级）。
- 解密：AES-128-ECB + PKCS7。上限：入站 100MB 对齐官方 `WEIXIN_MEDIA_MAX_BYTES`（本项目 `maxMediaBytes` 默认同值）。

**本项目增强（独立小节，非 SDK 行为）**：解密后若消息携带 `file_item.md5`，对**明文**校验 md5；不匹配按下载失败标注。

**下载实现（`src/media.ts`，只依赖 node:* / types.ts 类型 / protocol 纯函数，绝不反向 import gateway/contracts）**：
- `downloadMedia(item, opts, signal)`：content-length 预检（超限拒）→ 流式 body 累计、超限即 abort → 解密 → 返回 Buffer。绝不整段缓冲后判大小。
- 全局下载信号量（并发 3）：acquire 在 try/finally **恒释放**（含 AbortSignal.timeout(60s)/异常）。超时后该文件按失败标注，不重试。
- 落盘目录：`<workspace>/.wechat-inbox/<YYYY-MM-DD>/`；`inboxDir` 可覆盖但必须 realpath 落在**校验基准**内，否则回退默认并警告。**校验基准链（定死）**：`realpath(workspaceRegistry 解析根)` > `realpath(resolveWorkspace 结果)`；registry 缺失时以 realpath(resolveWorkspace 结果) 为准并在健康面板标注 `workspaceBaseSource: 'registry' | 'resolved' | 'fs'`（P0 确认 dsh fs 服务可读写根与基准不一致时，以 fs 服务根为准并上报 `'fs'`）。校验时机：resolveWorkspace 之后、首次写入之前。
- 文件名 = `<消毒后原文件名>-<dedupeKey 前16哈希(64位)>.<ext>`；tmp 名 = `<最终名>-<randomUUID>.tmp`，**写完成才 rename**（崩溃只留 tmp，并发同哈希互不覆盖）。
- 防重复下载机制作用域（写明）：仅保证**同 dedupeKey 的崩溃重放**不重复下载（存在性检查 + 大小一致）；用户跨消息重发同一文件会重复落盘（内容级去重不在本次范围）。

**幂等设计**：
- `#processOne` 短路条件删除 `&& message.text !== ''`（纯媒体重放也被 hasSeen 短路）。
- 消息级 dedupe 落盘点不变：在「下载+文字投递完成后、followup 前」record（B5 同窗口）。**绝不**在下载前落 dedupe。崩溃落在下载完成与 record 之间 → 重放：文件存在 → 跳过下载 → 文字照常投递 → record → followup。恰好一次，无文本丢失。

**管道改造（pipeline）**：
- `#pollLoop`：入队 + updatesBuffer 游标推进 + save（原子不变）→ 每条消息 `void #processOne`（不 await）。**限额器（8）acquire 在 `#handleMessage` 入口**（per-chat 队列内），处理完成 finally 释放；pollLoop 不接触槽位，永不因下载时长停摆。入队后若 `pendingQueue.length ≥ MAX_PENDING(100)`，下一轮 poll 前 sleep(retryDelayMs) 节流。单批洪泛不丢消息（队列+游标已原子落盘）。
- 启动期 `drainPendingQueue` 保持顺序 await（崩溃恢复语义不变；媒体积压下启动耗时增加为已知代价）。
- `#handleMessage`：非语音 item（2/4/5）逐个下载（失败逐文件 try/catch 标注不阻塞文字）；`effectiveText` 追加 `\n[收到文件] <路径>（N 个）`，失败附 `[下载失败: <原文件名> <原因>]`（回显保留原文件名）。同 chat 串行、每文件 60s、整消息 ≤N×60s 的**有界排队语义**（文档化，不承诺文字插队）。
- 纯语音分支：`recordExecuted('voice-reject')` **移到** `sendWithRetry` 之前（B4）。
- 语音（type 3）维持拒识不变（用户决策）。

### 1.2 出站（电脑 → 微信）

**协议事实（官方 SDK v2.4.6）**：
1. `POST /ilink/bot/getuploadurl`，体：`{base_info, filekey: randomBytes(16).hex, media_type(IMAGE=1|VIDEO=2|FILE=3), to_user_id(=chatId 必填), rawsize: 明文长度, rawfilemd5: 明文 MD5, filesize: AES填充后密文长度, no_need_thumb: true, aeskey: 16B hex}`。
2. 响应取 `upload_full_url` 优先，否则 `upload_param` 按官方 cdn-url.js 规则拼上传 URL。
3. 上传 = **POST**（非 PUT），body=密文（明文 AES-128-ECB 加密），`Content-Type: application/octet-stream`，无鉴权头；成功标志 = 响应头 **`x-encrypted-param`**；4xx 读 `x-error-message`。
4. 发送：带文字先发一条 TEXT caption，再发一条媒体消息（item_list 单 item）：
   - image `{type:2, image_item:{media:{encrypt_query_param, aes_key: Buffer.from(hexOf16Bytes).toString('base64'), encrypt_type:1}, mid_size: 密文长度}}`——**aes_key 与 SDK send.js 逐字一致**（对 32 字符 hex 串做 base64，即 parseAesKey 第二态；不用 base64(16 原始字节)）
   - file `{type:4, file_item:{media:{…}, file_name, len: String(rawsize)}}`
   - video `{type:5, video_item:{media:{…}, video_size: 密文长度}}`
   - 信封复用 protocol.ts 现有 sendmessage 结构。
5. 大小校验用**明文 rawsize**；超 `maxMediaBytes` 拒绝。

**入口与校验**：
- `media.ts` 唯一校验纯函数 `resolveSendablePath(input, roots)`：`path.resolve` 归一（拒绝尾斜杠目录、必须 isFile）→ 最终 `realpath` → 判定落在 `realpath(workspace)` / `realpath(inboxDir)` 前缀内 → 否则拒。`/send` 与 `weixin_send.filePath` **双入口强制同一函数**。无黑名单、无 ~ 展开歧义。
- 命令 `/send <路径>`：成功回「已发送: <原文件名> (<大小>)」；失败回明确错误（不含密钥），复用 `sendWithRetry` 语义。
- 上传 URL 不缓存；下载侧遇 4xx/过期自动走 encrypt_query_param 回退重取一次（SDK 之上的增强，SDK 只在构造期回退）。

### 1.3 测试（§9 组 1）
media 单测（AES 往返两态、坏 key 报错、URL 构造 encodeURIComponent、content-length 预检、流式超限 abort、文件名消毒+16 位哈希稳定、tmp+rename 原子落盘、并发同哈希无半成品、resolveSendablePath 矩阵：symlink 穿透/尾斜杠/`..`/大小写/越界、inboxDir 越界回退默认+registry 缺失回退、明文 md5 校验）；pipeline 集成（纯媒体幂等重放不重复下载且文字不丢、慢下载不阻塞其他 chat、同 chat N 文件有界排队语义、语音重放不重发拒识、处理限额器并发 ≤8 且 poll 不停摆、下载信号量超时释放槽位、下载失败文字照常）；`/send` 端到端（caption+媒体两条消息、wire 字段含 aes_key 编码断言、明文大小校验、4xx 回退重取）。

## 2. 升级二：主动通知

### 2.1 模型工具 `weixin_send`

- 注册：`const tools = ctx.get('tools')`（可选，不 inject）；缺失 → 跳过注册、日志 info、健康面板 `toolsAvailable:false`，其余功能不受影响。捕获 register disposer 挂 `ctx.effect` 清理。
- 作用域（按序尝试，P0 spike 确认可行性）：① per-agent ctx 注册（微信 agent）；② 全局注册 + `ctx.tools.restrict()`；③ 全局注册 + README 明示（兜底）。工具对象结构完全本地定型，**不 import 任何 @deepseek-ai/* 值**；如需与 dsh-tools 类型对齐，可选在 vendor.d.ts 补 type-only 桥接（非必需）。
- 定义：`{name:'weixin_send', description（写明目标规则与会话失效引导）, parameters:{text:string 必填, filePath?:string}, timeoutMs:120_000, output:{schema:{sent:boolean, target:'微信会话'|'notifyChatId', error?:string}, render}}`——output 不泄露 chatId/sessionId 原文。
- `execute(args, exec)` 守卫顺序：① `gateway === undefined || gateway.aborted` → 返回错误对象（永不 throw）；② 目标解析：sessionId（`exec.agent?.session` 结构 P0 spike 确认字段名；拿不到则只走 notifyChatId）→ `bindings.chatIdOfSession` → 否则 `config.notifyChatId` → 都无 → 错误对象；③ `filePath` 走 §1.2 唯一校验函数；④ 推送成功记入 `pushedDuringTurn`。
- 会话失效文案（不写死 24h）：发送失败呈令牌失效特征（-14 或 context 无效）时 error =「微信通道暂时不可用（会话令牌过期，约 1 小时后自动恢复）；若急着用，先在微信里给 bot 发条消息」。实现期按实测错误码定稿。

### 2.2 完成通知（两条确定性规则，无来源判定）

- 配置：`notifyChatId`（默认空）、`notifyOnTurnEnd`（默认 false）、`enableWeixinSendTool`（默认 true）。
- **规则 A（绑定会话）**：turn 输出已由投递无条件送达 chat——不补任何自动通知。
- **规则 B（未绑定会话）**：`notifyOnTurnEnd && notifyChatId` 成立时，turn/end 且 `chatIdOfSession(sessionId) === undefined` → push `✅ 任务完成：会话「<标题>」`（标题取 listSessionTitles 对应项，缺省用 sessionId 前 8）到 notifyChatId。
- **去重**：`pushedDuringTurn: Set<chatId>`（本 turn 内 weixin_send 推过的目标）；规则 B 推送前检查，已推过则跳过。**生命周期**：每个 onTurnEnd 处理末尾清空。**已知残余竞态（文档化）**：在 turn 收尾判定窗口后才完成的在途 weixin_send 与下一 turn 的去重无保证——通知为提示性信息非命令，偶发双发可接受。
- **发送通道**：通知不写 outbox 队列；先 `await delivery.drainOutbox(目标chat)` 等清空再直发；通知重试上限 **3 次**。Delivery 侧双保险：① per-chat drain 重入互斥（并发 drain 串行化）；② `advanceOutbox` 改为**引用身份校验**——advance 前校验 `store.state.outbox[chatId] === entry`，被 deliver() 的 setOutbox 替换则重读重试，杜绝跨代游标错位。残余「通知插在回复块之间」竞态文档化接受。
- 防循环：推送不产生 agent turn；每 turn 只判一次。

### 2.3 测试（§9 组 2）
tools 单测（目标解析三分支、参数校验、gateway undefined/aborted 返回错误对象、filePath 与 /send 同一校验函数、output 无内部 ID、**-14 错误文案断言**）；gateway 集成（绑定会话 turn 结束不补通知；未绑定+notifyChatId 通知；pushedDuringTurn 去重 + onTurnEnd 末尾清空；通知重试上限 3；drainOutbox 重入互斥并发双 drain 不双发；**drain 中 setOutbox 替换不错位**；tools 缺失降级不影响其他功能）。

## 3. 升级三：健康面板 + 日志

### 3.1 文件日志
- `src/file-logger.ts`：目录 = `path.dirname(statePath)`（`logDir` 配置可覆盖）；`gateway.log` append-only、0600、1MB 轮转（`.1` 只留一代）、写失败静默降级、`dispose()` 幂等。tee 到 ctx.logger。只依赖 node:*。

### 3.2 健康端点 + 登录页状态条
- **health 快照载体 = 插件作用域对象**（index.ts 持有，与 gateway 存在性无关）：`{running, startedAt, lastPollAt, lastInboundAt, consecutivePollErrors, boundChatCount, outboxChatCount, pendingCount, credential:{hasToken}, toolsAvailable, workspaceBaseSource, startFailure}`——无 chatId/sessionId/sentSeq/savedAt。
- `startFailure` 覆盖**全部五个**早退/失败分支：无凭据（文案含扫码地址）/ 白名单空 / 状态损坏重建 / client 构造失败 / start 抛错——每分支写不同原因。
- `web-route.ts`：`createLoginRoute` 选项加 `getHealth`；新增 `GET /mobile-remote-weixin/health`（loopback-only、no-store）；登录页顶部状态条三态：运行中（绿）/ 未启动+原因（红）/ 凭据缺失（黄+扫码提示）。
- pipeline 活动上报：`onActivity` 回调（poll 成功/失败计数、消息时间戳）——**独立 try/catch**，异常只记日志绝不影响轮询。

### 3.3 测试（§9 组 3）
file-logger 单测（轮转/0600/dispose 幂等/写失败降级/目录派生 statePath）；web-route（/health 字段白名单：无内部 ID；loopback 强制）；gateway（startFailure 五分支可见：无凭据/白名单空/状态损坏/client 构造失败/start 抛错；onActivity 抛错不影响轮询）；登录页状态条渲染。

## 4. 升级四：多会话管理

- `/sessions`：`listSessionTitles` 按「createdAt 倒序、**sessionId 升序 tie-break**」排序取 10，`N. <标题> (<状态>)`，当前绑定加 ⭐；末尾提示 `/switch N` 或 `/切换聊天窗口：<标题>`。
- 两命令语义分离（定死）：**`/switch X`**：纯数字输入先按编号（/sessions 同序），编号越界或无编号列表时回退标题匹配（含归一化精确匹配）。**`/切换聊天窗口：X`**：**恒按标题匹配**（不参与编号）。标题恰为数字的会话可用 /切换聊天窗口：N 直达（文档化）。命中 sessionId 后走既有「先验证后变更 + 锁内切换」路径（`bindings.switchToSession` 新入口，复用 applySwitchBinding 核心）。排序纯函数唯一（text.ts），三处共用（/sessions 编号、/switch 编号、binding 的 recent 列表）。
- `/status` 增强：追加会话标题（sessionId 前 8）+ 工作区；无活跃会话文案保留并提示 `/sessions`。
- 测试（§9 组 4）：/sessions 空/有/当前标记；/switch 编号命中/**编号越界回退标题匹配**/**标题为纯数字且编号有效时编号优先（歧义文档化断言）**；排序 tie-break 一致性；switchToSession 与 switchByTitle 对齐回归。

## 5. 短板五：README 风险章节（发布前置）

README 新增「风险与边界」：
- **全权限模式**：无人在环确认；白名单是唯一防线，只能放自己的微信号。
- **weixin_send 外发面**：工具对作用域内 agent 可见，被注入的入站消息可诱导模型把工作区文本/文件推到微信；filePath 受 /send 同一白名单约束。
- **隐私**：消息经腾讯 iLink 服务器中转（非端到端加密）；媒体解密后落盘于工作区 `.wechat-inbox`。
- **账号共存**：同一微信账号被 OpenClaw 等其他 iLink 客户端驱动会抢消息，需停用其一。
- **凭据**：token 存本机（credentials 服务 + 自管回退文件 0600），泄露等同账号控制权。
- **平台风险**：iLink 非公开稳定 API，可能协议漂移；违规使用有封号风险，自担。

## 6. 风险清单（v4）

| # | 风险 | 缓解 |
| --- | --- | --- |
| R1 | wire 格式与官方 SDK 有出入 | P0 spike：实现前逐行对照 v2.4.6 源码并写进代码注释（docs/protocol-notes.md） |
| R2 | CDN URL 过期/4xx | 下载失败回退 encrypt_query_param 构造重取一次；上传 URL 不缓存 |
| R3 | AES key 编码变体 | 只认官方两态，坏 key 报错；出站 aes_key 与 SDK 逐字一致 |
| R4 | 会话令牌失效（-14）推送失败 | 文案按实测错误码定稿（不写死 24h）；单次尝试不轰炸；-14 文案测试 |
| R5 | /send 路径绕过 | 纯 allowlist + 最终 realpath 前缀判定 + 唯一校验函数双入口共用 |
| R6 | 入站文件名注入 | 消毒 + dedupeKey 16 位哈希稳定命名 + tmp(randomUUID)+rename 原子落盘；回显保留原文件名 |
| R7 | 大文件 OOM/下载风暴 | content-length 预检 + 流式 abort + 下载信号量(3) finally 恒释放 + 处理限额器(8)（handleMessage 内 acquire） |
| R8 | weixin_send 外发面 | per-agent 作用域优先 + 内容白名单同 /send + README 明示注入链路 + 配置开关 |
| R9 | 通知双发/漏发 | 规则 B 仅未绑定会话 + pushedDuringTurn 去重 + drain 重入互斥 + advance 引用身份校验；残余竞态文档化 |
| R10 | state 演进兼容 | v4 无新 state 字段；migrate 只增不删机制保持 |
| R11 | 宿主包值 import 铁律 | 新模块零 @deepseek-ai/* 值导入；import-guard 测试脚本门禁 |
| R12 | 日志写满磁盘 | 1MB 轮转只留一代；写失败静默 |
| R13 | 限额器/派发并发语义 | per-chat 队列保序不变；限额器 finally 释放不泄漏；崩溃恢复 drain 顺序 await 不变；背压测试锁死 |
| R14 | workspace 校验基准漂移 | 基准链定死（registry realpath > resolveWorkspace realpath）+ workspaceBaseSource 上报 + P0 spike 对 fs 服务根核对 |

## 7. 实施顺序（每阶段独立可测、可回滚）

**P0 协议 spike**：对照 /tmp/official-sdk 源码逐字段核对 §1 wire 细节，产出 `docs/protocol-notes.md`；确认 `exec.agent?.session` 结构（tools 目标解析字段名）、per-agent 工具注册可行性（决定 §2.1 作用域三级中哪级生效）、dsh fs 服务可读写根与 workspace 基准一致性（R14）。

**P1 媒体底座**：media.ts（下载/上传/唯一路径校验 + 单测）→ protocol.sendMedia + 信封扩展 → pipeline 恰一次修复（去重条件、限额器入 handleMessage、语音 B4）+ 入站落盘注入提示 → `/send` 命令 → 集成测试。
**P2 主动通知**：tools.ts + 可选注册 → 规则 B + pushedDuringTurn → drain 重入互斥 + advance 引用身份校验 + 通知重试上限 → 测试。
**P3 健康面板 + 日志**：file-logger.ts → onActivity（含护栏）→ 插件作用域 health 对象 + startFailure 五分支 → /health + 登录页状态条 → 测试。
**P4 多会话**：排序纯函数 → `/sessions` → switchToSession + `/switch N` → `/status` 增强 → 测试。
**P5 README**：风险章节 + 功能文档 + COMMAND_HELP 增补（/sessions /send /help 更新）。
**P6 终验**：全量单测 + typecheck + build + import-guard；真机清单（图片入站、/send 出站、Web 派活→完成通知（未绑定会话+notifyChatId）、/sessions、健康页、重启凭据恢复）。

**每阶段验收**：✅ 新增测试全绿 + ✅ 既有全量测试绿 + ✅ typecheck + ✅「旧 dist 加载当前 state 文件不报错」。**回滚**：重装上一阶段 dist + 当前 state 文件启动不报错。P6 前不重启 dsh web。

## 8. 明确不做（本次范围外）

语音识别（用户决策）、cron 定时任务/桌宠、远程批准/拒绝、图片直接进模型消息管道（走「落盘+路径提示+vision 工具」）、一键装机脚本、`/notify` 每 chat 开关（v3 删除，理由见「核心设计变更说明」）、内容级文件去重。

## 9. 测试矩阵

1. **媒体组**：AES 往返两态/坏 key 报错；URL 构造 encodeURIComponent；content-length 预检；流式超限 abort；tmp+rename 原子落盘 + 并发同哈希无半成品；文件名消毒+16 位哈希稳定；resolveSendablePath 矩阵（symlink 穿透/尾斜杠/`..`/大小写/越界）；inboxDir 越界回退默认 + registry 缺失回退；**基准链优先级断言（registry realpath > resolveWorkspace realpath；fs 根不一致时以 fs 为准并上报 'fs'）**；明文 md5 校验；纯媒体幂等重放不重复下载且文字不丢；慢下载不阻塞其他 chat；同 chat N 文件有界排队语义；语音重放不重发拒识；处理限额器并发 ≤8 且 poll 不停摆；**MAX_PENDING=100 达阈节流（队列洪泛时 poll 减速、入队+游标原子性不丢消息）**；下载信号量超时释放槽位；下载失败文字照常；/send 端到端（caption+媒体两条、wire 字段含 aes_key 编码、明文大小校验、4xx 回退重取）。
2. **通知组**：工具目标解析三分支；execute 参数校验；gateway undefined/aborted 返回错误对象；filePath 与 /send 同一校验函数；output 无内部 ID；-14 错误文案断言；绑定会话 turn 结束不补通知；未绑定+notifyChatId 通知；pushedDuringTurn 去重 + onTurnEnd 末尾清空；通知重试上限 3；drainOutbox 重入互斥（并发双 drain 不双发）；drain 中 setOutbox 替换不错位；tools 缺失降级不影响其他功能。
3. **健康组**：file-logger 轮转/0600/dispose 幂等/写失败降级/目录派生 statePath；/health 字段白名单（无内部 ID）+ loopback 强制；startFailure 五分支可见；onActivity 抛错不影响轮询；workspaceBaseSource 三态上报（'registry'/'resolved'/'fs'）；状态条渲染。
4. **会话组**：/sessions 空/有/当前标记；/switch 编号命中/越界回退标题；**/切换聊天窗口：N 恒按标题（不参与编号）**；排序 tie-break 一致性；switchToSession 对齐回归。
5. **门禁组**：import-guard 扫描新模块 import 白名单；旧 dist + 新 state 前向兼容检查。

## 附：修订记录 v2 → v3（存档，18 条）

| v2 审查发现 | v3 处置 |
| --- | --- |
| [P1] 媒体「下载前 record('media')」复用消息 dedupeKey → 崩溃窗口内文本永久丢失 | §1.1 幂等重设计：消息级去重只在下载完成后、followup 前落盘；防重下收敛为「稳定文件名+tmp+rename+存在即跳过」单一机制 |
| [P1] 两套媒体幂等机制（record-'media' 与 稳定文件名跳过）互为矛盾 | 同上：删除「下载前 record」路径，收敛为单一机制（第 18 条，补齐行数） |
| [P1] MAX_PENDING 不约束单批洪泛 | 全局处理限额器(8) + MAX_PENDING=100 仅作 poll 节奏节流；入队+游标原子性不变 |
| [P1] 语音拒识先 send 后 record | recordExecuted('voice-reject') 移到 sendWithRetry 之前（B4）+ 纯语音重放测试 |
| [P1] 下载信号量释放未定义 | try/finally 恒释放（含超时/abort/异常）+ 释放测试 |
| [P2] 同 chat 多文件自我阻塞 N×60s + 队列内等全局槽位跨 chat 队头阻塞 | 「同 chat 有界排队」语义文档化 + 测试 |
| [P1] markTurnOrigin 单槽 pending 在多 turn 并发下来源错配 | 删除整个 turn 来源判定机制（绑定会话投递已无条件覆盖） |
| [P1] 来源标记漏 unknown-command 路径 | 随机制删除 |
| [P2] drainOutbox 无重入保护 → 并发双发 chunk | per-chat drain 重入互斥 + 并发双 drain 测试 |
| [P2] 通知发送无上界 + pushedDuringTurn 生命周期未定义 | 通知重试上限 3；pushedDuringTurn 在 onTurnEnd 处理末尾清空 |
| [P2] onActivity 抛异常未设护栏 | 独立 try/catch 只记日志 + 测试 |
| [P1] startFailure 放在 gateway.statusSnapshot 但早退分支无 gateway 可读 | 载体改为插件作用域 health 对象；五早退分支全部写入 |
| [P2] inboxDir 校验基准应是模型文件工具的真实基座 | 基准链 = workspaceRegistry realpath > resolveWorkspace realpath |
| [P2] 会话排序无 tie-break | sessionId 升序次级键 + 一致性测试 |
| [P2] 数字标题遮蔽编号 | 规则改「纯数字先编号、越界回退标题」 |
| [P2] §9 缺 R2/背压/信号量/语音重放测试 | §9 全部补齐 |
| [需修正] 出站 aes_key 应为 Buffer.from(hex).toString('base64')（SDK 实际形式） | §1.2 已改，与 send.js 逐字一致 |
| [需修正] 入站 file_item.md5 明文校验非官方 SDK 行为 | 移出「协议事实」块，独立「本项目增强」小节 |
