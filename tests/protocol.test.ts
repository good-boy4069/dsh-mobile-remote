import { describe, expect, it } from 'vitest'

import { ILinkClient, validateApiBase } from '../src/protocol.js'
import type { UpdatesResponse } from '../src/types.js'

function mockFetch(respond: (url: string, init: RequestInit) => Response): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    return respond(String(input), init ?? {})
  }) as typeof fetch
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

describe('validateApiBase', () => {
  it('拒绝非 HTTPS', () => {
    expect(() => validateApiBase('http://evil.example.com')).toThrow()
  })
  it('允许 loopback HTTP（测试例外）', () => {
    expect(() => validateApiBase('http://127.0.0.1:8080')).not.toThrow()
  })
  it('允许 HTTPS', () => {
    expect(() => validateApiBase('https://ilinkai.weixin.qq.com')).not.toThrow()
  })
})

describe('ILinkClient.poll 归一化与过滤（计划 D3/M2）', () => {
  function clientWith(response: UpdatesResponse): ILinkClient {
    return new ILinkClient({
      token: 'test-token',
      accountId: 'self-account',
      fetchImpl: mockFetch(() => jsonResponse(response)),
    })
  }

  it('只收 USER + FINISH 消息', async () => {
    const client = clientWith({
      ret: 0,
      get_updates_buf: 'buf-1',
      msgs: [
        { message_id: 1, from_user_id: 'u1', message_type: 2, message_state: 2, item_list: [{ type: 1, text_item: { text: 'bot 自己的' } }] },
        { message_id: 2, from_user_id: 'u1', message_type: 1, message_state: 1, item_list: [{ type: 1, text_item: { text: '生成中' } }] },
        { message_id: 3, from_user_id: 'u1', message_type: 1, message_state: 2, item_list: [{ type: 1, text_item: { text: '完成态' } }] },
      ],
    })
    const result = await client.poll(new AbortController().signal)
    expect(result).toHaveLength(1)
    expect(result[0]!.text).toBe('完成态')
  })

  it('跳过己方消息（from == accountId）', async () => {
    const client = clientWith({
      ret: 0,
      msgs: [
        { message_id: 9, from_user_id: 'self-account', message_state: 2, message_type: 1, item_list: [{ type: 1, text_item: { text: '回声' } }] },
      ],
    })
    const result = await client.poll(new AbortController().signal)
    expect(result).toHaveLength(0)
  })

  it('message_id 缺失时去重键不落空（计划 M2）', async () => {
    const client = clientWith({
      ret: 0,
      msgs: [
        { seq: 42, from_user_id: 'u1', message_type: 1, message_state: 2, create_time_ms: 1700000000000, item_list: [{ type: 1, text_item: { text: '无 id' } }] },
      ],
    })
    const result = await client.poll(new AbortController().signal)
    expect(result).toHaveLength(1)
    expect(result[0]!.dedupeKey).toBe('42')
  })

  it('legacy updates 形态归一化', async () => {
    const client = clientWith({
      ret: 0,
      updates: [{ update_type: 'message', message: { message_id: 7, chat_id: 'u2', chat_type: 'direct', from: { user_id: 'u2' }, text: 'legacy 文本' } }],
    })
    const result = await client.poll(new AbortController().signal)
    expect(result).toHaveLength(1)
    expect(result[0]!.text).toBe('legacy 文本')
  })

  it('群消息 chatId 双字段兜底', async () => {
    const client = clientWith({
      ret: 0,
      msgs: [
        { message_id: 5, from_user_id: 'u1', chat_room_id: 'room-9', message_type: 1, message_state: 2, item_list: [{ type: 1, text_item: { text: '群聊' } }] },
      ],
    })
    const result = await client.poll(new AbortController().signal)
    expect(result[0]!.group).toBe(true)
    expect(result[0]!.chatId).toBe('room-9')
  })

  it('context_token 记录并可回显（sendmessage 携带）', async () => {
    let capturedBody: unknown
    const client = new ILinkClient({
      token: 'test-token',
      fetchImpl: mockFetch((url, init) => {
        if (url.endsWith('/getupdates')) {
          return jsonResponse({ ret: 0, msgs: [{ message_id: 1, from_user_id: 'u1', message_type: 1, message_state: 2, context_token: 'ctx-123', item_list: [{ type: 1, text_item: { text: 'hi' } }] }] })
        }
        capturedBody = JSON.parse(String(init.body))
        return jsonResponse({ ret: 0 })
      }),
    })
    await client.poll(new AbortController().signal)
    await client.sendText('u1', '回复')
    expect(JSON.stringify(capturedBody)).toContain('ctx-123')
  })
})

describe('ILinkClient.sendText 过期自愈（计划 D3）', () => {
  it('携带 context_token 发送失败后删 token 重试一次', async () => {
    let calls = 0
    const bodies: string[] = []
    const client = new ILinkClient({
      token: 'test-token',
      fetchImpl: mockFetch((url, init) => {
        if (url.endsWith('/getupdates')) {
          return jsonResponse({ ret: 0, msgs: [{ message_id: 1, from_user_id: 'u1', message_type: 1, message_state: 2, context_token: 'ctx-stale', item_list: [{ type: 1, text_item: { text: 'hi' } }] }] })
        }
        calls += 1
        bodies.push(String(init.body))
        if (calls === 1) return jsonResponse({ ret: -14, errcode: -14, errmsg: 'stale' })
        return jsonResponse({ ret: 0 })
      }),
    })
    await client.poll(new AbortController().signal)
    await client.sendText('u1', '回复')
    expect(calls).toBe(2)
    expect(bodies[0]).toContain('ctx-stale')
    expect(bodies[1]).not.toContain('ctx-stale')
  })
})

describe('红队A 修复回归：-14 取值与可重试性', () => {
  it('errcode=0/ret=-14 → serverCode=-14 且不可重试（非零优先，不因 ?? 优先级漏判）', async () => {
    const client = new ILinkClient({
      token: 't',
      fetchImpl: mockFetch((url) => {
        if (url.endsWith('/getupdates')) return jsonResponse({ ret: 0, msgs: [] })
        return jsonResponse({ ret: -14, errcode: 0, errmsg: 'stale' })
      }),
    })
    await expect(client.sendText('u1', 'x')).rejects.toMatchObject({ serverCode: '-14', retryable: false })
  })

  it('errcode=-14/ret=0 → serverCode=-14 且不可重试', async () => {
    const client = new ILinkClient({
      token: 't',
      fetchImpl: mockFetch((url) => {
        if (url.endsWith('/getupdates')) return jsonResponse({ ret: 0, msgs: [] })
        return jsonResponse({ ret: 0, errcode: -14, errmsg: 'stale' })
      }),
    })
    await expect(client.sendText('u1', 'x')).rejects.toMatchObject({ serverCode: '-14', retryable: false })
  })
})
