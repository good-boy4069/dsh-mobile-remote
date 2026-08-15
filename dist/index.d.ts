import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
export declare const name = "mobile-remote-weixin";
export declare const inject: readonly ["agents", "agentDefaultModel", "webServer", "sessionQuery"];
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
    replyProgressMessages: boolean;
    retryDelayMs: number;
    emptyPollDelayMs: number;
    statePath: string;
    /** P1：入站媒体收件根目录（'' 用默认 <workspace>/.wechat-inbox；越界自动回退默认并警告） */
    inboxDir: string;
}
export declare const Config: z<Config>;
interface StoredCredential {
    token: string;
    accountId: string;
    apiBase: string;
    userId?: string;
    savedAt: string;
}
/**
 * 凭据自管回退文件（与 credentials 服务双写，防条目丢失后网关静默失效）：
 * credentials 服务条目缺失时从这里恢复，保证 dsh web 重启后扫码结果仍可用。
 */
export declare function readCredentialFallback(filePath: string): Promise<StoredCredential | undefined>;
/** 原子写入（tmp + rename）且 0600，与 state.ts 同款持久化纪律 */
export declare function writeCredentialFallback(filePath: string, value: string): Promise<void>;
export declare function apply(ctx: Context, config: Config): Promise<void>;
export {};
