/**
 * 投递模块（防屎山拆分第一步，原 gateway.#deliver 职责）：
 * turn/end 触发 → flush 提取 → markdown 过滤分块 → outbox at-least-once → 发送重试。
 * 通过窄接口依赖注入，不持有 gateway 引用。
 */
import { ILinkError, type ILinkClient } from './protocol.js'
import { GatewayStateStore } from './state.js'
import { extractSendFileLines, filterMarkdown, splitText } from './text.js'
import type { GatewayLogger, MediaHandle, SendFileResult } from './contracts.js'
import { sleep } from './contracts.js'
import path from 'node:path'

/** 投递所需的 harness 窄接口（与 gateway.GatewayHarness 结构兼容，避免环依赖） */
export interface DeliveryHarness {
  flushAndExtract(agentSessionId: string, chatId: string, afterSeq: number): Promise<{ text: string; seq: number }>
}

/** 单条消息最大重试次数（防无限重试霸占 outbox） */
export const MAX_SEND_RETRIES = 10
/** P2：通知直发重试上限（失败上抛，由工具/规则 B 定文案） */
export const NOTIFY_MAX_RETRIES = 3

export interface DeliveryConfig {
  maxMessageChars: number
  retryDelayMs: number
}

export interface DeliveryDeps {
  client: ILinkClient
  store: GatewayStateStore
  harness: DeliveryHarness
  media: MediaHandle
  config: DeliveryConfig
  log: GatewayLogger
  signal: AbortSignal
  /** ChatState 进度访问回调（ChatState 归属 binding 模块，delivery 不直接持有） */
  getSentThroughSeq(chatId: string): number
  setSentThroughSeq(chatId: string, seq: number): void
}

export class Delivery {
  constructor(private readonly deps: DeliveryDeps) {}

  /**
   * 投递一条会话回复（计划 D4/S4）：
   * - 持久化绑定判据 + 快照配对校验（切走即丢弃）
   * - cancelled（/stop）后丢弃
   * - 文本入 outbox 与进度推进同一次 save 原子落盘（B7/B13）
   */
  async deliver(chatId: string, agentSessionId?: string): Promise<void> {
    const { store, harness, config, log, signal } = this.deps
    // W3/W29：以持久化 state.chats 为判据，快照配对校验——切走即丢弃
    if (agentSessionId !== undefined && store.state.chats[chatId] !== agentSessionId) return
    if (store.isCancelled(chatId)) {
      store.clearOutbox(chatId)
      store.setCancelled(chatId, false)
      await store.save()
      return
    }
    const afterSeq = this.deps.getSentThroughSeq(chatId)
    const { text: rawText, seq } = await harness.flushAndExtract(agentSessionId ?? store.state.chats[chatId] ?? '', chatId, afterSeq)
    // P1：解析并剥离 [[send-file:路径]] 行——协议字样绝不发给用户（空路径行剔除并记日志）
    const { text, files, invalid } = extractSendFileLines(rawText)
    if (invalid > 0) log.error(`[[send-file]] 路径为空，已剔除 ${invalid} 行`)
    if (text === '' && files.length === 0) {
      // B13：空文本也持久化进度（重启后不重扫）
      if (seq > afterSeq) {
        this.deps.setSentThroughSeq(chatId, seq)
        store.setSentSeq(chatId, seq)
        await store.save()
      }
      return
    }
    const filtered = filterMarkdown(text)
    const chunks = filtered === '' ? [] : splitText(filtered, config.maxMessageChars)
    // B7：文本入 outbox 与进度推进同一次 save 原子落盘（纯文件回复：无 chunk，仅推进进度）
    if (chunks.length > 0) store.setOutbox(chatId, chunks)
    this.deps.setSentThroughSeq(chatId, seq)
    store.setSentSeq(chatId, seq)
    await store.save()
    log.info(`投递: chat=${chatId} chunks=${chunks.length} files=${files.length}`)
    await this.drainOutbox(chatId)
    // P1：文本之后逐文件上传发送（caption 语义：先文后媒体）；失败只记日志（不重发、不轰炸）
    // 红队A P2：日志只记文件名与原因，不记原始路径（路径不进日志）
    for (const file of files) {
      const result = await this.deps.media.sendFile(chatId, file)
      if (!result.ok) log.error(`回复文件发送失败: ${path.basename(file)}: ${result.error ?? '未知错误'}`)
    }
  }

