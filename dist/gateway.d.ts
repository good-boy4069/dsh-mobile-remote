/**
 * 微信网关装配（编排模块，防屎山拆分后仅剩装配与生命周期）：
 *   - 组件装配：Delivery（投递）/ ChatBindings（会话绑定）/ CommandRouter（命令）/ Pipeline（恰一次管线）
 *   - 启动恢复：contextTokens → 反向映射 → 待处理队列 → outbox → 后台轮询
 *   - 收尾：abort → notifyStop → 管线 flush → turn/end 注销 → 落盘 → 绑定释放
 *   - typing ticket 缓存（唯一残留的客户端交互杂务，TYPING_TICKET_MAX_TTL_MS 内随机刷新）
 */
import { type ILinkClient } from './protocol.js';
import { GatewayStateStore } from './state.js';
import type { GatewayConfig, GatewayHarness, GatewayHealth, GatewayLogger, TypingTicketProvider, WeixinToolTarget } from './contracts.js';
import type { InboundMessage } from './types.js';
export type { AgentHandle, GatewayConfig, GatewayHarness, GatewayLogger } from './contracts.js';
export { isAllowedMessage } from './contracts.js';
export declare class WeixinGateway {
    #private;
    constructor(input: {
        client: ILinkClient;
        store: GatewayStateStore;
        config: GatewayConfig;
        harness: GatewayHarness;
        typing: TypingTicketProvider;
        logger: GatewayLogger;
        /** P1：媒体下载测试注入（默认走全局 fetch） */
        mediaFetchImpl?: typeof globalThis.fetch;
        /** P2：weixin_send 工具句柄注入点（index.ts 持有，harness.setup 经它解引用） */
        toolTarget?: {
            current: WeixinToolTarget | undefined;
        };
        /** P3：健康快照载体（可选；缺省时活动上报为 no-op） */
        health?: GatewayHealth;
    });
    get aborted(): boolean;
    start(): Promise<void>;
    dispose(): Promise<void>;
    /** @internal 测试入口：直接处理一条消息（跳过轮询层） */
    processForTest(message: InboundMessage): Promise<void>;
    /** P3：实时计数快照（/health 端点每次请求时读取；不含任何内部标识） */
    healthSnapshot(): {
        boundChatCount: number;
        outboxChatCount: number;
        pendingCount: number;
    };
}
