/**
 * 网关状态持久化（计划 W8：原子写 + 串行 save + schema 强校验 + 0600）。
 * 恰一次处理队列（计划 M3）与 outbox（at-least-once）同库。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { chmodSync, existsSync } from 'node:fs'
import path from 'node:path'

import type { GatewayState, OutboxEntry, PendingInbound } from './types.js'

export class StateCorruptError extends Error {
  constructor(message: string) { super(message); this.name = 'StateCorruptError' }
}

function emptyState(): GatewayState {
  return {
    version: 1,
    updatesBuffer: '',
    contextTokens: {},
    pendingQueue: [],
    executedCommands: [],
    outbox: {},
    chats: {},
    agentChats: {},
    nextIsNew: {},
    cancelled: {},
    sentSeq: {},
    helpSent: {},
  }
}

function validate(value: unknown): GatewayState {
  if (typeof value !== 'object' || value === null) throw new StateCorruptError('状态根不是对象')
  const state = value as Partial<GatewayState>
  if (state.version !== 1) throw new StateCorruptError(`状态版本不匹配: ${String(state.version)}`)
  for (const key of ['updatesBuffer', 'contextTokens', 'pendingQueue', 'executedCommands', 'outbox', 'chats', 'agentChats', 'nextIsNew', 'cancelled', 'sentSeq', 'helpSent'] as const) {
    const field = state[key]
    if (field === undefined) throw new StateCorruptError(`状态缺字段: ${key}`)
    if (key === 'updatesBuffer' && typeof field !== 'string') throw new StateCorruptError('updatesBuffer 非法')
    if (['contextTokens', 'agentChats', 'nextIsNew', 'cancelled', 'sentSeq', 'helpSent'].includes(key)) {
      if (typeof field !== 'object' || Array.isArray(field) || field === null) throw new StateCorruptError(`${key} 非法`)
    }
    if (!Array.isArray(field) && ['pendingQueue', 'executedCommands'].includes(key)) throw new StateCorruptError(`${key} 非法`)
    if (key === 'outbox' && typeof field !== 'object') throw new StateCorruptError('outbox 非法')
  }
  return state as GatewayState
}

export function loadGatewayState(filePath: string): GatewayState {
  try {
    if (!existsSync(filePath)) return emptyState()
    const raw = readFileSync(filePath, 'utf-8')
    return migrate(JSON.parse(raw))
  } catch (error) {
    if (error instanceof StateCorruptError) throw error
    // 文件损坏：宁可报错让用户处理，不静默重置（W8）
    throw new StateCorruptError(`状态文件不可读: ${String(error)}`)
  }
}

/**
 * 向后兼容迁移：旧版状态文件缺后来新增的字段时补默认值（绝不因字段演进拒绝加载，
 * 否则用户升级插件后网关静默失效——本次实测事故根因）。
 */
function migrate(value: unknown): GatewayState {
  if (typeof value !== 'object' || value === null) throw new StateCorruptError('状态根不是对象')
  const state = value as Record<string, unknown>
  if (state.version !== 1) throw new StateCorruptError(`状态版本不匹配: ${String(state.version)}`)
  const defaults = emptyState()
  for (const key of Object.keys(defaults) as Array<keyof GatewayState>) {
    if (state[key] === undefined) state[key] = defaults[key]
  }
  return validate(state)
}

/**
 * B15：chats 与 agentChats 双 Map 撕裂自修——以 chats 为权威重建反向映射，
 * 加载时调用一次（红队B P2 修复：加载路径此前漏调，现由 index.ts 构造 store 后显式调用；
 * applySwitchBinding 前也会调用兜底）。
 * @returns 是否实际修复了撕裂（true 时调用方应 save 落盘）
 */
export function selfHealBindings(store: GatewayStateStore): boolean {
  const { chats, agentChats } = store.state
  let changed = false
  for (const sessionId of Object.keys(agentChats)) {
    const chatId = agentChats[sessionId]
    if (chats[chatId] !== sessionId) {
      delete agentChats[sessionId]
      changed = true
    }
  }
  for (const [chatId, sessionId] of Object.entries(chats)) {
    if (agentChats[sessionId] !== chatId) {
      agentChats[sessionId] = chatId
      changed = true
    }
  }
  return changed
}

/** 串行化写（防并发撕裂）+ 原子替换（tmp+rename）+ 0600 */
export class GatewayStateStore {
  readonly state: GatewayState
  private saveTail: Promise<void> = Promise.resolve()

  constructor(private readonly filePath: string, initialState: GatewayState) {
    this.state = structuredClone(initialState)
    for (const entry of this.state.executedCommands) this.#seen.add(entry.split(':')[0])
    mkdirSync(path.dirname(filePath), { recursive: true })
  }

