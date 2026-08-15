# dsh-mobile-remote 升级实施计划（upgrade-plan.md）红队审查

> 审查对象：`docs/upgrade-plan.md`（v1）
> 依据：逐文件核对了 `src/index.ts / gateway.ts / pipeline.ts / binding.ts / command-router.ts / web-route.ts / state.ts / protocol.ts / types.ts / harness.ts / contracts.ts / text.ts / delivery.ts / vendor.d.ts` + 全部 6 个测试文件。
> 原则：只审查不改文件。P0=功能失败/安全事故；P1=明显缺陷可绕过；P2=改进建议。

---

## 现状事实核对结论（0 节）

计划 §0 中 8 条「事实」**全部属实**，我逐一验证通过：

1. `pipeline.ts #handleMessage` 确实只处理 TEXT(1)/语音拒识，type 2/4/5（图片/文件/视频）被静默忽略 ✅
2. `protocol.ts` 只有 sendText/sendTyping，media 只有 `paddedSize`/`md5Hex`（P2 占位），`cdnBase` 已配置 ✅
3. `types.ts` CDNMedia/ImageItem/FileItem/VideoItem 字段（full_url/aes_key/encrypt_type）齐备 ✅
4. vision-analyze 范式 `ctx.tools.register({...timeoutMs, output, execute})` + `exec.agent?` —— 与本部署 `@deepseek-ai/dsh-tools` 的 `ctx.tools.register` 契约一致 ✅
5. `gateway.ts start()` 已有 `onTurnEnd`（现仅做投递）✅
6. `harness.listSessionTitles()` 存在且已被 `/切换聊天窗口` 使用 ✅
7. `web-route.ts` `createLoginRoute` 有 per-instance `backgroundLoops` 与 `/status` 快照、loopback-only 强制 ✅（`isLoopback` 在 136 行对所有路由生效）
8. `state.ts` `emptyState()/validate()/migrate()` 三处同步机制属实 ✅

但**注意一个结构性事实差异**：计划 §0 说「tools 注册范式 inject:['tools'] 硬依赖」，而 §6 R11 说新模块一律 type-only import。`tools` 服务类型（`@deepseek-ai/dsh-tools`）在当前 `vendor.d.ts` 中**完全没有桥接声明**，且 `tools` 是本部署 `dsh-base/cordis.patch.yml` 的**插件行**（非常驻服务）——这两点派生出的问题见 C-2。

---

## 结构化发现清单

### 一、state 迁移（a 维）

**[P2] `notifyOn` 的「三处同步」正确，但计划遗漏了显式的 state 层迁移回归测试**
计划 §2.3 列出的同步点（types/emptyState/validate 键表）数量正确：`validate` 遍历键表并在缺字段时抛 `StateCorruptError`（state.ts:36-45），`migrate` 通过遍历 `emptyState()` 键自动回填（state.ts:70-72），`loadGatewayState` 先 `migrate` 后 `validate`（state.ts:53）。机制本身完备。
但 §2.4 只安排了 gateway 级「/notify 持久化重启有效」，**没有** state 层「旧版状态文件缺 `notifyOn` 字段 → 自动补 `{}` 而非报错」的单测。现有 `state.test.ts:77-93` 已建立了「缺 agentChats 自动补全」的迁移回归范式，本计划应显式要求仿照补一条 `notifyOn` 迁移用例，否则 R10「迁移回归测试」沦为口头承诺。
→ 改 §2.4 测试节：追加 state.test.ts 一条旧文件缺 `notifyOn` 的迁移用例。