  /** P1：出站文件发送（/send 与 weixin_send.filePath 双入口共用唯一校验函数）；永不 throw */
  async sendFile(chatId: string, filePath: string): Promise<SendFileResult> {
    return this.deps.media.sendFile(chatId, filePath)
  }

  /** 崩溃恢复：续发所有 chat 的 outbox（at-least-once） */
  async drainStoredOutbox(): Promise<void> {
    const { store, signal } = this.deps
    for (const chatId of Object.keys(store.state.outbox)) {
      if (signal.aborted) return
      await this.drainOutbox(chatId)
    }
  }

  /** P2：per-chat drain 重入互斥——并发 drain 串行化（后到者等先到者完成，不双发 chunk） */
  readonly #draining = new Map<string, Promise<void>>()

  async drainOutbox(chatId: string): Promise<void> {
    const active = this.#draining.get(chatId)
    if (active !== undefined) {
      await active
      return
    }
    const task = this.#drainLoop(chatId).finally(() => this.#draining.delete(chatId))
    this.#draining.set(chatId, task)
    await task
  }

  async #drainLoop(chatId: string): Promise<void> {
    const { store, signal } = this.deps
    while (true) {
      // P3-12：/stop 已清空 outbox 时立即停止（打断发送重试）
      if (store.isCancelled(chatId) && store.state.outbox[chatId] === undefined) return
      const entry = store.state.outbox[chatId]
      if (entry === undefined) return
      const chunk = entry.chunks[entry.next]
      if (chunk === undefined) return
      await this.sendWithRetry(chatId, chunk)
      if (signal.aborted) return
      // P2：引用身份校验——entry 已被 deliver() 的 setOutbox 替换则重读重试，绝不跨代推进
      if (!store.advanceOutbox(chatId, entry)) continue
      await store.save()
    }
  }

  /**
   * P2 通知直发通道（weixin_send 文本与规则 B 共用）：
   * 先 drain 该 chat 的 outbox（防通知插在回复块之间），再直发；重试上限 3，失败上抛。
   */
  async push(chatId: string, text: string): Promise<void> {
    const { client, config, signal } = this.deps
    await this.drainOutbox(chatId)
    let attempts = 0
    while (!signal.aborted) {
      try {
        await client.sendText(chatId, text, signal)
        return
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof ILinkError && !error.retryable) throw error
        attempts += 1
        if (attempts >= NOTIFY_MAX_RETRIES) throw error
        await sleep(config.retryDelayMs, signal)
      }
    }
  }

  async sendWithRetry(chatId: string, text: string): Promise<void> {
    const { client, config, log, signal } = this.deps
    let attempts = 0
    while (!signal.aborted) {
      try {
        await client.sendText(chatId, text, signal)
        return
      } catch (error) {
        if (signal.aborted) return
        // D-P3：不可重试错误（4xx）不进入重试循环
        if (error instanceof ILinkError && !error.retryable) {
          log.error(`发送失败（不可重试）: ${String(error)}`)
          return
        }
        attempts += 1
        if (attempts >= MAX_SEND_RETRIES) {
          log.error(`发送失败（已达 ${MAX_SEND_RETRIES} 次重试上限，放弃）: ${String(error)}`)
          return
        }
        log.error(`发送失败，重试(${attempts}/${MAX_SEND_RETRIES}): ${String(error)}`)
        await sleep(config.retryDelayMs, signal)
      }
    }
  }
}

