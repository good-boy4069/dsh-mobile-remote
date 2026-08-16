import type { WeixinToolTarget } from './contracts.js';
export declare const STALE_TOKEN_ERROR_TEXT = "\u5FAE\u4FE1\u901A\u9053\u6682\u65F6\u4E0D\u53EF\u7528\uFF08\u4F1A\u8BDD\u4EE4\u724C\u8FC7\u671F\uFF0C\u7EA6 1 \u5C0F\u65F6\u540E\u81EA\u52A8\u6062\u590D\uFF09\uFF1B\u82E5\u6025\u7740\u7528\uFF0C\u5148\u5728\u5FAE\u4FE1\u91CC\u7ED9 bot \u53D1\u6761\u6D88\u606F\u3002";
export declare const WECHAT_TOOL_NAME = "weixin_send";
export interface WeixinSendToolDeps {
    /** 运行时解引用（gateway 启动后可用；停止后回到 undefined） */
    target(): WeixinToolTarget | undefined;
}
export interface WeixinSendOutput {
    sent: boolean;
    target: '微信会话' | 'notifyChatId';
    error?: string;
}
export interface WeixinSendArgs {
    text?: string;
    filePath?: string;
}
/** 工具执行上下文（execute 传入；只取 agent.session.header.id，P0 spike 实测结构） */
export interface WeixinSendExec {
    agent?: {
        session?: {
            header?: {
                id?: unknown;
            };
        };
    };
}
export declare function createWeixinSendTool(deps: WeixinSendToolDeps): {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    timeoutMs: number;
    output: {
        schema: Record<string, unknown>;
        render: (_args: unknown, value: WeixinSendOutput) => Array<{
            type: string;
            text: string;
        }>;
    };
    execute: (args: WeixinSendArgs, exec: WeixinSendExec) => Promise<WeixinSendOutput>;
};
/** 可选注册（tools 服务缺失 → 返回 false，其余功能不受影响——P2 降级语义） */
export declare function registerWeixinSendTool(ctx: {
    get(name: string): unknown;
    effect(callback: () => void, name?: string): void;
}, deps: WeixinSendToolDeps): boolean;