**[P1] `notifyOn` 的键语义（Record<string,boolean> 存 chatId）未定义聊天空闲清理，长期运行无限增长**
`notifyOn` 与现有 `helpSent/sentSeq/cancelled` 一样是 `Record<chatId,...>` 永不清除（state.ts 系列方法只有 set/delete by chatId，聊天空闲后遗留在 JSON）。每个被 `/notify on` 过或被绑定过的 chatId 都会持有一个真值条目。这不是新问题，但既然引入新字段，应明确它参与与 `dropChat`/`/new` 相同的清理路径，并说明 `notifyOn[chatId]` 在 chat 解绑后是否保留（保留才有跨切换的持久语义，但会与 `dropChat` 的 `delete nextIsNew/cancelled` 语义冲突）。
→ 改 §2.3：明确 `notifyOn` 是否随 `dropChat` 清除、解绑后去留，并写一条对应测试。

### 二、架构/单向依赖/宿主包铁律（b 维）

**[P1] `tools.ts` 需要 `@deepseek-ai/dsh-tools` 的类型，但 `vendor.d.ts` 无对应 type-only 桥接；R11 检查清单没点名这个新桥接**
计划 §0「工具注册范式」引用了 `ctx.tools.register` 的签名和 `exec.agent?`，但这些类型在当前项目中**不存在**——`vendor.d.ts` 只桥接了 cordis/dsh-agent/dsh-session/dsh-llm/dsh-session-query，没有 `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-host-webserver` 的 register 返回签名。若 tools.ts 为了给 `deps`/`execute` 定型而从 `@deepseek-ai/dsh-tools` 值 import（如 `import { defineTool } from '@deepseek-ai/dsh-tools'`），就会**违反宿主包 type-only 铁律**，在小 profile 中加载崩溃。
→ 在 §2.1 明确要求：`tools.ts` 对 `@deepseek-ai/dsh-tools` 只能 `import type`（或仿照 vision-analyze 在 vendor.d.ts 里新增 type-only 模块声明），并把「新增 `@deepseek-ai/dsh-tools` 到 vendor.d.ts 桥接」列入 §7 的 P2 阶段任务与 R11 review 核对项。

**[P2] `media.ts`/`file-logger.ts` 若不慎 `import type { ILinkClient }` 而非纯接口，会扩大 contracts 的 import 面**
media.ts 计划「纯函数 + fetch 注入」，依赖方向本身健康。但注意 `protocol.ts` 的 `media` 相关字段类型在 types.ts，而 `uploadMedia` 需要 `UploadMediaType` 常量（types.ts 有）。`UploadMediaType` 是**值**常量而非类型，`import { UploadMediaType } from './types.js'` 合法（非宿主包）。风险只在于别让 media.ts 反向 import gateway/protocol 的实现。计划 §1.1 说「与 protocol 同风格」应改为「只依赖 types.ts 的类型 + protocol 的 fetch/解密纯函数窄接口」，建议在 §7 P1 验收清单里加一条「media.ts 不 import gateway/protocol 类实现」。

**[P2] 计划缺一个「依赖方向回归测试/构建检查」**
现有 60 测试没有任何机制防止 gateway ← media/tools 的反向依赖回归。R11 是「review 清单」而非自动化门禁。
→ 建议在 §7 P6 终验 typecheck/build 之外，加一条 lint 规则或测试脚本扫描 `tools.ts/media.ts/file-logger.ts` 的 import 白名单（只允许 node:*、./types、./text、./protocol 纯函数、./delivery 窄接口）。

### 三、生命周期 / 懒解析 / 清理（c 维）

**[P1] `weixin_send.execute` 在 `gateway === undefined`（网关未启动/start 失败/已 dispose）时未定义行为，计划只写了「懒解析」没写降级**
index.ts:156 `let gateway: WeixinGateway | undefined`，startGateway 的多个早退分支（没凭据 175 行 / 白名单空 184 行）都会 `return` 保持 undefined；启动失败 240 行置回 undefined。计划 §2.1 说「execute 时才解引用，与 startGateway 同模式」，但**没有定义**当解引用得到 `undefined` 时 execute 做什么。若直接 `gateway.pushText(...)` → `undefined.pushText` → TypeError，execute 内抛异常——恰恰触发计划自己在 §2.1 明令禁止的「throw 导致模型重试风暴」。
→ 改 §2.1：明确 `execute` 第一步先判 `gateway === undefined` → 返回 `{sent:false, error:'网关未启动，请先扫码登录'}`（错误对象而非 throw），并在 §2.4 补一条「gateway 未启动时 execute 返回错误对象不抛异常」的单测。

