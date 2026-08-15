import { type InboundMessage, type QRCodeResponse, type QRStatusResponse, type UploadUrlResp, type WireItem } from './types.js';
export declare class ILinkError extends Error {
    readonly retryable: boolean;
    readonly serverCode?: string | undefined;
    constructor(message: string, retryable?: boolean, serverCode?: string | undefined);
}
/** 校验 apiBase/cdnBase：HTTPS 强制（loopback 测试例外）+ host 白名单（计划 W5） */
export declare function validateApiBase(apiBase: string, label?: string): void;
/** 官方 cdn-url.js buildCdnUploadUrl：upload_param 回退拼接（upload_full_url 优先） */
export declare function buildCdnUploadUrl(cdnBase: string, uploadParam: string, filekey: string): string;
/** 官方 cdn-url.js buildCdnDownloadUrl */
export declare function buildCdnDownloadUrl(cdnBase: string, encryptedQueryParam: string): string;
/**
 * 官方 parseAesKey 两态（pic-decrypt.js 逐字同构，无截断降级）：
 *   - base64 解码 = 16 原始字节 → 直接用作 key
 *   - base64 解码 = 32 字节且全 hex → hex 解码得到 16 字节 key
 *   - 其他 → 报错
 */
export declare function parseAesKey(input: string): Buffer;
/** AES-128-ECB 加密（Node 默认 PKCS7 填充，官方 aes-ecb.js 同构） */
export declare function encryptAesEcb(plaintext: Uint8Array, key: Uint8Array): Buffer;
/** AES-128-ECB 解密（PKCS7 去填充；坏 key/坏填充直接抛错） */
export declare function decryptAesEcb(ciphertext: Uint8Array, key: Uint8Array): Buffer;
export interface ILinkClientOptions {
    token: string;
    accountId?: string;
    apiBase?: string;
    cdnBase?: string;
    fetchImpl?: typeof globalThis.fetch;
    requestTimeoutMs?: number;
    longPollTimeoutMs?: number;
}
export declare class ILinkClient {
    #private;
    constructor(options: ILinkClientOptions);
    get updatesBuffer(): string;
    set updatesBuffer(value: string);
    get contextTokens(): ReadonlyMap<string, string>;
    setContextToken(chatId: string, token: string): void;
    /** 长轮询拉取；返回归一化 + 过滤后的入站消息（计划 D3：USER+FINISH、己方跳过、去重键） */
    poll(signal: AbortSignal): Promise<InboundMessage[]>;
    /** 发送一条纯文本回复（单 item） */
    sendText(chatId: string, text: string, signal?: AbortSignal): Promise<void>;
    /** 发送/取消「正在输入」指示（typing ticket 由 gateway 缓存层提供，失效降级为不发） */
    sendTyping(chatId: string, typing: boolean, typingTicket: string, signal?: AbortSignal): Promise<void>;
    /** 获取 typing ticket（getconfig） */
    getTypingTicket(chatId: string, signal?: AbortSignal): Promise<string | undefined>;
    notifyStart(signal?: AbortSignal): Promise<void>;
    notifyStop(signal?: AbortSignal): Promise<void>;
    fetchQRCode(localTokenList: string[], botType?: string): Promise<QRCodeResponse>;
    pollQRStatus(qrcode: string, verifyCode?: string): Promise<QRStatusResponse>;
    /** 计算 AES-128-ECB（PKCS7）填充后的密文大小 */
    static paddedSize(plainSize: number): number;
    static md5Hex(data: Uint8Array): string;
    /**
     * 申请 CDN 上传地址（官方 api.getUploadUrl 同构）。
     * aeskey/filekey 均为 16 字节随机数的 hex（32 字符）；filesize = paddedSize(rawsize)。
     */
    requestUploadUrl(input: {
        filekey: string;
        mediaType: number;
        toUserId: string;
        rawsize: number;
        rawfilemd5: string;
        filesize: number;
        aeskey: string;
    }, signal?: AbortSignal): Promise<UploadUrlResp>;
    /**
     * 上传密文到 CDN（官方 cdn-upload.js 同构）：POST octet-stream、无鉴权头；
     * 成功标志 = 响应头 x-encrypted-param（作为后续下载参数）。4xx 立即放弃，其余最多 3 次。
     */
    uploadToCdn(input: {
        uploadFullUrl?: string;
        uploadParam?: string;
        filekey: string;
        ciphertext: Uint8Array;
    }, signal?: AbortSignal): Promise<{
        downloadParam: string;
    }>;
    /**
     * 发送媒体消息（官方 sendMediaItems 同构）：带文字先发一条 TEXT caption（独立 client_id），
     * 再发一条 item_list 单 item 的媒体消息。媒体发送沿用 #sendItems 的 context_token 过期自愈。
     */
    sendMedia(chatId: string, caption: string | undefined, item: WireItem, signal?: AbortSignal): Promise<void>;
}
