import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { readCredentialFallback, writeCredentialFallback } from '../src/index.js'

describe('凭据自管回退文件（防静默失效加固）', () => {
  it('写入后读回一致，字段完整', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cred-fallback-'))
    try {
      const file = path.join(dir, 'nested', 'credential.json')
      await writeCredentialFallback(file, JSON.stringify({
        token: 't1', accountId: 'a1', apiBase: 'https://x', userId: 'u1', savedAt: 's',
      }))
      const cred = await readCredentialFallback(file)
      expect(cred?.token).toBe('t1')
      expect(cred?.accountId).toBe('a1')
      expect(cred?.userId).toBe('u1')
      expect(existsSync(file)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('文件不存在返回 undefined（首次登录前属正常状态）', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cred-fallback-'))
    try {
      expect(await readCredentialFallback(path.join(dir, 'missing.json'))).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('损坏内容返回 undefined 且不抛', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cred-fallback-'))
    try {
      const file = path.join(dir, 'credential.json')
      await writeCredentialFallback(file, '{broken json')
      expect(await readCredentialFallback(file)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
