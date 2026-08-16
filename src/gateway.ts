/**
 * 微信网关装配（编排模块，防屎山拆分后仅剩装配与生命周期）：
 *   - 组件装配：Delivery（投递）/ ChatBindings（会话绑定）/ CommandRouter（命令）/ Pipeline（恰一次管线）
 *   - 启动恢复：contextTokens → 反向映射 → 待处理队列 → outbox → 后台轮询
 *   - 收尾：abort → notifyStop → 管线 flush → turn/end 注销 → 落盘 → 绑定释放
 *   - typing ticket 缓存（唯一残留的客户端交互杂务，TYPING_TICKET_MAX_TTL_MS 内随机刷新）
 */
import { ILinkError, type ILinkClient } from './protocol.js'
import { GatewayStateStore } from './state.js'
import type {
  GatewayConfig, GatewayHarness, GatewayHealth, GatewayLogger, PipelineActivity, TypingTicketProvider, WeixinToolTarget,
} from './contracts.js'
import { Delivery } from './delivery.js'
import { ChatBindings } from './binding.js'
import { CommandRouter } from './command-router.js'
import { Pipeline } from './pipeline.js'
import { MediaService } from './media.js'
import type { InboundMessage } from './types.js'

export type { AgentHandle, GatewayConfig, GatewayHarness, GatewayLogger } from './contracts.js'
export { isAllowedMessage } from './contracts.js'

/** P6-22：typing ticket 缓存 TTL 上限（24h 内随机刷新） */
const TYPING_TICKET_MAX_TTL_MS = 24 * 60 * 60 * 1000
/** P3.1：-14 连续次数阈值（≥3 判为令牌过期，非偶发） */
const STALE_TOKEN_THRESHOLD = 3
/** P3.1：-14 健康降级文案（与 tools.ts 的 -14 文案同源语义，不同受众：健康面板用户） */
const STALE_TOKEN_HEALTH_TEXT = '微信会话令牌过期（-14），请在本机浏览器打开 /mobile-remote-weixin/login 重新扫码'


export class WeixinGateway {
  readonly #client: ILinkClient
  readonly #store: GatewayStateStore
  readonly #config: GatewayConfig
  readonly #harness: GatewayHarness
  readonly #log: GatewayLogger
  readonly #typing: TypingTicketProvider
  readonly #abort = new AbortController()
  /** B16：turn/end 监听 disposer（dispose 时注销，防 listenerMap 泄漏） */
  #disposeTurnEnd: () => void = () => {}
  readonly #bindings: ChatBindings
  readonly #delivery: Delivery
  readonly #commands: CommandRouter
  readonly #pipeline: Pipeline
  readonly #media: MediaService
  readonly #typingTickets = new Map<string, { ticket: string; nextFetchAt: number }>()
  /** P2：本 turn 内 weixin_send 已推过的目标（规则 B 去重；onTurnEnd 处理末尾清空） */
  readonly #pushedDuringTurn = new Set<string>()
  /** P2：weixin_send 工具运行时句柄（构造时可用；dispose 时置回 undefined） */
  readonly #toolTargetRef: { current: WeixinToolTarget | undefined }
  /** P3：插件作用域健康对象（index.ts 持有；本类只写 running/活动字段） */
  readonly #health: GatewayHealth | undefined
  /** P3.1：连续 -14（会话令牌过期）计数（≥3 次 → 健康面板降级并提示重新扫码） */
  #stalePollErrors = 0

