import { describe, expect, it } from 'vitest'

import { ILinkClient } from '../src/protocol.js'
import { resolveRedirectHost, startLoginSession, pollLoginSession, submitVerifyCode, getLoginSession, MAX_QR_REFRESH_COUNT } from '../src/login.js'

type ClientFactory = (apiBase: string) => ILinkClient

function scriptedClient(statuses: Array<Record<string, unknown>>, qrCode = 'qr-1'): ClientFactory {
  let pollIndex = 0
  let qrFetches = 0
  return (apiBase: string) => new ILinkClient({
    token: 'login-flow',
    apiBase,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('get_bot_qrcode')) {
        qrFetches += 1
        return new Response(JSON.stringify({ qrcode: qrCode + '-r' + qrFetches, qrcode_img_content: `https://example.com/qr-${qrFetches}.png` }), { status: 200 })
      }
      if (url.includes('get_qrcode_status')) {
        const next = statuses[Math.min(pollIndex, statuses.length - 1)] ?? { status: 'wait' }
        pollIndex += 1
        return new Response(JSON.stringify(next), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch,
  })
}

async function pumpSession(clientFactory: ClientFactory): Promise<string> {
  const { sessionKey } = startLoginSession({ apiBase: 'https://ilinkai.weixin.qq.com', clientFactory })
  // 等待异步取码完成
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    const session = getLoginSession(sessionKey)
    if (session && session.qrcode !== '') break
  }
  return sessionKey
}

describe('resolveRedirectHost 白名单（计划 D2/S6）', () => {
  it('接受 *.qq.com 子域', () => {
    expect(resolveRedirectHost('idc1.weixin.qq.com')).toBe('https://idc1.weixin.qq.com')
  })
  it('拒绝非 qq.com 域名与畸形 host', () => {
    expect(resolveRedirectHost('evil.example.com')).toBeUndefined()
    expect(resolveRedirectHost('qq.com.evil.com')).toBeUndefined()
    expect(resolveRedirectHost('weixin.qq.com:8080')).toBeUndefined()
  })
})

describe('登录状态机（计划 D2）', () => {
  it('wait → needs-code → 提交验证码 → confirmed 返回凭据', async () => {
    const factory = scriptedClient([
      { status: 'wait' },
      { status: 'need_verifycode' },
      { status: 'scaned' },          // 验证码提交后再次轮询
      { status: 'confirmed', bot_token: 'tok-1', ilink_bot_id: 'hex@im.bot', ilink_user_id: 'u1', baseurl: 'https://ilinkai.weixin.qq.com' },
    ])
    const sessionKey = await pumpSession(factory)

    let result = await pollLoginSession(sessionKey, { clientFactory: factory })
    expect(result.phase).toBe('waiting')

    result = await pollLoginSession(sessionKey, { clientFactory: factory })
    expect(result.phase).toBe('needs-code')

    expect(submitVerifyCode(sessionKey, '123456')).toMatchObject({ ok: true })

    result = await pollLoginSession(sessionKey, { clientFactory: factory })
    expect(result.phase).toBe('scanned')

    result = await pollLoginSession(sessionKey, { clientFactory: factory })
    expect(result.phase).toBe('confirmed')
    expect(result.credential).toMatchObject({ token: 'tok-1', accountId: 'hex@im.bot', userId: 'u1' })
  })

  it('验证码格式校验（4-8 位数字）', async () => {
    const sessionKey = await pumpSession(scriptedClient([{ status: 'wait' }]))
    expect(submitVerifyCode(sessionKey, '12ab')).toMatchObject({ ok: false })
    expect(submitVerifyCode(sessionKey, '123456')).toMatchObject({ ok: true })
  })

  it('不存在的会话返回 failed', async () => {
    const result = await pollLoginSession('no-such-session')
    expect(result.phase).toBe('failed')
  })

  it('恶意 redirect host 被拒绝（SSRF 防线）', async () => {
    const factory = scriptedClient([
      { status: 'scaned_but_redirect', redirect_host: 'evil.example.com' },
    ])
    const sessionKey = await pumpSession(factory)
    const result = await pollLoginSession(sessionKey, { clientFactory: factory })
    expect(result.phase).toBe('failed')
  })

  it('binded_redirect = 接管既有绑定视为成功', async () => {
    const factory = scriptedClient([{ status: 'binded_redirect' }])
    const sessionKey = await pumpSession(factory)
    const result = await pollLoginSession(sessionKey, { clientFactory: factory })
    expect(result.phase).toBe('already-bound')
  })

  it('QR 过期自动刷新且上限 3 次', async () => {
    const statuses: Array<Record<string, unknown>> = []
    for (let i = 0; i < 10; i++) statuses.push({ status: 'expired' })
    const factory = scriptedClient(statuses)
    const sessionKey = await pumpSession(factory)
    let result = { phase: 'waiting' as string, message: '' }
    for (let i = 0; i < 6; i++) {
      result = await pollLoginSession(sessionKey, { clientFactory: factory })
      if (result.phase === 'failed') break
    }
    expect(result.phase).toBe('failed')
    expect(MAX_QR_REFRESH_COUNT).toBe(3)
  })

  it('confirmed 缺少 token 视为失败', async () => {
    const factory = scriptedClient([
      { status: 'confirmed', ilink_bot_id: 'hex@im.bot', ilink_user_id: 'u1' },
    ])
    const sessionKey = await pumpSession(factory)
    const result = await pollLoginSession(sessionKey, { clientFactory: factory })
    expect(result.phase).toBe('failed')
  })
})
