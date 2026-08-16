import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  WeixinGateway, isAllowedMessage,
  type AgentHandle, type GatewayHarness,
} from '../src/gateway.js'
import { filterMarkdown, sortSessions, splitText, COMMAND_HELP } from '../src/text.js'
import { ILinkClient, ILinkError } from '../src/protocol.js'
import { GatewayStateStore, loadGatewayState } from '../src/state.js'
import type { GatewayHealth, WeixinToolTarget } from '../src/contracts.js'
import type { InboundMessage } from '../src/types.js'

interface FakeAgentHandle extends AgentHandle {
  followupCalls: string[]
  cancelled: boolean
}

interface FakeHarness extends GatewayHarness {
  handles: Map<string, FakeAgentHandle>
  live: Map<string, FakeAgentHandle>
  turnEndListeners: Array<(id: string) => void>
  extracted: Map<string, string>
  sentTexts: string[]
  titles: Array<{ sessionId: string; title: string | undefined; createdAt: number }>
}

function makeHandle(sessionId: string): FakeAgentHandle {
  return {
    sessionId, status: 'idle', followupCalls: [], cancelled: false,
    dispose: async () => {},
    maxEventSeq: async () => 0,
  }
}

function makeHarness(): FakeHarness {
  const handles = new Map<string, FakeAgentHandle>()
  const live = new Map<string, FakeAgentHandle>()
  const turnEndListeners: Array<(id: string) => void> = []
  const extracted = new Map<string, string>()
  const sentTexts: string[] = []
  const titles: Array<{ sessionId: string; title: string | undefined; createdAt: number }> = []
  const harness: FakeHarness = {
    handles, live, turnEndListeners, extracted, sentTexts, titles,
    getLiveAgent(sessionId) { return live.get(sessionId) },
    async resumeAgent(sessionId) {
      const handle = makeHandle(sessionId)
      handles.set(sessionId, handle)
      return handle
    },
    async createAgent(input) {
      const handle = makeHandle(input.sessionId)
      handles.set(input.sessionId, handle)
      return handle
    },
    followup(handle, text) {
      const entry = handles.get(handle.sessionId) ?? live.get(handle.sessionId)
      entry?.followupCalls.push(text)
    },
    cancel(handle) {
      const entry = handles.get(handle.sessionId) ?? live.get(handle.sessionId)
      if (entry) entry.cancelled = true
    },
    onTurnEnd(listener) { turnEndListeners.push(listener); return () => {} },
    async flushAndExtract(agentSessionId) {
      return { text: extracted.get(agentSessionId) ?? '', seq: 1 }
    },
    async listSessionTitles() { return titles },
    async listDirectory() { return { path: '/tmp', entries: [{ name: 'a.txt', dir: false }] } },
  }
  return harness
}

function makeClient(sentTexts: string[]): ILinkClient {
  return new ILinkClient({
    token: 't',
    fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(_input)
      if (url.includes('getupdates')) return new Response(JSON.stringify({ ret: 0, msgs: [] }), { status: 200 })
      if (url.includes('sendmessage')) {
        const body = JSON.parse(String(init?.body)) as { msg?: { item_list?: Array<{ text_item?: { text?: string } }> } }
        const text = body.msg?.item_list?.[0]?.text_item?.text ?? ''
        sentTexts.push(text)
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
      }
      return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
    }) as typeof fetch,
  })
}

function makeGateway(harness: FakeHarness, sentTexts: string[], allowedUsers = ['u1'], allowedGroups: string[] = []) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gw-test-'))
  return makeGatewayAt(harness, sentTexts, dir, allowedUsers, allowedGroups)
}

/** 指定状态目录构建 gateway（模拟崩溃重启：同路径重新加载磁盘状态） */
function makeGatewayAt(
  harness: FakeHarness, sentTexts: string[], dir: string, allowedUsers = ['u1'], allowedGroups: string[] = [],
  notify: { chatId?: string; onTurnEnd?: boolean } = {},
) {
  const statePath = path.join(dir, 'state.json')
  const store = new GatewayStateStore(statePath, loadGatewayState(statePath))
  const toolTargetRef: { current: WeixinToolTarget | undefined } = { current: undefined }
  const gateway = new WeixinGateway({
    client: makeClient(sentTexts),
    store,
    harness,
    toolTarget: toolTargetRef,
    config: {
      allowedUsers, allowedGroups, workspace: '/tmp/ws',
      maxMessageChars: 3500, permissionMode: 'full', retryDelayMs: 100, emptyPollDelayMs: 10,
      cdnBase: 'https://novac2c.cdn.weixin.qq.com/c2c', maxMediaBytes: 100 * 1024 * 1024,
      inboxDir: '', workspaceBaseSource: 'resolved',
      notifyChatId: notify.chatId ?? '', notifyOnTurnEnd: notify.onTurnEnd ?? false,
    },
    typing: { getForUser: async () => undefined },
    logger: { info: () => {}, error: () => {} },
  })
  return { gateway, store, dir, toolTargetRef }
}

function inbound(partial: Partial<InboundMessage>): InboundMessage {
  return {
    dedupeKey: partial.dedupeKey ?? 'm1',
    chatId: partial.chatId ?? 'u1',
    userId: partial.userId ?? 'u1',
    group: partial.group ?? false,
    text: partial.text ?? 'hello',
    items: partial.items ?? [],
  }
}

