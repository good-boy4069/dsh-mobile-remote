/**
 * dsh 微信远程控制插件行（计划 D1 落地）。
 * inject 硬依赖：agents / agentDefaultModel / webServer（P0 实测全部存在）。
 * 凭证：登录 token 存 dsh credentials 服务（单值 ref）；环境变量可覆盖。
 */
import { homedir } from 'node:os'
import path from 'node:path'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { renameSync } from 'node:fs'

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-llm'

import { WeixinGateway } from './gateway.js'
import { createGatewayHarness } from './harness.js'
import { createLoginRoute } from './web-route.js'
import { GatewayStateStore, loadGatewayState, selfHealBindings } from './state.js'
import { validateInboxDir } from './media.js'
import { registerWeixinSendTool } from './tools.js'
import { FileLogger, defaultLogPath } from './file-logger.js'
import type { GatewayHealth, WeixinToolTarget } from './contracts.js'
import type { GatewayState } from './types.js'
import { ILinkClient } from './protocol.js'
import { DEFAULT_API_BASE } from './types.js'

export const name = 'mobile-remote-weixin'
export const inject = ['agents', 'agentDefaultModel', 'webServer', 'sessionQuery', 'attachments'] as const

export interface Config {
  tokenEnv: string
  apiBase: string
  cdnBase: string
  allowedUsers: string[]
  allowedGroups: string[]
  workspace: string
  maxMessageChars: number
  maxMediaBytes: number
  permissionMode: string
  /** @deprecated 红队B P2：死配置（无消费方）。schema 保留以免旧配置报错，但不再宣传。 */
  replyProgressMessages: boolean
  retryDelayMs: number
  emptyPollDelayMs: number
  statePath: string
  /** P1：入站媒体收件根目录（'' 用默认 <workspace>/.wechat-inbox；越界自动回退默认并警告） */
  inboxDir: string
  /** P2：weixin_send 工具总开关（默认开；tools 服务缺失时静默降级） */
  enableWeixinSendTool: boolean
  /** P2：未绑定会话完成通知目标（'' 关闭）；weixin_send 兜底目标 */
  notifyChatId: string
  /** P2：未绑定会话 turn/end 时是否推完成通知（规则 B，默认关） */
  notifyOnTurnEnd: boolean
  /** P3：日志目录（'' 默认与 state 文件同目录，gateway.log 1MB 轮转） */
  logDir: string
}

export const Config: z<Config> = z.object({
  tokenEnv: z.string().default('WEIXIN_BOT_TOKEN'),
  apiBase: z.string().default(DEFAULT_API_BASE),
  cdnBase: z.string().default('https://novac2c.cdn.weixin.qq.com/c2c'),
  allowedUsers: z.array(String).default([]),
  allowedGroups: z.array(String).default([]),
  workspace: z.string().default(''),
  maxMessageChars: z.number().min(100).max(10_000).default(3_500),
  maxMediaBytes: z.number().min(1_024).max(512 * 1024 * 1024).default(100 * 1024 * 1024),
  permissionMode: z.string().default('full'),
  replyProgressMessages: z.boolean().default(false),
  retryDelayMs: z.number().min(100).default(5_000),
  emptyPollDelayMs: z.number().min(10).default(250),
  statePath: z.string().default(''),
  inboxDir: z.string().default(''),
  enableWeixinSendTool: z.boolean().default(true),
  notifyChatId: z.string().default(''),
  notifyOnTurnEnd: z.boolean().default(false),
  logDir: z.string().default(''),
})

interface StoredCredential {
  token: string
  accountId: string
  apiBase: string
  userId?: string
  savedAt: string
}

interface CredentialService {
  resolve(ref: string): Promise<{ value: string } | undefined>
  set(ref: string, value: string): Promise<void>
  unset(ref: string): Promise<void>
}

interface WorkspaceRegistryLike {
  resolveByPath(path: string): Promise<{ path?: string } | undefined>
  list(): Array<{ path?: string; title?: string }>
}