**[P1] dispose 之后仍可能在途的 weixin_send 调用引用已销毁 gateway，无护栏**
`ctx.tools.register` 随 apply fiber dispose（dsh-tools 语义），但已在途的 agent turn 里正在执行的 execute 不会因插件 teardown 中断；teardown 里 `gateway.dispose()`（index.ts:287）会 abort signal 并让 client 不可用，此时 execute 的 `pushText` 走 `sendWithRetry` → client 抛错。计划没说 execute 里是否校验 `signal.aborted` 或 gateway 的 `aborted` 状态再返回干净错误。
→ 在 §2.1 + §3.1 的 teardown 顺序里说明：register() 的 disposer 与 gateway.dispose 的先后逻辑，execute 开头校验 aborted 后返回错误对象。

**[P2] 计划未提 `ctx.tools.register()` 的返回 disposer 需要被捕获/显式 dispose**
虽然 dsh-tools 说随 fiber dispose 自动清理，但计划 §2.1 只写了「apply 时 ctx.tools.register(...)」没有捕获返回的 disposer。若未来移到独立 fiber（如 isolate 或子 context）注册，就会泄漏。成本极低。
→ 建议改成 `const disposeTool = ctx.tools.register(...); ctx.effect(() => disposeTool)`（与 file-logger 的 dispose 对齐）。

**[P1] file-logger 的日志目录与 config.statePath 不一致**
§3.1 写 `<stateDir>/gateway.log`，而 `stateDir = defaultStateDir()`（index.ts:109-112）写死 `~/.dsh/mobile-remote-weixin`。但 index.ts:152 `statePath = config.statePath || path.join(defaultStateDir(),...)`——用户若配置了 `statePath` 到自定义目录，状态文件在自定义目录，日志却仍落在 `~/.dsh/...`。这是双副本状态目录不一致，用户按 statePath 找状态却不见日志。
→ 改 §3.1：日志目录应从解析后的 `path.dirname(config.statePath)`（或显式 `logDir` 配置）派生，而非写死 defaultStateDir。

### 四、inject 'tools' 硬依赖风险（d 维）

**[P1] `inject: ['tools']` 作为硬依赖对社区/独立 profile 是组合性风险；应 `ctx.get('tools')` 可选 + 无 tools 时降级**
关键事实：`tools`（`@deepseek-ai/dsh-tools`）在本部署是 `dsh-base/cordis.patch.yml` 的**插件行**（行 424-425），**不是** agentDefaultModel/webServer 这类常驻核心服务。Cordis 的 `inject` 是「required services」声明——若宿主组合里没有 tools 行，插件进入 waiting/不加载，**整个微信远程控制失效**（静默失效——正是本项目事故复盘的心头痛：red-team-final-review.md 线上事故就是凭据丢失后网关无声死掉）。官方 `dsh-tool-fs-search` 的 README 明确选择 `ctx.get()` 读可选服务、不把非核心服务硬 inject，就是这个道理。计划把 hard `inject` 作为默认是错误假设。
→ 改 §2.1 与 §7 P2：改用 `const tools = ctx.get('tools')`，仅当存在时 `tools.register(weixin_send)` 并在 `startFailure`/健康面板标注「主动通知工具不可用（tools 服务缺失）」；`weixin_send` 缺失不影响其余功能。README 增补「需 dsh-tools 服务」说明。