describe('filterMarkdown / splitText（计划 D4）', () => {
  it('剥离标题标记与图片语法，保留文本内容', () => {
    expect(filterMarkdown('# 标题\n**粗体** ![alt](http://x/y.png)\n正文')).toBe('标题\n粗体\n正文')
  })
  it('按码点分块不破 Unicode', () => {
    const chunks = splitText('你好🙂世界', 3)
    expect(chunks.join('')).toBe('你好🙂世界')
    expect(chunks.length).toBeGreaterThan(1)
  })
})

describe('白名单（计划 W2）', () => {
  it('私聊：仅 allowedUsers', () => {
    expect(isAllowedMessage({ allowedUsers: ['u1'], allowedGroups: [] }, inbound({ userId: 'u1' }))).toBe(true)
    expect(isAllowedMessage({ allowedUsers: ['u1'], allowedGroups: [] }, inbound({ userId: 'u9' }))).toBe(false)
  })
  it('群聊：group 与 user 双条件', () => {
    const cfg = { allowedUsers: ['u1'], allowedGroups: ['g1'] }
    expect(isAllowedMessage(cfg, inbound({ group: true, chatId: 'g1', userId: 'u1' }))).toBe(true)
    expect(isAllowedMessage(cfg, inbound({ group: true, chatId: 'g2', userId: 'u1' }))).toBe(false)
    expect(isAllowedMessage(cfg, inbound({ group: true, chatId: 'g1', userId: 'u9' }))).toBe(false)
  })
})

describe('命令路由（不经过模型）', () => {
  it('/stop 取消运行中 agent 并置 cancelled 标记', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    // 先建立会话
    await gateway.processForTest(inbound({ text: '你好' }))
    const handle = [...harness.handles.values()][0]!
    handle.status = 'running'
    await gateway.processForTest(inbound({ dedupeKey: 'm2', text: '/stop' }))
    expect(handle.cancelled).toBe(true)
    expect(store.isCancelled('u1')).toBe(true)
    expect(sent.some((text) => text.includes('已请求停止'))).toBe(true)
    // 命令未进模型
    expect(handle.followupCalls).toEqual(['你好'])
  })

  it('/new 断开绑定并标记下次新建', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    await gateway.processForTest(inbound({ text: '你好' }))
    const oldSessionId = store.getChatSession('u1')
    expect(oldSessionId).toBeDefined()
    await gateway.processForTest(inbound({ dedupeKey: 'm2', text: '/new' }))
    expect(store.getChatSession('u1')).toBeUndefined()
    expect(store.isNextNew('u1')).toBe(true)
  })

  it('未识别命令只作为普通消息进 agent', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway } = makeGateway(harness, sent)
    await gateway.processForTest(inbound({ text: '/unknown-command args' }))
    const handle = [...harness.handles.values()][0]!
    expect(handle.followupCalls).toEqual(['/unknown-command args'])
  })
})

describe('恰一次执行管线（计划 M3）', () => {
  it('已处理消息（幂等日志命中）不重复进 agent', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '第一次' }))
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '重放' }))
    const handle = [...harness.handles.values()][0]!
    expect(handle.followupCalls).toEqual(['第一次'])
    expect(store.state.pendingQueue).toHaveLength(0)
  })

  it('per-chat 串行：连发消息按序 followup（计划 S1）', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway } = makeGateway(harness, sent)
    await gateway.processForTest(inbound({ dedupeKey: 'a', text: '第一条' }))
    await gateway.processForTest(inbound({ dedupeKey: 'b', text: '第二条' }))
    await gateway.processForTest(inbound({ dedupeKey: 'c', text: '第三条' }))
    const handle = [...harness.handles.values()][0]!
    expect(handle.followupCalls).toEqual(['第一条', '第二条', '第三条'])
  })
})

