/**
 * 共享契约（防屎山拆分第 2-4 步的根基）：所有模块共用的类型与纯函数。
 * 各模块从本文件导入类型，杜绝「从 gateway 导入类型」的运行时环依赖。
 */
import type { InboundMessage } from './types.js'

export interface AgentHandle {
  sessionId: string
  status: 'idle' | 'running'
  dispose(): Promise<void>
  /** W21/P2-3：切换后 sentThroughSeq 基准 = flush + 遍历 events 取最大 event.seq（绝不读不存在的 session.seq） */
  maxEventSeq(): Promise<number>
}

/** dsh 适配层注入（harness.ts 实现；gateway 不直接 import dsh 包，保持可单测） */
export interface GatewayHarness {
  getLiveAgent(sessionId: string): AgentHandle | undefined
  resumeAgent(sessionId: string): Promise<AgentHandle>
  createAgent(input: { sessionId: string; cwd: string }): Promise<AgentHandle>
  followup(handle: AgentHandle, text: string): void
  cancel(handle: AgentHandle): void
  /** 装配层把 session/event 的 turn/end 映射过来：返回该会话最后一条 assistant 文本 */
  onTurnEnd(listener: (agentSessionId: string) => void): () => void
  flushAndExtract(agentSessionId: string, chatId: string, afterSeq: number): Promise<{ text: string; seq: number }>
  /** /切换聊天窗口（S2）：顶层会话目录 + 批量标题（标题 undefined 表示未命名/生成中） */
  listSessionTitles(): Promise<Array<{ sessionId: string; title: string | undefined; createdAt: number }>>
  /** /ls：列目录（fs 服务；全权限用户决策） */
  listDirectory(path: string): Promise<{ path: string; error?: string; entries: Array<{ name: string; dir: boolean }> }>
}


export interface GatewayLogger {
  info(message: string): void
  error(message: string): void
}


export interface GatewayConfig {
  allowedUsers: string[]
  allowedGroups: string[]
  workspace: string
  maxMessageChars: number
  permissionMode: 'full' | 'strict'
  retryDelayMs: number
  emptyPollDelayMs: number
  /** P1：媒体参数（media.ts 服务装配由 gateway 完成） */
  cdnBase: string
  maxMediaBytes: number
  /** 已校验（越界已回退默认）的收件根目录，'' 表示用默认 <workspace>/.wechat-inbox */
  inboxDir: string
  /** 校验基准来源（P3 健康面板上报）：registry 解析 / resolveWorkspace 结果 */
  workspaceBaseSource: 'registry' | 'resolved' | 'fs'
  /** P2：未绑定会话完成通知目标（'' 关闭）；weixin_send 工具兜底目标 */
  notifyChatId: string
  /** P2：未绑定会话 turn/end 时是否推完成通知（规则 B） */
  notifyOnTurnEnd: boolean
}


export interface TypingTicketProvider {
  getForUser(userId: string, contextToken?: string): Promise<string | undefined>
}


/** 白名单判定（计划 W2：群聊双条件；默认拒绝）——导出纯函数以便单测 */
export function isAllowedMessage(
  config: { allowedUsers: string[]; allowedGroups: string[] },
  message: InboundMessage,
): boolean {
  if (message.group) {
    return config.allowedGroups.includes(message.chatId) && config.allowedUsers.includes(message.userId)
  }
  return config.allowedUsers.includes(message.userId)
}


export interface ChatState {
  handle: AgentHandle
  sentThroughSeq: number
  processing: Promise<void>
}


// ── 模块间窄接口（打破 gateway ↔ 子模块环依赖：子模块只认接口，gateway 负责装配） ──

export interface SwitchChatResult {
  reply: string
  /** W15：被接管的旧 chat 需经 outbox at-least-once 补投接管提示 */
  takeoverNoticeTo?: string
}

