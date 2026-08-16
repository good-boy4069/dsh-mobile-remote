import { describe, expect, it } from 'vitest'

import { ILinkError } from '../src/protocol.js'
import type { WeixinToolTarget } from '../src/contracts.js'
import { STALE_TOKEN_ERROR_TEXT, createWeixinSendTool, registerWeixinSendTool } from '../src/tools.js'

interface FakeTarget extends WeixinToolTarget {
  pushes: Array<[string, string]>
  sendFileCalls: Array<{ chatId: string; filePath: string; caption: string | undefined }>
  pushed: string[]
  sendFileResult: { ok: boolean; fileName?: string; size?: number; error?: string }
}

function fakeTarget(overrides: Partial<WeixinToolTarget> = {}): FakeTarget {
  const target: FakeTarget = {
    aborted: false,
    chatIdOfSession: () => undefined,
    notifyChatId: '',
    pushes: [],
    sendFileCalls: [],
    pushed: [],
    sendFileResult: { ok: true, fileName: 'a.txt', size: 3 },
    push: async (chatId: string, text: string) => { target.pushes.push([chatId, text]) },
    sendFile: async (chatId: string, filePath: string, caption?: string) => {
      target.sendFileCalls.push({ chatId, filePath, caption })
      return target.sendFileResult
    },
    notePushed: (chatId: string) => { target.pushed.push(chatId) },
    wasPushed: () => false,
    clearPushed: () => {},
  }
  Object.assign(target, overrides)
  return target
}

function execOf(sessionId: string) {
  return { agent: { session: { header: { id: sessionId } } } }
}

describe('weixin_send 目标解析三分支', () => {
  it('绑定会话 → 发到该窗口（target=微信会话）', async () => {
    const target = fakeTarget({ chatIdOfSession: (id) => (id === 's1' ? 'chat-1' : undefined) })
    const tool = createWeixinSendTool({ target: () => target })
    const result = await tool.execute({ text: 'hi' }, execOf('s1'))
    expect(result).toEqual({ sent: true, target: '微信会话' })
    expect(target.pushes).toEqual([['chat-1', 'hi']])
    expect(target.pushed).toEqual(['chat-1'])
  })

  it('未绑定会话 + notifyChatId → 发到通知目标', async () => {
    const target = fakeTarget({ notifyChatId: 'n1' })
    const tool = createWeixinSendTool({ target: () => target })
    const result = await tool.execute({ text: 'done' }, execOf('s-web'))
    expect(result).toEqual({ sent: true, target: 'notifyChatId' })
    expect(target.pushes).toEqual([['n1', 'done']])
  })

  it('两者皆无 → 错误对象（不 throw、不发送）', async () => {
    const target = fakeTarget()
    const tool = createWeixinSendTool({ target: () => target })
    const result = await tool.execute({ text: 'hi' }, execOf('s-orphan'))
    expect(result.sent).toBe(false)
    expect(result.error).toContain('未绑定')
    expect(target.pushes).toEqual([])
  })
})

describe('weixin_send 守卫与参数校验', () => {
  it('gateway undefined → 错误对象，永不 throw', async () => {
    const tool = createWeixinSendTool({ target: () => undefined })
    const result = await tool.execute({ text: 'hi' }, execOf('s1'))
    expect(result.sent).toBe(false)
    expect(result.error).toContain('未启动')
  })

  it('gateway aborted → 错误对象', async () => {
    const target = fakeTarget({ aborted: true })
    const tool = createWeixinSendTool({ target: () => target })
    const result = await tool.execute({ text: 'hi' }, execOf('s1'))
    expect(result.sent).toBe(false)
    expect(target.pushes).toEqual([])
  })

  it('text 与 filePath 全空 → 参数错误', async () => {
    const target = fakeTarget({ chatIdOfSession: () => 'chat-1' })
    const tool = createWeixinSendTool({ target: () => target })
    const result = await tool.execute({}, execOf('s1'))
    expect(result.sent).toBe(false)
    expect(result.error).toContain('至少')
    const result2 = await tool.execute({ text: '   ', filePath: '  ' }, execOf('s1'))
    expect(result2.sent).toBe(false)
  })
})

