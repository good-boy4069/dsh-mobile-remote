/**
 * 恰一次处理管线（防屎山拆分第四步，原 gateway.#pollLoop/#processOne/#handleMessage 职责）：
 *   - 轮询 → 白名单过滤 → 队列+游标同一次 save 原子落盘 → per-chat 串行处理 → 删队列条目
 *   - 崩溃恢复：drainPendingQueue 先续处理已落盘队列，再回游标接新（计划 M3）
 *   - 消息分类：/ 命令 → CommandRouter（不进模型）；纯语音 → 拒识回复；其余 → 进 agent
 *   - 幂等：副作用之前先落盘 recordExecuted（B4/B5），hasSeen 内存集兜底（B3）
 */
import { ILinkError } from './protocol.js';
import { COMMAND_HELP } from './text.js';
import { Semaphore, isAllowedMessage, sleep } from './contracts.js';
/** 全局处理限额器并发上限（R7/R13：单批洪泛时跨 chat 处理并发 ≤8；pollLoop 永不接触槽位） */
export const MAX_PROCESSING = 8;
/** 待处理队列软上限（仅作 poll 节奏节流；队列+游标已原子落盘，不丢消息） */
export const MAX_PENDING = 100;
export class Pipeline {
    deps;
    /** per-chat 串行队列（计划 S1：连发消息不并发 turn）；B2 条件删除防泄漏 */
    #chatQueues = new Map();
    /** 全局处理限额器（在 #handleMessage 入口 acquire/finally 释放；pollLoop 只 spawn 不接触槽位） */
    #limiter = new Semaphore(MAX_PROCESSING);
    constructor(deps) {
        this.deps = deps;
    }
    /** 后台轮询循环（永不 resolve 直到 abort）；装配层 start() 调用 */
    startPolling() {
        const { log, signal } = this.deps;
        void this.#pollLoop().catch((error) => {
            if (!signal.aborted)
                log.error(`网关循环停止: ${String(error)}`);
        });
    }
    /** 崩溃恢复：续处理本地队列中尚未删条的条目，再回游标接新 */
    async drainPendingQueue() {
        const { store, signal } = this.deps;
        for (const entry of [...store.state.pendingQueue]) {
            if (signal.aborted)
                return;
            const raw = entry.raw;
            const message = {
                dedupeKey: entry.dedupeKey,
                chatId: String(raw.chatId ?? ''),
                userId: String(raw.userId ?? ''),
                group: Boolean(raw.group),
                contextToken: raw.contextToken,
                text: String(raw.text ?? ''),
                items: raw.items ?? [],
                seq: raw.seq,
            };
            await this.#processOne(message);
        }
    }
    /** @internal 测试入口：直接处理一条消息（跳过轮询层） */
    async processForTest(message) {
        await this.#processOne(message);
    }
    /** dispose 收尾：等待 in-flight 处理 settle（未处理的 pendingQueue 保留，下次启动 drain 续处理，B6/B12） */
    async flush() {
        await Promise.allSettled([...this.#chatQueues.values()]);
    }
    async #pollLoop() {
        const { client, store, config, log, signal } = this.deps;
        while (!signal.aborted) {
            try {
                const messages = await client.poll(signal);
                if (messages.length > 0) {
                    // ① 过滤白名单 + 去重 → ② 队列落盘 → ③ 游标推进 → ④ 处理 → ⑤ 删条目
                    const fresh = messages.filter((message) => this.#isAllowed(message));
                    for (const message of fresh) {
                        store.enqueuePending([{ dedupeKey: message.dedupeKey, raw: this.#rawOf(message), enqueuedAt: new Date().toISOString() }]);
                    }
                    store.setUpdatesBuffer(client.updatesBuffer);
                    await store.save(); // ①+③ 原子绑定：队列与游标同一次落盘
                    if (fresh.length > 0)
                        this.#reportActivity('inbound');
                    // P1：只 spawn 不 await——pollLoop 永不因下载/处理时长停摆（限额器在 #handleMessage 内）
                    for (const message of fresh) {
                        void this.#processOne(message).catch((error) => {
                            if (!signal.aborted)
                                log.error(`消息处理失败(${message.dedupeKey}): ${String(error)}`);
                        });
                    }
                    // P1：队列积压达阈 → 下一轮 poll 前节流（R13 背压；不丢消息：队列+游标已原子落盘）
                    if (store.state.pendingQueue.length >= MAX_PENDING) {
                        await sleep(config.retryDelayMs, signal);
                    }
                }
                else {
                    await sleep(config.emptyPollDelayMs, signal);
                }
                this.#reportActivity('poll-ok');
            }
            catch (error) {
                if (signal.aborted)
                    return;
                this.#reportActivity('poll-error', error);
                if (error instanceof ILinkError && !error.retryable) {
                    // P4-15：认证/参数类错误重试无意义，但轮询必须继续（token 可能被重新扫码修复）
                    log.error(`轮询失败（不可重试）: ${String(error)}`);
                    await sleep(Math.min(config.retryDelayMs * 6, 60_000), signal);
                    continue;
                }
                log.error(`轮询失败: ${String(error)}`);
                await sleep(config.retryDelayMs, signal);
            }
        }
    }
    /** P3：活动上报护栏——独立 try/catch，异常只记日志绝不影响轮询 */
    #reportActivity(activity, detail) {
        try {
            this.deps.onActivity?.(activity, detail);
        }
        catch (error) {
            try {
                this.deps.log.error(`活动上报异常（忽略）: ${String(error)}`);
            }
            catch { /* 日志也坏了就彻底放弃 */ }
        }
    }
    #rawOf(message) {
        // 只持久化恰一次处理所需的字段（计划：不存媒体二进制，仅消息体）
        return {
            chatId: message.chatId, userId: message.userId, group: message.group,
            contextToken: message.contextToken, text: message.text, items: message.items, seq: message.seq,
        };
    }
    #isAllowed(message) {
        return isAllowedMessage(this.deps.config, message);
    }
    async #processOne(message) {
        const { client, store } = this.deps;
        const chatId = message.chatId;
        // P1：幂等短路不再要求 text !== ''——纯媒体消息重放同样被 hasSeen 短路
        if (store.hasSeen(message.dedupeKey)) {
            store.removePending(message.dedupeKey);
            await store.save();
            return;
        }
        if (message.contextToken) {
            client.setContextToken(chatId, message.contextToken);
            store.setContextToken(chatId, message.contextToken);
            await store.save();
        }
        // per-chat 串行队列（计划 S1：连发消息不并发 turn）
        const prev = this.#chatQueues.get(chatId) ?? Promise.resolve();
        const next = prev.then(() => this.#handleMessage(message));
        const queued = next.catch(() => undefined);
        this.#chatQueues.set(chatId, queued);
        try {
            await next;
        }
        finally {
            // B2：条件删除防内存泄漏（只有当前条目仍是自己时才删，避免与并发入队竞态）
            if (this.#chatQueues.get(chatId) === queued)
                this.#chatQueues.delete(chatId);
            store.removePending(message.dedupeKey);
            await store.save();
        }
    }
    async #handleMessage(message) {
        if (this.deps.signal.aborted)
            return;
        // P1：全局处理限额器在 #handleMessage 入口 acquire（per-chat 队列内），处理完成 finally 恒释放；
        // pollLoop 只 spawn 不接触槽位，永不因下载时长停摆（R7/R13）
        const release = await this.#limiter.acquire();
        try {
            await this.#handleMessageInner(message);
        }
        finally {
            release();
        }
    }
    async #handleMessageInner(message) {
        const { signal, store, harness, bindings, commands, delivery } = this.deps;
        if (signal.aborted)
            return;
        const chatId = message.chatId;
        const text = message.text;
        // 命令路由（不进模型）
        if (text.startsWith('/')) {
            // B4：副作用之前先落盘幂等日志（崩溃后 drain 时 hasSeen 命中，命令不再重复执行）
            store.recordExecuted(message.dedupeKey, `cmd:${text.split(/\s+/)[0]}`);
            await store.save();
            await commands.handle(chatId, text);
            // 首次互动后补发命令清单（固定文案，每 chat 仅一次）
            await this.#maybeSendHelp(chatId);
            return;
        }
        // 语音逐 item 分拣（D7/红队 M1）：文本/图片正常进，语音单独拒识、不拖累同消息其他内容
        const hasVoice = message.items.some((item) => item.type === 3);
        if (text === '' && hasVoice && message.items.every((item) => item.type === 3)) {
            // 纯语音消息（媒体不下载不落盘，直接拒识回复）；B4：先落盘幂等日志再发送
            store.recordExecuted(message.dedupeKey, 'voice-reject');
            await store.save();
            await delivery.sendWithRetry(chatId, '无法识别语音消息');
            await this.#maybeSendHelp(chatId);
            return;
        }
        // P1：非语音媒体（wire 2/4/5）下载落盘——失败逐文件 try/catch 标注，不阻塞文字；
        // 下载发生在本 per-chat 队列内（同 chat 串行、每文件 60s、整消息 ≤N×60s 的有界排队语义）
        const mediaResult = message.items.some((item) => item.type === 2 || item.type === 4 || item.type === 5)
            ? await this.deps.media.processInbound(message.items, message.dedupeKey)
            : undefined;
        // 组装进模型文本：原文 + 语音忽略标注 + 媒体落盘路径提示 + 下载失败标注（回显保留原文件名）
        const lines = [];
        if (text !== '')
            lines.push(hasVoice ? `${text}\n（本消息含语音，无法识别，已忽略）` : text);
        if (mediaResult !== undefined && mediaResult.paths.length > 0) {
            lines.push(`[收到文件] ${mediaResult.paths.join('、')}（共 ${mediaResult.paths.length} 个）`);
        }
        for (const failure of mediaResult?.failures ?? []) {
            lines.push(`[下载失败: ${failure.name} ${failure.reason}]`);
        }
        const effectiveText = lines.join('\n');
        // B5：followup（不可逆模型 turn）之前先落盘幂等日志——下载完成之后、followup 前（媒体 B5 同窗口）
        store.recordExecuted(message.dedupeKey, 'chat');
        await store.save();
        const state = await bindings.chat(chatId);
        await harness.followup(state.handle, effectiveText, mediaResult?.paths);
        // typing 指示（ticket 缓存，失效不发）
        await this.deps.typing(chatId, message.userId);
        await this.#maybeSendHelp(chatId);
    }
    /**
     * 命令清单自动补发：每 chat 只发一次（helpSent 持久化，重启不重发）。
     * 先落盘标记再发送——宁可极端情况下丢一次（可用 /help 召唤），绝不重复轰炸。
     */
    async #maybeSendHelp(chatId) {
        const { store, delivery } = this.deps;
        if (store.isHelpSent(chatId))
            return;
        store.markHelpSent(chatId);
        await store.save();
        await delivery.sendWithRetry(chatId, COMMAND_HELP);
    }
}
//# sourceMappingURL=pipeline.js.map