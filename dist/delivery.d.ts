/**
 * 投递模块（防屎山拆分第一步，原 gateway.#deliver 职责）：
 * turn/end 触发 → flush 提取 → markdown 过滤分块 → outbox at-least-once → 发送重试。
 * 通过窄接口依赖注入，不持有 gateway 引用。
 */
import { type ILinkClient } from './protocol.js';
import { GatewayStateStore } from './state.js';
import type { GatewayLogger, MediaHandle, SendFileResult } from './contracts.js';
/** 投递所需的 harness 窄接口（与 gateway.GatewayHarness 结构兼容，避免环依赖） */
export interface DeliveryHarness {
    flushAndExtract(agentSessionId: string, chatId: string, afterSeq: number): Promise<{
        text: string;
        seq: number;
    }>;
}
/** 单条消息最大重试次数（防无限重试霸占 outbox） */
export declare const MAX_SEND_RETRIES = 10;
/** P2：通知直发重试上限（失败上抛，由工具/规则 B 定文案） */
export declare const NOTIFY_MAX_RETRIES = 3;
export interface DeliveryConfig {
    maxMessageChars: number;
    retryDelayMs: number;
}
export interface DeliveryDeps {
    client: ILinkClient;
    store: GatewayStateStore;
    harness: DeliveryHarness;
    media: MediaHandle;
    config: DeliveryConfig;
    log: GatewayLogger;
    signal: AbortSignal;
    /** ChatState 进度访问回调（ChatState 归属 binding 模块，delivery 不直接持有） */
    getSentThroughSeq(chatId: string): number;
    setSentThroughSeq(chatId: string, seq: number): void;
}
export declare class Delivery {
    #private;
    private readonly deps;
    constructor(deps: DeliveryDeps);
    /**
     * 投递一条会话回复（计划 D4/S4）：
     * - 持久化绑定判据 + 快照配对校验（切走即丢弃）
     * - cancelled（/stop）后丢弃
     * - 文本入 outbox 与进度推进同一次 save 原子落盘（B7/B13）
     */
    deliver(chatId: string, agentSessionId?: string): Promise<void>;
    /** P1：出站文件发送（/send 与 weixin_send.filePath 双入口共用唯一校验函数）；永不 throw */
    sendFile(chatId: string, filePath: string): Promise<SendFileResult>;
    /** 崩溃恢复：续发所有 chat 的 outbox（at-least-once） */
    drainStoredOutbox(): Promise<void>;
    drainOutbox(chatId: string): Promise<void>;
    /**
     * P2 通知直发通道（weixin_send 文本与规则 B 共用）：
     * 先 drain 该 chat 的 outbox（防通知插在回复块之间），再直发；重试上限 3，失败上抛。
     */
    push(chatId: string, text: string): Promise<void>;
    sendWithRetry(chatId: string, text: string): Promise<void>;
}
