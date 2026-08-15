/**
 * 宿主（dsh）peer 依赖的类型桥接（dsh-weixin 同款做法：type-only 桥接，运行时自足）。
 * 类型保持宽松：真实契约以 P0 实测（p0-findings.md）为准，实现期在真实 profile 验证。
 */

declare module '@deepseek-ai/cordis' {
  export interface Context {
    get(name: string): unknown
    on(name: string, listener: (...args: any[]) => any): () => void
    effect(callback: () => (() => void) | void, label?: string): () => void
    provide(name: string, value: unknown): () => void
    logger?: { info?(message: string): void; error?(message: string): void; warn?(message: string): void }
    [key: string]: any
  }
}

declare module '@deepseek-ai/dsh-agent' {
  export interface Agent {
    id: unknown
    status: 'idle' | 'running' | string
    session: { id: unknown; events: Array<Record<string, any>> }
    cancel(source: { kind: 'user' }, options?: unknown): void
    followup(message: unknown): void
    steer(message: unknown): void
    inbox?: { nextStep: unknown[]; nextTurn: unknown[] }
    [key: string]: any
  }
  export interface AgentHandle {
    agent: Agent
    dispose(): Promise<void>
  }
  export interface ModelSelectionRef {
    current: { provider: string; model: string; reasoningEffort?: string }
    assembled: { provider: string; model: string; reasoningEffort?: string } | undefined
  }
}

declare module '@deepseek-ai/dsh-session' {
  export type SessionId = unknown & { __brand: 'SessionId' }
  export interface SessionEvent {
    type: string
    seq: number
    time: number
    data: Record<string, any>
  }
}

declare module '@deepseek-ai/dsh-llm' {
  export interface UserMessage {
    id?: unknown
    content: Array<{ type: string; text?: string; [key: string]: unknown }>
    source: { kind: 'user' }
  }
  export function createUserMessage(input: {
    content: Array<{ type: string; text: string }>
    source: { kind: 'user' }
  }): UserMessage
}

declare module '@deepseek-ai/dsh-agent-default-model' {}
declare module '@deepseek-ai/dsh-host-webserver' {}
declare module '@deepseek-ai/dsh-client-runtime' {}
declare module '@deepseek-ai/dsh-client-ui-slots' {}
declare module '@deepseek-ai/dsh-credentials' {}
// ⚠️ 宿主包：仅允许 import type {}；任何值 import 都会导致真实 profile 加载崩溃
declare module '@deepseek-ai/dsh-llm' {}

// ── /切换聊天窗口 依赖（W25 接线）：P0 实测 sessionQuery 服务存在且可 inject ──
declare module '@deepseek-ai/dsh-session-query' {
  export interface SessionTitleSnapshotLike { title?: string }
  export interface SessionQueryLike {
    listSessions(signal?: unknown): Promise<Array<{
      header: { id: unknown; createdAt: number | string; cwd?: string; delegationDepth?: number; origin?: string; [key: string]: unknown }
      live: boolean
      persisted: boolean
    }>>
    readTitleSnapshots(sessionIds: unknown[], signal?: unknown): Promise<Array<{
      sessionId?: unknown
      status?: 'fulfilled' | 'rejected' | string
      value?: { session?: unknown; title?: { title?: string } }
      snapshot?: SessionTitleSnapshotLike | null
    }>>
    readTitle(sessionId: unknown, signal?: unknown): Promise<SessionTitleSnapshotLike | undefined>
  }
}
