/**
 * 命令路由模块（防屎山拆分第二步，原 gateway.#handleCommand 职责）：
 *   - / 前缀解析（全角冒号与空格分隔统一处理）→ 命令表分发
 *   - 白名单命令的副作用全部委托窄接口（bindings/delivery/harness），本模块不持有任何状态
 *   - 未识别命令：只作为普通消息进 agent（白名单外命令不触发任何工具执行）
 */
import type { ChatBindingsHandle, CommandRouterHandle, GatewayHarness, SendFileResult } from './contracts.js'
import { COMMAND_HELP, formatBytes } from './text.js'

export interface CommandConfig {
  workspace: string
}

export interface CommandDeps {
  harness: GatewayHarness
  bindings: ChatBindingsHandle
  config: CommandConfig
  reply(chatId: string, text: string): Promise<void>
  /** 慢操作反馈（W22）：typing ticket 缓存由装配层提供 */
  typing(chatId: string, userId: string): Promise<void>
  /** W15：切换接管提示经 outbox at-least-once 补投（锁外执行） */
  drainOutbox(chatId: string): Promise<void>
  /** /help 展示清单后落盘 helpSent 标记（防 pipeline 再自动补发一份） */
  markHelpShown(chatId: string): Promise<void>
  /** P1：/send 出站文件（与 weixin_send.filePath 共用唯一校验函数）；永不 throw */
  sendFile(chatId: string, filePath: string): Promise<SendFileResult>
}

export class CommandRouter implements CommandRouterHandle {
  constructor(private readonly deps: CommandDeps) {}

  async handle(chatId: string, text: string): Promise<void> {
    // 前缀判断（全角冒号后无空格时 split 会把整串当命令名，必须优先处理）
    if (text.startsWith('/切换聊天窗口') || text.startsWith('/switch')) {
      await this.#switch(chatId, text)
      return
    }
    const parts = text.trim().split(/\s+/)
    const command = (parts[0] ?? '').toLowerCase()
    const args = parts.slice(1).join(' ')

    switch (command) {
      case '/status': {
        const state = this.deps.bindings.getState(chatId)
        await this.deps.reply(chatId, state === undefined
          ? '当前没有活跃会话。'
          : `当前会话状态: ${state.handle.status === 'running' ? '运行中' : '空闲'}`)
        return
      }
      case '/new': {
        await this.deps.reply(chatId, await this.deps.bindings.unbindChat(chatId))
        return
      }
      case '/stop': {
        await this.deps.reply(chatId, await this.deps.bindings.stopChat(chatId))
        return
      }
      case '/reply': {
        if (args.trim() === '') {
          await this.deps.reply(chatId, '/reply 用法: /reply <追问文本>')
          return
        }
        const state = await this.deps.bindings.chat(chatId)
        this.deps.harness.followup(state.handle, args.trim())
        return
      }
      case '/workspace': {
        // P1 简化：显示当前工作区（切换在 P3 与 harness 联调）
        await this.deps.reply(chatId, `当前默认工作区: ${this.deps.config.workspace}`)
        return
      }
      case '/model': {
        // P1 简化：显示当前模型信息由 harness 提供（P3 联调切换）
        await this.deps.reply(chatId, '模型切换将在 P3 阶段与 harness 联调后启用。')
        return
      }
      case '/mode':
      case '/thoughtlevel': {
        await this.deps.reply(chatId, '该参数调整将在 P3 阶段启用。')
        return
      }
      case '/send': {
        // P1：出站文件（唯一校验函数 + 上传 + 发送；错误不含密钥）
        const target = args.trim()
        if (target === '') {
          await this.deps.reply(chatId, '/send 用法: /send <文件路径>（工作区或收件目录内）')
          return
        }
        await this.deps.typing(chatId, chatId)
        const result = await this.deps.sendFile(chatId, target)
        await this.deps.reply(chatId, result.ok
          ? `已发送: ${result.fileName ?? ''} (${formatBytes(result.size ?? 0)})`
          : `发送失败: ${result.error ?? '未知错误'}`)
        return
      }
      case '/ls': {
        // P2：目录浏览经 harness.listDirectory（fs 服务，权限=全权限用户决策）
        const pathArg = args.trim()
        const listing = await this.deps.harness.listDirectory(pathArg === '' ? this.deps.config.workspace : pathArg)
        if (listing.error !== undefined) {
          await this.deps.reply(chatId, `无法列出目录: ${listing.error}`)
          return
        }
        const lines = listing.entries.slice(0, 60).map((entry) => `${entry.dir ? '📁' : '📄'} ${entry.name}`).join('\n')
        const more = listing.entries.length > 60 ? `\n…（共 ${listing.entries.length} 项，仅显示前 60 项）` : ''
        await this.deps.reply(chatId, `目录: ${listing.path}\n${lines}${more}`)
        return
      }
      case '/switch':
      case '/切换聊天窗口': {
        // 大写变体兜底（小写前缀已被开头检查截获）
        await this.#switch(chatId, text)
        return
      }
      case '/help': {
        await this.deps.reply(chatId, COMMAND_HELP)
        // 已展示清单：落盘标记，防 pipeline 的首次互动补发再发一遍
        await this.deps.markHelpShown(chatId)
        return
      }
      case '/toggle-debug': {
        await this.deps.reply(chatId, '调试模式将在 P4 阶段启用。')
        return
      }
      default: {
        // 未识别命令：只作为普通消息进 agent
        const state = await this.deps.bindings.chat(chatId)
        this.deps.harness.followup(state.handle, text)
        return
      }
    }
  }

  /** /切换聊天窗口 与 /switch：解析标题（统一 P3-4），校验后委托绑定服务 */
  async #switch(chatId: string, rawText: string): Promise<void> {
    // 取命令词后全部剩余文本为标题，原样保留冒号/空白/emoji
    const trimmed = rawText.trim()
    const sepIndex = trimmed.search(/\s|：|:/)
    const title = sepIndex === -1 ? '' : trimmed.slice(sepIndex).replace(/^[\s：:]+/, '').trim()
    if (title === '') {
      await this.deps.reply(chatId, '用法：/切换聊天窗口：<会话标题>（或 /switch <标题>）')
      return
    }
    if (Array.from(title).length > 256) {
      await this.deps.reply(chatId, '标题过长（上限 256 字符）')
      return
    }
    // 慢操作反馈（W22）
    await this.deps.typing(chatId, chatId)
    const result = await this.deps.bindings.switchByTitle(chatId, title)
    // W15：接管提示经 outbox at-least-once 补投（锁外执行，不阻塞后续绑定）
    if (result.takeoverNoticeTo !== undefined) await this.deps.drainOutbox(result.takeoverNoticeTo)
    await this.deps.reply(chatId, result.reply)
  }
}