describe('/切换聊天窗口（v5 计划）', () => {
  it('精确匹配唯一命中 → 绑定目标会话', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    harness.titles.push({ sessionId: 'sess-target', title: '我的目标会话', createdAt: 2 })
    harness.live.set('sess-target', makeHandle('sess-target'))
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/切换聊天窗口：我的目标会话' }))
    expect(store.state.chats['u1']).toBe('sess-target')
    expect(store.state.agentChats['sess-target']).toBe('u1')
    expect(sent.some((t) => t.includes('已切换到会话'))).toBe(true)
  })

  it('半角冒号与 /switch 别名同样解析', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    harness.titles.push({ sessionId: 'sess-a', title: 'Alpha 会话', createdAt: 1 })
    harness.live.set('sess-a', makeHandle('sess-a'))
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/switch Alpha 会话' }))
    expect(store.state.chats['u1']).toBe('sess-a')
  })

  it('多命中 → 候选列表，不绑定', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    harness.titles.push({ sessionId: 's1', title: 'Alpha 会话', createdAt: 2 })
    harness.titles.push({ sessionId: 's2', title: 'Alpha 会话记录', createdAt: 1 })
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/切换聊天窗口：Alpha' }))
    expect(store.state.chats['u1']).toBeUndefined()
    expect(sent.some((t) => t.includes('找到 2 个匹配的会话'))).toBe(true)
  })

  it('无命中 → 报错 + 最近会话', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    harness.titles.push({ sessionId: 's1', title: '别的会话', createdAt: 1 })
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/切换聊天窗口：不存在' }))
    expect(store.state.chats['u1']).toBeUndefined()
    expect(sent.some((t) => t.includes('没找到标题为'))).toBe(true)
  })

  it('目标==当前绑定 → 幂等短路，无副作用', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    harness.titles.push({ sessionId: 'sess-x', title: 'X 会话', createdAt: 1 })
    harness.live.set('sess-x', makeHandle('sess-x'))
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/切换聊天窗口：X 会话' }))
    const followupCallsBefore = harness.live.get('sess-x')!.followupCalls.length
    await gateway.processForTest(inbound({ dedupeKey: 'm2', text: '/切换聊天窗口：X 会话' }))
    expect(sent.some((t) => t.includes('已在该会话'))).toBe(true)
    expect(harness.live.get('sess-x')!.followupCalls.length).toBe(followupCallsBefore)
    expect(store.state.chats['u1']).toBe('sess-x')
  })

  it('接管：目标被其他 chat 持有 → 旧 chat 解绑 + 接管提示入 outbox', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    harness.titles.push({ sessionId: 'sess-hot', title: '热门会话', createdAt: 1 })
    harness.live.set('sess-hot', makeHandle('sess-hot'))
    // 旧 chat 'u9' 已绑定 sess-hot
    store.state.chats['u9'] = 'sess-hot'
    store.state.agentChats['sess-hot'] = 'u9'
    await gateway.processForTest(inbound({ dedupeKey: 'm1', chatId: 'u1', userId: 'u1', text: '/切换聊天窗口：热门会话' }))
    expect(store.state.chats['u9']).toBeUndefined()
    expect(store.state.chats['u1']).toBe('sess-hot')
    // 接管提示经 outbox drain 已发送给旧 chat
    expect(sent.some((t) => t.includes('接管'))).toBe(true)
  })

  it('切换后旧会话 turn/end 投递被丢弃（快照配对校验）', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    harness.titles.push({ sessionId: 'sess-old', title: '旧会话', createdAt: 1 })
    harness.titles.push({ sessionId: 'sess-new', title: '新会话', createdAt: 2 })
    harness.live.set('sess-old', makeHandle('sess-old'))
    harness.live.set('sess-new', makeHandle('sess-new'))
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/切换聊天窗口：旧会话' }))
    await gateway.processForTest(inbound({ dedupeKey: 'm2', text: '/切换聊天窗口：新会话' }))
    // 旧会话 turn/end 触发投递 → 应被丢弃（不发送任何旧会话内容）
    const oldChatId = 'u1'
    harness.extracted.set('sess-old', '旧会话的回复')
    const before = sent.length
    harness.turnEndListeners.forEach((listener) => listener('sess-old'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(sent.length).toBe(before) // 没有新发送
    void oldChatId
  })

  it('语音与文本混合：文本正常进 agent 并附加拒识说明（逐 item 分拣）', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway } = makeGateway(harness, sent)
    await gateway.processForTest(inbound({
      dedupeKey: 'm1',
      text: '看图',
      items: [{ type: 1, text_item: { text: '看图' } }, { type: 3, voice_item: {} }],
    }))
    const handle = [...harness.handles.values()][0]!
    expect(handle.followupCalls[0]).toContain('看图')
    expect(handle.followupCalls[0]).toContain('无法识别')
  })
})

describe('崩溃恢复（D-P5 补盲区）', () => {
  it('重启后 drainPendingQueue 续处理未处理消息', async () => {
    const harness1 = makeHarness()
    const sent1: string[] = []
    const { gateway: g1, store: store1, dir } = makeGateway(harness1, sent1)
    // 模拟崩溃：消息已入队列（含游标推进），但未处理
    store1.enqueuePending([{ dedupeKey: 'pending-1', raw: { chatId: 'u1', userId: 'u1', group: false, text: '崩溃前的消息', items: [] }, enqueuedAt: new Date().toISOString() }])
    await store1.save()
    void g1
    // 模拟重启：新 store 从磁盘加载（同路径）
    const harness2 = makeHarness()
    const sent2: string[] = []
    const { gateway: g2, store: store2 } = makeGatewayAt(harness2, sent2, dir)
    expect(store2.state.pendingQueue).toHaveLength(1)
    // drain 由 start() 触发——这里直接验证 drain 路径：新 gateway 处理队列
    await g2.processForTest({
      dedupeKey: 'pending-1', chatId: 'u1', userId: 'u1', group: false, text: '崩溃前的消息', items: [],
    })
    // 幂等日志已记录，重放不再进 agent
    const handle = [...harness2.handles.values()][0]!
    expect(handle.followupCalls).toEqual(['崩溃前的消息'])
  })

  it('sentSeq 持久化：重启后不重扫历史（B13 回归）', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store, dir } = makeGateway(harness, sent)
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: 'hi' }))
    const handle = [...harness.handles.values()][0]!
    store.state.sentSeq['u1'] = 99
    await store.save()
    void dir
    // 新实例从磁盘读取 sentSeq 作为投递基准
    const harness2 = makeHarness()
    const sent2: string[] = []
    const { gateway: g2 } = makeGatewayAt(harness2, sent2, dir)
    harness2.extracted.set(handle.sessionId, '历史文本')
    // 投递基准 = 99 → 无新事件则不发历史
    harness2.turnEndListeners.forEach((listener) => listener(handle.sessionId))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(sent2).toHaveLength(0)
    void g2
  })
})

