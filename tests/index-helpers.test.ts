import { describe, expect, it } from 'vitest'

import { startFailureReason, type StartFailureKind } from '../src/index.js'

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