/**
 * 解析微信新会话的默认工作区（用户需求：自动选 dsh 当前工作区）。
 * 优先级（红队 C#8a）：WEIXIN_DSH_WORKSPACE 环境变量 > config.workspace（显式配置）
 *        > workspaceRegistry 首个工作区（dsh UI 当前列表第一）> 进程 cwd。
 * @returns workspace 与校验基准来源（P1 R14：健康面板上报 workspaceBaseSource）
 * 导出供测试（§9 组 3 基准链三态断言）；生产只经 startGateway 调用。
 */
export async function resolveWorkspace(config: Config, registry: WorkspaceRegistryLike | undefined): Promise<{ workspace: string; source: 'registry' | 'resolved' | 'fs' }> {
  // 优先级（红队 C#8a）：环境变量 > 显式配置 > registry 首个工作区 > 进程 cwd
  const envWorkspace = process.env.WEIXIN_DSH_WORKSPACE?.trim()
  if (envWorkspace) {
    if (registry !== undefined) {
      try {
        const resolved = await registry.resolveByPath(envWorkspace)
        if (resolved?.path) return { workspace: resolved.path, source: 'registry' }
      } catch { /* 降级 */ }
    }
    return { workspace: envWorkspace, source: 'resolved' }
  }
  const configured = config.workspace?.trim()
  if (configured) return { workspace: configured, source: 'resolved' }
  if (registry !== undefined) {
    try {
      const first = registry.list()[0]
      if (first?.path) return { workspace: first.path, source: 'registry' }
    } catch { /* 降级 */ }
  }
  return { workspace: process.cwd(), source: 'fs' }
}

function defaultStateDir(): string {
  const home = process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
  return path.join(home, 'mobile-remote-weixin')
}

/**
 * 凭据自管回退文件（与 credentials 服务双写，防条目丢失后网关静默失效）：
 * credentials 服务条目缺失时从这里恢复，保证 dsh web 重启后扫码结果仍可用。
 */
export async function readCredentialFallback(filePath: string): Promise<StoredCredential | undefined> {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && typeof (parsed as Record<string, unknown>).token === 'string') {
      return parsed as StoredCredential
    }
    return undefined
  } catch {
    return undefined // 不存在/损坏：静默降级（首次登录前属正常状态）
  }
}

