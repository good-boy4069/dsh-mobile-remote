# 「/切换聊天窗口：<标题>」功能实施计划 v1

> 目标：微信 chat 内输入 `/切换聊天窗口：（会话标题）` 后，该 chat 立即绑定到 dsh 中标题匹配的既有会话，后续消息 followup 到该会话（与 Web UI 同轨迹双向可见）。

## 1. 命令语法（决策 S1）

- 触发形式：消息文本以 `/切换聊天窗口` 开头，后接**全角冒号 `：` 或半角冒号 `:`**（两者都支持），冒号后为标题。
- **冒号容错（W18，v4）**：冒号**可省略**——`/切换聊天窗口 标题`（空白分隔）同样解析；英文别名 `/switch 标题`（空格分隔）。
- 标题取值：命令词后 trim；**长度上限 256 字符**；其余原样（含特殊字符、Emoji，匹配层原样比较，不转义不执行）。
- 空标题 → 回复用法提示：`用法：/切换聊天窗口：<会话标题>`。

## 2. 会话标题数据源与匹配（决策 S2，P0 实测定稿）

**实测结论（session-query-probe）**：`sessionQuery.listSessions()` 返回 `[{header:{version,id,createdAt,cwd}, live, persisted}]`——**SessionHeader 没有 title 字段**；标题必须走专门接口。

数据源定稿：
1. `sessionQuery.listSessions()` 拿全部会话（id/createdAt/cwd/live/persisted）
2. `sessionQuery.readTitleSnapshots(sessionIds)` 批量拿标题（服务契约存在的方法，实时 + 批量）
3. 单个会话实时标题校验用 `sessionQuery.readTitle(sessionId)`

匹配规则（三级）：
1. **精确匹配**（trim 后全等，大小写不敏感）→ 唯一命中即绑定
2. **包含匹配**（标题包含用户输入）→ 唯一命中即绑定；多命中返回候选列表
3. **无命中** → 回复「没找到标题为 X 的会话」+ 列出最近更新会话（≤5 条，按 createdAt 降序；标题经 readTitleSnapshots 批量补全；空标题显示「（未命名）」）

候选列表格式：
```
找到 3 个匹配的会话：
1. 标题A
2. 标题B
3. 标题C
请输入更完整的标题，或 /切换聊天窗口：<完整标题>
```

## 3. 绑定语义（决策 S3）

- 绑定 = 把该 chat 的 `chats[chatId]` 映射更新为目标 sessionId，并**清除 nextIsNew 标记**（覆盖 /new 的"下次新建"）；**清除 cancelled 标记与未发完的 outbox**（旧会话未发完的分块不再投递）。
- 会话获取顺序（复用 D5）：`agents.get` 命中 live → 非独占 attach（dispose no-op）；否则 `agents.resume`；resume 失败 → 报错（**不 fallback 新建**——切换的目标必须存在）。
- 当前 chat 原有会话**不销毁不 cancel**：直接解绑（若原会话是微信创建的且无其他入口持有，保留在 dsh 中，Web UI 仍可见）。
- **反向映射维护与持久化（P1-2，v5）**：`agentChats`（agentSessionId→chatId）**随 `chats` 一起持久化到 state**（新增 `agentChats` 状态字段，save 原子同写）；`start()` 恢复阶段从持久化映射重建内存 Map（对每个会话 `getLiveAgent` 命中则登记）；`onTurnEnd` 内存未命中时**回退反向扫描持久化映射**——杜绝崩溃重启后投递静默断线。
- **切换状态转换原子性（P1-3，v5）**：解绑旧 chat、绑定新 chat、agentChats 双向更新、清 outbox/cancelled/nextIsNew **全部作为单次 `save()` 落盘的状态转换**（直接改 store.state 后一次 save，无中间崩溃窗口）；**接管提示入 outbox**（随状态持久化、at-least-once 补投）而非裸 sendWithRetry。
- **同会话唯一绑定（W15）**：同一会话只允许一个微信 chat 绑定。第二个 chat 切换过来时**解绑第一个 chat**（清其 chats 映射与 outbox），并向旧 chat 发送提示「该会话已被另一聊天窗口接管」——杜绝单值映射覆盖导致的静默丢回复。
- **子会话过滤（W16）**：候选与匹配仅限**顶层会话**——过滤 `delegationDepth>0` 或 `origin:'subagent'` 的会话（实测本机 header 带这些字段）。
- **标题服务降级（W17）**：`readTitleSnapshots` 抛错 → 命令回复「查询会话失败，请稍后重试」，绝不崩溃、绝不误匹配。
- **sentThroughSeq 基准（P2-3 修正，v5）**：切换后基准 = **先 `sessions.flush` 再遍历 `agent.session.events` 取最大 `event.seq`**（复用 flushAndExtract 的 seq 计算、丢弃文本）——**绝不读不存在的 `session.seq` 字段**（红队 P2-3：该字段不存在，读了会 undefined/0 导致整段历史重发）。AgentHandle 增加 `maxEventSeq(): Promise<number>` 方法。
- **切换获取路径独立（P3-3，v5）**：切换**不复用 `#chat()` 的 fallback**（resume 失败 → dropChat → 新建）；切换走独立获取：失败即报「无法接入该会话」，旧绑定原样不动（W24 原子性）。
- 幂等：目标 == 当前绑定会话 → 提示「已在该会话」，**在一切副作用之前短路**（W27/P1-4）。