describe('weixin_send filePath 与 /send 同一校验函数（委托 gateway.sendFile）', () => {
  it('工具不做路径预校验：原样委托 sendFile；失败透传', async () => {
    const target = fakeTarget({
      chatIdOfSession: () => 'chat-1',
      sendFileResult: { ok: false, error: '路径不在允许范围内（工作区或收件目录）' },
    })
    const tool = createWeixinSendTool({ target: () => target })
    const result = await tool.execute({ filePath: '/etc/passwd' }, execOf('s1'))
    expect(result.sent).toBe(false)
    expect(result.error).toContain('不在允许范围')
    expect(target.sendFileCalls).toEqual([{ chatId: 'chat-1', filePath: '/etc/passwd', caption: undefined }])
    expect(target.pushed).toEqual([]) // 失败不记 pushedDuringTurn
  })

  it('text + filePath：text 作为 caption 一并委托；成功记 pushed', async () => {
    const target = fakeTarget({ chatIdOfSession: () => 'chat-1' })
    const tool = createWeixinSendTool({ target: () => target })
    const result = await tool.execute({ text: '看图', filePath: '/ws/a.png' }, execOf('s1'))
    expect(result).toEqual({ sent: true, target: '微信会话' })
    expect(target.sendFileCalls).toEqual([{ chatId: 'chat-1', filePath: '/ws/a.png', caption: '看图' }])
    expect(target.pushed).toEqual(['chat-1'])
  })
})

describe('weixin_send 输出与错误文案', () => {
  it('output 不含内部 ID（chatId/sessionId 不泄露）', async () => {
    const target = fakeTarget({ chatIdOfSession: () => 'chat-secret-999' })
    const tool = createWeixinSendTool({ target: () => target })
    const result = await tool.execute({ text: 'hi' }, execOf('s-secret'))
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('chat-secret-999')
    expect(serialized).not.toContain('s-secret')
    expect(Object.keys(result).sort()).toEqual(['sent', 'target'])
  })

  it('-14 会话令牌过期 → 定稿文案', async () => {
    const target = fakeTarget({ chatIdOfSession: () => 'chat-1' })
    target.push = async () => { throw new ILinkError('sendmessage 失败 (ret=-14, errcode=-14): stale', true, '-14') }
    const tool = createWeixinSendTool({ target: () => target })
    const result = await tool.execute({ text: 'hi' }, execOf('s1'))
    expect(result.sent).toBe(false)
    expect(result.error).toBe(STALE_TOKEN_ERROR_TEXT)
  })

  it('非 -14 错误 → 原文透传（截断 300）', async () => {
    const target = fakeTarget({ chatIdOfSession: () => 'chat-1' })
    target.push = async () => { throw new Error('网络中断') }
    const tool = createWeixinSendTool({ target: () => target })
    const result = await tool.execute({ text: 'hi' }, execOf('s1'))
    expect(result.sent).toBe(false)
    expect(result.error).toContain('网络中断')
  })

  it('render：成功/失败文案', () => {
    const tool = createWeixinSendTool({ target: () => undefined })
    expect(tool.output.render({}, { sent: true, target: '微信会话' })).toEqual([{ type: 'text', text: '已通过微信发送到绑定的聊天窗口' }])
    expect(tool.output.render({}, { sent: false, target: 'notifyChatId', error: 'x' })).toEqual([{ type: 'text', text: '微信发送失败：x' }])
  })
})

describe('registerWeixinSendTool（tools 缺失降级）', () => {
  it('tools 服务缺失 → 返回 false，不 throw', () => {
    const ctx = { get: () => undefined, effect: () => {} }
    expect(registerWeixinSendTool(ctx, { target: () => undefined })).toBe(false)
  })

  it('tools 存在 → 注册并挂 disposer 到 effect', () => {
    const calls: string[] = []
    const disposer = () => { calls.push('dispose') }
    const ctx = {
      get: (name: string) => (name === 'tools' ? { register: (def: unknown) => { void def; calls.push('register'); return disposer } } : undefined),
      effect: (cb: () => () => void) => { calls.push('effect'); cb()() },
    }
    expect(registerWeixinSendTool(ctx, { target: () => undefined })).toBe(true)
    expect(calls).toEqual(['register', 'effect', 'dispose'])
  })
})
