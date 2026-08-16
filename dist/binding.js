/**
 * 会话绑定模块（防屎山拆分第三步，原 gateway.#chat/#withBindingLock/#handleSwitchCommand 职责）：
 *   - chat ↔ agentSession 双向映射的唯一写入口（内存 + store 同一次 save 原子落盘）
 *   - 绑定变更全局互斥（真实互斥队列，W23）与锁内自修（B10）
 *   - 会话生命周期：取/建（chat）、解绑（unbindChat）、停止（stopChat）、按标题切换（switchByTitle）
 * 只依赖 store/harness/text 纯函数，不 import gateway。
 */
import { randomUUID } from 'node:crypto';
import { applySwitchBinding, selfHealBindings } from './state.js';
import { normalizeTitle, sortSessions } from './text.js';
export class ChatBindings {
    deps;
    #chats = new Map();
    /** agentSessionId → chatId 反向映射（持久化于 store.state.agentChats；W26） */
    #agentChats = new Map();
    /** W23：绑定变更全局互斥（切换/解绑/接管串行化）——真实互斥：每次操作挂到链尾 */
    #bindingTail = Promise.resolve();
    constructor(deps) {
        this.deps = deps;
        // W26：从持久化反向映射恢复内存（崩溃重启后投递不断线）
        for (const [sessionId, chatId] of Object.entries(deps.store.state.agentChats)) {
            this.#agentChats.set(sessionId, chatId);
        }
    }
    #withBindingLock(operation) {
        const task = this.#bindingTail.then(operation, operation);
        this.#bindingTail = task.then(() => undefined, () => undefined);
        return task;
    }
    /** W26：内存优先，持久化反向映射兜底（崩溃重启后 turn/end 投递不断线） */
    chatIdOfSession(agentSessionId) {
        return this.#agentChats.get(agentSessionId) ?? this.deps.store.state.agentChats[agentSessionId];
    }
    getState(chatId) {
        return this.#chats.get(chatId);
    }
    currentSessionId(chatId) {
        return this.deps.store.state.chats[chatId];
    }
    /** 取或建该 chat 的活跃会话（计划 D5）：live attach（非独占）→ resume → create 三级回退 */
    async chat(chatId) {
        const { store, harness, config } = this.deps;
        const existing = this.#chats.get(chatId);
        if (existing !== undefined)
            return existing;
        const persistedSessionId = store.getChatSession(chatId);
        let handle;
        if (persistedSessionId !== undefined && !store.isNextNew(chatId)) {
            // 优先 attach 本机已在跑的 live agent（非独占，dispose no-op 由 harness 保证）
            handle = harness.getLiveAgent(persistedSessionId);
            if (handle === undefined) {
                try {
                    handle = await harness.resumeAgent(persistedSessionId);
                }
                catch (error) {
                    this.deps.log.error(`恢复会话失败，将新建: ${String(error)}`);
                    store.dropChat(chatId);
                    await store.save();
                    handle = undefined;
                }
            }
        }
        if (handle === undefined) {
            handle = await harness.createAgent({
                sessionId: `weixin-${randomUUID()}`,
                cwd: config.workspace,
            });
            store.clearNextNew(chatId);
        }
        const state = { handle, sentThroughSeq: store.state.sentSeq[chatId] ?? 0, processing: Promise.resolve() };
        this.#chats.set(chatId, state);
        this.#agentChats.set(handle.sessionId, chatId);
        store.setChatSession(chatId, handle.sessionId);
        store.bindAgentChat(handle.sessionId, chatId); // W26：反向映射随 chats 持久化
        await store.save();
        return state;
    }
    /** /new：断开绑定不销毁会话；下次消息强制新建（计划 O4） */
    async unbindChat(chatId) {
        const { store } = this.deps;
        const state = this.#chats.get(chatId);
        if (state !== undefined) {
            this.#agentChats.delete(state.handle.sessionId);
            store.unbindAgentChat(state.handle.sessionId);
            this.#chats.delete(chatId);
        }
        store.dropChat(chatId);
        await store.save();
        return '已断开当前会话，下一条消息将开启新会话。';
    }
    /** /stop：取消运行中会话；推进投递进度到当前 max（停止前的残留内容不再投递，B8） */
    async stopChat(chatId) {
        const { store, harness } = this.deps;
        const state = this.#chats.get(chatId);
        if (state !== undefined && state.handle.status === 'running') {
            store.setCancelled(chatId, true);
            store.clearOutbox(chatId);
            const maxSeq = await state.handle.maxEventSeq().catch(() => state.sentThroughSeq);
            state.sentThroughSeq = maxSeq;
            store.setSentSeq(chatId, maxSeq);
            await store.save();
            harness.cancel(state.handle);
            return '已请求停止。';
        }
        return '当前没有运行中的任务。';
    }
    /**
     * /切换聊天窗口 与 /switch 实现（v5 计划 S1-S5）：
     * 标题服务降级（W17）→ 归一化匹配（精确优先，包含兜底）→ 幂等短路（W12/W28）
     * → 先验证后变更（attach/resume 成功才动绑定，W24）→ 锁内切换（W23/W27）
     * 返回结构化结果；发送与 typing 由调用方（command-router）负责。
     */
    async switchByTitle(chatId, title) {
        const { store, harness } = this.deps;
        const currentSessionId = store.state.chats[chatId];
        // W17：标题服务降级
        let sessions;
        try {
            sessions = await harness.listSessionTitles();
        }
        catch {
            return { reply: '查询会话失败，请稍后重试。' };
        }
        const normalized = normalizeTitle(title);
        const titled = sessions.filter((session) => session.title !== undefined);
        let matches = titled.filter((session) => normalizeTitle(session.title) === normalized);
        if (matches.length === 0)
            matches = titled.filter((session) => normalizeTitle(session.title).includes(normalized));
        if (matches.length === 0) {
            const recent = sortSessions(sessions).slice(0, 5);
            const recentLines = recent.map((session) => `- ${session.title ?? '（未命名）'}`).join('\n');
            return { reply: `没找到标题为「${title}」的会话。最近会话：\n${recentLines || '（无）'}` };
        }
        if (matches.length > 1) {
            const lines = matches.slice(0, 5).map((session, index) => `${index + 1}. ${session.title}`).join('\n');
            return { reply: `找到 ${matches.length} 个匹配的会话：\n${lines}\n请输入更完整的标题。` };
        }
        const target = matches[0];
        // 命中唯一会话后走 switchToSession 统一路径（先验证后变更 + 锁内切换，W24/W23/W27）
        return this.switchToSession(chatId, target.sessionId, target.title ?? undefined);
    }
    /**
     * P4：按 sessionId 直接切换（/switch N 编号命中路径；与 switchByTitle 共用同一核心）：
     * 幂等短路 → attach/resume（先验证后变更）→ maxEventSeq → 锁内 applySwitchBinding → 原子落盘。
     */
    async switchToSession(chatId, targetSessionId, displayTitle) {
        const { store, harness } = this.deps;
        const currentSessionId = store.state.chats[chatId];
        // W12/W28：幂等短路（先于任何副作用）
        if (currentSessionId === targetSessionId) {
            return { reply: '已在该会话，无需切换。' };
        }
        // W24：先验证后变更——attach/resume 成功才动绑定；独立路径不复用 chat() 的 fallback（P3-3）
        let handle = harness.getLiveAgent(targetSessionId);
        if (handle === undefined) {
            try {
                handle = await harness.resumeAgent(targetSessionId);
            }
            catch (error) {
                const detail = error instanceof Error ? error.message.slice(0, 120) : String(error);
                return { reply: `无法接入该会话：${detail}` };
            }
        }
        // D-P0-3/B9：maxEventSeq 移出锁且失败不吞错为 0（0 会重投整段历史）——用目标会话既有进度兜底
        const maxSeq = await handle.maxEventSeq().catch(() => store.getSentSeq(targetSessionId));
        // W23/W27：绑定变更在全局互斥内完成（applySwitchBinding 同步 + 内存同步 + 单次 save 原子落盘）
        const takeoverNoticeTo = await this.#withBindingLock(async () => {
            selfHealBindings(store); // B10：先自修撕裂，再变更
            const notice = applySwitchBinding(store, { chatId, targetSessionId });
            // 内存同步
            const oldState = this.#chats.get(chatId);
            if (oldState !== undefined)
                this.#agentChats.delete(oldState.handle.sessionId);
            this.#agentChats.set(targetSessionId, chatId);
            this.#chats.set(chatId, { handle, sentThroughSeq: maxSeq, processing: Promise.resolve() });
            await store.save();
            return notice;
        });
        this.deps.log.info(`绑定: chat=${chatId} → session=${targetSessionId}（接管=${takeoverNoticeTo ?? '无'}）`);
        const label = displayTitle ?? targetSessionId.slice(0, 8);
        return { reply: `已切换到会话「${label}」。`, takeoverNoticeTo };
    }
    async dispose() {
        const handles = [...this.#chats.values()].map((state) => state.handle);
        await Promise.all(handles.map((handle) => handle.dispose().catch(() => undefined)));
    }
}
//# sourceMappingURL=binding.js.map