**[P2] 若走 `ctx.get('tools')` 降级，`tools` 的唯一挂载点是全局作用域，weixin_send 对进程内所有 agent 可见（与 R8 更严重的叠加）**
即便保留硬注入，apply 是普通插件 ctx，`ctx.tools.register` 在**全局作用域**注册（dsh-tools 语义：只有 `agent.ctx` 才 per-agent）。这意味着 **Web 侧任意 agent、以及网关外的所有会话都能看到并调用 `weixin_send`**，能向 notifyChatId/绑定聊天推送内容。计划 R8 只写了「工具描述写明目标规则」，没有从 scoping 上收窄。视觉分析插件是 per 会话的，weixin_send 全局化是更大的攻击面。
→ 改 §2.1/R8：改为在 gateway 创建的微信 agent 的 `agent.ctx` 上注册（per-agent scope），或全局注册后用 `ctx.tools.restrict()` 白名单限定可见 agent；至少在 README 明示全局可见。见 C-9 安全面。

### 五、入站媒体下载：串行队列阻塞 + 恰一次/幂等漏洞（e 维）

**[P0] 下载放进 per-chat 串行队列，会逐条阻塞整个 poll 循环（所有 chat），大文件拖垮消息可用性**
`#pollLoop`（pipeline.ts:92-94）对一批新消息 `for ... await this.#processOne(message)`，`#processOne` 把 `#handleMessage` 排进 `#chatQueues` 的 per-chat 串行队列并 `await next`（138-143）。计划把媒体下载放进 `#handleMessage`（§1.1），即下载发生在串行关键路径内。一个 100MB 文件的 CDN fetch+AES 解密（秒到十几秒）会阻塞：该 chat 后续所有消息 **且** poll 循环里排在后面的所有 chat 的新消息采集（因 poll 是顺序 await）。这直接违背计划「失败不阻塞文字部分」的意图——不是失败阻塞，是**时长**阻塞。
→ 改 §1.1/§1.3：把下载移出 `#handleMessage` 的串行关键路径——入站先在队列外异步发起下载（每 chat 挂独立的下载 promise），`#handleMessage` 只 await 该 chat 的下载结果/快照；或至少给下载设硬超时 + 不阻塞 poll 新一批消息的入队（先入队落盘再接新，下载后台完成）。并加一条「大文件下载期间该 chat/全局轮询不被 block」的时序测试（伪造慢 fetch + fake timer）。

**[P0] 纯媒体消息（text===''）绕过 hasSeen 去重 → 崩溃重放/重发导致重复落盘、重复『[收到文件]』**
`#processOne` 的幂等短路条件（pipeline.ts:127）是 `hasSeen(dedupeKey) && message.text !== ''`——**当 text 为空时去重被跳过**。而纯图片/文件消息 text 恰为 ''。这意味着：
- 若下载成功+已拼接进 effectiveText，但 `store.recordExecuted` 之后的 save 崩溃 → 重放时 hasSeen 未命中（且即使命中，text=='' 也会跳过短路）→ 重复下载、重复通知；
- `#rawOf` 已持久化 `items`（pipeline.ts:116、`#rawOf` 返回 items），所以崩溃恢复 replay 带着完整媒体元数据，`drainPendingQueue`（55-64）会再次构造含 items 的 message 并重走 `#handleMessage` → 再次下载同一媒体（同名追加序号会落成 file.jpg、file(1).jpg）。**幂等落盘完全不成立**。
计划 §1.3 只测了「下载失败不阻塞」，没有测「纯媒体消息重复入队列/重放的幂等」。这是新增媒体路径对「恰一次管线」的直接破坏。
→ 改 §1.1：媒体下载的幂等键必须独立于「text 非空」的去重条件——对 media-only 消息在 `recordExecuted` 前先按（dedupeKey）记录媒体已落盘状态，并在重放短路里放行 text=='' 但命中媒体幂等日志的 case；落盘文件名用「dedupeKey 哈希」而非纯自增序号保证重放命中同一文件。并在 §1.3 补「崩溃落在下载成功后/落盘前的重放 → 不重复下载、不重复通知」的网关集成用例。