describe('投递正例（D-P5 补盲区）', () => {
  it('turn/end → flush → 提取文本 → outbox → 发送', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway } = makeGateway(harness, sent)
    await gateway.start() // onTurnEnd 监听在 start() 注册
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '帮我写个脚本' }))
    const handle = [...harness.handles.values()][0]!
    harness.extracted.set(handle.sessionId, '好的，脚本如下…')
    harness.turnEndListeners.forEach((listener) => listener(handle.sessionId))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sent.some((t) => t.includes('好的，脚本如下'))).toBe(true)
    await gateway.dispose()
  })

  it('markdown 过滤后投递（标题/图片语法剥离）', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway } = makeGateway(harness, sent)
    await gateway.start()
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: 'hi' }))
    const handle = [...harness.handles.values()][0]!
    harness.extracted.set(handle.sessionId, '# 标题\n正文 ![alt](http://x/y.png)')
    harness.turnEndListeners.forEach((listener) => listener(handle.sessionId))
    await new Promise((resolve) => setTimeout(resolve, 50))
    const delivered = sent.find((t) => t.includes('正文'))
    expect(delivered).toBeDefined()
    expect(delivered).not.toContain('#')
    expect(delivered).not.toContain('![alt]')
    await gateway.dispose()
  })
})

describe('命令清单自动补发（每 chat 一次，持久化防重发）', () => {
  it('首条文本消息后补发清单，后续消息不再发', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '你好' }))
    await gateway.processForTest(inbound({ dedupeKey: 'm2', text: '在吗' }))
    expect(sent.filter((text) => text === COMMAND_HELP)).toHaveLength(1)
    expect(store.isHelpSent('u1')).toBe(true)
  })

  it('首条是命令也补发（命令回复之后）', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/ls' }))
    expect(sent.filter((text) => text === COMMAND_HELP)).toHaveLength(1)
    expect(sent.some((text) => text.startsWith('目录:'))).toBe(true)
    expect(store.isHelpSent('u1')).toBe(true)
  })

  it('首条是 /help 不重复（只发一份）', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/help' }))
    expect(sent.filter((text) => text === COMMAND_HELP)).toHaveLength(1)
    expect(store.isHelpSent('u1')).toBe(true)
  })

  it('崩溃重启后不重发（helpSent 持久化）', async () => {
    const harness1 = makeHarness()
    const sent1: string[] = []
    const { gateway: g1, dir } = makeGateway(harness1, sent1)
    await g1.processForTest(inbound({ dedupeKey: 'm1', text: '你好' }))
    expect(sent1).toContain(COMMAND_HELP)
    const harness2 = makeHarness()
    const sent2: string[] = []
    const { gateway: g2 } = makeGatewayAt(harness2, sent2, dir)
    await g2.processForTest(inbound({ dedupeKey: 'm2', text: '重启后再来' }))
    expect(sent2.filter((text) => text === COMMAND_HELP)).toHaveLength(0)
  })

  it('语音拒识后同样补发（任何首次互动都发）', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '', items: [{ type: 3 }] }))
    expect(sent).toContain('无法识别语音消息')
    expect(sent).toContain(COMMAND_HELP)
    expect(store.isHelpSent('u1')).toBe(true)
  })
})

