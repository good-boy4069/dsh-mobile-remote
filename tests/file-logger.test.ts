import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { FileLogger, LOG_MAX_BYTES, defaultLogPath } from '../src/file-logger.js'

describe('defaultLogPath（目录派生 statePath）', () => {
  it('与 state 文件同目录', () => {
    expect(defaultLogPath('/a/b/gateway-state.json')).toBe('/a/b/gateway.log')
    expect(defaultLogPath('rel/state.json')).toBe(path.join('rel', 'gateway.log'))
  })
})

describe('FileLogger', () => {
  it('追加写 + 0600 权限', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fl-'))
    const filePath = path.join(dir, 'gateway.log')
    const logger = new FileLogger({ filePath })
    logger.info('第一行')
    logger.error('第二行')
    const content = readFileSync(filePath, 'utf-8')
    expect(content).toContain('[INFO] 第一行')
    expect(content).toContain('[ERROR] 第二行')
    const mode = statSync(filePath).mode & 0o777
    expect(mode).toBe(0o600)
    rmSync(dir, { recursive: true, force: true })
  })

  it('tee 转发上层 logger', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fl-'))
    const received: Array<[string, string]> = []
    const logger = new FileLogger({
      filePath: path.join(dir, 'gateway.log'),
      tee: {
        info: (m) => received.push(['info', m]),
        error: (m) => received.push(['error', m]),
      },
    })
    logger.info('x')
    logger.error('y')
    expect(received).toEqual([['info', 'x'], ['error', 'y']])
    rmSync(dir, { recursive: true, force: true })
  })

  it('1MB 轮转：.1 只留一代', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fl-'))
    const filePath = path.join(dir, 'gateway.log')
    const logger = new FileLogger({ filePath })
    // 单行 20KB 写 60 次 ≈ 1.2MB，触发轮转
    const line = 'x'.repeat(20 * 1024)
    for (let i = 0; i < 60; i++) logger.info(`${i}-${line}`)
    const rotated = `${filePath}.1`
    expect(existsSync(rotated)).toBe(true)
    // 主文件重新开始（远小于 .1）
    expect(statSync(filePath).size).toBeLessThan(LOG_MAX_BYTES)
    // 再灌满一轮：.1 被替换（仍只一代，无 .2）
    for (let i = 0; i < 60; i++) logger.info(`second-${i}-${line}`)
    expect(existsSync(rotated)).toBe(true)
    expect(existsSync(`${rotated}.1`)).toBe(false)
    expect(statSync(rotated).size).toBeLessThanOrEqual(LOG_MAX_BYTES + 30 * 1024)
    expect(readFileSync(rotated, 'utf-8')).toContain('second-')
    rmSync(dir, { recursive: true, force: true })
  })

  it('写失败静默降级（路径是目录 EISDIR 也绝不 throw）', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fl-'))
    const dirPath = path.join(dir, 'gateway.log')
    mkdirSync(dirPath) // 把「日志文件」占成目录 → append 必然 EISDIR
    expect(() => {
      const logger = new FileLogger({ filePath: dirPath })
      logger.info('写不进去')
    }).not.toThrow()
    rmSync(dir, { recursive: true, force: true })
  })

  it('dispose 幂等：之后写静默忽略', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fl-'))
    const filePath = path.join(dir, 'gateway.log')
    const logger = new FileLogger({ filePath })
    logger.dispose()
    logger.dispose()
    logger.info('dispose 后不应落盘')
    expect(existsSync(filePath)).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })
})