**[P2] 下载先全量拉进内存再判 maxMediaBytes，构造一个大文件 CDN 可 OOM 打挂进程**
§1.1 说「单文件上限 maxMediaBytes」，但若不限定 fetch 的 content-length 或流式累计上限，先整段 Buffer 再判断大小，一个数 GB 的 full_url（本就来自不可信入站 `media.full_url`）直接打爆内存。R7 也没提「下载体积上限校验时机」。
→ 改 §1.1/R7：下载必须先检查 `content-length`（超限直接拒）并**边拉边累计字节数、超限即 abort**，绝不能全量缓冲后再判。

### 六、/send 路径白名单绕过面（f 维）

**[P1] 硬编码敏感前缀拒绝表本身证明白名单不健全；应纯 allowlist + 逐级 realpath**
§6 R5 说「拒绝 ~/.ssh、~/.dsh 等敏感前缀（硬编码拒绝表）」是典型的**黑名单反模式**：敏感路径无法穷举（`~/.git-credentials`、`/etc/passwd`、`/home/*/.dockerenv`……），任一漏网即任意文件外发。正确做法是只对白名单根（`realpath(workspace)`、`realpath(inboxDir)`）做 `candidate.startsWith(root + sep)`，其余一律拒。
→ 改 §6 R5 / §1.2：删除「硬编码拒绝表」表述，改为**纯 allowlist**：`realpath` 解析后的候选路径必须落在 `realpath(workspace)` 或 `realpath(inboxDir)` 前缀内才算通过；`~` 一律不展开（或仅通过 homedir() 归一，杜绝歧义）。

**[P1] 白名单对「workspace/inboxDir 内部符号链接 + realpath 只验首层」的穿透未设防**
计划说「符号链接 realpath 校验」，但若只在入口测顶层 `realpath`，而 workspace 内存在一个指向 `/home/user/.ssh` 的深层符号链接（如 `<workspace>/link` → `~/.ssh`），`realpath('/workspace/link/id_rsa')` 会解析到 `~/.ssh/id_rsa`——如果校验的是「最终的 realpath 结果在不在白名单根内」，这会被正确拦截；但如果校验的是「原路径字符串以 workspace 开头」（未 realpath 到底），就穿透。计划没说明校验的是「字符串前缀」还是「最终 realpath 前缀」，这是漏洞点。
→ 明确：必须对**解析后的最终 realpath 结果**做 allowlist 前缀判定，且 allowlist 根自身也要 realpath（workspace 本身是符号链接时）。

**[P1] `inboxDir` 可配置为 `/` 或任何敏感绝对路径 → 白名单退化为「一切皆可外发」**
§1.1 说 inboxDir 可绝对路径覆盖「校验存在性」，但没限制其范围。若用户（或配置注入者）设 `inboxDir=/`，则 allowlist = `workspace ∪ /` = 全部文件系统 → `/send` 变成任意文件外发原语（全权限模式下无任何二次批准）。同理 `~/.ssh`。
→ 改 §1.1/Schema：给 `inboxDir` 的绝对路径覆盖加约束（拒绝 `/`、拒绝家目录下敏感前缀、必须 realpath 落入非系统根目录）；并在 `cordis.patch.yml` 的下发路径也加校验。

**[P2] /send 与 notify 文件路径在 container/大小写/`.` /尾斜杠上的归一化未统一定义**
`path.resolve`/`normalize` 能处理 `./`、`..`、连续分隔符，但大小写（macOS/Windows 不区分）、尾斜杠（目录与文件）、`.` 结尾需要统一。计划 §1.2「路径必须解析到工作区内」没写用 `path.resolve` + 最终 realpath 且禁止以 `/` 结尾当文件。补一节归一化规则即可，风险中低。

### 七、weixin_send 工具安全面（g 维）

