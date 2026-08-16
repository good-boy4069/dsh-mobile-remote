import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 门禁组（R11）：新模块 import 白名单。
 * 铁律：除插件入口 index.ts 对 @deepseek-ai/schemastery 的值导入外，
 * 任何 src 模块不得对 @deepseek-ai/* 宿主包做【值】导入（type-only 可以）——
 * 宿主包不在插件可解析依赖树里，值导入会让插件在真实 profile 加载崩溃（实测事故）。
 */
const SRC = path.join(__dirname, '..', 'src')

function valueImportsOf(filePath: string): string[] {
  const source = readFileSync(filePath, 'utf-8')
  const found: string[] = []
  // 逐行判断：import 语句且不整句以 `import type` 开头、不含 `type {...}` 的完整 type-only 形态
  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim()
    if (!line.startsWith('import ')) continue
    if (line.startsWith('import type ')) continue
    if (!line.includes('@deepseek-ai/')) continue
    if (/^\s*import\s+type\b/.test(line)) continue
    found.push(line.slice(0, 120))
  }
  return found
}

describe('import-guard（宿主包零值导入）', () => {
  it('除 index.ts 的 schemastery 外，无任何 @deepseek-ai/* 值导入', () => {
    const violations: string[] = []
    for (const fileName of readdirSync(SRC)) {
      if (!fileName.endsWith('.ts')) continue
      const filePath = path.join(SRC, fileName)
      for (const line of valueImportsOf(filePath)) {
        if (fileName === 'index.ts' && line.includes('@deepseek-ai/schemastery')) continue // 唯一豁免：真依赖
        violations.push(`${fileName}: ${line}`)
      }
    }
    expect(violations).toEqual([])
  })
})

describe('cordis.patch.yml 配置门禁（红队B P1 修复回归）', () => {
  it('tokenEnv 必须是环境变量名字面量（而非其值）；死配置不再出现', () => {
    const patch = readFileSync(path.join(__dirname, '..', 'cordis.patch.yml'), 'utf-8')
    expect(patch).toContain("tokenEnv: 'WEIXIN_BOT_TOKEN'")
    expect(patch).not.toContain('tokenEnv: !!js')
    expect(patch).not.toContain('WEIXIN_REPLY_PROGRESS')
  })
})

describe('cordis.patch.yml !!js 表达式门禁（2026-08-16 启动事故回归）', () => {
  /**
   * 事故根因（见修复说明.md）：YAML plain scalar 不允许出现「冒号+空格」——
   * 三元表达式 `cond ? true : x` 里的 `: ` 会让解析器把表达式拆成嵌套映射，
   * !!js 拿到对象而非字符串 → 配置校验 `expected boolean but got [object Object]` → dsh web 启动失败。
   * 门禁规则：每个 !!js 表达式不得包含 `: `（冒号+空格）；且逐键求值类型必须匹配 schema。
   */
  function jsExprEntries(raw: string): Array<{ key: string; expr: string }> {
    const out: Array<{ key: string; expr: string }> = []
    for (const line of raw.split('\n')) {
      const match = /^\s*([A-Za-z][A-Za-z0-9]*):\s*!!js\s+(.+?)\s*$/.exec(line)
      if (match !== null) out.push({ key: match[1]!, expr: match[2]! })
    }
    return out
  }

  function evalExpr(expr: string): unknown {
    return new Function('process', `return (${expr})`)(process)
  }

  it('全部 !!js 表达式不含「冒号+空格」（YAML 映射误拆根因）', () => {
    const raw = readFileSync(path.join(__dirname, '..', 'cordis.patch.yml'), 'utf-8')
    const entries = jsExprEntries(raw)
    expect(entries.length).toBeGreaterThanOrEqual(10) // 13 个 !!js + tokenEnv 字面量
    for (const { key, expr } of entries) {
      expect(expr, `key=${key} 的表达式含「冒号+空格」`).not.toMatch(/: /)
    }
  })

  it('逐键求值类型与 schema 期望一致（事故点 enableWeixinSendTool 必须 boolean）', () => {
    const raw = readFileSync(path.join(__dirname, '..', 'cordis.patch.yml'), 'utf-8')
    const byKey = new Map(jsExprEntries(raw).map((entry) => [entry.key, entry.expr]))
    // 事故点：布尔开关
    for (const key of ['enableWeixinSendTool', 'notifyOnTurnEnd']) {
      const expr = byKey.get(key)
      expect(expr, `缺 ${key}`).toBeDefined()
      expect(typeof evalExpr(expr!)).toBe('boolean')
    }
    // 数字或 undefined（NaN||undefined 由表达式自身兜底）
    for (const key of ['maxMessageChars', 'maxMediaBytes']) {
      const value = evalExpr(byKey.get(key)!)
      expect(value === undefined || typeof value === 'number').toBe(true)
    }
    // 字符串数组（空数组合法）
    for (const key of ['allowedUsers', 'allowedGroups']) {
      const value = evalExpr(byKey.get(key)!) as unknown[]
      expect(Array.isArray(value)).toBe(true)
      for (const entry of value) expect(typeof entry).toBe('string')
    }
    // 字符串或 undefined
    for (const key of ['apiBase', 'cdnBase', 'workspace', 'permissionMode', 'inboxDir', 'notifyChatId', 'logDir']) {
      const value = evalExpr(byKey.get(key)!)
      expect(value === undefined || typeof value === 'string').toBe(true)
    }
    // tokenEnv 必须仍是字面量变量名
    expect(raw).toContain("tokenEnv: 'WEIXIN_BOT_TOKEN'")
  })

  it('开关语义：未设→true；1→true；0→false（与旧三元表达式语义等价）', () => {
    const expr = "process.env.WEIXIN_ENABLE_SEND_TOOL === undefined || process.env.WEIXIN_ENABLE_SEND_TOOL === '1'"
    const original = process.env.WEIXIN_ENABLE_SEND_TOOL
    try {
      delete process.env.WEIXIN_ENABLE_SEND_TOOL
      expect(evalExpr(expr)).toBe(true)
      process.env.WEIXIN_ENABLE_SEND_TOOL = '1'
      expect(evalExpr(expr)).toBe(true)
      process.env.WEIXIN_ENABLE_SEND_TOOL = '0'
      expect(evalExpr(expr)).toBe(false)
    } finally {
      if (original === undefined) delete process.env.WEIXIN_ENABLE_SEND_TOOL
      else process.env.WEIXIN_ENABLE_SEND_TOOL = original
    }
  })
})
