import { Delivery } from './delivery.js';
import { ChatBindings } from './binding.js';
import { CommandRouter } from './command-router.js';
import { Pipeline } from './pipeline.js';
import { MediaService } from './media.js';
export { isAllowedMessage } from './contracts.js';
/** P6-22：typing ticket 缓存 TTL 上限（24h 内随机刷新） */
const TYPING_TICKET_MAX_TTL_MS = 24 * 60 * 60 * 1000;
export class WeixinGateway {
    #client;
    #store;
    #config;
    #harness;
    #log;
    #typing;
    #abort = new AbortController();
    /** B16：turn/end 监听 disposer（dispose 时注销，防 listenerMap 泄漏） */
    #disposeTurnEnd = () => { };
    #bindings;
    #delivery;
    #commands;
    #pipeline;
    #media;
    #typingTickets = new Map();
    constructor(input) {
        this.#client = input.client;
        this.#store = input.store;
        this.#config = input.config;
        this.#harness = input.harness;
        this.#typing = input.typing;
        this.#log = input.logger;
        // 恢复客户端上下文
        for (const [chatId, token] of Object.entries(this.#store.state.contextTokens)) {
            this.#client.setContextToken(chatId, token);
        }
        this.#bindings = new ChatBindings({
            store: this.#store,
            harness: this.#harness,
            config: { workspace: this.#config.workspace },
            log: this.#log,
        });
        this.#media = new MediaService({
            client: this.#client,
            cdnBase: this.#config.cdnBase,
            workspace: this.#config.workspace,
            inboxDir: this.#config.inboxDir,
            maxMediaBytes: this.#config.maxMediaBytes,
            signal: this.#abort.signal,
            log: this.#log,
            fetchImpl: input.mediaFetchImpl,
        });
        this.#delivery = new Delivery({
            client: this.#client,
            store: this.#store,
            harness: this.#harness,
            media: this.#media,
            config: { maxMessageChars: this.#config.maxMessageChars, retryDelayMs: this.#config.retryDelayMs },
            log: this.#log,
            signal: this.#abort.signal,
            getSentThroughSeq: (chatId) => this.#bindings.getState(chatId)?.sentThroughSeq ?? 0,
            setSentThroughSeq: (chatId, seq) => {
                const state = this.#bindings.getState(chatId);
                if (state !== undefined)
                    state.sentThroughSeq = seq;
            },
        });
        this.#commands = new CommandRouter({
            harness: this.#harness,
            bindings: this.#bindings,
            config: { workspace: this.#config.workspace },
            reply: (chatId, text) => this.#delivery.sendWithRetry(chatId, text),
            typing: (chatId, userId) => this.#maybeTyping(chatId, userId, true),
            drainOutbox: (chatId) => this.#delivery.drainOutbox(chatId),
            markHelpShown: (chatId) => this.#markHelpShown(chatId),
            sendFile: (chatId, filePath) => this.#media.sendFile(chatId, filePath),
        });
        this.#pipeline = new Pipeline({
            client: this.#client,
            store: this.#store,
            harness: this.#harness,
            config: this.#config,
            log: this.#log,
            signal: this.#abort.signal,
            bindings: this.#bindings,
            commands: this.#commands,
            delivery: this.#delivery,
            media: this.#media,
            typing: (chatId, userId) => this.#maybeTyping(chatId, userId, true),
        });
    }
    get aborted() { return this.#abort.signal.aborted; }
    async start() {
        this.#client.updatesBuffer = this.#store.state.updatesBuffer;
        this.#disposeTurnEnd = this.#harness.onTurnEnd((agentSessionId) => {
            // W26：内存未命中回退持久化反向映射；快照配对（W29）
            const chatId = this.#bindings.chatIdOfSession(agentSessionId);
            if (chatId === undefined)
                return;
            void this.#delivery.deliver(chatId, agentSessionId).catch((error) => {
                if (!this.#abort.signal.aborted)
                    this.#log.error(`投递失败(${chatId}): ${String(error)}`);
            });
        });
        await this.#client.notifyStart();
        // 崩溃恢复：先 drain 本地队列（未处理的继续处理），再回游标接新（计划 M3）
        if (this.#store.state.pendingQueue.length > 0) {
            this.#log.info(`崩溃恢复：续处理 ${this.#store.state.pendingQueue.length} 条待处理消息`);
        }
        await this.#pipeline.drainPendingQueue();
        if (Object.keys(this.#store.state.outbox).length > 0) {
            this.#log.info(`崩溃恢复：续发 ${Object.keys(this.#store.state.outbox).length} 个 chat 的 outbox`);
        }
        await this.#delivery.drainStoredOutbox();
        this.#pipeline.startPolling();
    }
    async dispose() {
        this.#abort.abort();
        await this.#client.notifyStop().catch(() => undefined);
        // B6/B12：等待 in-flight 处理 settle（未处理的 pendingQueue 保留，下次启动 drain 续处理）
        await this.#pipeline.flush();
        this.#disposeTurnEnd();
        await this.#store.save().catch(() => undefined);
        await this.#bindings.dispose();
    }
    /** @internal 测试入口：直接处理一条消息（跳过轮询层） */
    async processForTest(message) {
        await this.#pipeline.processForTest(message);
    }
    /** /help 已展示清单：落盘 helpSent 标记（不发送，防与 pipeline 自动补发重复） */
    async #markHelpShown(chatId) {
        this.#store.markHelpSent(chatId);
        await this.#store.save();
    }
    async #maybeTyping(chatId, userId, typing) {
        const cached = this.#typingTickets.get(userId);
        const now = Date.now();
        let ticket = cached?.ticket;
        if (ticket === undefined || now >= (cached?.nextFetchAt ?? 0)) {
            try {
                ticket = await this.#typing.getForUser(chatId, this.#client.contextTokens.get(chatId));
                if (ticket !== undefined && ticket !== '') {
                    this.#typingTickets.set(userId, { ticket, nextFetchAt: now + Math.random() * TYPING_TICKET_MAX_TTL_MS });
                }
            }
            catch {
                ticket = undefined; // 计划 S5：失效降级为不发 typing
            }
        }
        if (ticket === undefined)
            return;
        try {
            await this.#client.sendTyping(chatId, typing, ticket, this.#abort.signal);
        }
        catch { /* 忽略 */ }
    }
}
//# sourceMappingURL=gateway.js.map