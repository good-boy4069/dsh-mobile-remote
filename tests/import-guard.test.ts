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