## 4. 投递边界（决策 S4，核心竞态修正，v5 强化）

**问题**：切换后，旧会话若仍在运行，其 `turn/end` 会触发投递；agentChats 映射更新后，旧会话的回复会投到新 chat，用户混淆。

**修正**：
- 投递仅在「该 agentSessionId 当前绑定 == 该 chatId」时发生（**以持久化 `state.chats` 为判据**，非内存 #chats）；**已切走的会话，其 turn/end 投递直接丢弃**（该回复在 Web UI 可见，微信侧不重复投）。
- **onTurnEnd 快照配对（P2-2，v5）**：回调入列时快照 `(agentSessionId, chatId)` 配对，`#deliver` 时校验该配对仍成立，否则丢弃——闭合「turn/end 已入列、尚未执行」窗口。
- **同轨迹语义声明（P2-4，v5）**：切过去后该会话的**所有新回复**（无论 Web UI 还是微信触发）都会投到微信——这是「同轨迹双向可见」特性（dsh-telegram-channel 同款语义），不是缺陷；`sentThroughSeq` 保证每条只投一次不重复。

## 5. 错误与边界（决策 S5）

| 场景 | 行为 |
|---|---|
| 标题为空 | 用法提示 |
| 无匹配 | 报错 + 最近会话列表 |
| 多匹配 | 候选列表 + 提示补全 |
| 目标会话已归档/不存在 | 与无匹配同样处理（resume 失败也报「无法接入该会话」） |
| 当前 chat 无会话 | 直接绑定目标（正常路径） |
| 标题超过 256 字符 | 提示过长 |

## 6. 实现改动点（v5，红队 P1-1 接线补全）

- **装配接线（P1-1）**：`index.ts` 的 inject 增加 `'sessionQuery'`（动态探针已实测该服务存在且可 inject）；`vendor.d.ts` 补 type-only 声明；`HarnessServices` 增加 `sessionQuery` 字段（listSessions/readTitleSnapshots/readTitle 三方法签名按 P0 实测契约）。
- `harness.ts`：新增 `listSessionTitles(): Promise<Array<{sessionId: string; title: string | undefined; createdAt: number}>>`（sessionQuery.listSessions + readTitleSnapshots 批量）；AgentHandle 增加 `maxEventSeq(): Promise<number>`（flush + 遍历 events 取最大 seq）。
- `gateway.ts`：命令表新增 `/切换聊天窗口` 与 `/switch`（**解析统一**：取命令词后全部剩余文本为标题，含冒号/空白/emoji 原样保留，不再 split+join 破坏格式——P3-4）；`#handleCommand` 内实现匹配与绑定（全局 mutationTail 内执行）；`#deliver` 增加持久化绑定一致性 + onTurnEnd 快照配对校验。
- `state.ts`：**新增 `agentChats` 持久化字段**（agentSessionId→chatId，与 chats 同次 save 原子写；P1-2）。
- 测试：解析（全/半角/无冒号/switch 别名/空/超长/emoji 空格标题）、匹配三级（含 NFKC 归一化）、多命中候选、W15 接管、W16 子会话过滤、W17 降级、崩溃恢复（切换中途 kill -9 → 重启状态一致）、旧会话投递丢弃、/new 与 /switch 交互。

## 7. 已知漏洞自查（v2：两轮共 14 项）

