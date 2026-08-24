import { ILinkClient } from './protocol.js';
import { Semaphore } from './semaphore.js';
import { type WireItem } from './types.js';
/** 单文件下载超时（超时按失败标注，不重试） */
export declare const MEDIA_DOWNLOAD_TIMEOUT_MS = 60000;
/** 全局下载信号量并发上限（R7） */
export declare const DOWNLOAD_CONCURRENCY = 3;
/** CDN HTTP 失败（4xx/5xx）——只有这类错误才触发 encrypt_query_param 回退重取一次 */
export declare class CdnHttpError extends Error {
    readonly status: number;
    constructor(status: number);
}
/** 文件名字符消毒（R6）：路径分隔符/控制字符 → _；保留原扩展名；超长截断 */
export declare function sanitizeFileName(name: string): string;
/** 稳定入站文件名 = <消毒原名>-<sha256(dedupeKey) 前 16 hex><ext>（防重下单一机制的一半） */
export declare function stableInboundFileName(originalName: string, dedupeKey: string): string;
/** 本地日期目录名 YYYY-MM-DD */
export declare function dateDirName(now?: Date): string;
/** 按扩展名路由媒体类型（官方 send-media.js 按 MIME 路由，本项目按扩展名保守判定） */
export declare function mediaKindOf(fileName: string): 'image' | 'video' | 'file';
/** DSH ImageBlock 支持的栅格类型（与 @deepseek-ai/dsh-attachment ImageMediaType 对齐） */
export type DetectedImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
/**
 * 按文件头魔数识别图片 MIME。微信入站常无扩展名（file-1-<hash>），不能只靠 mediaKindOf。
 * 非图片或过短字节返回 undefined。
 */
export declare function detectImageMediaType(data: Uint8Array): DetectedImageMediaType | undefined;
export interface DownloadMediaOptions {
    cdnBase: string;
    maxMediaBytes: number;
    fetchImpl?: typeof globalThis.fetch;
    signal: AbortSignal;
    timeoutMs?: number;
}
export interface DownloadedMedia {
    data: Buffer;
    fileName: string | undefined;
    size: number;
}
/**
 * 下载并解密单个媒体 item（官方 pic-decrypt.js 同构 + 本项目增强）：
 *   - URL：media.full_url 优先；4xx/网络错误 → encrypt_query_param 回退重取一次（SDK 只在构造期回退）
 *   - content-length 预检 + 流式累计超限 abort（绝不整段缓冲后判大小）
 *   - 密钥：image 优先 image_item.aeskey（hex → base64），否则 media.aes_key（两态解析）
 *   - 解密后若带 file_item.md5（明文）校验（非 SDK 行为，本项目增强）
 */
export declare function downloadMedia(item: WireItem, opts: DownloadMediaOptions): Promise<DownloadedMedia>;
export interface InboundMediaDeps {
    cdnBase: string;
    workspace: string;
    /** 已校验的收件根目录（'' 表示用默认 <workspace>/.wechat-inbox） */
    inboxDir: string;
    maxMediaBytes: number;
    fetchImpl?: typeof globalThis.fetch;
    signal: AbortSignal;
    log: {
        info(message: string): void;
        error(message: string): void;
    };
    limiter: Semaphore;
}
export interface InboundMediaFailure {
    name: string;
    reason: string;
}
export interface InboundMediaResult {
    paths: string[];
    failures: InboundMediaFailure[];
}
/**
 * 逐 item 下载落盘（item type 2/4/5；type 3 语音不触达——维持拒识）。
 * 防重复下载机制作用域：仅保证同 dedupeKey 的崩溃重放不重复下载
 * （最终文件存在且大小一致 → 跳过）；用户跨消息重发同一文件会重复落盘（内容级去重不在范围）。
 * tmp+rename 原子落盘：崩溃只留 tmp，并发同哈希互不覆盖、无半成品。
 */
export declare function processInboundMedia(items: WireItem[], dedupeKey: string, deps: InboundMediaDeps): Promise<InboundMediaResult>;
/**
 * 唯一出站校验函数（R5）：/send 与 weixin_send.filePath 双入口强制共用。
 * path.resolve 归一 → 必须为文件（拒绝尾斜杠目录/不存在）→ 最终 realpath →
 * 必须落在某个 realpath(root) 前缀内，否则拒绝。无黑名单、无 ~ 展开歧义。
 * @returns 最终 realpath 绝对路径
 */
export declare function resolveSendablePath(input: string, roots: string[]): Promise<string>;
/**
 * inboxDir 校验（基准链定死：realpath(workspace) 为唯一基准；registry/resolved 已在装配层完成解析）。
 * 请求目录（可能尚不存在）realpath 后必须落在基准内，否则回退默认并警告。
 */
export declare function validateInboxDir(requested: string, base: string, defaultInboxRoot: string): Promise<{
    dir: string;
    warning?: string;
}>;
export interface PreparedUpload {
    data: Buffer;
    fileName: string;
    rawsize: number;
    md5: string;
    filekey: string;
    aeskeyHex: string;
    filesize: number;
}
/** 读文件 + 计算明文 md5 + 生成 filekey/aeskey（官方 upload.js uploadMediaToCdn 同构） */
export declare function prepareUpload(filePath: string, maxMediaBytes: number): Promise<PreparedUpload>;
/** 构造单 item 媒体消息（官方 send.js sendImage/Video/FileMessageWeixin 逐字同构） */
export declare function buildMediaWireItem(kind: 'image' | 'video' | 'file', uploaded: {
    downloadParam: string;
    aeskeyHex: string;
    fileName: string;
    rawsize: number;
    filesize: number;
}): WireItem;
export interface MediaServiceOptions {
    client: ILinkClient;
    cdnBase: string;
    workspace: string;
    inboxDir: string;
    maxMediaBytes: number;
    signal: AbortSignal;
    log: {
        info(message: string): void;
        error(message: string): void;
    };
    fetchImpl?: typeof globalThis.fetch;
}
export interface SendFileResult {
    ok: boolean;
    fileName?: string;
    size?: number;
    error?: string;
}
export declare class MediaService {
    #private;
    constructor(options: MediaServiceOptions);
    /** 入站：逐 item 下载落盘（契约实现） */
    processInbound(items: WireItem[], dedupeKey: string): Promise<InboundMediaResult>;
    /** 出站：校验 → 上传 → 发送（caption + 单 item 媒体消息）；永不 throw，错误进 result */
    sendFile(chatId: string, filePath: string, caption?: string): Promise<SendFileResult>;
}
