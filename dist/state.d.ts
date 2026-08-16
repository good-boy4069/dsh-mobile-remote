import type { GatewayState, OutboxEntry, PendingInbound } from './types.js';
export declare class StateCorruptError extends Error {
    constructor(message: string);
}
export declare function loadGatewayState(filePath: string): GatewayState;
/**
 * B15：chats 与 agentChats 双 Map 撕裂自修——以 chats 为权威重建反向映射，
 * 加载时调用一次（红队B P2 修复：加载路径此前漏调，现由 index.ts 构造 store 后显式调用；
 * applySwitchBinding 前也会调用兜底）。
 * @returns 是否实际修复了撕裂（true 时调用方应 save 落盘）
 */
export declare function selfHealBindings(store: GatewayStateStore): boolean;
/** 串行化写（防并发撕裂）+ 原子替换（tmp+rename）+ 0600 */
export declare class GatewayStateStore {
    #private;
    private readonly filePath;
    readonly state: GatewayState;
    private saveTail;
    constructor(filePath: string, initialState: GatewayState);
    save(): Promise<void>;
    enqueuePending(entries: PendingInbound[]): void;
    removePending(dedupeKey: string): void;
    /** 去重判断（W3/B3：内存全量 Set 兜底 + 持久化日志） */
    hasSeen(dedupeKey: string): boolean;
    recordExecuted(dedupeKey: string, op: string): void;
    setOutbox(chatId: string, chunks: string[]): void;
    /**
     * 推进 outbox 游标（P2 引用身份校验）：entry 仍为当前才推进，否则返回 false——
     * 防止 drain 中 deliver() 的 setOutbox 整表替换导致跨代游标错位（调用方重读重试）。
     */
    advanceOutbox(chatId: string, expected: OutboxEntry): boolean;
    clearOutbox(chatId: string): void;
    setUpdatesBuffer(value: string): void;
    setContextToken(chatId: string, token: string): void;
    setSentSeq(chatId: string, seq: number): void;
    getSentSeq(chatId: string): number;
    unbindAgentChat(sessionId: string): void;
    bindAgentChat(sessionId: string, chatId: string): void;
    setChatSession(chatId: string, sessionId: string): void;
    getChatSession(chatId: string): string | undefined;
    dropChat(chatId: string): void;
    isNextNew(chatId: string): boolean;
    clearNextNew(chatId: string): void;
    setCancelled(chatId: string, cancelled: boolean): void;
    isCancelled(chatId: string): boolean;
    markHelpSent(chatId: string): void;
    isHelpSent(chatId: string): boolean;
}
export interface SwitchBindingInput {
    chatId: string;
    targetSessionId: string;
}
/**
 * 在同一 state 对象上完成「解除旧绑定 + 接管旧 chat + 建立新绑定」的全部变更，
 * 调用方随后一次 save() 原子落盘——无中间崩溃窗口。
 * @returns 被接管的旧 chatId（若有），其接管提示已入该 chat 的 outbox。
 */
export declare function applySwitchBinding(store: GatewayStateStore, input: SwitchBindingInput): string | undefined;