| # | 漏洞/风险 | 对策 | 状态 |
|---|---|---|---|
| W1 | 多命中歧义 | 候选列表 + 提示补全（S2） | ✅ |
| W2 | 全/半角冒号差异 | 两者都支持（S1） | ✅ |
| W3 | 切走后旧会话回复误投新 chat | 投递绑定一致性校验（S4） | ✅ |
| W4 | /switch 与 /new 标记冲突 | 清除 nextIsNew（S3） | ✅ |
| W5 | 目标会话不存在/归档 | 报错不 fallback 新建（S3/S5） | ✅ |
| W6 | 标题数据源契约 | ✅ **P0 实测定稿**：SessionHeader 无 title 字段；数据源 = `sessionQuery.listSessions` + `readTitleSnapshots` 批量补标题（见 S2） | ✅ |
| W7 | 命令误触 | 仅整条消息以该前缀开头才触发（S1） | ✅ |
| W8 | 大小写/空白/控制字符 | trim + case-insensitive；标题含换行时回复显示截断（S2/S5） | ✅ |
| W9 | 候选列表泄露标题 | 全权限用户已接受；仅匹配/最近 5 条 | ✅ |
| W10 | 切换瞬间旧 outbox 未发完分块泄漏到新会话上下文 | 切换时清空该 chat outbox + 清 cancelled（S3） | ✅ |
| W11 | agentChats 残留旧映射（内存泄漏 + 旧会话 turn/end 误路由） | 切换时删除旧条目、新增目标条目（S3） | ✅ |
| W12 | 重复切换到同一会话 | 幂等：提示「已在该会话」（S3） | ✅ |
| W13 | sentThroughSeq 重置为 0 导致重发目标会话全部历史 | 设为目标会话当前 seq（S3） | ✅ |
| W14 | 未命名会话（空标题）的匹配与展示 | 匹配跳过空标题；候选列表显示「（未命名）」（S2/S5） | ✅ |
| W15 | 多 chat 绑同一会话：单值映射覆盖导致静默丢回复 | 同会话唯一绑定：后来者接管，旧 chat 解绑 + 收「已被接管」提示（S3） | ✅ |
| W16 | 子代理会话混入候选（实测 header 带 delegationDepth/origin） | 过滤 delegationDepth>0 / origin:'subagent'，仅顶层会话（S3） | ✅ |
| W17 | 标题服务异常导致命令崩溃 | readTitleSnapshots 失败 → 提示「查询会话失败」，不误匹配（S3） | ✅ |
| W18 | 用户省略冒号（输入法切换麻烦） | 冒号可选，空白分隔同样解析（S1） | ✅ |
| W19 | 英文别名参数分隔 | `/switch` 用空格分隔解析（S1） | ✅ |
| W20 | 切换后内存 ChatState 残留 stale handle | 切换时删除 #chats 中旧 ChatState（内存与持久化同步清理；旧会话不销毁，dispose no-op 语义保留）（S3） | ✅ |
| W21 | **计划假设"读 agent.session.seq"但现有 AgentHandle 无此字段**（计划与代码矛盾） | harness.ts 的 AgentHandle 增加 `seq` 字段（wrap 时读 agent.session.seq；resume 后为已恢复事件数）；flushAndExtract 的 afterSeq 用该值（S3/S6） | ✅ |
| W22 | 切换/恢复是秒级慢操作，用户等待无反馈 | 慢命令（/切换、涉及 resume 的操作）先发 typing 指示再执行（S5） | ✅ |
| W23 | 两 chat 并发切换同一目标：读-改-写竞态窗口 | **绑定变更全局互斥**：所有 chats 映射写操作（切换/解绑/接管）走 gateway 级 mutationTail 串行队列（与 host-service 同款模式），杜绝读-改-写交错（S3） | ✅ |
| W24 | 切换中途失败（resume 失败/标题服务异常）把旧绑定改坏 | **先验证后变更（原子性）**：先解析标题并 attach/resume 目标成功，再执行绑定变更（解绑旧/接管/提示）；任一步失败则旧绑定原样不动（S3） | ✅ |
| W25 | 红队 P1-1：sessionQuery 服务零接线，功能无落地路径 | inject 增加 'sessionQuery' + vendor.d.ts 声明 + HarnessServices 字段（S6） | ✅ |
| W26 | 红队 P1-2：agentChats 纯内存，崩溃重启后投递静默断线 | agentChats 随 chats 持久化 + start() 重建 + onTurnEnd 回退反向扫描（S3） | ✅ |
| W27 | 红队 P1-3：切换多步 save 中途崩溃产生撕裂态 | 单次 save 原子状态转换 + 接管提示入 outbox（S3） | ✅ |
| W28 | 红队 P1-4：message 级幂等不覆盖副作用；commandKey 死代码 | /切换 操作层幂等（目标==当前绑定）在一切副作用前短路；commandKey 删除（S3） | ✅ |
| W29 | 红队 P2-2：turn/end 已入列、尚未执行的竞态窗口 | onTurnEnd 快照 (agentSessionId, chatId) 配对，deliver 时校验配对仍成立（S4） | ✅ |
| W30 | 红队 P2-4：同 live agent 双入口 turn 归属不清 | 显式声明同轨迹语义：切过去后该会话所有新回复都投微信（特性非缺陷），sentThroughSeq 保证不重复（S4） | ✅ |
| W31 | 红队 P3-1：异步生成中的标题切不到 | 候选列表标注「（标题生成中）」而非排除（S2/S5） | ✅ |
| W32 | 红队 P3-2：标题含换行/全角空格/零宽字符打不中精确匹配 | 匹配前 Unicode NFKC 归一化 + 空白折叠（S2） | ✅ |
| W33 | 红队 P3-6：typing ticket 缓存键用 userId，群聊串 ticket | 缓存键改为 chatId（S5） | ✅ |
| W34 | 红队 P3-5：executedCommands 500 条环形截断打开重放窗口 | 接受（操作层幂等 W28 已消解副作用重复）；标注后续可换持久化 seq 水位 | ✅（接受+缓解） |

## 8. 实现期验证（非计划漏洞，随开发实测）

- `agents.resume` 对已 live 会话的行为（切换目标的 attach/resume 选择依赖此项）
- `readTitleSnapshots` 的 SessionTitleObservationResult 精确结构（vendor 声明按实测校准）
- 标题含换行/控制字符时在微信回复中的显示截断（显示层处理）
