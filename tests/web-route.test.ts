import { describe, expect, it } from 'vitest'
import type { IncomingMessage } from 'node:http'

import { createLoginRoute } from '../src/web-route.js'

function mockResponse() {
  const captured: { status?: number; headers?: Record<string, string>; body?: string } = {}
  return {
    captured,
    response: {
      writeHead(status: number, headers: Record<string, string>) { captured.status = status; captured.headers = headers },
      end(body: string) { captured.body = body },
    } as any,
  }
}

function mockRequest(partial: Partial<IncomingMessage> & { url: string; method?: string }): IncomingMessage {
  const request: any = {
    url: partial.url,
    method: partial.method ?? 'GET',
    socket: { remoteAddress: partial.socket?.remoteAddress ?? '127.0.0.1' },
    headers: {},
  }
  return request
}

function makeRoute() {
  return createLoginRoute({
    apiBase: 'https://ilinkai.weixin.qq.com',
    tokenEnv: 'WEIXIN_BOT_TOKEN',
    onCredential: async () => {},
    saveCredential: async () => {},
  })
}

describe('登录路由防护（计划 D2）', () => {
  const route = makeRoute()

  it('非 loopback 来源一律 403', async () => {
    const { captured, response } = mockResponse()
    await route.handler(mockRequest({ url: '/mobile-remote-weixin/status?sessionKey=x', socket: { remoteAddress: '192.168.3.99' } }), response)
    expect(captured.status).toBe(403)
  })

  it('未知路径返回 404', async () => {
    const { captured, response } = mockResponse()
    await route.handler(mockRequest({ url: '/mobile-remote-weixin/nope' }), response)
    expect(captured.status).toBe(404)
  })

  it('登录页带 no-store 与 nosniff', async () => {
    const { captured, response } = mockResponse()
    await route.handler(mockRequest({ url: '/mobile-remote-weixin/login' }), response)
    expect(captured.status).toBe(200)
    expect(captured.headers?.['cache-control']).toBe('no-store')
    expect(captured.headers?.['x-content-type-options']).toBe('nosniff')
    expect(captured.body).toContain('微信扫码登录')
  })

  it('缺少 sessionKey 的 status 请求返回 400', async () => {
    const { captured, response } = mockResponse()
    await route.handler(mockRequest({ url: '/mobile-remote-weixin/status' }), response)
    expect(captured.status).toBe(400)
  })

  it('不存在的会话返回快照且不阻塞（v0.1.1 修复回归）', async () => {
    const { captured, response } = mockResponse()
    const startedAt = Date.now()
    await route.handler(mockRequest({ url: '/mobile-remote-weixin/status?sessionKey=no-such' }), response)
    expect(captured.status).toBe(200)
    expect(JSON.parse(captured.body!)).toMatchObject({ done: true, ok: false })
    expect(Date.now() - startedAt).toBeLessThan(2_000)
    route.dispose()
  })
})

describe('登录页脚本安全（v0.1.1 事故回归）', () => {
  it('页面 JS 字面量无 HTML 实体，脚本可被解析', async () => {
    const route = makeRoute()
    const { captured, response } = mockResponse()
    await route.handler(mockRequest({ url: '/mobile-remote-weixin/login' }), response)
    const html = captured.body!
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? ''
    expect(script).not.toContain('&quot;')
    expect(script).not.toContain('&amp;')
    expect(() => new Function(script)).not.toThrow()
    route.dispose()
  })
})

describe('健康端点（P3）', () => {
  function makeHealthRoute() {
    return createLoginRoute({
      apiBase: 'https://ilinkai.weixin.qq.com',
      tokenEnv: 'WEIXIN_BOT_TOKEN',
      onCredential: async () => {},
      saveCredential: async () => {},
      getHealth: () => ({
        running: true,
        startedAt: 123,
        lastPollAt: 456,
        lastInboundAt: 457,
        consecutivePollErrors: 0,
        boundChatCount: 2,
        outboxChatCount: 1,
        pendingCount: 3,
        credential: { hasToken: true },
        toolsAvailable: true,
        workspaceBaseSource: 'registry',
        startFailure: undefined,
        // 恶意多塞的字段：必须被白名单剥掉
        sentSeq: { 'chat-1': 999 },
        chats: { 'chat-1': 'sess-1' },
        savedAt: 'x',
      } as any),
    })
  }

  it('字段白名单：内部标识（sentSeq/chats/savedAt）不泄露', async () => {
    const route = makeHealthRoute()
    const { captured, response } = mockResponse()
    await route.handler(mockRequest({ url: '/mobile-remote-weixin/health' }), response)
    expect(captured.status).toBe(200)
    expect(captured.headers?.['cache-control']).toBe('no-store')
    const body = JSON.parse(captured.body!)
    expect(body.running).toBe(true)
    expect(body.boundChatCount).toBe(2)
    expect(body.outboxChatCount).toBe(1)
    expect(body.pendingCount).toBe(3)
    expect(body.workspaceBaseSource).toBe('registry')
    const serialized = captured.body!
    expect(serialized).not.toContain('sentSeq')
    expect(serialized).not.toContain('chat-1')
    expect(serialized).not.toContain('savedAt')
    expect(serialized).not.toContain('sess-1')
    route.dispose()
  })

  it('非 loopback 来源 403（与其他路由同防护）', async () => {
    const route = makeHealthRoute()
    const { captured, response } = mockResponse()
    await route.handler(mockRequest({ url: '/mobile-remote-weixin/health', socket: { remoteAddress: '10.1.2.3' } }), response)
    expect(captured.status).toBe(403)
    route.dispose()
  })

  it('getHealth 缺省 → running:false 占位', async () => {
    const route = makeRoute()
    const { captured, response } = mockResponse()
    await route.handler(mockRequest({ url: '/mobile-remote-weixin/health' }), response)
    expect(captured.status).toBe(200)
    expect(JSON.parse(captured.body!)).toEqual({ running: false, credential: { hasToken: false } })
    route.dispose()
  })
})

describe('登录页状态条（P3 三态渲染）', () => {
  it('页面含状态条元素与三态文案 + 3 秒健康刷新', async () => {
    const route = makeRoute()
    const { captured, response } = mockResponse()
    await route.handler(mockRequest({ url: '/mobile-remote-weixin/login' }), response)
    const html = captured.body!
    expect(html).toContain('id="healthbar"')
    expect(html).toContain('✅ 微信网关运行中')
    expect(html).toContain('⚠️ 未配置凭据')
    expect(html).toContain('❌ 网关未启动')
    expect(html).toContain('/mobile-remote-weixin/health')
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? ''
    expect(script).toContain('setInterval(refreshHealth,3000)')
    expect(() => new Function(script)).not.toThrow()
    route.dispose()
  })
})