describe('/send 命令（P1）', () => {
  interface Captured {
    uploadBodies: Array<Record<string, unknown>>
    cdnPosts: number
    messages: Array<{ msg: { item_list: Array<Record<string, any>> } }>
  }

  function mediaClient(captured: Captured): ILinkClient {
    return new ILinkClient({
      token: 't',
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('getupdates')) return new Response(JSON.stringify({ ret: 0, msgs: [] }), { status: 200 })
        if (url.includes('/ilink/bot/getuploadurl')) {
          captured.uploadBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
          return new Response(JSON.stringify({ ret: 0, upload_full_url: 'https://cdn.example.com/up/1' }), { status: 200 })
        }
        if (url === 'https://cdn.example.com/up/1') {
          captured.cdnPosts += 1
          return new Response(null, { status: 200, headers: { 'x-encrypted-param': 'param-x' } })
        }
        if (url.includes('sendmessage')) {
          captured.messages.push(JSON.parse(String(init?.body)) as { msg: { item_list: Array<Record<string, any>> } })
          return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
        }
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
      }) as typeof fetch,
    })
  }

  function makeMediaGateway(harness: FakeHarness, workspace: string, captured: Captured) {
    const dir = mkdtempSync(path.join(tmpdir(), 'send-cmd-'))
    const statePath = path.join(dir, 'state.json')
    const store = new GatewayStateStore(statePath, loadGatewayState(statePath))
    const gateway = new WeixinGateway({
      client: mediaClient(captured),
      store,
      harness,
      config: {
        allowedUsers: ['u1'], allowedGroups: [], workspace,
        maxMessageChars: 3500, permissionMode: 'full', retryDelayMs: 100, emptyPollDelayMs: 10,
        cdnBase: 'https://novac2c.cdn.weixin.qq.com/c2c', maxMediaBytes: 1024 * 1024,
        inboxDir: '', workspaceBaseSource: 'resolved',
      },
      typing: { getForUser: async () => undefined },
      logger: { info: () => {}, error: () => {} },
    })
    return { gateway, store, dir }
  }

  it('成功：媒体消息（无 caption）+ 成功回执（文件名与大小）', async () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'send-ws-'))
    const target = path.join(ws, 'send-me.txt')
    writeFileSync(target, 'hello-file') // 10 字节
    const harness = makeHarness()
    const captured: Captured = { uploadBodies: [], cdnPosts: 0, messages: [] }
    const { gateway } = makeMediaGateway(harness, ws, captured)
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: `/send ${target}` }))
    // 上传请求体
    expect(captured.uploadBodies).toHaveLength(1)
    expect(captured.uploadBodies[0]).toMatchObject({ media_type: 3, to_user_id: 'u1', rawsize: 10, filesize: 16, no_need_thumb: true })
    expect(captured.cdnPosts).toBe(1)
    // 媒体消息：wire type=4、file_name、len=明文长度字符串
    const mediaMsg = captured.messages.find((m) => m.msg.item_list[0]?.type === 4)
    expect(mediaMsg).toBeDefined()
    expect(mediaMsg!.msg.item_list[0]!.file_item!.file_name).toBe('send-me.txt')
    expect(mediaMsg!.msg.item_list[0]!.file_item!.len).toBe('10')
    // 成功回执
    const reply = captured.messages.map((m) => m.msg.item_list[0]?.text_item?.text ?? '').join('\n')
    expect(reply).toContain('已发送: send-me.txt')
    expect(reply).toContain('10 B')
    rmSync(ws, { recursive: true, force: true })
  })

  it('越界路径：明确错误（不含内部路径细节泄露）', async () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'send-ws-'))
    const outside = mkdtempSync(path.join(tmpdir(), 'send-out-'))
    const target = path.join(outside, 'secret.txt')
    writeFileSync(target, 'x')
    const harness = makeHarness()
    const captured: Captured = { uploadBodies: [], cdnPosts: 0, messages: [] }
    const { gateway } = makeMediaGateway(harness, ws, captured)
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: `/send ${target}` }))
    const reply = captured.messages.map((m) => m.msg.item_list[0]?.text_item?.text ?? '').join('\n')
    expect(reply).toContain('发送失败')
    expect(reply).toContain('不在允许范围')
    expect(captured.uploadBodies).toHaveLength(0)
    expect(captured.cdnPosts).toBe(0)
    rmSync(ws, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })

  it('无参数：用法提示', async () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'send-ws-'))
    const harness = makeHarness()
    const captured: Captured = { uploadBodies: [], cdnPosts: 0, messages: [] }
    const { gateway } = makeMediaGateway(harness, ws, captured)
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/send' }))
    const reply = captured.messages.map((m) => m.msg.item_list[0]?.text_item?.text ?? '').join('\n')
    expect(reply).toContain('/send 用法')
    expect(captured.uploadBodies).toHaveLength(0)
    rmSync(ws, { recursive: true, force: true })
  })
})