**[P1] 全局可见 + 全权限 + 可携带任意文件/文本的 weixin_send = 数据外发原语，R8 未设内容边界**
结合 C-2（全局作用域注册）与本部署 permissionMode 默认 'full'（无人在环确认）：只要模型被一条注入的入站消息教化，`weixin_send` 就能把工作区内任意文件（`filePath` 走 /send 白名单）或任意文本推送到一个微信聊天。R8 只承诺「目标规则写明」和「README 提及」，没有为**内容**设边界（例如禁止携带刚读过/含密钥的文件路径）。这在全权限下是「任何白名单用户可驱动 agent 外发任意资料」的高危面。
→ 改 §2.1/R8/§5：明确 weixin_send 的 content 边界（建议对 filePath 额外校验扩展名/不在敏感目录），并把「注入消息可通过该工具触发外发」写入 README 风险章节的显式警告；至少文档化该工具在 parse 层面的注入链路。

**[P1] `weixin_send` 的 `filePath` 与 `/send` 校验若「复用」而非「同一实现」，会出现两处边界漂移**
计划 §1.2 说「filePath 参数与 /send 共用校验」，§2.1 说 filePath「复用同一 uploader」。若实现成两段近似逻辑（一个在 command-router、一个在 tools.ts execute），未来一处修了 allowlist 另一处漏修 → 工具成为 /send 的绕过入口。
→ 改 §2.1/§1.2：把 /send 与 weixin_send 的路径校验收敛为一个纯函数（放 text.ts 或 media.ts，双入口都必须调它），并在测试里断言两入口用同一校验结果（含越界用例）。

**[P2] 工具 output.schema 泄露出 resolvable 的内部路径与目标映射**
`output.schema: {sent, target, error}`——`target` 会回给模型实际推送到的 chatId/会话标识，`error` 里计划 §2.1 写的是人类可读提示，但「target」若直接暴露 chatId 或 sessionId 截断值，会让模型/日志持有内部 ID。建议 `target` 改为人读的「微信会话/配置 notifyChatId」语义，不暴露 chatId 原文；`error` 也不应含会话 ID。
→ 改 §2.1：output.target 用匿名/语义标签，不含内部 chatId。

### 八、通知判定逻辑（h 维）

**[P1] Web 侧 unbound 会话走 weixin_send 推送后，turn/end 的 notifyOnTurnEnd 会再补发一条『任务完成』→ 双发**
路径：Web 会话（未绑定 chat）模型调用 `weixin_send` 推送到 notifyChatId → 该 turn 结束 → gateway.onTurnEnd 触发（§2.2），因「该 session 未绑定任何 chat」满足 → notifyOnTurnEnd 再向 notifyChatId 推「✅ 任务完成」→ 同一条结果发了两条（一条模型主动的 weixin_send，一条自动完成通知）。计划的「未绑定才通知」判定**没有排除「刚被 weixin_send 触碰过」的 chat**。
→ 改 §2.2/§2.3：给 notify 判定加一条「该 turn 内模型是否已调用过 weixin_send 推到此目标」（可在 deps 里维护 per-turn 标记）；或把 weixin_send 推送结果与完成通知去重（例如 notifyChatId 在 turn 内已推送过则 skip 自动通知）。

**[P2] `notifyOn[chat]` 的「turn 来源判定不可靠 → 总是通知」会稳定双发，且无法在测试中断言最优语义**
计划 §2.3 自己承认来源判定不可靠、降级为「总是通知」。这意味着绑定 chat 自己发起的 turn（已有回复投递）结束时会再多发一条完成通知 → 每个 turn 都双发。计划以「双发优于漏发」接受，但没给出「来源判定可靠性」的量化目标或可测标准，测试节只测了「绑定不重复」，没测「自己发起的 turn 也重复」——即测试与降级语义自相矛盾。
→ 改 §2.3/§2.4：要么实现 turn 来源判定并用 fake harness 断言「chat 自起 turn 不通知」；要么明确接受双发并在测试里断言「绑定 chat turn 结束也通知（已知双发）」作为回归基线，二选一，别让测试跟实现漂移。

