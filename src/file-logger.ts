/**
 * P3：网关文件日志（只依赖 node:*）。
 *   - append-only、0600、1MB 轮转（.1 只留一代）、写失败静默降级、dispose() 幂等
 *   - tee：可选转发到上层 logger（ctx.logger）
 *   - 目录派生：defaultLogPath(statePath) = dirname(statePath)/gateway.log（logDir 配置可覆盖）
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import path from 'node:path'

/** 单文件轮转上限：1MB（R12：只留一代 .1） */
export const LOG_MAX_BYTES = 1024 * 1024

/** 日志路径派生：默认与 state 文件同目录（index.ts 用；logDir 配置可覆盖） */
export function defaultLogPath(statePath: string): string {
  return path.join(path.dirname(statePath), 'gateway.log')
}

export interface FileLoggerOptions {
  filePath: string
  /** tee 到上层 logger（写失败静默） */
  tee?: { info(message: string): void; error(message: string): void }
}

export class FileLogger {
  readonly #filePath: string
  readonly #tee: FileLoggerOptions['tee']
  #disposed = false

  constructor(options: FileLoggerOptions) {
    this.#filePath = options.filePath
    this.#tee = options.tee
    mkdirSync(path.dirname(options.filePath), { recursive: true })
    try {
      if (existsSync(options.filePath)) chmodSync(options.filePath, 0o600)
    } catch { /* 权限修正失败不致命 */ }
  }

  info(message: string): void { this.#write('INFO', message) }
  error(message: string): void { this.#write('ERROR', message) }

  /** dispose 幂等：之后再写静默忽略 */
  dispose(): void { this.#disposed = true }

  #write(level: 'INFO' | 'ERROR', message: string): void {
    if (this.#disposed) return
    const line = `${new Date().toISOString()} [${level}] ${message}\n`
    try {
      this.#rotateIfNeeded(line.length)
      appendFileSync(this.#filePath, line, 'utf-8')
      try { chmodSync(this.#filePath, 0o600) } catch { /* 忽略 */ }
    } catch { /* 写失败静默降级（R12） */ }
    try {
      if (level === 'INFO') this.#tee?.info(message)
      else this.#tee?.error(message)
    } catch { /* tee 失败静默 */ }
  }

  #rotateIfNeeded(nextBytes: number): void {
    let size = 0
    try { size = statSync(this.#filePath).size } catch { return }
    if (size + nextBytes <= LOG_MAX_BYTES) return
    try {
      // 只留一代：rename 覆盖旧 .1（POSIX rename 原子替换）
      renameSync(this.#filePath, `${this.#filePath}.1`)
      try { chmodSync(`${this.#filePath}.1`, 0o600) } catch { /* 忽略 */ }
    } catch { /* 轮转失败：继续追加（超限比丢日志好） */ }
  }
}
