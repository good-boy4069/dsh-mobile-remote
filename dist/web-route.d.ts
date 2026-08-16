/**
 * 登录路由（计划 D2）：webServer 前缀路由 + loopback-only + no-store + XSS 转义。
 * 架构（v0.1.2 修复）：
 *   - 腾讯登录状态轮询在【服务端后台循环】进行（每 2s 一次），HTTP 请求永不阻塞
 *   - /status 只读内存快照（毫秒级返回，页面 2s 轮询不会堆积）
 * 路由：
 *   POST /mobile-remote-weixin/start   发起登录（返回 sessionKey，启动后台轮询循环）
 *   GET  /mobile-remote-weixin/status  读登录状态快照（JSON，即时返回）
 *   POST /mobile-remote-weixin/verify  提交数字验证码
 *   GET  /mobile-remote-weixin/login   完整登录页
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { GatewayHealth } from './contracts.js';
export declare function sanitizeHealth(value: unknown): GatewayHealth;
interface LoginRouteOptions {
    apiBase: string;
    tokenEnv: string;
    onCredential: () => Promise<void> | void;
    saveCredential: (credential: {
        token: string;
        accountId: string;
        apiBase: string;
        userId: string;
    }) => Promise<void>;
    /** P3：健康快照（可选；缺省时 /health 返回未启动占位） */
    getHealth?: () => GatewayHealth;
}
export declare function createLoginRoute(options: LoginRouteOptions): {
    kind: 'prefix';
    path: string;
    handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
    dispose: () => void;
};
export {};
