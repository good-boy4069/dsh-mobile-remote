/**
 * dsh 适配层（计划 D5/D10）：把 GatewayHarness 接口接到真实 dsh 服务。
 * 关键语义：
 *   - 非独占 attach：agents.get 命中的 live agent 直接 followup，dispose 为 no-op（不杀 Web UI 拥有的会话）
 *   - 投递抽取：turn/end 触发 → sessions.flush → 取该 turn 最后一条 assistant/message 的文本块
 *   - 模型安装：agentDefaultModel.currentSelection → setup(agentCtx) 内挂 agent/request 钩子
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { detectImageMediaType } from './media.js';
import { registerWeixinSendTool } from './tools.js';
/**
 * 自建 user message（dsh-weixin 同款铁律：宿主包必须 type-only import，运行时自足）。
 * 任何对 @deepseek-ai/* 宿主包的值 import 都会让插件在真实 profile 中加载崩溃
 * （宿主包不在插件可解析的依赖树里，peer optional 也不会被安装）。
 */
function contentUserMessage(text, imageBlocks = []) {
    const content = [
        Object.freeze({ type: 'text', text }),
        ...imageBlocks.map((block) => Object.freeze(block)),
    ];
    return Object.freeze({
        id: randomUUID(),
        role: 'user',
        content: Object.freeze(content),
        source: Object.freeze({ kind: 'user' }),
    });
}
async function imageBlocksFromPaths(paths, attachments, log) {
    if (paths === undefined || paths.length === 0 || attachments === undefined)
        return [];
    const blocks = [];
    for (const filePath of paths) {
        try {
            const data = await readFile(filePath);
            const mediaType = detectImageMediaType(data);
            if (mediaType === undefined)
                continue;
            const attachment = await attachments.saveImage({
                data,
                mediaType,
                name: path.basename(filePath),
            });
            blocks.push({ type: 'image', attachment });
        }
        catch (error) {
            log?.error?.(`[mobile-remote-weixin] 入站图片未能注入视觉块: ${path.basename(filePath)}: ${String(error)}`);
        }
    }
    return blocks;
}
function textFromAssistantEvent(event) {
    if (event.type !== 'assistant/message')
        return undefined;
    const data = event.data;
    const content = data?.message?.content;
    if (!Array.isArray(content))
        return undefined;
    return content.filter((block) => block.type === 'text').map((block) => block.text ?? '').join('');
}
export function createGatewayHarness(services) {
    const { ctx, agents, sessions, agentDefaultModel, toSessionId, sessionQuery, fs, toolTarget, weixinToolEnabled } = services;
    const wrap = (agent, dispose) => ({
        sessionId: String(agent.session.id),
        get status() { return agent.status === 'running' ? 'running' : 'idle'; },
        dispose,
        // W21/P2-3：session.seq 真实存在（红队 C 实测 = events.length）；防御式取末事件 seq
        async maxEventSeq() {
            const last = agent.session.events.at(-1);
            const lastSeq = Number(last?.seq ?? 0);
            const declared = Number(agent.session.seq ?? 0);
            return Number.isFinite(lastSeq) && lastSeq > declared ? lastSeq : declared;
        },
    });
    const followup = (agent, text, imageBlocks = []) => {
        ;
        agent.followup(contentUserMessage(text, imageBlocks));
    };
    /**
     * 模型选择安装（红队 C1 修复，照搬 dsh-weixin 权威 installSelection）：
     * - system-prompt/assemble：await next() 后把选中模型写入 assembled + 注入渠道提示 + variables
     * - agent/request：await next() 拿真实 LlmCallConfig，替换 provider/model（剥离继承的 reasoningEffort）
     * 此前实现同步读 next() 把属性写到 Promise 对象上——模型永远装不上（微信会话模型错的根因）。
     */
    const CHANNEL_INSTRUCTIONS = [
        '本会话由微信指挥。',
        '收到的文件保存在工作区并以绝对路径列在消息中。',
        '收到的图片会作为视觉内容直接注入本轮消息（无需再调 vision 工具即可看见）。',
        '要用电脑文件回复微信时，请在最终回复中独占一行写 [[send-file:相对或绝对路径]]（该指令不会发给微信）。',
    ].join('');
    const setup = (agentCtx, selection) => {
        const selected = { current: selection, assembled: undefined };
        agentCtx.on('system-prompt/assemble', async (_assembly, _context, next) => {
            const assembled = await next();
            const current = selected.current;
            selected.assembled = current;
            if (current === undefined)
                return assembled;
            return {
                ...assembled,
                sections: [...(assembled.sections ?? []), { name: 'mobile-remote-weixin:channel', text: CHANNEL_INSTRUCTIONS }],
                variables: { ...(assembled.variables ?? {}), provider: current.provider, model: current.model },
            };
        });
        agentCtx.on('agent/request', async (_payload, next) => {
            const resolved = await next();
            const current = selected.assembled;
            if (current === undefined)
                return resolved;
            const { reasoningEffort: _inherited, ...withoutInherited } = resolved;
            return {
                ...withoutInherited,
                provider: current.provider,
                model: current.model,
                ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }),
            };
        });
        // P2：per-agent 注册 weixin_send（每次 create/resume 恰好一次；tools 缺失静默降级）
        if (weixinToolEnabled) {
            try {
                registerWeixinSendTool(agentCtx, { target: () => toolTarget.current });
            }
            catch (error) {
                ctx.logger?.error?.(`[mobile-remote-weixin] weixin_send 工具注册失败: ${String(error)}`);
            }
        }
    };
    const listenerMap = new Map();
    return {
        getLiveAgent(sessionId) {
            const agent = agents.get(toSessionId(sessionId));
            if (agent === undefined)
                return undefined;
            // 非独占：dispose no-op（计划 D5）
            return wrap(agent, async () => { });
        },
        async resumeAgent(sessionId) {
            const selection = agentDefaultModel.currentSelection();
            const handle = await agents.resume({
                resumeSessionId: toSessionId(sessionId),
                agentOptions: { provider: selection.provider, model: selection.model },
                setup: (agentCtx) => setup(agentCtx, selection),
            });
            return wrap(handle.agent, async () => { await handle.dispose().catch(() => undefined); });
        },
        async createAgent(input) {
            const selection = agentDefaultModel.currentSelection();
            const handle = await agents.create({
                sessionId: toSessionId(input.sessionId),
                meta: { cwd: input.cwd },
                agentOptions: { provider: selection.provider, model: selection.model },
                setup: (agentCtx) => setup(agentCtx, selection),
            });
            return wrap(handle.agent, async () => { await handle.dispose().catch(() => undefined); });
        },
        async followup(handle, text, imagePaths) {
            const agent = agents.get(toSessionId(handle.sessionId));
            if (agent === undefined)
                throw new Error(`会话不在线: ${handle.sessionId}`);
            // Cordis：未列入 inject 时读 ctx.attachments 会直接抛，不能让整轮消息处理失败
            let attachments;
            try {
                attachments = ctx.attachments;
            }
            catch {
                attachments = undefined;
            }
            const imageBlocks = await imageBlocksFromPaths(imagePaths, attachments, ctx.logger);
            followup(agent, text, imageBlocks);
        },
        cancel(handle) {
            const agent = agents.get(toSessionId(handle.sessionId));
            if (agent === undefined)
                return;
            agent.cancel({ kind: 'user' });
        },
        onTurnEnd(listener) {
            // 装配层监听：session/event → turn/end → 回调；disposer 同时清理 listenerMap（B16）
            const off = ctx.on('session/event', (session, event) => {
                if (event.type !== 'turn/end')
                    return;
                const key = String(session.id);
                const prev = listenerMap.get(key);
                const seq = Number(event.seq);
                if (prev !== undefined && (!Number.isFinite(seq) || prev.seq >= seq))
                    return;
                listenerMap.set(key, { session, seq });
                listener(key);
            });
            return () => {
                off();
                listenerMap.clear();
            };
        },
        async flushAndExtract(agentSessionId, _chatId, afterSeq) {
            const agent = agents.get(toSessionId(agentSessionId));
            if (agent === undefined)
                return { text: '', seq: afterSeq };
            await sessions.flush(agent.session);
            // 取该 turn 内最后一条非空 assistant/message（B11：seq 只推进到非空文本处，
            // 空 assistant（纯工具调用）不推进进度，否则会跳过后续真实回复）
            let text = '';
            let seq = afterSeq;
            for (const event of agent.session.events) {
                const eventSeq = Number(event.seq);
                if (!Number.isFinite(eventSeq) || eventSeq <= afterSeq)
                    continue;
                const assistant = textFromAssistantEvent(event);
                if (assistant !== undefined && assistant.trim() !== '') {
                    text = assistant;
                    seq = Math.max(seq, eventSeq);
                }
            }
            return { text, seq };
        },
        // ── /ls（P2：列目录）──
        async listDirectory(dirPath) {
            if (fs === undefined)
                return { path: dirPath, error: '文件服务不可用', entries: [] };
            try {
                const target = await fs.resolve(dirPath);
                const rawEntries = await fs.listDir(target);
                const entries = rawEntries.map((entry) => {
                    // 红队 C#6：FsDirEntry 契约 = { name, type:'file'|'directory'|'other', ... }——精确比较而非字符串 includes
                    const name = String(entry.name ?? '?');
                    return { name, dir: String(entry.type) === 'directory' };
                });
                return { path: dirPath, entries };
            }
            catch (error) {
                return { path: dirPath, error: error instanceof Error ? error.message.slice(0, 200) : String(error), entries: [] };
            }
        },
        // ── /切换聊天窗口（S2，W25 接线）──
        async listSessionTitles() {
            if (sessionQuery === undefined)
                return [];
            const records = await sessionQuery.listSessions();
            // W16：仅顶层会话（过滤子代理）
            const topLevel = records.filter((record) => {
                const depth = Number(record.header.delegationDepth ?? 0);
                if (depth > 0)
                    return false;
                if (record.header.origin === 'subagent')
                    return false;
                return true;
            });
            const ids = topLevel.map((record) => record.header.id);
            const titles = await sessionQuery.readTitleSnapshots(ids).catch(() => undefined);
            const titleById = new Map();
            if (titles !== undefined) {
                for (const entry of titles) {
                    const sessionId = String(entry.sessionId ?? '');
                    // 红队 C2 实测结构：{sessionId, status, value:{session,title}}；失败会话 status:'rejected'
                    if (entry.status === 'rejected') {
                        titleById.set(sessionId, undefined);
                        continue;
                    }
                    const title = entry.value?.title?.title;
                    titleById.set(sessionId, typeof title === 'string' ? title : undefined);
                }
            }
            return topLevel.map((record) => {
                const sessionId = String(record.header.id);
                return {
                    sessionId,
                    title: titleById.get(sessionId),
                    createdAt: Number(record.header.createdAt ?? 0),
                };
            });
        },
    };
}
//# sourceMappingURL=harness.js.map