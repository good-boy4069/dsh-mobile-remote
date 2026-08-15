import { ILinkClient } from './protocol.js';
export declare const LOGIN_TOTAL_TIMEOUT_MS: number;
export declare const MAX_QR_REFRESH_COUNT = 3;
export declare const VERIFY_CODE_PATTERN: RegExp;
export type LoginPhase = 'waiting' | 'scanned' | 'needs-code' | 'code-blocked' | 'redirected' | 'expired' | 'refreshing' | 'confirmed' | 'already-bound' | 'failed';
export interface LoginSession {
    sessionKey: string;
    qrcode: string;
    qrcodeUrl: string;
    apiBase: string;
    startedAt: number;
    verifyCode?: string;
    refreshCount: number;
    phase: LoginPhase;
    message: string;
}
export interface LoginPollResult {
    phase: LoginPhase;
    message: string;
    /** confirmed 时返回凭据 */
    credential?: {
        token: string;
        accountId: string;
        apiBase: string;
        userId: string;
    };
}
/** 校验并归一化 redirect host（计划 D2/S6：*.qq.com + HTTPS） */
export declare function resolveRedirectHost(host: string): string | undefined;
/** 测试缝：client 工厂注入（计划：时序/密码学逻辑可确定性测试） */
type ClientFactory = (apiBase: string) => ILinkClient;
export declare function startLoginSession(input: {
    apiBase: string;
    token?: string;
    localTokenList?: string[];
    sessionKey?: string;
    clientFactory?: ClientFactory;
}): {
    sessionKey: string;
};
export declare function getLoginSession(sessionKey: string): LoginSession | undefined;
export declare function pollLoginSession(sessionKey: string, input?: {
    token?: string;
    verifyCode?: string;
    clientFactory?: ClientFactory;
}): Promise<LoginPollResult>;
export declare function submitVerifyCode(sessionKey: string, code: string): {
    ok: boolean;
    message: string;
};
export declare function cancelLoginSession(sessionKey: string): void;
export {};