/** 原子写入（tmp + rename）且 0600，与 state.ts 同款持久化纪律 */
export async function writeCredentialFallback(filePath: string, value: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}`
  await writeFile(tmp, value, { mode: 0o600 })
  await rename(tmp, filePath)
}

/**
 * P3.1 凭据轮换判定（2026-08-16 现场事故修复）：运行中重新扫码拿到新令牌时，
 * 旧客户端必须被替换——否则旧令牌过期（-14）后新消息永远进不来。
 * previous 为 undefined（如 env 令牌启动的网关）也视为需要轮换。
 */
export function shouldRotateCredential(previous: { token: string } | undefined, next: { token: string }): boolean {
  return previous === undefined || previous.token !== next.token
}

/** P3：网关启动失败五分支原因（health.startFailure 文案；测试逐分支断言） */
export type StartFailureKind = 'no-credential' | 'empty-allowlist' | 'corrupt-state' | 'client-construction' | 'start-throw'

export function startFailureReason(kind: StartFailureKind, detail?: string): string {
  const suffix = detail === undefined || detail === '' ? '' : `（${detail}）`
  switch (kind) {
    case 'no-credential':
      // 文案必须含扫码地址（登录页入口）
      return `未配置微信凭据——请在本机浏览器打开 /mobile-remote-weixin/login 扫码登录${suffix}`
    case 'empty-allowlist':
      return `白名单为空，网关不启动（防止任何人使用 bot）${suffix}`
    case 'corrupt-state':
      return `状态文件损坏，已备份并重建${suffix}`
    case 'client-construction':
      return `微信客户端构造失败${suffix}`
    case 'start-throw':
      return `网关启动失败${suffix}`
  }
}

export async function apply(ctx: Context, config: Config): Promise<void> {
  const credentials = ctx.get('credentials') as CredentialService | undefined
  const sessions = ctx.get('sessions') as { flush(session: unknown): Promise<boolean> } | undefined
  const workspaceRegistry = ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
  const agentDefaultModel = ctx.agentDefaultModel
  const agents = ctx.agents
  const webServer = ctx.webServer

  if (sessions === undefined) {
    ctx.logger?.error?.('[mobile-remote-weixin] sessions 服务缺失')
    return
  }

  const statePath = config.statePath || path.join(defaultStateDir(), 'gateway-state.json')
  const credentialFallbackPath = path.join(defaultStateDir(), 'credential.json')
  const credentialRef = 'MOBILE_REMOTE_WEIXIN_ACCOUNT' // C3：POSIX shell 标识符（冒号/连字符会被凭据服务拒绝）

  let gateway: WeixinGateway | undefined
  let activeCredential: StoredCredential | undefined
  // P2：weixin_send 工具句柄（可变引用：harness.setup 与全局注册都经它解引用；gateway 构造回填）
  const toolTargetRef: { current: WeixinToolTarget | undefined } = { current: undefined }
  // P3：插件作用域健康快照（与 gateway 存在性无关；白名单字段，绝不含内部标识）
  const health: GatewayHealth = {
    running: false,
    startedAt: undefined,
    lastPollAt: undefined,
    lastInboundAt: undefined,
    consecutivePollErrors: 0,
    boundChatCount: 0,
    outboxChatCount: 0,
    pendingCount: 0,
    credential: { hasToken: false },
    toolsAvailable: ctx.get('tools') !== undefined,
    workspaceBaseSource: undefined,
    startFailure: undefined,
  }
  // P3：文件日志（目录默认与 state 同目录；logDir 可覆盖；tee 到 ctx.logger）
  const logPath = config.logDir.trim() === '' ? defaultLogPath(statePath) : path.join(config.logDir, 'gateway.log')
  const fileLogger = new FileLogger({
    filePath: logPath,
    tee: {
      info: (message) => ctx.logger?.info?.(`[mobile-remote-weixin] ${message}`),
      error: (message) => ctx.logger?.error?.(`[mobile-remote-weixin] ${message}`),
    },
  })

  // 红队B P2：在途守卫——startGateway 有多个 await 窗口，扫码确认等路径可在启动期间再次触发，
  // 双 gateway/双轮询窄竞态靠「在途 Promise 复读」杜绝（失败后允许重试）。
  let starting: Promise<void> | undefined
  const startGateway = (): Promise<void> => {
    if (gateway !== undefined) return Promise.resolve()
    if (starting !== undefined) return starting
    const task = (async () => {
      await startGatewayOnce()
    })().finally(() => { starting = undefined })
    starting = task
    return task
  }

  const startGatewayOnce = async (): Promise<void> => {
    health.startFailure = undefined
    const environmentToken = process.env[config.tokenEnv]?.trim()
    let credential = activeCredential
    if (credential === undefined && credentials !== undefined) {
      const stored = await credentials.resolve(credentialRef).catch(() => undefined)
      if (stored !== undefined) {
        try { credential = JSON.parse(stored.value) as StoredCredential } catch { credential = undefined }
      }
    }
    // 冗余恢复：凭据服务条目丢失时回退自管文件（防重启后网关静默失效——实测事故）
    if (credential === undefined) {
      credential = await readCredentialFallback(credentialFallbackPath)
    }
    const token = environmentToken || credential?.token
    health.credential.hasToken = token !== undefined && token !== ''
    if (token === undefined || token === '') {
      // 分支 1/5：无凭据（文案含扫码地址）
      const reason = startFailureReason('no-credential')
      health.startFailure = reason
      ctx.logger?.error?.(`[mobile-remote-weixin] ${reason}`)
      return
    }
    const allowedUsers = config.allowedUsers.length > 0
      ? config.allowedUsers
      : credential?.userId === undefined || credential.userId === ''
        ? []
        : [credential.userId]
    if (allowedUsers.length === 0) {
      // 分支 2/5：白名单空
      const reason = startFailureReason('empty-allowlist')
      health.startFailure = reason
      ctx.logger?.warn?.(`[mobile-remote-weixin] ${reason}`)
      return
    }
    activeCredential = credential

    let client: ILinkClient
    try {
      client = new ILinkClient({
        token,
        accountId: credential?.accountId,
        apiBase: credential?.apiBase || config.apiBase,
        cdnBase: config.cdnBase,
      })
    } catch (error) {
      // 分支 4/5：client 构造失败
      const reason = startFailureReason('client-construction', error instanceof Error ? error.message.slice(0, 200) : String(error))
      health.startFailure = reason
      ctx.logger?.error?.(`[mobile-remote-weixin] ${reason}`)
      return
    }
    // D-P0-2：状态损坏不杀插件——备份原文件后以空状态重建（绝不静默失效）
    let initialState: GatewayState
    try {
      initialState = loadGatewayState(statePath)
    } catch (error) {
      // 分支 3/5：状态损坏重建（重建后继续启动，startFailure 记录事件）
      const reason = startFailureReason('corrupt-state', error instanceof Error ? error.message.slice(0, 200) : String(error))
      health.startFailure = reason
      ctx.logger?.error?.(`[mobile-remote-weixin] ${reason}`)
      try {
        renameSync(statePath, `${statePath}.corrupt-${Date.now()}`)
      } catch { /* 备份失败也不阻断 */ }
      initialState = loadGatewayState(statePath)
    }
    const store = new GatewayStateStore(statePath, initialState)
    // 红队B P2 修复：加载时自修双 Map 撕裂（此前只在切换路径调用）；有修复立即落盘
    if (selfHealBindings(store)) {
      await store.save().catch((error) => {
        ctx.logger?.warn?.(`[mobile-remote-weixin] 绑定自修落盘失败: ${String(error)}`)
      })
    }
    const harness = createGatewayHarness({
      ctx, agents, sessions, agentDefaultModel, sessionQuery: ctx.sessionQuery,
      fs: ctx.get('fs') as Parameters<typeof createGatewayHarness>[0]['fs'],
      toSessionId: (value: string) => value as unknown as SessionId,
      toolTarget: toolTargetRef,
      weixinToolEnabled: config.enableWeixinSendTool,
    })
    const { workspace, source: workspaceBaseSource } = await resolveWorkspace(config, workspaceRegistry)
    health.workspaceBaseSource = workspaceBaseSource
    // P1 R14：inboxDir 校验（基准链定死：realpath(workspace) 为唯一基准；越界回退默认并警告）
    const inbox = await validateInboxDir(config.inboxDir, workspace, path.join(workspace, '.wechat-inbox'))
    if (inbox.warning !== undefined) ctx.logger?.warn?.(`[mobile-remote-weixin] ${inbox.warning}`)
    ctx.logger?.info?.(`[mobile-remote-weixin] 微信新会话默认工作区: ${workspace}（基准来源: ${workspaceBaseSource}；收件目录: ${inbox.dir}）`)
    gateway = new WeixinGateway({
      client, store, harness,
      toolTarget: toolTargetRef,
      health,
      config: {
        allowedUsers, allowedGroups: config.allowedGroups, workspace,
        maxMessageChars: config.maxMessageChars,
        permissionMode: config.permissionMode === 'strict' ? 'strict' : 'full',
        retryDelayMs: config.retryDelayMs, emptyPollDelayMs: config.emptyPollDelayMs,
        cdnBase: config.cdnBase, maxMediaBytes: config.maxMediaBytes,
        inboxDir: inbox.dir, workspaceBaseSource,
        notifyChatId: config.notifyChatId, notifyOnTurnEnd: config.notifyOnTurnEnd,
      },
      typing: {
        getForUser: async (userId: string, contextToken?: string) => {
          void contextToken
          try { return await client.getTypingTicket(userId) } catch { return undefined }
        },
      },
      logger: {
        info: (message) => fileLogger.info(message),
        error: (message) => fileLogger.error(message),
      },
    })
    try {
      await gateway.start()
      ctx.logger?.info?.('[mobile-remote-weixin] 网关已启动')
    } catch (error) {
      // 分支 5/5：start 抛错（置回 undefined 让后续扫码/重载可重试）
      const reason = startFailureReason('start-throw', error instanceof Error ? error.message.slice(0, 200) : String(error))
      health.startFailure = reason
      ctx.logger?.error?.(`[mobile-remote-weixin] ${reason}`)
      await gateway.dispose().catch(() => undefined)
      gateway = undefined
    }
  }

  const saveCredential = async (input: { token: string; accountId: string; apiBase: string; userId: string }): Promise<void> => {
    const previousCredential = activeCredential // P3.1：轮换比较基准（赋值前快照）
    const stored: StoredCredential = {
      token: input.token, accountId: input.accountId,
      apiBase: input.apiBase || config.apiBase,
      ...(input.userId ? { userId: input.userId } : {}),
      savedAt: new Date().toISOString(),
    }
    activeCredential = stored
    if (credentials !== undefined) {
      await credentials.set(credentialRef, JSON.stringify(stored)).catch((error) => {
        ctx.logger?.error?.(`[mobile-remote-weixin] 保存凭据到凭据服务失败: ${String(error)}`)
      })
    }
    // 冗余双写：自管回退文件独立于凭据服务，任一丢失都可恢复（重启不丢扫码结果）
    try {
      await writeCredentialFallback(credentialFallbackPath, JSON.stringify(stored, null, 2))
    } catch (error) {
      ctx.logger?.error?.(`[mobile-remote-weixin] 保存凭据回退文件失败: ${String(error)}`)
    }
    // P3.1：运行中重新扫码 → 凭据轮换（旧客户端令牌已过期，必须换新客户端；
    // 重启会短暂中断在途 turn，但绑定关系/会话历史经持久化完整保留，下条消息自动重连）
    if (gateway !== undefined && shouldRotateCredential(previousCredential, stored)) {
      ctx.logger?.info?.('[mobile-remote-weixin] 检测到新凭据，重启网关以换用新令牌')
      await gateway.dispose().catch(() => undefined)
      gateway = undefined
      await startGateway()
    }
  }

  // P2：notifyChatId 配置时全局注册 weixin_send（Web 未绑定会话可推到通知目标；tools 缺失静默降级）
  if (config.enableWeixinSendTool && config.notifyChatId !== '') {
    try {
      const registered = registerWeixinSendTool(ctx, { target: () => toolTargetRef.current })
      ctx.logger?.info?.(`[mobile-remote-weixin] weixin_send 工具${registered ? '已全局注册（notifyChatId 已配置）' : '未注册（tools 服务缺失，降级不影响其他功能）'}`)
    } catch (error) {
      ctx.logger?.error?.(`[mobile-remote-weixin] weixin_send 全局注册失败: ${String(error)}`)
    }
  }

  // 登录路由（loopback-only；P3 附健康端点 + 登录页状态条）
  const loginRoute = createLoginRoute({
    apiBase: config.apiBase,
    tokenEnv: config.tokenEnv,
    onCredential: () => startGateway(),
    saveCredential,
    getHealth: () => {
      // 实时计数每次请求时从 gateway 读（health 基础字段 + 计数合并，白名单无内部标识）
      const snapshot = gateway?.healthSnapshot()
      return {
        ...health,
        boundChatCount: snapshot?.boundChatCount ?? 0,
        outboxChatCount: snapshot?.outboxChatCount ?? 0,
        pendingCount: snapshot?.pendingCount ?? 0,
      }
    },
  })
  const disposeLoginRoute = webServer.register(loginRoute)

  try {
    await startGateway()
  } catch (error) {
    // 红队 C：网关启动异常不冒泡杀插件（登录路由已挂，后续扫码可重试）
    ctx.logger?.error?.(`[mobile-remote-weixin] 网关启动异常: ${String(error)}`)
  }
  if (gateway === undefined) {
    ctx.logger?.info?.('[mobile-remote-weixin] 请在本机浏览器打开 /mobile-remote-weixin/login 完成微信扫码登录')
  }

  ctx.effect(() => async () => {
    disposeLoginRoute()
    loginRoute.dispose() // 停掉登录后台轮询循环
    await gateway?.dispose() // 红队 C#10：等待 notifyStop 送达，防热重载残留在线状态
    fileLogger.dispose()
  }, 'mobile-remote-weixin: lifecycle')
}
