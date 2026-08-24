import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { waitUntil } from './helpers.js'

import { Pipeline } from '../src/pipeline.js'
import { GatewayStateStore, loadGatewayState } from '../src/state.js'
import type { ILinkClient } from '../src/protocol.js'
import type {
  GatewayConfig, GatewayHarness, InboundMediaResult, MediaHandle, SendFileResult,
} from '../src/contracts.js'
import type { InboundMessage, WireItem } from '../src/types.js'

const IMAGE: WireItem = { type: 2, image_item: { media: { full_url: 'https://cdn.example.com/m' } } }
const VOICE: WireItem = { type: 3, voice_item: {} }

interface Deferred { resolve: (result: InboundMediaResult) => void }

class FakeMedia implements MediaHandle {
  calls: string[] = []
  active = 0
  maxActive = 0
  deferreds = new Map<string, Deferred>()
  immediate: InboundMediaResult = { paths: [], failures: [] }
  /** 该 dedupeKey 走阻塞（deferred）还是立即返回 */
  blocked = new Set<string>()

  async processInbound(_items: WireItem[], dedupeKey: string): Promise<InboundMediaResult> {
    this.calls.push(dedupeKey)
    if (!this.blocked.has(dedupeKey)) return this.immediate
    this.active += 1
    this.maxActive = Math.max(this.maxActive, this.active)
    const result = await new Promise<InboundMediaResult>((resolve) => { this.deferreds.set(dedupeKey, { resolve }) })
    this.deferreds.delete(dedupeKey) // 已解决即移除（resolve 幂等，双 resolve 无害）
    this.active -= 1
    return result
  }

  async sendFile(): Promise<SendFileResult> { return { ok: false, error: 'unused' } }
}

function makeHandle(sessionId: string) {
  return { sessionId, status: 'idle' as const, dispose: async () => {}, maxEventSeq: async () => 0 }
}

function inbound(partial: Partial<InboundMessage>): InboundMessage {
  return {
    dedupeKey: partial.dedupeKey ?? 'm1',
    chatId: partial.chatId ?? 'u1',
    userId: partial.userId ?? 'u1',
    group: partial.group ?? false,
    text: partial.text ?? '',
    items: partial.items ?? [IMAGE],
  }
}

function baseConfig(): GatewayConfig {
  return {
    allowedUsers: ['u1'], allowedGroups: [], workspace: '/tmp/ws',
    maxMessageChars: 3500, permissionMode: 'full', retryDelayMs: 80, emptyPollDelayMs: 5,
    cdnBase: 'https://novac2c.cdn.weixin.qq.com/c2c', maxMediaBytes: 100 * 1024 * 1024,
    inboxDir: '', workspaceBaseSource: 'resolved',
    notifyChatId: '', notifyOnTurnEnd: false,
  }
}

interface HarnessState {
  pipeline: Pipeline
  store: GatewayStateStore
  ac: AbortController
  followups: string[]
  followupImagePaths: Array<readonly string[] | undefined>
  sent: string[]
  media: FakeMedia
  pollTimes: number[]
  dir: string
}

function makePipeline(options: {
  media?: FakeMedia
  poll?: () => InboundMessage[]
  config?: Partial<GatewayConfig>
  onActivity?: (activity: 'poll-ok' | 'poll-error' | 'inbound') => void
  followup?: GatewayHarness['followup']
} = {}): HarnessState {
  const dir = mkdtempSync(path.join(tmpdir(), 'pl-'))
  const statePath = path.join(dir, 'state.json')
  const store = new GatewayStateStore(statePath, loadGatewayState(statePath))
  const ac = new AbortController()
  const followups: string[] = []
  const followupImagePaths: Array<readonly string[] | undefined> = []
  const sent: string[] = []
  const media = options.media ?? new FakeMedia()
  const pollTimes: number[] = []
  const client = {
    updatesBuffer: '',
    setContextToken: () => {},
    contextTokens: new Map(),
    poll: async () => {
      pollTimes.push(Date.now())
      return options.poll?.() ?? []
    },
  } as unknown as ILinkClient
  const pipeline = new Pipeline({
    client,
    store,
    harness: {
      getLiveAgent: () => undefined,
      resumeAgent: async (sessionId: string) => makeHandle(sessionId),
      createAgent: async (input: { sessionId: string; cwd: string }) => makeHandle(input.sessionId),
      followup: options.followup ?? ((_handle, text: string, imagePaths?: readonly string[]) => {
        followups.push(text)
        followupImagePaths.push(imagePaths)
      }),
      cancel: () => {},
      onTurnEnd: () => () => {},
      flushAndExtract: async () => ({ text: '', seq: 0 }),
      listSessionTitles: async () => [],
      listDirectory: async () => ({ path: '', entries: [] }),
    },
    config: { ...baseConfig(), ...options.config },
    log: { info: () => {}, error: () => {} },
    signal: ac.signal,
    bindings: {
      chat: async () => ({ handle: makeHandle('s1'), sentThroughSeq: 0, processing: Promise.resolve() }),
      getState: () => undefined,
      currentSessionId: () => undefined,
      chatIdOfSession: () => undefined,
      unbindChat: async () => '',
      stopChat: async () => '',
      switchByTitle: async () => ({ reply: '' }),
      dispose: async () => {},
    },
    commands: { handle: async () => {} },
    delivery: {
      sendWithRetry: async (_chatId: string, text: string) => { sent.push(text) },
      drainOutbox: async () => {},
      sendFile: async () => ({ ok: false, error: 'x' }),
    },
    media,
    typing: async () => {},
    ...(options.onActivity === undefined ? {} : { onActivity: options.onActivity }),
  })
  return { pipeline, store, ac, followups, followupImagePaths, sent, media, pollTimes, dir }
}