  save(): Promise<void> {
    // 快照后写，防保存期间被并发修改（计划 W8）
    const snapshot = structuredClone(this.state)
    const task = this.saveTail.then(async () => {
      const tmp = `${this.filePath}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
      writeFileSync(tmp, JSON.stringify(snapshot), 'utf-8')
      chmodSync(tmp, 0o600)
      renameSync(tmp, this.filePath)
    })
    this.saveTail = task.catch(() => undefined)
    return task
  }

  /** B3/B4：进程生命周期内的全量去重 Set（持久化 executedCommands 截断后仍防重放） */
  readonly #seen = new Set<string>()

  // ── 恰一次处理队列操作（计划 M3） ──

  enqueuePending(entries: PendingInbound[]): void {
    this.state.pendingQueue.push(...entries)
  }

  removePending(dedupeKey: string): void {
    this.state.pendingQueue = this.state.pendingQueue.filter((entry) => entry.dedupeKey !== dedupeKey)
  }

  /** 去重判断（W3/B3：内存全量 Set 兜底 + 持久化日志） */
  hasSeen(dedupeKey: string): boolean {
    return this.#seen.has(dedupeKey)
  }

  recordExecuted(dedupeKey: string, op: string): void {
    if (this.#seen.has(dedupeKey)) return
    this.#seen.add(dedupeKey)
    // B3：内存 Set 软上限 10 万（每键约 50 字节，超出只影响极端长寿进程的旧消息重放）
    if (this.#seen.size > 100_000) { /* 保留：内存 Set 与持久化日志都到上限后，接受最老消息可能重放（at-least-once 语义） */ }
    this.state.executedCommands.push(`${dedupeKey}:${op}`)
    if (this.state.executedCommands.length > 2000) this.state.executedCommands.splice(0, this.state.executedCommands.length - 2000)
  }

  // ── outbox ──

  setOutbox(chatId: string, chunks: string[]): void {
    this.state.outbox[chatId] = { chunks, next: 0, createdAt: new Date().toISOString() }
  }

  /**
   * 推进 outbox 游标（P2 引用身份校验）：entry 仍为当前才推进，否则返回 false——
   * 防止 drain 中 deliver() 的 setOutbox 整表替换导致跨代游标错位（调用方重读重试）。
   */
  advanceOutbox(chatId: string, expected: OutboxEntry): boolean {
    const current = this.state.outbox[chatId]
    if (current === undefined || current !== expected) return false
    current.next += 1
    if (current.next >= current.chunks.length) delete this.state.outbox[chatId]
    return true
  }

  clearOutbox(chatId: string): void { delete this.state.outbox[chatId] }

  // ── 收敛的原子写入方法（红队 D-P0-1：gateway 不得直接 mutate state） ──

  setUpdatesBuffer(value: string): void { this.state.updatesBuffer = value }
  setContextToken(chatId: string, token: string): void { this.state.contextTokens[chatId] = token }
  setSentSeq(chatId: string, seq: number): void { this.state.sentSeq[chatId] = seq }
  getSentSeq(chatId: string): number { return this.state.sentSeq[chatId] ?? 0 }
  unbindAgentChat(sessionId: string): void { delete this.state.agentChats[sessionId] }
  bindAgentChat(sessionId: string, chatId: string): void { this.state.agentChats[sessionId] = chatId }

  // ── chat → session 映射 ──

  setChatSession(chatId: string, sessionId: string): void { this.state.chats[chatId] = sessionId }
  getChatSession(chatId: string): string | undefined { return this.state.chats[chatId] }
  dropChat(chatId: string): void {
    delete this.state.chats[chatId]
    delete this.state.outbox[chatId]
    this.state.nextIsNew[chatId] = true // /new：下次强制新建（计划 O4）
  }
  isNextNew(chatId: string): boolean { return this.state.nextIsNew[chatId] === true }
  clearNextNew(chatId: string): void { delete this.state.nextIsNew[chatId] }

  setCancelled(chatId: string, cancelled: boolean): void {
    if (cancelled) this.state.cancelled[chatId] = true
    else delete this.state.cancelled[chatId]
  }
  isCancelled(chatId: string): boolean { return this.state.cancelled[chatId] === true }

  // ── 命令清单（每 chat 自动发一次，持久化防重启重发） ──

  markHelpSent(chatId: string): void { this.state.helpSent[chatId] = true }
  isHelpSent(chatId: string): boolean { return this.state.helpSent[chatId] === true }
}

// ── /切换聊天窗口 绑定操作（W27：单次 save 原子状态转换；W15 同会话唯一绑定） ──

export interface SwitchBindingInput {
  chatId: string
  targetSessionId: string
}

/**
 * 在同一 state 对象上完成「解除旧绑定 + 接管旧 chat + 建立新绑定」的全部变更，
 * 调用方随后一次 save() 原子落盘——无中间崩溃窗口。
 * @returns 被接管的旧 chatId（若有），其接管提示已入该 chat 的 outbox。
 */
export function applySwitchBinding(store: GatewayStateStore, input: SwitchBindingInput): string | undefined {
  const state = store.state
  const { chatId, targetSessionId } = input
  let takeoverNoticeTo: string | undefined

  // 1. 解除本 chat 的旧反向映射
  const oldSessionId = state.chats[chatId]
  if (oldSessionId !== undefined && state.agentChats[oldSessionId] === chatId) {
    delete state.agentChats[oldSessionId]
  }

  // 2. 同会话唯一绑定：目标已被其他 chat 持有 → 接管（W15）
  const previousOwner = state.agentChats[targetSessionId]
  if (previousOwner !== undefined && previousOwner !== chatId) {
    delete state.chats[previousOwner]
    delete state.outbox[previousOwner]
    state.outbox[previousOwner] = {
      chunks: ['该会话已被另一聊天窗口接管'],
      next: 0,
      createdAt: new Date().toISOString(),
    }
    takeoverNoticeTo = previousOwner
  }

  // 3. 建立新绑定
  state.chats[chatId] = targetSessionId
  state.agentChats[targetSessionId] = chatId
  delete state.nextIsNew[chatId]
  delete state.cancelled[chatId]
  delete state.outbox[chatId]
  return takeoverNoticeTo
}
