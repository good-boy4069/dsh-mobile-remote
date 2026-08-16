/**
 * P2：weixin_send 模型工具（主动通知入口 ①）。
 * 工具对象结构完全本地定型，零 @deepseek-ai/* 值导入（铁律）；通过可变引用解引用网关句柄，
 * 网关未启动/已停止 → 返回错误对象，永不 throw（execute 守卫顺序固定）。
 *
 * 作用域（P0 spike 结论）：
 *   - per-agent：harness.setup(agentCtx) 内注册（微信会话的 agent 恰好一次）——恒开
 *   - 全局：index.ts 仅当 notifyChatId 配置时注册（Web 未绑定会话推到通知目标）——可选
 */
import { ILinkError } from './protocol.js'
import type { SendFileResult, WeixinToolTarget } from './contracts.js'

/** 会话令牌失效特征（官方 session-guard.js STALE_TOKEN_ERRCODE = -14；按实测错误码定稿） */
const STALE_TOKEN_ERRCODE = '-14'

export const STALE_TOKEN_ERROR_TEXT =
  '微信通道暂时不可用（会话令牌过期，约 1 小时后自动恢复）；若急着用，先在微信里给 bot 发条消息。'

export const WECHAT_TOOL_NAME = 'weixin_send'

export interface WeixinSendToolDeps {
  /** 运行时解引用（gateway 启动后可用；停止后回到 undefined） */
  target(): WeixinToolTarget | undefined
}

export interface WeixinSendOutput {
  sent: boolean
  target: '微信会话' | 'notifyChatId'
  error?: string
}

export interface WeixinSendArgs {
  text?: string
  filePath?: string
}

/** 工具执行上下文（execute 传入；只取 agent.session.header.id，P0 spike 实测结构） */
export interface WeixinSendExec {
  agent?: { session?: { header?: { id?: unknown } } }
}

export function createWeixinSendTool(deps: WeixinSendToolDeps): {
  name: string
  description: string
  parameters: Record<string, unknown>
  timeoutMs: number
  output: { schema: Record<string, unknown>; render: (_args: unknown, value: WeixinSendOutput) => Array<{ type: string; text: string }> }
  execute: (args: WeixinSendArgs, exec: WeixinSendExec) => Promise<WeixinSendOutput>
} {
  return {
    name: WECHAT_TOOL_NAME,
    description:
      '通过微信向手机推送一条消息（可选附带一个工作区内的文件）。' +
      '目标解析规则：当前会话若已绑定微信聊天窗口则发给该窗口；否则若配置了通知目标(notifyChatId)则发给通知目标；两者皆无会报错。' +
      'filePath 必须是工作区或微信收件目录内的文件（与 /send 命令同一校验，越界会被拒绝）。' +
      '若报错提示会话令牌过期，说明微信通道暂时不可用，约 1 小时后自动恢复（或让用户先在微信里给 bot 发条消息）。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要发送的文本内容（可省略；与 filePath 至少提供一个）' },
        filePath: { type: 'string', description: '工作区/收件目录内的文件路径（可省略；与 text 至少提供一个）' },
      },
      additionalProperties: false,
    },
    timeoutMs: 120_000,
    output: {
      schema: {
        type: 'object',
        properties: {
          sent: { type: 'boolean', description: '是否发送成功' },
          target: { type: 'string', description: '发送目标：微信会话（绑定的聊天窗口）或 notifyChatId（通知目标）' },
          error: { type: 'string', description: '失败原因（成功时不存在）' },
        },
        required: ['sent', 'target'],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.sent
          ? `已通过微信发送到${value.target === '微信会话' ? '绑定的聊天窗口' : '通知目标'}`
          : `微信发送失败：${value.error ?? '未知错误'}`,
      }],
    },
    async execute(args, exec) {
      // ① 网关存在性与生命周期（永不 throw）
      const gateway = deps.target()
      if (gateway === undefined || gateway.aborted) {
        return { sent: false, target: '微信会话', error: '微信网关未启动，无法发送（若需要，先在微信里给 bot 发条消息激活）' }
      }
      // ② 参数校验
      const text = typeof args.text === 'string' ? args.text.trim() : ''
      const filePath = typeof args.filePath === 'string' && args.filePath.trim() !== '' ? args.filePath.trim() : undefined
      if (text === '' && filePath === undefined) {
        return { sent: false, target: '微信会话', error: 'text 与 filePath 至少要提供一个' }
      }
      // ③ 目标解析：绑定会话 → notifyChatId → 都无报错
      const sessionId = String(exec.agent?.session?.header?.id ?? '')
      let chatId: string | undefined
      if (sessionId !== '') chatId = gateway.chatIdOfSession(sessionId)
      let target: '微信会话' | 'notifyChatId' = '微信会话'
      if (chatId === undefined && gateway.notifyChatId !== '') {
        chatId = gateway.notifyChatId
        target = 'notifyChatId'
      }
      if (chatId === undefined) {
        return { sent: false, target, error: '当前会话未绑定微信聊天窗口且未配置通知目标；先在微信里给 bot 发条消息建立绑定' }
      }
      try {
        // ④ filePath 走与 /send 同一校验函数（MediaService.sendFile 内部 resolveSendablePath）
        if (filePath !== undefined) {
          const result: SendFileResult = await gateway.sendFile(chatId, filePath, text === '' ? undefined : text)
          if (!result.ok) return { sent: false, target, error: result.error ?? '文件发送失败' }
        } else {
          await gateway.push(chatId, text)
        }
        // ⑤ 成功记入 pushedDuringTurn（规则 B 去重）
        gateway.notePushed(chatId)
        return { sent: true, target }
      } catch (error) {
        if (error instanceof ILinkError && error.serverCode === STALE_TOKEN_ERRCODE) {
          return { sent: false, target, error: STALE_TOKEN_ERROR_TEXT }
        }
        return { sent: false, target, error: error instanceof Error ? error.message.slice(0, 300) : String(error) }
      }
    },
  }
}

/** 可选注册（tools 服务缺失 → 返回 false，其余功能不受影响——P2 降级语义） */
export function registerWeixinSendTool(
  ctx: { get(name: string): unknown; effect(callback: () => void, name?: string): void },
  deps: WeixinSendToolDeps,
): boolean {
  const tools = ctx.get('tools') as { register(definition: unknown): unknown } | undefined
  if (tools === undefined) return false
  const disposer = tools.register(createWeixinSendTool(deps))
  if (typeof disposer === 'function') ctx.effect(() => disposer, 'mobile-remote-weixin: weixin_send tool')
  return true
}
