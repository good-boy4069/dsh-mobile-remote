/**
 * 恰一次处理管线（防屎山拆分第四步，原 gateway.#pollLoop/#processOne/#handleMessage 职责）：
 *   - 轮询 → 白名单过滤 → 队列+游标同一次 save 原子落盘 → per-chat 串行处理 → 删队列条目
 *   - 崩溃恢复：drainPendingQueue 先续处理已落盘队列，再回游标接新（计划 M3）
 *   - 消息分类：/ 命令 → CommandRouter（不进模型）；纯语音 → 拒识回复；其余 → 进 agent
 *   - 幂等：副作用之前先落盘 recordExecuted（B4/B5），hasSeen 内存集兜底（B3）
 */
import { type ILinkClient } from './protocol.js';
import { GatewayStateStore } from './state.js';
import type { InboundMessage } from './types.js';
import type { ChatBindingsHandle, CommandRouterHandle, DeliveryHandle, GatewayConfig, GatewayHarness, GatewayLogger, MediaHandle, PipelineActivity } from './contracts.js';
/** 全局处理限额器并发上限（R7/R13：单批洪泛时跨 chat 处理并发 ≤8；pollLoop 永不接触槽位） */
export declare const MAX_PROCESSING = 8;
/** 待处理队列软上限（仅作 poll 节奏节流；队列+游标已原子落盘，不丢消息） */
export declare const MAX_PENDING = 100;
export interface PipelineDeps {
    client: ILinkClient;
    store: GatewayStateStore;
    harness: GatewayHarness;
    config: GatewayConfig;
    log: GatewayLogger;
    signal: AbortSignal;
    bindings: ChatBindingsHandle;
    commands: CommandRouterHandle;
    delivery: DeliveryHandle;
    media: MediaHandle;
    typing(chatId: string, userId: string): Promise<void>;
    /** P3：活动上报（可选；异常经独立 try/catch 护栏，绝不影响轮询）；detail 携带原始错误供 -14 等特征识别 */
    onActivity?(activity: PipelineActivity, detail?: unknown): void;
}
export declare class Pipeline {
    #private;
    private readonly deps;
    constructor(deps: PipelineDeps);
    /** 后台轮询循环（永不 resolve 直到 abort）；装配层 start() 调用 */
    startPolling(): void;
    /** 崩溃恢复：续处理本地队列中尚未删条的条目，再回游标接新 */
    drainPendingQueue(): Promise<void>;
    /** @internal 测试入口：直接处理一条消息（跳过轮询层） */
    processForTest(message: InboundMessage): Promise<void>;
    /** dispose 收尾：等待 in-flight 处理 settle（未处理的 pendingQueue 保留，下次启动 drain 续处理，B6/B12） */
    flush(): Promise<void>;
}