**[P2] 通知走 notifyChatId 的 outbox，与该 chat 的模型回复混用同一通道，存在乱序/误联动**
§2.2 pushText → Delivery.sendWithRetry（delivery.ts）会写入该 chat 的 outbox。而 notifyChatId 极可能就是某个活跃绑定 chat，其 outbox 同时承载该 chat agent 的正常回复投递。控制通知与模型回复在一条 outbox 串联队列里，可能互相挤占/乱序（完成通知插在进度回复中间）。至少应说明通知与正常投递并发时的 ordering，或走独立发送（不经 outbox 串联）。
→ 改 §2.2：通知发送策略明确（是否进 outbox / 与正常投递的串行关系）。

### 九、/health 信息泄露面（i 维）

**[P2] statusSnapshot 泄露完整 sessionId/chatId/进度元数据；loopback 降低但未消除风险**
`boundChats: [{chatId, sessionId, sentSeq}]` + `credential {hasToken, savedAt}` 会在 `/health` 与登录页状态条里被抓取。虽然 `isLoopback`（web-route.ts:136）强制 loopback-only，且本机用户本可读内容，但：sessionId 是 dsh 全局会话 ID（可与 dsh 侧资源关联）、`sentSeq` 泄露每个 chat 的投递进度、`savedAt` 泄露凭据更新时间。作为「健康面板」永远不需要这些权限面。
→ 改 §3.2：`/health` 只返回 `{running, startedAt, lastPollAt, lastInboundAt, consecutivePollErrors, boundChatCount, credential:{hasToken}}`；sessionId/chatId/sentSeq/savedAt 一律脱敏（sessionId 截前 8，chatId 哈希/截断，sentSeq 移除）；状态条 JS 不读这些字段。

**[P1] startGateway 的早退分支只打日志不落地 startFailure → 计划新增的 startFailure 覆盖面不足（与「静默死可见」目标脱节）**
计划 §3.2 要加 `startFailure` 并随 /health 上报「这次事故的静默死从此可见」，但 **当前 `startGateway` 的四个早退点（无凭据 index.ts:175、白名单空 :184、loadGatewayState 抛错、start 抛错 :236-241）都不写任何可被健康面板读取的失败原因**（只 logger.error/info）。实现期若只给「start 抛错」分支填 startFailure，而漏了「无凭据/白名单空」这两个最常发生的静默失效点，健康面板仍会显示「运行中假象」或空白——问题根因正是这两个早退。
→ 改 §3.2：明确每个早退分支（含无凭据、白名单空、状态损坏、client 构造失败、start 抛错）都统一写 `startFailure` 并区分原因；用 /health 断言「无凭据时 running:false + startFailure 含扫码提示」。

### 十、测试盲区 / 可回滚验收（j 维）

**[P1] 现有 60 测试未覆盖、计划也未安排的媒体/通知/日志关键路径（清单）**
逐条核对现有测试（gateway/protocol/state/login/web-route/credential-fallback）+ 计划 §1.3/§2.4/§3.3/§4.4，以下路径**两边都没安排**，且大多是 P0/P1 漏洞的触发点：
1. 纯媒体消息（text==''）的**幂等/重放**（P0 根因，C-5）——未被现有测试覆盖（现有 media 相关 only 语音混合 vocal，gateway.test.ts:307）。
2. 大文件下载的**阻塞语义**（C-5 的时序）——现有 per-chat 串行测试只断言 followup 有序，没断言慢 handler 会卡 poll。
3. `weixin_send` execute 在 **gateway undefined / aborted** 时的行为（C-3）。
4. `/send` 越界的**完整绕过矩阵**（symlink 穿透、inboxDir=/、`..`、尾斜杠）——现有 tests 里 `/send` 相关为零（command-router 现无 /send case）；计划 §1.3 只有一条「/send 越界路径报错」，不足。
5. file-logger 的 **1MB 轮转、dispose、写失败静默降级**——计划 §3.3 只安排 web-route 和 statusSnapshot 测试，没安排 file-logger 自身的单元测试。
6. **通知双发**（weixin_send + notifyOnTurnEnd 叠加；notifyOn 自起 turn 双发）——计划 §2.4 未覆盖叠加场景。
7. **状态迁移**（旧文件缺 notifyOn）——见 C-1。
→ 在计划「每阶段」测试节显式往这 7 条补：每阶段交付前必须含对应新路径测试，纳入「每阶段独立可回滚」的验收定义（不是只「跑全量 60」）。

