# dsh-mobile-remote 全面红队审查终审记录（2026-08-15）

> 四路红队并行审查（协议登录 / 网关核心 / dsh 集成 / 架构质量）+ 主审查员自查，全部发现处置完毕。

## 修复清单（按严重度）

### 必须修（会导致静默失效/崩溃/状态撕裂）

| # | 来源 | 问题 | 修复 |
|---|---|---|---|
| 1 | 自查 | `#bindingTail` 假锁（常量 Promise，并发切换无互斥） | 真实互斥队列 `#withBindingLock` |
| 2 | B3/B4 | 命令日志 500 条截断 + 副作用先于幂等落盘 → 重放重复执行 | 内存全量 Set 兜底 + 持久化 2000 + **副作用前先落盘幂等日志** |
| 3 | B5 | followup（不可逆模型 turn）崩溃窗口重复执行 | 同上（chat 分支前置落盘） |
| 4 | B2 | `#chatQueues` 永不回收（内存泄漏） | 条件删除（防并发竞态） |
| 5 | B7/B13 | sentThroughSeq 纯内存，重启重扫历史 | 新增 `sentSeq` 持久化 + 与 outbox 同次原子落盘 |
| 6 | B8 | /stop 后残留内容仍投递 | 停止时推进进度快照 |
| 7 | B6 | dispose 丢弃 pendingQueue（消息永久丢失） | dispose 等待 in-flight + 队列保留续处理 |
| 8 | C1 | **模型安装完全失效**（同步读 Promise，微信 agent 永远拿不到所选模型） | 照搬 dsh-weixin 权威 installSelection（await next + assembled + 渠道提示 section） |
| 9 | C2 | **切换功能标题恒为空**（readTitleSnapshots 结构读错：真实是 value.title.title + status:'rejected'） | 结构修正 + 失败会话处理 |
| 10 | C3 | **凭据 ref 非法**（含冒号连字符）→ 扫码登录持久化失效 | 改 POSIX 标识符 `MOBILE_REMOTE_WEIXIN_ACCOUNT` |
| 11 | 自查 | 网关 start 失败后永远半死不活（本次事故同款） | 失败置回 undefined 可重试 |
| 12 | D-P0-2 | 状态文件损坏杀插件 | 备份损坏文件 + 重建 + 日志 |
| 13 | 自查 | 升级后旧状态文件缺新字段 → 网关静默失效（实测事故） | loadGatewayState 向后兼容迁移 |
| 14 | D-P0-3 | maxEventSeq 吞错为 0 → 切换后重投整段历史 | 失败用既有进度兜底 |

### 建议修

| # | 来源 | 问题 | 修复 |
|---|---|---|---|
| 15 | B9/B10 | 切换 TOCTOU + 双 Map 撕裂 | 锁内 selfHealBindings 自修 + maxEventSeq 移出锁 |
| 16 | B11 | 空 assistant 推进 seq 跳过真实回复 | seq 只推进到非空文本 |
| 17 | B12/B16 | dispose 不等待 in-flight / listenerMap 泄漏 | 等待 + disposer 清理 |
| 18 | D-P3 | 4xx 不可重试错误无限重试 | 消费 ILinkError.retryable |
| 19 | C | startGateway 异常杀插件 + 登录路由泄漏 | apply try/catch 兜底 |
| 20 | C | contentUserMessage 缺 id | 补 randomUUID id（权威实现） |
| 21 | C | 渠道提示从未注入 | installSelection 的 sections 注入 |
| 22 | D-P6 | 关键节点零日志（崩溃恢复/绑定/投递） | drain 恢复日志 + 启动/失败日志 |
| 23 | D-P2 | 死代码 commandKey/rebuildAgentChats/credentialPath | 已删 |

### 架构收敛（防屎山）

- `text.ts` 提取（filterMarkdown/splitText/normalizeTitle 纯函数）
- **全部状态写入收敛到 store 方法**（gateway 中 14 处 store.state 访问均为只读，写操作走 setUpdatesBuffer/setContextToken/setSentSeq/bindAgentChat/unbindAgentChat/applySwitchBinding/selfHealBindings）
- vendor.d.ts 契约精确化（ModelSelectionRef / readTitleSnapshots 结构）
- 测试盲区补齐：崩溃恢复注入、进度持久化回归（49 测试全绿）

### 大拆分重构（已落地 ✅，2025-08-15）

gateway 492 行 → 装配层 157 行，四模块 + 契约底座：

