import { COMMAND_HELP, formatBytes, sortSessions } from './text.js';
export class CommandRouter {
    deps;
    constructor(deps) {
        this.deps = deps;
    }
    async handle(chatId, text) {
        // 前缀判断（全角冒号后无空格时 split 会把整串当命令名，必须优先处理）
        if (text.startsWith('/切换聊天窗口') || text.startsWith('/switch')) {
            await this.#switch(chatId, text);
            return;
        }
        const parts = text.trim().split(/\s+/);
        const command = (parts[0] ?? '').toLowerCase();
        const args = parts.slice(1).join(' ');
        switch (command) {
            case '/status': {
                // P4：追加会话标题（sessionId 前 8）+ 工作区；无活跃会话提示 /sessions
                const state = this.deps.bindings.getState(chatId);
                if (state === undefined) {
                    await this.deps.reply(chatId, '当前没有活跃会话。用 /sessions 查看历史会话并切换。');
                    return;
                }
                const sessionId = this.deps.bindings.currentSessionId(chatId) ?? state.handle.sessionId;
                await this.deps.reply(chatId, [
                    `当前会话状态: ${state.handle.status === 'running' ? '运行中' : '空闲'}（会话: ${sessionId.slice(0, 8)}）`,
                    `工作区: ${this.deps.config.workspace}`,
                ].join('\n'));
                return;
            }
            case '/sessions': {
                // P4：最近 10 个会话（createdAt 倒序 + sessionId 升序 tie-break），当前绑定 ⭐
                let sessions;
                try {
                    sessions = sortSessions(await this.deps.harness.listSessionTitles());
                }
                catch {
                    await this.deps.reply(chatId, '查询会话失败，请稍后重试。');
                    return;
                }
                if (sessions.length === 0) {
                    await this.deps.reply(chatId, '当前没有会话记录。');
                    return;
                }
                const current = this.deps.bindings.currentSessionId(chatId);
                const lines = sessions.slice(0, 10).map((session, index) => `${index + 1}. ${session.title ?? '（未命名）'}${session.sessionId === current ? ' ⭐' : ''}`);
                await this.deps.reply(chatId, [
                    `会话列表（最近 ${Math.min(sessions.length, 10)} 个）：`,
                    ...lines,
                    '用 /switch <编号> 或 /切换聊天窗口：<标题> 切换。',
                ].join('\n'));
                return;
            }
            case '/new': {
                await this.deps.reply(chatId, await this.deps.bindings.unbindChat(chatId));
                return;
            }
            case '/stop': {
                await this.deps.reply(chatId, await this.deps.bindings.stopChat(chatId));
                return;
            }
            case '/reply': {
                if (args.trim() === '') {
                    await this.deps.reply(chatId, '/reply 用法: /reply <追问文本>');
                    return;
                }
                const state = await this.deps.bindings.chat(chatId);
                this.deps.harness.followup(state.handle, args.trim());
                return;
            }
            case '/workspace': {
                // P1 简化：显示当前工作区（切换在 P3 与 harness 联调）
                await this.deps.reply(chatId, `当前默认工作区: ${this.deps.config.workspace}`);
                return;
            }
            case '/model': {
                // P1 简化：显示当前模型信息由 harness 提供（P3 联调切换）
                await this.deps.reply(chatId, '模型切换将在 P3 阶段与 harness 联调后启用。');
                return;
            }
            case '/mode':
            case '/thoughtlevel': {
                await this.deps.reply(chatId, '该参数调整将在 P3 阶段启用。');
                return;
            }
            case '/send': {
                // P1：出站文件（唯一校验函数 + 上传 + 发送；错误不含密钥）
                const target = args.trim();
                if (target === '') {
                    await this.deps.reply(chatId, '/send 用法: /send <文件路径>（工作区或收件目录内）');
                    return;
                }
                await this.deps.typing(chatId, chatId);
                const result = await this.deps.sendFile(chatId, target);
                await this.deps.reply(chatId, result.ok
                    ? `已发送: ${result.fileName ?? ''} (${formatBytes(result.size ?? 0)})`
                    : `发送失败: ${result.error ?? '未知错误'}`);
                return;
            }
            case '/ls': {
                // P2：目录浏览经 harness.listDirectory（fs 服务，权限=全权限用户决策）
                const pathArg = args.trim();
                const listing = await this.deps.harness.listDirectory(pathArg === '' ? this.deps.config.workspace : pathArg);
                if (listing.error !== undefined) {
                    await this.deps.reply(chatId, `无法列出目录: ${listing.error}`);
                    return;
                }
                const lines = listing.entries.slice(0, 60).map((entry) => `${entry.dir ? '📁' : '📄'} ${entry.name}`).join('\n');
                const more = listing.entries.length > 60 ? `\n…（共 ${listing.entries.length} 项，仅显示前 60 项）` : '';
                await this.deps.reply(chatId, `目录: ${listing.path}\n${lines}${more}`);
                return;
            }
            case '/switch':
            case '/切换聊天窗口': {
                // 大写变体兜底（小写前缀已被开头检查截获）
                await this.#switch(chatId, text);
                return;
            }
            case '/help': {
                await this.deps.reply(chatId, COMMAND_HELP);
                // 已展示清单：落盘标记，防 pipeline 的首次互动补发再发一遍
                await this.deps.markHelpShown(chatId);
                return;
            }
            case '/toggle-debug': {
                await this.deps.reply(chatId, '调试模式将在 P4 阶段启用。');
                return;
            }
            default: {
                // 未识别命令：只作为普通消息进 agent
                const state = await this.deps.bindings.chat(chatId);
                this.deps.harness.followup(state.handle, text);
                return;
            }
        }
    }
    /** /切换聊天窗口 与 /switch：解析标题（统一 P3-4），校验后委托绑定服务 */
    /**
     * P4 两命令语义分离（定死）：
     *   - /切换聊天窗口：X  恒按标题匹配（不参与编号，标题恰为纯数字也可直达）
     *   - /switch X         纯数字先按编号（/sessions 同序）；编号越界或无编号列表回退标题匹配
     */
    async #switch(chatId, rawText) {
        // 取命令词后全部剩余文本，原样保留冒号/空白/emoji
        const trimmed = rawText.trim();
        const sepIndex = trimmed.search(/\s|：|:/);
        const arg = sepIndex === -1 ? '' : trimmed.slice(sepIndex).replace(/^[\s：:]+/, '').trim();
        if (arg === '') {
            await this.deps.reply(chatId, '用法：/switch <编号或标题> 或 /切换聊天窗口：<会话标题>');
            return;
        }
        if (Array.from(arg).length > 256) {
            await this.deps.reply(chatId, '标题过长（上限 256 字符）');
            return;
        }
        const isFullWidth = trimmed.startsWith('/切换聊天窗口');
        if (!isFullWidth && /^\d+$/.test(arg)) {
            // /switch N：编号路径（编号越界/无列表 → 回退标题匹配；标题恰为数字的会话用 /切换聊天窗口：N 直达）
            let sessions;
            try {
                sessions = sortSessions(await this.deps.harness.listSessionTitles());
            }
            catch {
                sessions = [];
            }
            const index = Number(arg) - 1;
            if (sessions.length > 0 && index >= 0 && index < sessions.length) {
                const target = sessions[index];
                await this.deps.typing(chatId, chatId);
                const result = await this.deps.bindings.switchToSession(chatId, target.sessionId, target.title ?? undefined);
                if (result.takeoverNoticeTo !== undefined)
                    await this.deps.drainOutbox(result.takeoverNoticeTo);
                await this.deps.reply(chatId, result.reply);
                return;
            }
            // 编号越界或无编号列表：回退标题匹配
            const fallback = await this.deps.bindings.switchByTitle(chatId, arg);
            if (fallback.takeoverNoticeTo !== undefined)
                await this.deps.drainOutbox(fallback.takeoverNoticeTo);
            await this.deps.reply(chatId, fallback.reply);
            return;
        }
        // 标题匹配（/切换聊天窗口 恒走这里；/switch 非纯数字也走这里）
        await this.deps.typing(chatId, chatId);
        const result = await this.deps.bindings.switchByTitle(chatId, arg);
        // W15：接管提示经 outbox at-least-once 补投（锁外执行，不阻塞后续绑定）
        if (result.takeoverNoticeTo !== undefined)
            await this.deps.drainOutbox(result.takeoverNoticeTo);
        await this.deps.reply(chatId, result.reply);
    }
}
//# sourceMappingURL=command-router.js.map