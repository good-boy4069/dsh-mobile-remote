import { describe, expect, it } from 'vitest'

import { resolveWorkspace, shouldRotateCredential, startFailureReason, type StartFailureKind } from '../src/index.js'

describe('startFailureReason 五分支文案（P3）', () => {
  const kinds: Array<[StartFailureKind, string, string]> = [
    ['no-credential', '未配置微信凭据', '/mobile-remote-weixin/login'],
    ['empty-allowlist', '白名单为空', '防止任何人使用'],
    ['corrupt-state', '状态文件损坏', '重建'],
    ['client-construction', '客户端构造失败', ''],
    ['start-throw', '网关启动失败', ''],
  ]
  for (const [kind, mustContain, alsoContain] of kinds) {
    it(`${kind}：文案含特征词`, () => {
      const reason = startFailureReason(kind, '细节原因')
      expect(reason).toContain(mustContain)
      expect(reason).toContain('细节原因')
      if (alsoContain !== '') expect(reason).toContain(alsoContain)
      // 无 detail 不出现空括号
      expect(startFailureReason(kind)).not.toContain('（）')
    })
  }

  it('no-credential 文案必须含扫码地址（登录页入口）', () => {
    expect(startFailureReason('no-credential')).toContain('/mobile-remote-weixin/login')
  })

  it('五分支文案互不相同', () => {
    const values = ['no-credential', 'empty-allowlist', 'corrupt-state', 'client-construction', 'start-throw']
      .map((kind) => startFailureReason(kind as StartFailureKind))
    expect(new Set(values).size).toBe(5)
  })
})

describe('resolveWorkspace 基准链三态（P3/R14，§9 组 3 补齐）', () => {
  const envKey = 'WEIXIN_DSH_WORKSPACE'
  const originalEnv = process.env[envKey]
  const restoreEnv = () => {
    if (originalEnv === undefined) delete process.env[envKey]
    else process.env[envKey] = originalEnv
  }
  const cfg = { workspace: '' } as Parameters<typeof resolveWorkspace>[0]

  it('registry 解析成功（env 命中且 registry 可解析）→ source=registry（基准链最高优先级）', async () => {
    process.env[envKey] = '/env/raw'
    const registry = {
      resolveByPath: async () => ({ path: '/resolved/by/registry' }),
      list: () => [{ path: '/registry/first' }],
    }
    const result = await resolveWorkspace(cfg, registry)
    expect(result).toEqual({ workspace: '/resolved/by/registry', source: 'registry' })
    restoreEnv()
  })

  it('registry 缺失（env 命中）→ 原样返回 env，source=resolved', async () => {
    process.env[envKey] = '/tmp/env-ws'
    const result = await resolveWorkspace(cfg, undefined)
    expect(result).toEqual({ workspace: '/tmp/env-ws', source: 'resolved' })
    restoreEnv()
  })

  it('registry 缺失（env 未设、config 命中）→ source=resolved', async () => {
    delete process.env[envKey]
    const result = await resolveWorkspace({ workspace: '/cfg/ws' } as Parameters<typeof resolveWorkspace>[0], undefined)
    expect(result).toEqual({ workspace: '/cfg/ws', source: 'resolved' })
    restoreEnv()
  })

  it('registry 存在且列表非空（env/config 均未设）→ registry 首个，source=registry', async () => {
    delete process.env[envKey]
    const registry = { resolveByPath: async () => undefined, list: () => [{ path: '/registry/first' }] }
    const result = await resolveWorkspace(cfg, registry)
    expect(result).toEqual({ workspace: '/registry/first', source: 'registry' })
    restoreEnv()
  })

  it('全部缺失 → process.cwd()，source=fs（三态全可达）', async () => {
    delete process.env[envKey]
    const result = await resolveWorkspace(cfg, undefined)
    expect(result).toEqual({ workspace: process.cwd(), source: 'fs' })
    restoreEnv()
  })
})

describe('shouldRotateCredential（P3.1 凭据轮换判定）', () => {
  it('previous 为 undefined（env 令牌启动）→ 需要轮换', () => {
    expect(shouldRotateCredential(undefined, { token: 'new' })).toBe(true)
  })
  it('令牌相同 → 不轮换（同账号重复扫码不打断服务）', () => {
    expect(shouldRotateCredential({ token: 'same' }, { token: 'same' })).toBe(false)
  })
  it('令牌不同 → 轮换（-14 过期后的新令牌必须生效）', () => {
    expect(shouldRotateCredential({ token: 'old' }, { token: 'new' })).toBe(true)
  })
})
