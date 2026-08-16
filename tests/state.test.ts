import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { GatewayStateStore, loadGatewayState, selfHealBindings, StateCorruptError } from '../src/state.js'

function tempDir(): string { return mkdtempSync(path.join(tmpdir(), 'dsh-weixin-test-')) }

function makeStore() {
  const dir = tempDir()
  const filePath = path.join(dir, 'state.json')
  return { store: new GatewayStateStore(filePath, loadGatewayState(filePath)), dir }
}

describe('状态持久化（计划 W8）', () => {
  it('load → save → load 往返一致，权限 0600', async () => {
    const dir = tempDir()
    const filePath = path.join(dir, 'state.json')
    const store = new GatewayStateStore(filePath, loadGatewayState(filePath))
    store.state.updatesBuffer = 'buf-abc'
    store.enqueuePending([{ dedupeKey: 'k1', raw: { chatId: 'u1' }, enqueuedAt: new Date().toISOString() }])
    store.setOutbox('u1', ['a', 'b'])
    await store.save()

    const mode = require('node:fs').statSync(filePath).mode & 0o777
    expect(mode).toBe(0o600)

    const reloaded = loadGatewayState(filePath)
    expect(reloaded.updatesBuffer).toBe('buf-abc')
    expect(reloaded.pendingQueue).toHaveLength(1)
    expect(reloaded.outbox['u1']).toMatchObject({ next: 0, chunks: ['a', 'b'] })
    rmSync(dir, { recursive: true, force: true })
  })

  it('损坏状态抛 StateCorruptError 而非静默重置（W8）', () => {
    const dir = tempDir()
    const filePath = path.join(dir, 'bad.json')
    require('node:fs').writeFileSync(filePath, '{ not json', 'utf-8')
    expect(() => loadGatewayState(filePath)).toThrow(StateCorruptError)
    require('node:fs').writeFileSync(filePath, JSON.stringify({ version: 99 }), 'utf-8')
    expect(() => loadGatewayState(filePath)).toThrow(StateCorruptError)
    rmSync(dir, { recursive: true, force: true })
  })

  it('恰一次队列：enqueue → remove → 去重判断', async () => {
    const dir = tempDir()
    const filePath = path.join(dir, 'state.json')
    const store = new GatewayStateStore(filePath, loadGatewayState(filePath))
    store.enqueuePending([{ dedupeKey: 'k9', raw: {}, enqueuedAt: '' }])
    expect(store.hasSeen('k9')).toBe(false)
    store.recordExecuted('k9', 'cmd:/stop')
    expect(store.hasSeen('k9')).toBe(true)
    store.removePending('k9')
    expect(store.state.pendingQueue).toHaveLength(0)
    rmSync(dir, { recursive: true, force: true })
  })

  it('/new 断开绑定并标记「下次新建」（计划 O4）', () => {
    const dir = tempDir()
    const filePath = path.join(dir, 'state.json')
    const store = new GatewayStateStore(filePath, loadGatewayState(filePath))
    store.setChatSession('u1', 'sess-1')
    store.dropChat('u1')
    expect(store.getChatSession('u1')).toBeUndefined()
    expect(store.isNextNew('u1')).toBe(true)
    store.clearNextNew('u1')
    expect(store.isNextNew('u1')).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })

  it('命令清单标记 markHelpSent/isHelpSent', () => {
    const dir = tempDir()
    const filePath = path.join(dir, 'state.json')
    const store = new GatewayStateStore(filePath, loadGatewayState(filePath))
    expect(store.isHelpSent('u1')).toBe(false)
    store.markHelpSent('u1')
    expect(store.isHelpSent('u1')).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('状态向后兼容迁移（本次实测事故回归）', () => {
  it('旧版状态文件缺 agentChats 字段 → 自动补默认值而非报错', () => {
    const dir = tempDir()
    const filePath = path.join(dir, 'legacy.json')
    // 模拟旧版（v0.1.x 无 agentChats）写入的真实状态
    require('node:fs').writeFileSync(filePath, JSON.stringify({
      version: 1, updatesBuffer: 'buf', contextTokens: {}, pendingQueue: [],
      executedCommands: [], outbox: {}, chats: { 'u1': 'sess-1' },
      nextIsNew: {}, cancelled: {},
    }), 'utf-8')
    const state = loadGatewayState(filePath)
    expect(state.agentChats).toEqual({})
    expect(state.sentSeq).toEqual({})
    expect(state.helpSent).toEqual({})
    expect(state.chats['u1']).toBe('sess-1')
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('selfHealBindings 返回值（红队B 修复：加载时调用依据）', () => {
  it('撕裂状态 → 修复并返回 true', () => {
    const { store } = makeStore()
    store.state.chats['c1'] = 's1'
    store.state.agentChats['s1'] = 'c2' // 撕裂
    store.state.agentChats['s2'] = 'c9' // 幽灵（chats 无）
    expect(selfHealBindings(store)).toBe(true)
    expect(store.state.agentChats['s1']).toBe('c1')
    expect(store.state.agentChats['s2']).toBeUndefined()
  })

  it('一致状态 → false（不触发多余落盘）', () => {
    const { store } = makeStore()
    store.state.chats['c1'] = 's1'
    store.state.agentChats['s1'] = 'c1'
    expect(selfHealBindings(store)).toBe(false)
  })
})
