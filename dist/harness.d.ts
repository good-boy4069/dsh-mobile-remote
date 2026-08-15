import type { Context } from '@deepseek-ai/cordis';
import type { Agent, AgentHandle as DshAgentHandle } from '@deepseek-ai/dsh-agent';
import type { GatewayHarness } from './contracts.js';
export interface HarnessServices {
    ctx: Context;
    agentDefaultModel: {
        currentSelection(): {
            provider: string;
            model: string;
            reasoningEffort?: string;
        };
    };
    agents: {
        get(id: unknown): Agent | undefined;
        create(options: unknown): Promise<DshAgentHandle>;
        resume(options: unknown): Promise<DshAgentHandle>;
    };
    sessions: {
        flush(session: unknown): Promise<boolean>;
    };
    /** dsh-session 的品牌类型构造器（SessionId 可作未知类型传递） */
    toSessionId: (value: string) => unknown;
    /** /ls：fs 服务（宽松契约，字段名实现期按实测校准） */
    fs?: {
        resolve(path: string, opts?: unknown): Promise<unknown>;
        listDir(target: unknown, signal?: unknown): Promise<Array<Record<string, unknown>>>;
    };
    /** /切换聊天窗口 依赖（W25）：会话目录 + 批量标题 */
    sessionQuery?: {
        listSessions(signal?: unknown): Promise<Array<{
            header: Record<string, unknown> & {
                id: unknown;
                createdAt?: number | string;
            };
            live: boolean;
            persisted: boolean;
        }>>;
        readTitleSnapshots(sessionIds: unknown[], signal?: unknown): Promise<Array<{
            sessionId?: unknown;
            status?: string;
            value?: {
                session?: unknown;
                title?: {
                    title?: string;
                };
            };
            snapshot?: {
                title?: string;
            } | null;
        }>>;
    };
}
export declare function createGatewayHarness(services: HarnessServices): GatewayHarness;