  constructor(input: {
    client: ILinkClient
    store: GatewayStateStore
    config: GatewayConfig
    harness: GatewayHarness
    typing: TypingTicketProvider
    logger: GatewayLogger
    /** P1：媒体下载测试注入（默认走全局 fetch） */
    mediaFetchImpl?: typeof globalThis.fetch
    /** P2：weixin_send 工具句柄注入点（index.ts 持有，harness.setup 经它解引用） */
    toolTarget?: { current: WeixinToolTarget | undefined }
    /** P3：健康快照载体（可选；缺省时活动上报为 no-op） */
    health?: GatewayHealth
  }) {
    this.#client = input.client
    this.#store = input.store
    this.#config = input.config
    this.#harness = input.harness
    this.#typing = input.typing
    this.#log = input.logger
    this.#health = input.health
    this.#toolTargetRef = input.toolTarget ?? { current: undefined }
    // 恢复客户端上下文
    for (const [chatId, token] of Object.entries(this.#store.state.contextTokens)) {
      this.#client.setContextToken(chatId, token)
    }
    this.#bindings = new ChatBindings({
      store: this.#store,
      harness: this.#harness,
      config: { workspace: this.#config.workspace },
      log: this.#log,
    })
    this.#media = new MediaService({
      client: this.#client,
      cdnBase: this.#config.cdnBase,
      workspace: this.#config.workspace,
      inboxDir: this.#config.inboxDir,
      maxMediaBytes: this.#config.maxMediaBytes,
      signal: this.#abort.signal,
      log: this.#log,
      fetchImpl: input.mediaFetchImpl,
    })
    this.#delivery = new Delivery({
      client: this.#client,
      store: this.#store,
      harness: this.#harness,
      media: this.#media,
      config: { maxMessageChars: this.#config.maxMessageChars, retryDelayMs: this.#config.retryDelayMs },
      log: this.#log,
      signal: this.#abort.signal,
      getSentThroughSeq: (chatId) => this.#bindings.getState(chatId)?.sentThroughSeq ?? 0,
      setSentThroughSeq: (chatId, seq) => {
        const state = this.#bindings.getState(chatId)
        if (state !== undefined) state.sentThroughSeq = seq
      },
    })
    this.#commands = new CommandRouter({
      harness: this.#harness,
      bindings: this.#bindings,
      config: { workspace: this.#config.workspace },
      reply: (chatId, text) => this.#delivery.sendWithRetry(chatId, text),
      typing: (chatId, userId) => this.#maybeTyping(chatId, userId, true),
      drainOutbox: (chatId) => this.#delivery.drainOutbox(chatId),
      markHelpShown: (chatId) => this.#markHelpShown(chatId),
      sendFile: (chatId, filePath) => this.#media.sendFile(chatId, filePath),
    })
    this.#pipeline = new Pipeline({
      client: this.#client,
      store: this.#store,
      harness: this.#harness,
      config: this.#config,
      log: this.#log,
      signal: this.#abort.signal,
      bindings: this.#bindings,
      commands: this.#commands,
      delivery: this.#delivery,
      media: this.#media,
      typing: (chatId, userId) => this.#maybeTyping(chatId, userId, true),
      onActivity: (activity, detail) => this.#recordActivity(activity, detail),
    })
    // P2：weixin_send 工具句柄（构造即回填；dispose 置 undefined；aborted 为动态 getter）
    const self = this
    this.#toolTargetRef.current = {
      get aborted() { return self.#abort.signal.aborted },
      chatIdOfSession: (sessionId) => this.#bindings.chatIdOfSession(sessionId),
      notifyChatId: this.#config.notifyChatId,
      push: (chatId, text) => this.#delivery.push(chatId, text),
      sendFile: (chatId, filePath, caption) => this.#media.sendFile(chatId, filePath, caption),
      notePushed: (chatId) => { this.#pushedDuringTurn.add(chatId) },
      wasPushed: (chatId) => this.#pushedDuringTurn.has(chatId),
      clearPushed: () => { this.#pushedDuringTurn.clear() },
    }
  }

  get aborted(): boolean { return this.#abort.signal.aborted }

  async start(): Promise<void> {
    if (this.#health !== undefined) this.#health.startedAt = Date.now()
    this.#client.updatesBuffer = this.#store.state.updatesBuffer
    this.#disposeTurnEnd = this.#harness.onTurnEnd((agentSessionId) => {
      // W26：内存未命中回退持久化反向映射；快照配对（W29）
      const chatId = this.#bindings.chatIdOfSession(agentSessionId)
      if (chatId !== undefined) {
        // 规则 A：绑定会话——turn 输出已无条件投递，不补通知
        void this.#delivery.deliver(chatId, agentSessionId)
          .catch((error) => { if (!this.#abort.signal.aborted) this.#log.error(`投递失败(${chatId}): ${String(error)}`) })
          .finally(() => this.#pushedDuringTurn.clear())
        return
      }
      // 规则 B：未绑定会话 + notifyOnTurnEnd + notifyChatId → 完成通知（末尾清空去重集）
      void this.#notifyCompletion(agentSessionId)
        .catch((error) => { if (!this.#abort.signal.aborted) this.#log.error(`完成通知失败: ${String(error)}`) })
    })
    await this.#client.notifyStart()
    // 崩溃恢复：先 drain 本地队列（未处理的继续处理），再回游标接新（计划 M3）
    if (this.#store.state.pendingQueue.length > 0) {
      this.#log.info(`崩溃恢复：续处理 ${this.#store.state.pendingQueue.length} 条待处理消息`)
    }
    await this.#pipeline.drainPendingQueue()
    if (Object.keys(this.#store.state.outbox).length > 0) {
      this.#log.info(`崩溃恢复：续发 ${Object.keys(this.#store.state.outbox).length} 个 chat 的 outbox`)
    }
    await this.#delivery.drainStoredOutbox()
    this.#pipeline.startPolling()
    if (this.#health !== undefined) this.#health.running = true
  }

  /** 规则 B：未绑定会话完成通知（pushedDuringTurn 去重 + 末尾清空；推送不产生 agent turn） */
  async #notifyCompletion(agentSessionId: string): Promise<void> {
    const { notifyChatId, notifyOnTurnEnd } = this.#config
    try {
      if (!notifyOnTurnEnd || notifyChatId === '') return
      if (this.#pushedDuringTurn.has(notifyChatId)) return
      const titles = await this.#harness.listSessionTitles().catch(() => [])
      const title = titles.find((entry) => entry.sessionId === agentSessionId)?.title
      const label = title === undefined || title === '' ? agentSessionId.slice(0, 8) : title
      await this.#delivery.push(notifyChatId, `✅ 任务完成：会话「${label}」`)
    } finally {
      this.#pushedDuringTurn.clear()
    }
  }

  async dispose(): Promise<void> {
    this.#abort.abort()
    this.#toolTargetRef.current = undefined
    if (this.#health !== undefined) this.#health.running = false
    await this.#client.notifyStop().catch(() => undefined)
    // B6/B12：等待 in-flight 处理 settle（未处理的 pendingQueue 保留，下次启动 drain 续处理）
    await this.#pipeline.flush()
    this.#disposeTurnEnd()
    await this.#store.save().catch(() => undefined)
    await this.#bindings.dispose()
  }

  /** @internal 测试入口：直接处理一条消息（跳过轮询层） */
  async processForTest(message: InboundMessage): Promise<void> {
    await this.#pipeline.processForTest(message)
  }

  /** P3：健康快照的活动字段（护栏：上报异常只记日志）。
   * -14 连续 3 次（会话令牌过期，SDK 暂停 1h）→ running=false + 提示重新扫码；
   * 恢复（poll-ok）自动复位——令牌轮换/自愈后无需手动干预。 */
  #recordActivity(activity: PipelineActivity, detail?: unknown): void {
    try {
      if (this.#health === undefined) return
      this.#health.lastPollAt = Date.now()
      if (activity === 'poll-ok') {
        this.#health.consecutivePollErrors = 0
        this.#stalePollErrors = 0
        if (this.#health.startFailure === STALE_TOKEN_HEALTH_TEXT) {
          this.#health.startFailure = undefined
          this.#health.running = true
        }
      }
      if (activity === 'poll-error') {
        this.#health.consecutivePollErrors += 1
        if (detail instanceof ILinkError && detail.serverCode === '-14') {
          this.#stalePollErrors += 1
          if (this.#stalePollErrors >= STALE_TOKEN_THRESHOLD) {
            this.#health.running = false
            this.#health.startFailure = STALE_TOKEN_HEALTH_TEXT
          }
        }
      }
      if (activity === 'inbound') this.#health.lastInboundAt = Date.now()
    } catch (error) {
      try { this.#log.error(`健康上报异常（忽略）: ${String(error)}`) } catch { /* 忽略 */ }
    }
  }

  /** P3：实时计数快照（/health 端点每次请求时读取；不含任何内部标识） */
  healthSnapshot(): { boundChatCount: number; outboxChatCount: number; pendingCount: number } {
    return {
      boundChatCount: Object.keys(this.#store.state.chats).length,
      outboxChatCount: Object.keys(this.#store.state.outbox).length,
      pendingCount: this.#store.state.pendingQueue.length,
    }
  }

  /** /help 已展示清单：落盘 helpSent 标记（不发送，防与 pipeline 自动补发重复） */
  async #markHelpShown(chatId: string): Promise<void> {
    this.#store.markHelpSent(chatId)
    await this.#store.save()
  }

  async #maybeTyping(chatId: string, userId: string, typing: boolean): Promise<void> {
    const cached = this.#typingTickets.get(userId)
    const now = Date.now()
    let ticket = cached?.ticket
    if (ticket === undefined || now >= (cached?.nextFetchAt ?? 0)) {
      try {
        ticket = await this.#typing.getForUser(chatId, this.#client.contextTokens.get(chatId))
        if (ticket !== undefined && ticket !== '') {
          this.#typingTickets.set(userId, { ticket, nextFetchAt: now + Math.random() * TYPING_TICKET_MAX_TTL_MS })
        }
      } catch {
        ticket = undefined // 计划 S5：失效降级为不发 typing
      }
    }
    if (ticket === undefined) return
    try { await this.#client.sendTyping(chatId, typing, ticket, this.#abort.signal) } catch { /* 忽略 */ }
  }
}
