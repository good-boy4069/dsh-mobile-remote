/**
 * 文本工具（纯函数，无依赖）：markdown 过滤、码点分块、标题归一化。
 * 从 gateway.ts 提取（红队 D-P1 拆分第一步）。
 */

/** 简化 markdown 过滤（P1 版：去标题/图片语法/粗斜体标记；完整流式过滤 P4） */
export function filterMarkdown(text: string): string {
  return text
    .replace(/\s*!\[[^\]]*\]\([^)]*\)/g, '')            // 图片语法整段移除（含前导空白）
    .replace(/^#{1,6}\s+/gm, '')                          // 标题标记
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')                // 粗斜体
    .replace(/\*\*([^*]+)\*\*/g, '$1')                    // 粗体
    .replace(/(^|\s)_([^_]+)_(\s|$)/g, '$1$2$3')          // 斜体
    .replace(/(^|\s)\*([^*]+)\*(\s|$)/g, '$1$2$3')
    .trim()
}

/** 按 Unicode 码点分块（计划 D4） */
export function splitText(text: string, limit: number): string[] {
  const chars = Array.from(text)
  const chunks: string[] = []
  for (let offset = 0; offset < chars.length; offset += limit) {
    chunks.push(chars.slice(offset, offset + limit).join(''))
  }
  return chunks
}

/** 标题匹配归一化（W32）：NFKC + 空白折叠 */
export function normalizeTitle(input: string): string {
  return input.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * P1：解析并剥离 [[send-file:路径]] 行（模型在最终回复中独占一行写）。
 * 该行一律不进入发送文本（不让用户看到协议字样）；空路径行计数进 invalid 供调用方记日志。
 * 路径可为相对或绝对，可含空格，以行尾 ]] 收束。
 */
export function extractSendFileLines(raw: string): { text: string; files: string[]; invalid: number } {
  const files: string[] = []
  let invalid = 0
  const kept: string[] = []
  for (const line of raw.split('\n')) {
    const match = /^\s*\[\[send-file:\s*([^\]]*?)\s*\]\]\s*$/.exec(line)
    if (match === null) {
      kept.push(line)
      continue
    }
    const target = match[1]!.trim()
    if (target === '') invalid += 1
    else files.push(target)
  }
  return { text: kept.join('\n'), files, invalid }
}

/** 人类可读字节数（/send 成功回显用） */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

// ── P4 多会话 ──

export interface SessionListEntry {
  sessionId: string
  title: string | undefined
  createdAt: number
}

/**
 * 会话排序纯函数（唯一实现，三处共用：/sessions 编号、/switch N 编号、binding 最近列表）：
 * createdAt 倒序，sessionId 升序 tie-break（防同时间戳乱序；排序一致性测试锁死）。
 */
export function sortSessions(list: SessionListEntry[]): SessionListEntry[] {
  return [...list].sort((a, b) => {
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt
    return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0
  })
}

/**
 * 固定命令清单（插件写死，不消耗模型）：
 * 每个 chat 首次互动后自动补发一次（state.helpSent 持久化防重发）；/help 可随时手动召唤。
 * 只列真正生效的命令，不宣传占位项（P5 增补 /sessions 与 /send）。
 */
export const COMMAND_HELP = [
  '📋 可用命令（斜杠开头）：',
  '/status 查看会话状态与工作区',
  '/new 开启新会话',
  '/stop 停止当前任务',
  '/reply <文本> 追问当前会话',
  '/sessions 列出最近会话',
  '/switch <编号或标题> 切换会话',
  '/切换聊天窗口：<标题> 切换会话',
  '/send <文件路径> 发文件到微信',
  '/ls [路径] 查看目录',
  '/workspace 查看当前工作区',
  '/help 再次显示本清单',
].join('\n')