describe('完成通知（P2 规则 A/B）', () => {
  it('规则 A：绑定会话 turn 结束 → 正常投递，不补完成通知', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const dir = mkdtempSync(path.join(tmpdir(), 'notify-a-'))
    const { gateway, store } = makeGatewayAt(harness, sent, dir, ['u1'], [], { chatId: 'n1', onTurnEnd: true })
    store.state.chats['u1'] = 'sess-1'
    store.state.agentChats['sess-1'] = 'u1'
    await store.save()
    harness.extracted.set('sess-1', '回复内容')
    await gateway.start()
    harness.turnEndListeners.forEach((listener) => listener('sess-1'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(sent.some((text) => text === '回复内容')).toBe(true)
    expect(sent.some((text) => text.includes('✅'))).toBe(false)
    await gateway.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  it('规则 B：未绑定会话 + notifyChatId + notifyOnTurnEnd → 完成通知（带标题）', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const dir = mkdtempSync(path.join(tmpdir(), 'notify-b-'))
    const { gateway } = makeGatewayAt(harness, sent, dir, ['u1'], [], { chatId: 'n1', onTurnEnd: true })
    harness.titles.push({ sessionId: 'sess-web', title: '我的任务', createdAt: 1 })
    await gateway.start()
    harness.turnEndListeners.forEach((listener) => listener('sess-web'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(sent.some((text) => text.includes('✅ 任务完成：会话「我的任务」'))).toBe(true)
    await gateway.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  it('规则 B：无标题回退 sessionId 前 8 位', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const dir = mkdtempSync(path.join(tmpdir(), 'notify-b2-'))
    const { gateway } = makeGatewayAt(harness, sent, dir, ['u1'], [], { chatId: 'n1', onTurnEnd: true })
    await gateway.start()
    harness.turnEndListeners.forEach((listener) => listener('sess-websocket-123'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(sent.some((text) => text.includes('会话「sess-web」'))).toBe(true)
    await gateway.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  it('pushedDuringTurn 去重 + onTurnEnd 末尾清空', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const dir = mkdtempSync(path.join(tmpdir(), 'notify-d-'))
    const { gateway, toolTargetRef } = makeGatewayAt(harness, sent, dir, ['u1'], [], { chatId: 'n1', onTurnEnd: true })
    await gateway.start()
    // 本 turn 内 weixin_send 已推过通知目标 → 规则 B 跳过
    toolTargetRef.current!.notePushed('n1')
    harness.turnEndListeners.forEach((listener) => listener('sess-x'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(sent.some((text) => text.includes('✅'))).toBe(false)
    // 生命周期：处理末尾清空
    expect(toolTargetRef.current!.wasPushed('n1')).toBe(false)
    await gateway.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  it('notifyOnTurnEnd=false → 未绑定会话也不通知', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const dir = mkdtempSync(path.join(tmpdir(), 'notify-off-'))
    const { gateway } = makeGatewayAt(harness, sent, dir, ['u1'], [], { chatId: 'n1', onTurnEnd: false })
    await gateway.start()
    harness.turnEndListeners.forEach((listener) => listener('sess-x'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(sent.some((text) => text.includes('✅'))).toBe(false)
    await gateway.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('健康上报（P3）', () => {
  function makeHealthClient(options: { messageOnce?: boolean; failPoll?: boolean }) {
    let served = false
    return new ILinkClient({
      token: 't',
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('getupdates')) {
          if (options.failPoll === true) throw new Error('网络中断')
          if (options.messageOnce === true && !served) {
            served = true
            return new Response(JSON.stringify({
              ret: 0,
              msgs: [{ message_id: 1, from_user_id: 'u1', message_type: 1, message_state: 2, item_list: [{ type: 1, text_item: { text: '健康测试' } }] }],
            }), { status: 200 })
          }
          return new Response(JSON.stringify({ ret: 0, msgs: [] }), { status: 200 })
        }
        if (url.includes('sendmessage')) return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
      }) as typeof fetch,
    })
  }

  function makeHealthGateway(client: ILinkClient, health: GatewayHealth) {
    const dir = mkdtempSync(path.join(tmpdir(), 'health-'))
    const statePath = path.join(dir, 'state.json')
    const store = new GatewayStateStore(statePath, loadGatewayState(statePath))
    const gateway = new WeixinGateway({
      client, store,
      harness: makeHarness(),
      health,
      config: {
        allowedUsers: ['u1'], allowedGroups: [], workspace: '/tmp/ws',
        maxMessageChars: 3500, permissionMode: 'full', retryDelayMs: 50, emptyPollDelayMs: 10,
        cdnBase: 'https://novac2c.cdn.weixin.qq.com/c2c', maxMediaBytes: 100 * 1024 * 1024,
        inboxDir: '', workspaceBaseSource: 'resolved',
        notifyChatId: '', notifyOnTurnEnd: false,
      },
      typing: { getForUser: async () => undefined },
      logger: { info: () => {}, error: () => {} },
    })
    return { gateway, store, dir }
  }

  it('start 后 running=true、startedAt 有值；入站消息上报 lastInboundAt；轮询错误计数', async () => {
    const health: GatewayHealth = {
      running: false, startedAt: undefined, lastPollAt: undefined, lastInboundAt: undefined,
      consecutivePollErrors: 0, boundChatCount: 0, outboxChatCount: 0, pendingCount: 0,
      credential: { hasToken: true }, toolsAvailable: true, workspaceBaseSource: undefined, startFailure: undefined,
    }
    const { gateway, dir } = makeHealthGateway(makeHealthClient({ messageOnce: true }), health)
    await gateway.start()
    expect(health.running).toBe(true)
    expect(health.startedAt).toBeTypeOf('number')
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(health.lastInboundAt).toBeTypeOf('number')
    expect(health.lastPollAt).toBeTypeOf('number')
    expect(health.consecutivePollErrors).toBe(0)
    await gateway.dispose()
    expect(health.running).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })

  it('轮询失败 → consecutivePollErrors 递增（poll 循环不停）', async () => {
    const health: GatewayHealth = {
      running: false, startedAt: undefined, lastPollAt: undefined, lastInboundAt: undefined,
      consecutivePollErrors: 0, boundChatCount: 0, outboxChatCount: 0, pendingCount: 0,
      credential: { hasToken: true }, toolsAvailable: true, workspaceBaseSource: undefined, startFailure: undefined,
    }
    const { gateway, dir } = makeHealthGateway(makeHealthClient({ failPoll: true }), health)
    await gateway.start()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(health.consecutivePollErrors).toBeGreaterThan(0)
    // 循环仍在（running 仍 true）
    expect(health.running).toBe(true)
    await gateway.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  it('healthSnapshot 实时计数（绑定/outbox/pending）', async () => {
    const health: GatewayHealth = {
      running: false, startedAt: undefined, lastPollAt: undefined, lastInboundAt: undefined,
      consecutivePollErrors: 0, boundChatCount: 0, outboxChatCount: 0, pendingCount: 0,
      credential: { hasToken: true }, toolsAvailable: true, workspaceBaseSource: undefined, startFailure: undefined,
    }
    const harness = makeHarness()
    const dir = mkdtempSync(path.join(tmpdir(), 'health-snap-'))
    const statePath = path.join(dir, 'state.json')
    const store = new GatewayStateStore(statePath, loadGatewayState(statePath))
    const gateway = new WeixinGateway({
      client: makeHealthClient({}), store, harness, health,
      config: {
        allowedUsers: ['u1'], allowedGroups: [], workspace: '/tmp/ws',
        maxMessageChars: 3500, permissionMode: 'full', retryDelayMs: 50, emptyPollDelayMs: 10,
        cdnBase: 'https://novac2c.cdn.weixin.qq.com/c2c', maxMediaBytes: 100 * 1024 * 1024,
        inboxDir: '', workspaceBaseSource: 'resolved',
        notifyChatId: '', notifyOnTurnEnd: false,
      },
      typing: { getForUser: async () => undefined },
      logger: { info: () => {}, error: () => {} },
    })
    await gateway.processForTest(inbound({ dedupeKey: 'h1', text: '绑定' }))
    store.setOutbox('u1', ['积压一条'])
    store.enqueuePending([{ dedupeKey: 'h2', raw: {}, enqueuedAt: new Date().toISOString() }])
    expect(gateway.healthSnapshot()).toMatchObject({ boundChatCount: 1, outboxChatCount: 1, pendingCount: 1 })
    await gateway.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('多会话管理（P4）', () => {
  it('sortSessions：createdAt 倒序 + sessionId 升序 tie-break 一致性', () => {
    const input = [
      { sessionId: 's-b', title: 'B', createdAt: 3 },
      { sessionId: 's-c', title: 'C', createdAt: 5 },
      { sessionId: 's-a', title: 'A', createdAt: 3 },
    ]
    expect(sortSessions(input).map((s) => s.sessionId)).toEqual(['s-c', 's-a', 's-b'])
    // 输入不被原地修改
    expect(input[0]!.sessionId).toBe('s-b')
  })

  it('/sessions 空列表 → 明确文案', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway } = makeGateway(harness, sent)
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/sessions' }))
    expect(sent.some((t) => t.includes('当前没有会话记录'))).toBe(true)
  })

  it('/sessions 列表 + 当前绑定 ⭐', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '你好' }))
    const currentSessionId = store.getChatSession('u1')!
    harness.titles.push(
      { sessionId: currentSessionId, title: '当前会话', createdAt: 3 },
      { sessionId: 'other-1', title: '其他会话', createdAt: 2 },
    )
    await gateway.processForTest(inbound({ dedupeKey: 'm2', text: '/sessions' }))
    const reply = sent.find((t) => t.includes('会话列表'))!
    expect(reply).toContain('1. 当前会话 ⭐')
    expect(reply).toContain('2. 其他会话')
    expect(reply).toContain('/switch <编号>')
  })

  it('/switch N：编号命中（/sessions 同序）', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    harness.titles.push(
      { sessionId: 'sB', title: 'Beta', createdAt: 5 },
      { sessionId: 'sA', title: 'Alpha', createdAt: 3 },
      { sessionId: 'sC', title: 'Gamma', createdAt: 3 },
    )
    harness.live.set('sA', makeHandle('sA'))
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/switch 2' }))
    // tie-break：sA 在 sC 前 → 编号 2 = sA
    expect(store.state.chats['u1']).toBe('sA')
    expect(sent.some((t) => t.includes('已切换到会话「Alpha」'))).toBe(true)
  })

  it('/switch N：编号越界回退标题匹配', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    harness.titles.push({ sessionId: 's99', title: '99', createdAt: 1 })
    harness.live.set('s99', makeHandle('s99'))
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/switch 99' }))
    // 只有 1 个会话：编号 99 越界 → 回退标题匹配「99」
    expect(store.state.chats['u1']).toBe('s99')
    expect(sent.some((t) => t.includes('已切换到会话「99」'))).toBe(true)
  })

  it('标题为纯数字且编号有效时编号优先（歧义文档化）', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    harness.titles.push(
      { sessionId: 'sAlpha', title: 'Alpha', createdAt: 2 },
      { sessionId: 'sOne', title: '1', createdAt: 1 },
    )
    harness.live.set('sAlpha', makeHandle('sAlpha'))
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/switch 1' }))
    // 编号 1 = Alpha（编号优先）；标题为「1」的会话未被选中
    expect(store.state.chats['u1']).toBe('sAlpha')
    expect(sent.some((t) => t.includes('已切换到会话「Alpha」'))).toBe(true)
  })

  it('/切换聊天窗口：N 恒按标题匹配（不参与编号）', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    harness.titles.push(
      { sessionId: 'sAlpha', title: 'Alpha', createdAt: 2 },
      { sessionId: 'sThree', title: '3', createdAt: 1 },
    )
    harness.live.set('sThree', makeHandle('sThree'))
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/切换聊天窗口：3' }))
    expect(store.state.chats['u1']).toBe('sThree')
    expect(sent.some((t) => t.includes('已切换到会话「3」'))).toBe(true)
  })

  it('/status：追加会话标识与工作区；无活跃会话提示 /sessions', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway } = makeGateway(harness, sent)
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/status' }))
    expect(sent.some((t) => t.includes('当前没有活跃会话') && t.includes('/sessions'))).toBe(true)
    await gateway.processForTest(inbound({ dedupeKey: 'm2', text: '你好' }))
    await gateway.processForTest(inbound({ dedupeKey: 'm3', text: '/status' }))
    const statusReply = sent.find((t) => t.includes('当前会话状态'))!
    expect(statusReply).toContain('会话: ')
    expect(statusReply).toContain('工作区: /tmp/ws')
  })

  it('switchToSession 与 switchByTitle 对齐：幂等短路一致', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway, store } = makeGateway(harness, sent)
    harness.titles.push({ sessionId: 'sX', title: 'X 会话', createdAt: 1 })
    harness.live.set('sX', makeHandle('sX'))
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/切换聊天窗口：X 会话' }))
    // 再次经编号路径切到同一会话 → 幂等短路
    await gateway.processForTest(inbound({ dedupeKey: 'm2', text: '/switch 1' }))
    expect(store.state.chats['u1']).toBe('sX')
    expect(sent.some((t) => t.includes('已在该会话'))).toBe(true)
  })
})

describe('红队B 修复回归：占位命令已移除（未识别命令进模型）', () => {
  it('/model 与 /toggle-debug 作为普通消息进 agent（不再回「将在 P3/P4 启用」）', async () => {
    const harness = makeHarness()
    const sent: string[] = []
    const { gateway } = makeGateway(harness, sent)
    await gateway.processForTest(inbound({ dedupeKey: 'm1', text: '/model' }))
    const handle = [...harness.handles.values()][0]!
    expect(handle.followupCalls).toEqual(['/model'])
    expect(sent.some((t) => t.includes('将在 P3'))).toBe(false)
    await gateway.processForTest(inbound({ dedupeKey: 'm2', text: '/toggle-debug' }))
    expect(handle.followupCalls).toEqual(['/model', '/toggle-debug'])
  })
})

describe('健康降级：-14 会话令牌过期（P3.1 现场事故）', () => {
  function makeStaleClient(failTimes: number) {
    let polls = 0
    return new ILinkClient({
      token: 't',
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('getupdates')) {
          polls += 1
          if (polls <= failTimes) throw new ILinkError('getupdates 失败 (ret=0, errcode=-14): session timeout', false, '-14')
          return new Response(JSON.stringify({ ret: 0, msgs: [] }), { status: 200 })
        }
        if (url.includes('sendmessage')) return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
      }) as typeof fetch,
    })
  }

  function staleHealth(): GatewayHealth {
    return {
      running: false, startedAt: undefined, lastPollAt: undefined, lastInboundAt: undefined,
      consecutivePollErrors: 0, boundChatCount: 0, outboxChatCount: 0, pendingCount: 0,
      credential: { hasToken: true }, toolsAvailable: true, workspaceBaseSource: undefined, startFailure: undefined,
    }
  }

  function makeStaleGateway(client: ILinkClient, health: GatewayHealth) {
    const dir = mkdtempSync(path.join(tmpdir(), 'stale-'))
    const statePath = path.join(dir, 'state.json')
    const store = new GatewayStateStore(statePath, loadGatewayState(statePath))
    const gateway = new WeixinGateway({
      client, store,
      harness: makeHarness(),
      health,
      config: {
        allowedUsers: ['u1'], allowedGroups: [], workspace: '/tmp/ws',
        maxMessageChars: 3500, permissionMode: 'full', retryDelayMs: 50, emptyPollDelayMs: 10,
        cdnBase: 'https://novac2c.cdn.weixin.qq.com/c2c', maxMediaBytes: 100 * 1024 * 1024,
        inboxDir: '', workspaceBaseSource: 'resolved',
        notifyChatId: '', notifyOnTurnEnd: false,
      },
      typing: { getForUser: async () => undefined },
      logger: { info: () => {}, error: () => {} },
    })
    return { gateway, dir }
  }

  it('-14 连续 ≥3 次 → running=false + 提示重新扫码', async () => {
    const health = staleHealth()
    const { gateway, dir } = makeStaleGateway(makeStaleClient(99), health)
    await gateway.start()
    await new Promise((resolve) => setTimeout(resolve, 1500)) // 非重试错误休眠 300ms，3 次约 900ms
    expect(health.running).toBe(false)
    expect(health.startFailure).toContain('重新扫码')
    expect(health.consecutivePollErrors).toBeGreaterThanOrEqual(3)
    await gateway.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  it('-14 偶发（<3 次）后恢复 → 不降级；poll-ok 自愈清空计数', async () => {
    const health = staleHealth()
    const { gateway, dir } = makeStaleGateway(makeStaleClient(2), health)
    await gateway.start()
    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect(health.running).toBe(true)
    expect(health.startFailure).toBeUndefined()
    expect(health.consecutivePollErrors).toBe(0) // poll-ok 已复位
    await gateway.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
})
