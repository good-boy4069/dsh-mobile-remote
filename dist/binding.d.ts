import { GatewayStateStore } from './state.js';
import type { ChatState, GatewayHarness, GatewayLogger, SwitchChatResult } from './contracts.js';
export interface BindingConfig {
    workspace: string;
}
export interface BindingDeps {
    store: GatewayStateStore;
    harness: GatewayHarness;
    config: BindingConfig;
    log: GatewayLogger;
}
export declare class ChatBindings {
    #private;
    private readonly deps;
    constructor(deps: BindingDeps);
    /** W26：内存优先，持久化反向映射兜底（崩溃重启后 turn/end 投递不断线） */
    chatIdOfSession(agentSessionId: string): string | undefined;
    getState(chatId: string): ChatState | undefined;
    currentSessionId(chatId: string): string | undefined;
    /** 取或建该 chat 的活跃会话（计划 D5）：live attach（非独占）→ resume → create 三级回退 */
    chat(chatId: string): Promise<ChatState>;
    /** /new：断开绑定不销毁会话；下次消息强制新建（计划 O4） */
    unbindChat(chatId: string): Promise<string>;
    /** /stop：取消运行中会话；推进投递进度到当前 max（停止前的残留内容不再投递，B8） */
    stopChat(chatId: string): Promise<string>;
    /**
     * /切换聊天窗口 与 /switch 实现（v5 计划 S1-S5）：
     * 标题服务降级（W17）→ 归一化匹配（精确优先，包含兜底）→ 幂等短路（W12/W28）
     * → 先验证后变更（attach/resume 成功才动绑定，W24）→ 锁内切换（W23/W27）
     * 返回结构化结果；发送与 typing 由调用方（command-router）负责。
     */
    switchByTitle(chatId: string, title: string): Promise<SwitchChatResult>;
    /**
     * P4：按 sessionId 直接切换（/switch N 编号命中路径；与 switchByTitle 共用同一核心）：
     * 幂等短路 → attach/resume（先验证后变更）→ maxEventSeq → 锁内 applySwitchBinding → 原子落盘。
     */
    switchToSession(chatId: string, targetSessionId: string, displayTitle?: string): Promise<SwitchChatResult>;
    dispose(): Promise<void>;
}
