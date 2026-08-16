/**
 * 文本工具（纯函数，无依赖）：markdown 过滤、码点分块、标题归一化。
 * 从 gateway.ts 提取（红队 D-P1 拆分第一步）。
 */
/** 简化 markdown 过滤（P1 版：去标题/图片语法/粗斜体标记；完整流式过滤 P4） */
export declare function filterMarkdown(text: string): string;
/** 按 Unicode 码点分块（计划 D4） */
export declare function splitText(text: string, limit: number): string[];
/** 标题匹配归一化（W32）：NFKC + 空白折叠 */
export declare function normalizeTitle(input: string): string;
/**
 * P1：解析并剥离 [[send-file:路径]] 行（模型在最终回复中独占一行写）。
 * 该行一律不进入发送文本（不让用户看到协议字样）；空路径行计数进 invalid 供调用方记日志。
 * 路径可为相对或绝对，可含空格，以行尾 ]] 收束。
 */
export declare function extractSendFileLines(raw: string): {
    text: string;
    files: string[];
    invalid: number;
};
/** 人类可读字节数（/send 成功回显用） */
export declare function formatBytes(bytes: number): string;
export interface SessionListEntry {
    sessionId: string;
    title: string | undefined;
    createdAt: number;
}
/**
 * 会话排序纯函数（唯一实现，三处共用：/sessions 编号、/switch N 编号、binding 最近列表）：
 * createdAt 倒序，sessionId 升序 tie-break（防同时间戳乱序；排序一致性测试锁死）。
 */
export declare function sortSessions(list: SessionListEntry[]): SessionListEntry[];
/**
 * 固定命令清单（插件写死，不消耗模型）：
 * 每个 chat 首次互动后自动补发一次（state.helpSent 持久化防重发）；/help 可随时手动召唤。
 * 只列真正生效的命令，不宣传占位项（P5 增补 /sessions 与 /send）。
 */
export declare const COMMAND_HELP: string;
