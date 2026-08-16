import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { Delivery, NOTIFY_MAX_RETRIES } from '../src/delivery.js'
import { ILinkError, type ILinkClient } from '../src/protocol.js'
import { GatewayStateStore, loadGatewayState } from '../src/state.js'

interface FakeClient {
  calls: Array<[string, string]>
  failNext: number
  failWith?: Error
  /** 前 blockFirst 次调用阻塞（记录后才阻塞），之后放行 */
  gate?: { blockFirst: number; waiters: Array<() => void> }
}

function makeClient(): FakeClient {
  return { calls: [], failNext: 0, failWith: undefined }
}

function makeDelivery(options: { client?: FakeClient; retryDelayMs?: number } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dl-'))
  const statePath = path.join(dir, 'state.json')
  const store = new GatewayStateStore(statePath, loadGatewayState(statePath))
  const ac = new AbortController()
  const clientState = options.client ?? makeClient()
  const client = {
    sendText: async (chatId: string, text: string, _signal?: AbortSignal) => {
      clientState.calls.push([chatId, text])
      if (clientState.failNext > 0) {
        clientState.failNext -= 1
        throw clientState.failWith ?? new ILinkError('临时失败', true)
      }
      if (clientState.gate !== undefined && clientState.calls.length <= clientState.gate.blockFirst) {
        await new Promise<void>((resolve) => clientState.gate!.waiters.push(resolve))
      }
    },
  } as unknown as ILinkClient
  const delivery = new Delivery({
    client,
    store,
    harness: { flushAndExtract: async () => ({ text: '', seq: 0 }) },
    media: { processInbound: async () => ({ paths: [], failures: [] }), sendFile: async () => ({ ok: false, error: 'x' }) },
    config: { maxMessageChars: 1000, retryDelayMs: options.retryDelayMs ?? 5 },
    log: { info: () => {}, error: () => {} },
    signal: ac.signal,
    getSentThroughSeq: () => 0,
    setSentThroughSeq: () => {},
  })
  return { delivery, store, ac, clientState, dir }
}

async function waitUntil(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil 超时')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('push 通知直发（重试上限 3）', () => {
  it('持续失败 → 3 次后上抛', async () => {
    const clientState = makeClient()
    clientState.failNext = 99
    const { delivery } = makeDelivery({ client: clientState })
    await expect(delivery.push('c1', '通知')).rejects.toThrow()
    expect(clientState.calls).toHaveLength(NOTIFY_MAX_RETRIES)
  })

  it('不可重试错误 → 立即上抛（1 次）', async () => {
    const clientState = makeClient()
    clientState.failNext = 99
    clientState.failWith = new ILinkError('4xx', false)
    const { delivery } = makeDelivery({ client: clientState })
    await expect(delivery.push('c1', '通知')).rejects.toThrow()
    expect(clientState.calls).toHaveLength(1)
  })

  it('成功 → 恰好一次', async () => {
    const { delivery, clientState } = makeDelivery()
    await delivery.push('c1', 'ok')
    expect(clientState.calls).toEqual([['c1', 'ok']])
  })
})

describe('drainOutbox 重入互斥与 advance 引用身份校验', () => {
  it('并发双 drain：每 chunk 恰好发送一次', async () => {
    const clientState = makeClient()
    clientState.gate = { blockFirst: 1, waiters: [] }
    const { delivery, store } = makeDelivery({ client: clientState })
    store.setOutbox('c1', ['a', 'b'])
    await store.save()
    const first = delivery.drainOutbox('c1')
    await waitUntil(() => clientState.calls.length === 1) // 'a' 已发出并阻塞在 gate
    const second = delivery.drainOutbox('c1') // 重入：等待在途 drain
    for (const release of clientState.gate.waiters.splice(0)) release()
    await Promise.all([first, second])
    expect(clientState.calls.map(([, text]) => text)).toEqual(['a', 'b'])
  })

  it('drain 中 setOutbox 替换 → 不错位（跳过旧代剩余，重读新代）', async () => {
    const clientState = makeClient()
    clientState.gate = { blockFirst: 1, waiters: [] }
    const { delivery, store } = makeDelivery({ client: clientState })
    store.setOutbox('c1', ['a1', 'a2'])
    await store.save()
    const drain = delivery.drainOutbox('c1')
    await waitUntil(() => clientState.calls.length === 1) // 'a1' 已发出、被 gate 阻塞
    store.setOutbox('c1', ['b1']) // 模拟 drain 期间 deliver() 整表替换
    for (const release of clientState.gate.waiters.splice(0)) release()
    await drain
    // 'a2'（旧代）被跳过；新代 'b1' 全部送达
    expect(clientState.calls.map(([, text]) => text)).toEqual(['a1', 'b1'])
  })
})

describe('红队A 修复回归：-14 不重试（自动投递与通知通道）', () => {
  it('push：-14 立即上抛（1 次，不轰炸）', async () => {
    const clientState = makeClient()
    clientState.failNext = 99
    clientState.failWith = new ILinkError('stale', false, '-14')
    const { delivery } = makeDelivery({ client: clientState })
    await expect(delivery.push('c1', '通知')).rejects.toMatchObject({ serverCode: '-14' })
    expect(clientState.calls).toHaveLength(1)
  })

  it('sendWithRetry：-14 不可重试 → 只发 1 次即返回（不再静默重试 10 次）', async () => {
    const clientState = makeClient()
    clientState.failNext = 99
    clientState.failWith = new ILinkError('stale', false, '-14')
    const { delivery } = makeDelivery({ client: clientState })
    await delivery.sendWithRetry('c1', '回复')
    expect(clientState.calls).toHaveLength(1)
  })
})