| 模块 | 行数 | 职责 |
| --- | --- | --- |
| `contracts.ts` | 117 | 共享类型 + 模块间窄接口（ChatBindingsHandle/CommandRouterHandle/DeliveryHandle）+ isAllowedMessage/sleep 纯函数 |
| `delivery.ts` | 136 | 投递：flush 提取 → markdown 过滤分块 → outbox at-least-once → 发送重试（MAX_SEND_RETRIES=10） |
| `binding.ts` | 193 | 会话绑定：chat/unbindChat/stopChat/switchByTitle + 真实互斥锁 #withBindingLock + 反向映射恢复 |
| `command-router.ts` | 130 | 命令解析分发：/ 前缀路由（全角冒号兼容）+ 标题提取；副作用全委托窄接口，无状态 |
| `pipeline.ts` | 187 | 恰一次管线：轮询 → 白名单 → 队列+游标原子落盘 → per-chat 串行 → 分类（命令/语音/对话） |
| `gateway.ts` | 157 | 纯装配：组件构造 + start/dispose 生命周期 + typing ticket 缓存 |

- 依赖方向单向：contracts ← binding/router/pipeline/delivery ← gateway；无运行时环依赖（子模块只认 contracts 接口）
- 顺带修复：gateway.start() 重复调用 notifyStart（连发两次 /notifystart）→ 单次调用
- harness.ts 类型导入直连 contracts.js（不再绕 gateway 转发）
- 51 个单元测试全绿（重构前后行为逐条对拍：命令路由/切换/崩溃恢复/turn-end 投递/幂等）

## 遗留（低危，已记录不阻塞）

- 登录后台循环在 need_verifycode 长轮询下验证码提交最坏延迟 45s（体验问题）
- 重复扫码时 local_token_list 未携带本机 token（binded_redirect 优化项）
- 多插件行实例共享模块级 login 状态（sessionKey 唯一，实际无串扰）

## 验证

- TypeScript 严格类型检查 ✅
- 54 个单元测试全部通过 ✅
- 构建产物完整 ✅
- 运行中 profile 的联调验证：待用户重启 dsh web 后实测

## 线上事故复盘（2025-08-15 晚：bot 无回复，用户看到的是 OpenClaw 的回声）

**现象**：微信发「你好」/「/status」，回复「你好」等与命令无关内容；状态文件 `gateway-state.json` 自 01:05 起未再更新。

**取证链**：
1. `~/.dsh/mobile-remote-weixin/gateway-state.json` mtime 01:05、schema 为旧版（无 agentChats/sentSeq）→ 网关自 01:05 起未处理过任何消息
2. `curl /mobile-remote-weixin/login` 返回 200 → 插件行本身已加载（web profile 的 bundle 列表，非 yml 行名）
3. `~/.dsh/.credentials.yaml` 只有 DEEPSEEK_API_KEY/OPENCODE_API_KEY，**没有 MOBILE_REMOTE_WEIXIN_ACCOUNT** → dsh web 重启后凭据丢失 → startGateway 直接 return（仅 info 级日志，肉眼不可见）→ 网关从未启动轮询
4. 截图里的「你好」回复来自同账号上并存的 OpenClaw（聊天里可见其「暂无法连接 OpenClaw」状态条），与本插件无关

**根因**：登录凭据仅存于 credentials 服务单点；凭据条目丢失/写入失败时网关静默失效，无任何可感知信号。

**修复**：
- 凭据**双写**：credentials 服务 + 自管回退文件 `~/.dsh/mobile-remote-weixin/credential.json`（原子写、0600）；启动时服务条目缺失自动回退读文件
- 「未配置凭据」日志从 info 升级为 **error**，并直接给出扫码地址
- 新增 3 个回退文件单测（读写/缺失/损坏）

**遗留警告**：该 bot 账号同时被 OpenClaw 驱动（iLink 多客户端共存无保证，消息可能被其中一方抢先消费）。实测若出现抢消息，需停用 OpenClaw 或换独立账号。

## 功能：命令清单自动补发（2025-08-15，用户需求「回复里带命令」选方案 2）

- 固定文案 `COMMAND_HELP`（`src/text.ts`，插件写死、不消耗模型），只列真正生效的命令
- 触发：每个 chat 的**首次互动**（文本/命令/语音拒识三条路径均覆盖）后自动补发一次
- 持久化：`GatewayState.helpSent`（migrate 自动回填旧状态文件）——重启不重发、跨会话只发一次
- `/help` 随时手动召唤同一清单；`/help` 作为首条消息时只发一份（router 展示后落盘标记，pipeline 自动补发跳过）
- 先落盘标记再发送：宁丢一次（可 /help 召回）不重复轰炸
- 测试：60 个全绿（新增 5 个 gateway 用例 + 1 个 state 用例）
