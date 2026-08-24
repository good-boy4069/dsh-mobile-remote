import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
export declare const name = "mobile-remote-weixin";
export declare const inject: readonly ["agents", "agentDefaultModel", "webServer", "sessionQuery", "attachments"];
export interface Config {
    tokenEnv: string;
    apiBase: string;
    cdnBase: string;
    allowedUsers: string[];
    allowedGroups: string[];
    workspace: string;
    maxMessageChars: number;
    maxMediaBytes: number;
    permissionMode: string;
    /** @deprecated 红队B P2：死配置（无消费方）。schema 保留以免旧配置报错，但不再宣传。 */
    replyProgressMessages: boolean;
    retryDelayMs: number;
    emptyPollDelayMs: number;
    statePath: string;
    /** P1：入站媒体收件根目录（'' 用默认 <workspace>/.wechat-inbox；越界自动回退默认并警告） */
    inboxDir: string;
    /** P2：weixin_send 工具总开关（默认开；tools 服务缺失时静默降级） */
    enableWeixinSendTool: boolean;
    /** P2：未绑定会话完成通知目标（'' 关闭）；weixin_send 兜底目标 */
    notifyChatId: string;
    /** P2：未绑定会话 turn/end 时是否推完成通知（规则 B，默认关） */
    notifyOnTurnEnd: boolean;
    /** P3：日志目录（'' 默认与 state 文件同目录，gateway.log 1MB 轮转） */
    logDir: string;
}
export declare const Config: z<Config>;
interface StoredCredential {
    token: string;
    accountId: string;
    apiBase: string;
    userId?: string;
    savedAt: string;
}
interface WorkspaceRegistryLike {
    resolveByPath(path: string): Promise<{
        path?: string;
    } | undefined>;
    list(): Array<{
        path?: string;
        title?: string;
    }>;
}
/**
 * 解析微信新会话的默认工作区（用户需求：自动选 dsh 当前工作区）。
 * 优先级（红队 C#8a）：WEIXIN_DSH_WORKSPACE 环境变量 > config.workspace（显式配置）
 *        > workspaceRegistry 首个工作区（dsh UI 当前列表第一）> 进程 cwd。
 * @returns workspace 与校验基准来源（P1 R14：健康面板上报 workspaceBaseSource）
 * 导出供测试（§9 组 3 基准链三态断言）；生产只经 startGateway 调用。
 */
export declare function resolveWorkspace(config: Config, registry: WorkspaceRegistryLike | undefined): Promise<{
    workspace: string;
    source: 'registry' | 'resolved' | 'fs';
}>;
/**
 * 凭据自管回退文件（与 credentials 服务双写，防条目丢失后网关静默失效）：
 * credentials 服务条目缺失时从这里恢复，保证 dsh web 重启后扫码结果仍可用。
 */
export declare function readCredentialFallback(filePath: string): Promise<StoredCredential | undefined>;
/** 原子写入（tmp + rename）且 0600，与 state.ts 同款持久化纪律 */
export declare function writeCredentialFallback(filePath: string, value: string): Promise<void>;
/**
 * P3.1 凭据轮换判定（2026-08-16 现场事故修复）：运行中重新扫码拿到新令牌时，
 * 旧客户端必须被替换——否则旧令牌过期（-14）后新消息永远进不来。
 * previous 为 undefined（如 env 令牌启动的网关）也视为需要轮换。
 */
export declare function shouldRotateCredential(previous: {
    token: string;
} | undefined, next: {
    token: string;
}): boolean;
/** P3：网关启动失败五分支原因（health.startFailure 文案；测试逐分支断言） */
export type StartFailureKind = 'no-credential' | 'empty-allowlist' | 'corrupt-state' | 'client-construction' | 'start-throw';
export declare function startFailureReason(kind: StartFailureKind, detail?: string): string;
export declare function apply(ctx: Context, config: Config): Promise<void>;
export {};
