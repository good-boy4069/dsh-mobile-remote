/**
 * 命令路由模块（防屎山拆分第二步，原 gateway.#handleCommand 职责）：
 *   - / 前缀解析（全角冒号与空格分隔统一处理）→ 命令表分发
 *   - 白名单命令的副作用全部委托窄接口（bindings/delivery/harness），本模块不持有任何状态
 *   - 未识别命令：只作为普通消息进 agent（白名单外命令不触发任何工具执行）
 */
import type { ChatBindingsHandle, CommandRouterHandle, GatewayHarness, SendFileResult } from './contracts.js';
export interface CommandConfig {
    workspace: string;
}
export interface CommandDeps {
    harness: GatewayHarness;
    bindings: ChatBindingsHandle;
    config: CommandConfig;
    reply(chatId: string, text: string): Promise<void>;
    /** 慢操作反馈（W22）：typing ticket 缓存由装配层提供 */
    typing(chatId: string, userId: string): Promise<void>;
    /** W15：切换接管提示经 outbox at-least-once 补投（锁外执行） */
    drainOutbox(chatId: string): Promise<void>;
    /** /help 展示清单后落盘 helpSent 标记（防 pipeline 再自动补发一份） */
    markHelpShown(chatId: string): Promise<void>;
    /** P1：/send 出站文件（与 weixin_send.filePath 共用唯一校验函数）；永不 throw */
    sendFile(chatId: string, filePath: string): Promise<SendFileResult>;
}
export declare class CommandRouter implements CommandRouterHandle {
    #private;
    private readonly deps;
    constructor(deps: CommandDeps);
    handle(chatId: string, text: string): Promise<void>;
}