describe('媒体消息恰一次（幂等短路修复）', () => {
  it('纯媒体重放：下载只发生一次、文字提示不丢、队列清空', async () => {
    const media = new FakeMedia()
    media.immediate = { paths: ['/ws/a.png'], failures: [] }
    const { pipeline, followups, followupImagePaths, store } = makePipeline({ media })
    const msg = inbound({ dedupeKey: 'm1', text: '', items: [IMAGE] })
    await pipeline.processForTest(msg)
    await pipeline.processForTest(msg) // 重放
    expect(media.calls).toEqual(['m1'])
    expect(followups).toEqual(['[收到文件] /ws/a.png（共 1 个）'])
    expect(followupImagePaths).toEqual([['/ws/a.png']])
    expect(store.state.pendingQueue).toHaveLength(0)
  })

  it('等待异步 followup 完成后再结束（图片注入不可丢）', async () => {
    let resolved = false
    const media = new FakeMedia()
    media.immediate = { paths: ['/ws/a.png'], failures: [] }
    const { pipeline } = makePipeline({
      media,
      followup: async () => {
        await new Promise((resolve) => setTimeout(resolve, 30))
        resolved = true
      },
    })
    await pipeline.processForTest(inbound({ dedupeKey: 'm-async', text: '', items: [IMAGE] }))
    expect(resolved).toBe(true)
  })

  it('文字+媒体：原文、收到文件、失败标注三者齐全', async () => {
    const media = new FakeMedia()
    media.immediate = { paths: ['/ws/f.png'], failures: [{ name: 'bad.png', reason: '超时' }] }
    const { pipeline, followups } = makePipeline({ media })
    await pipeline.processForTest(inbound({ dedupeKey: 'm1', text: '看图', items: [IMAGE] }))
    expect(followups).toEqual(['看图\n[收到文件] /ws/f.png（共 1 个）\n[下载失败: bad.png 超时]'])
  })

  it('语音+媒体混合：语音标注 + 媒体路径都进模型', async () => {
    const media = new FakeMedia()
    media.immediate = { paths: ['/ws/p.png'], failures: [] }
    const { pipeline, followups } = makePipeline({ media })
    await pipeline.processForTest(inbound({ dedupeKey: 'm1', text: 'hi', items: [VOICE, IMAGE] }))
    expect(followups).toEqual(['hi\n（本消息含语音，无法识别，已忽略）\n[收到文件] /ws/p.png（共 1 个）'])
  })

  it('纯语音重放：拒识只发一次（B4 幂等；首次互动补发命令清单也只一次）', async () => {
    const { pipeline, sent, followups } = makePipeline()
    const msg = inbound({ dedupeKey: 'v1', text: '', items: [VOICE] })
    await pipeline.processForTest(msg)
    await pipeline.processForTest(msg)
    expect(sent.filter((t) => t === '无法识别语音消息')).toHaveLength(1)
    expect(sent.filter((t) => t.startsWith('📋'))).toHaveLength(1)
    expect(followups).toEqual([])
  })
})

