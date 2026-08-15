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