/** 会话绑定服务（binding.ts 实现；pipeline/command-router 通过它访问 ChatState） */
export interface ChatBindingsHandle {
  /** 取或建该 chat 的活跃会话（live attach → resume → create 三级回退） */
  chat(chatId: string): Promise<ChatState>
  getState(chatId: string): ChatState | undefined
  /** 持久化当前绑定（store.state.chats） */
  currentSessionId(chatId: string): string | undefined
  /** W26：agentSessionId → chatId 反向查询（内存优先，持久化兜底） */
  chatIdOfSession(agentSessionId: string): string | undefined
  /** /new：断开绑定不销毁会话；下次消息强制新建 */
  unbindChat(chatId: string): Promise<string>
  /** /stop：取消运行中会话并推进投递进度 */
  stopChat(chatId: string): Promise<string>
  /** /切换聊天窗口：查目录匹配 → attach/resume → 锁内切换绑定 */
  switchByTitle(chatId: string, title: string): Promise<SwitchChatResult>
  /** P4：按 sessionId 直接切换（/switch N 编号命中路径；复用 applySwitchBinding 核心） */
  switchToSession(chatId: string, targetSessionId: string, displayTitle?: string): Promise<SwitchChatResult>
  dispose(): Promise<void>
}

/** 命令路由服务（command-router.ts 实现；pipeline 把 / 前缀消息交给它） */
export interface CommandRouterHandle {
  handle(chatId: string, text: string): Promise<void>
}

/** 投递服务（delivery.ts 实现；pipeline/command-router 通过它发消息） */
export interface DeliveryHandle {
  sendWithRetry(chatId: string, text: string): Promise<void>
  drainOutbox(chatId: string): Promise<void>
  /** P1：出站文件发送（与 weixin_send.filePath 共用唯一校验函数）；永不 throw */
  sendFile(chatId: string, filePath: string): Promise<SendFileResult>
  /** P2：通知直发通道（先 drain outbox 再直发；重试上限 3；失败上抛由调用方定文案） */
  push(chatId: string, text: string): Promise<void>
}

// ── P3 健康面板 ──

/**
 * 插件作用域健康快照（index.ts 持有，与 gateway 存在性无关；P3 起点即设计如此）。
 * 白名单字段：绝不含 chatId/sessionId/sentSeq/savedAt 等内部标识。
 */
export interface GatewayHealth {
  running: boolean
  startedAt: number | undefined
  lastPollAt: number | undefined
  lastInboundAt: number | undefined
  consecutivePollErrors: number
  boundChatCount: number
  outboxChatCount: number
  pendingCount: number
  credential: { hasToken: boolean }
  toolsAvailable: boolean
  workspaceBaseSource: 'registry' | 'resolved' | 'fs' | undefined
  startFailure: string | undefined
}

/** pipeline 活动上报类型（poll 成功/失败计数、消息时间戳） */
export type PipelineActivity = 'poll-ok' | 'poll-error' | 'inbound'

// ── P2 主动通知 ──

/** weixin_send 工具运行时句柄（gateway 提供；工具 execute 时经可变引用解引用） */
export interface WeixinToolTarget {
  readonly aborted: boolean
  chatIdOfSession(sessionId: string): string | undefined
  readonly notifyChatId: string
  push(chatId: string, text: string): Promise<void>
  sendFile(chatId: string, filePath: string, caption?: string): Promise<SendFileResult>
  /** pushedDuringTurn：本 turn 内工具已推过的目标（规则 B 去重）；onTurnEnd 末尾清空 */
  notePushed(chatId: string): void
  wasPushed(chatId: string): boolean
  clearPushed(): void
}

// ── P1 媒体 ──

export interface InboundMediaFailure { name: string; reason: string }
export interface InboundMediaResult { paths: string[]; failures: InboundMediaFailure[] }

export interface SendFileResult {
  ok: boolean
  fileName?: string
  size?: number
  error?: string
}

/** 媒体服务窄接口（media.ts MediaService 实现；pipeline 入站下载 + delivery/命令出站共用） */
export interface MediaHandle {
  processInbound(items: InboundMessage['items'], dedupeKey: string): Promise<InboundMediaResult>
  sendFile(chatId: string, filePath: string, caption?: string): Promise<SendFileResult>
}

/** 通用信号量（P1：全局处理限额器(8) 与下载信号量(3) 共用语义；finally 恒释放由调用方保证） */
export class Semaphore {
  #active = 0
  readonly #waiters: Array<() => void> = []

  constructor(readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.#active < this.limit) {
      this.#active += 1
      return () => this.#release()
    }
    await new Promise<void>((resolve) => this.#waiters.push(resolve))
    this.#active += 1
    return () => this.#release()
  }

  #release(): void {
    this.#active -= 1
    this.#waiters.shift()?.()
  }
}


/** 统一 sleep（abort 安全） */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
  })
}