describe('并发与背压（R7/R13）', () => {
  it('慢下载不阻塞其他 chat（poll 级 spawn + per-chat 队列）', async () => {
    const media = new FakeMedia()
    media.blocked.add('m1')
    media.immediate = { paths: ['/b.png'], failures: [] }
    const { pipeline, followups } = makePipeline({ media })
    const slow = pipeline.processForTest(inbound({ dedupeKey: 'm1', chatId: 'ca', text: '', items: [IMAGE] }))
    await pipeline.processForTest(inbound({ dedupeKey: 'm2', chatId: 'cb', text: '', items: [IMAGE] }))
    expect(followups).toContain('[收到文件] /b.png（共 1 个）') // chatB 已完成
    expect(media.calls).toEqual(['m1', 'm2'])
    media.deferreds.get('m1')!.resolve({ paths: ['/a.png'], failures: [] })
    await slow
    expect(followups).toContain('[收到文件] /a.png（共 1 个）')
  })

  it('同 chat N 文件：per-chat 串行（第二文件不越过第一文件开始）', async () => {
    const media = new FakeMedia()
    media.blocked.add('m1')
    media.immediate = { paths: [], failures: [] }
    const { pipeline } = makePipeline({ media })
    const first = pipeline.processForTest(inbound({ dedupeKey: 'm1', chatId: 'u1', items: [IMAGE] }))
    await waitUntil(() => media.calls.length === 1)
    const second = pipeline.processForTest(inbound({ dedupeKey: 'm2', chatId: 'u1', items: [IMAGE] }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(media.calls).toEqual(['m1']) // 第二文件未开始
    media.deferreds.get('m1')!.resolve({ paths: [], failures: [] })
    await Promise.all([first, second])
    expect(media.calls).toEqual(['m1', 'm2'])
  })

  it('全局处理限额器：并发 ≤8，全部完成后无泄漏', async () => {
    const media = new FakeMedia()
    for (let i = 0; i < 10; i++) media.blocked.add(`m${i}`)
    const { pipeline, followups } = makePipeline({ media })
    const promises = Array.from({ length: 10 }, (_, i) =>
      pipeline.processForTest(inbound({ dedupeKey: `m${i}`, chatId: `c${i}`, items: [IMAGE] })))
    await waitUntil(() => media.calls.length === 8)
    expect(media.maxActive).toBeLessThanOrEqual(8)
    expect(media.calls.length).toBe(8)
    // 阶梯式放行：每放行一批，排队者逐个获得槽位并创建新 deferred；
    // resolve 幂等，持续放行直至全部进入且全部 deferred 已解决
    while (media.calls.length < 10 || media.deferreds.size > 0) {
      for (const deferred of [...media.deferreds.values()]) deferred.resolve({ paths: [], failures: [] })
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    await Promise.all(promises)
    expect(media.maxActive).toBeLessThanOrEqual(8)
    expect(followups).toHaveLength(10)
  })

  it('poll 不停摆：处理阻塞期间轮询继续', async () => {
    const media = new FakeMedia()
    media.blocked.add('m1')
    let served = false
    const { pipeline, ac, pollTimes } = makePipeline({
      media,
      poll: () => {
        if (!served) { served = true; return [inbound({ dedupeKey: 'm1', chatId: 'ca', items: [IMAGE] })] }
        return []
      },
    })
    pipeline.startPolling()
    await waitUntil(() => media.calls.length === 1)
    await waitUntil(() => pollTimes.length >= 3, 3000)
    // 处理仍阻塞，但轮询继续跑了 ≥3 次
    expect(media.calls.length).toBe(1)
    media.deferreds.get('m1')!.resolve({ paths: [], failures: [] })
    ac.abort()
    await pipeline.flush()
  })

  it('MAX_PENDING 达阈：poll 节流且消息全部处理（不丢）', async () => {
    const media = new FakeMedia() // 立即返回：处理极快，节流由入队瞬间判定
    let served = false
    const { pipeline, pollTimes, followups } = makePipeline({
      media,
      config: { retryDelayMs: 80, emptyPollDelayMs: 5 },
      poll: () => {
        if (!served) {
          served = true
          return Array.from({ length: 150 }, (_, i) => inbound({ dedupeKey: `m${i}`, chatId: `c${i}`, items: [IMAGE] }))
        }
        return []
      },
    })
    pipeline.startPolling()
    await waitUntil(() => pollTimes.length >= 2)
    expect(pollTimes[1]! - pollTimes[0]!).toBeGreaterThanOrEqual(60)
    await waitUntil(() => followups.length === 150, 5000)
  })
})

describe('活动上报护栏（P3）', () => {
  it('onActivity 抛错不影响轮询（护栏 + 只记日志）', async () => {
    let served = false
    const { pipeline, ac, pollTimes } = makePipeline({
      onActivity: () => { throw new Error('健康上报崩溃') },
      poll: () => {
        if (!served) { served = true; return [inbound({ dedupeKey: 'm1', chatId: 'ca', items: [IMAGE] })] }
        return []
      },
    })
    pipeline.startPolling()
    await waitUntil(() => pollTimes.length >= 3)
    expect(pollTimes.length).toBeGreaterThanOrEqual(3)
    ac.abort()
    await pipeline.flush()
  })
})