**[P2] 「每阶段可回滚」只停留在「跑全量测试」，未定义回滚的具体载体与数据兼容点**
§7「每阶段独立可测、可回滚」的验收只有「每阶段后跑全量测试」。但没有：回滚到上一阶段时，**state 文件（已写入 notifyOn 等新字段）如何与旧代码兼容**——回滚是用旧包+旧 state 文件，`migrate` 只增不删，旧代码的多余字段会被旧 validate 忽略（安全），但需验证。以及新注册的 weixin_send 工具在回滚后消失（dsh-tools 随 fiber dispose，OK）。建议在「可回滚」验收里加一条「回滚后旧包能加载当前 state 文件」的检查，写清回滚的具体动作。
→ 改 §7：为每个阶段定义「提交前应跑 ✅：全量单测 + typecheck + state-文件-前向-兼容快速检查」，并把「回滚」定义为「重新安装上一 dist + 用当前 state 文件启动不报错」。

---

## BUG/A-清晰度类补充（非漏洞但需决策）

**[P2] 计划 §1.1「不把图片塞进模型消息」的路线与有效文本提示存在可用性隐患**
plan 打算「落盘 + 绝对路径告诉模型，模型用 vision_analyze 读」。但若 `inboxDir` 被配置到 workspace 之外，模型的工作区受限读工具可能读不到该绝对路径 → `[收到文件] <路径>` 对模型是死路径。默认 `<workspace>/.wechat-inbox` 在 workspace 内（OK），但可覆盖配置破坏此假设。已在 C-5/§1.1 关联，建议默认不鼓励把 inboxDir 移出 workspace，或让落盘双写一份到可用路径。

**[P2] weixin_send 的 sessionId 来源 `exec.agent?.session?.header?.id` 计划自认「需实现期确认」——请把确认提前到 P2 起点**
§2.1 已诚实标注「header 字段名需在实现期确认」。但该字段是 C-4/C-8 通知去重、C-9 安全面（谁发起的 weixin_send）的判据来源，是**架构依赖**而非实现细节。若实现期发现拿不到稳定 sessionId，工具的目标解析（绑定优先）会整体断言失败。请在 P2 阶段第一步用真实 profile 打点确认，而不是等到联调。

---

## 计划总体评价

一句话：**方向正确、既有可靠性机制（恰一次管线/outbox/绑定互斥）和 type-only 铁律的自觉性是本次审查中最健全的部分，§0 事实核对全部准确、§6 风险清单覆盖较全、§7 分阶段+可回滚的节奏可执行**；真正的硬伤集中在三处新增值最薄弱的地方——(1) 媒体下载放进串行关键路径且纯媒体消息绕过 hasSeen 的幂等破坏（P0，直接否定「恰一次」核心承诺）；(2) 硬编码拒绝表 + 全局注册 weixin_send + 全权限无内容边界的文件外发面（P1 安全）；(3) 工具/网关生命周期与 `inject tools` 的可选化（P1 组合与运行时鲁棒）。这三处若不在计划层面改到位，其余各节即便全部照做，升级也会引入比想修的多的不可靠性与外发风险。

健全的部分：§1.1「落盘+路径提示+不塞模型」的零深水区决策；§1.2 出站走 getuploadurl+sendWithRetry 同级重试；§2.1「返回错误对象而非 throw」；§2.2 推送走 outbox at-least-once 的复用；§3.2「startFailure 让静默死可见」的正方向；§4.2「排序共用同一纯函数」；§6 系统性地把 R1-R12 风险行显式列出并给出缓解；§8 明确不做范围。
