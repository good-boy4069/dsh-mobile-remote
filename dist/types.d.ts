/**
 * iLink 微信机器人协议类型（JSON over HTTP）。
 * 依据：腾讯官方 openclaw-weixin v2.4.6 + 社区 dsh-weixin 的双重逆向经验。
 *
 * ⚠️ 两套编号（计划 O2：映射表写死，实现时严禁混用）：
 * ── 上传 media_type（getuploadurl 请求参数）──
 *   IMAGE = 1, VIDEO = 2, FILE = 3, VOICE = 4
 * ── 消息 item type（item_list 内的 wire 字段）──
 *   TEXT = 1, IMAGE = 2, VOICE = 3, FILE = 4, VIDEO = 5
 *   （注意 VIDEO 在上传是 2、在 wire 是 5！）
 *
 * ⚠️ aes_key 双编码（入站，parseAesKey 两态）：
 *   - base64(16 原始字节)（图片常见）
 *   - base64(32 位 hex 字符串的字节)（文件/语音/视频常见）
 *   出站（上传用 key 回填 media.aes_key）＝ base64(32 位 hex 字符串的字节)，
 *   即 Buffer.from(hexString).toString('base64')——与官方 SDK send.js 逐字一致
 *   （docs/protocol-notes.md §1；不是 base64(16 原始字节)！）。
 */
export declare const CHANNEL_VERSION = "2.4.6";
export declare const ILINK_APP_ID = "bot";
/** 0x00MMNNPP：major<<16 | minor<<8 | patch（2.4.6 → 0x020406） */
export declare const CLIENT_VERSION: number;
export declare const DEFAULT_API_BASE = "https://ilinkai.weixin.qq.com";
export declare const DEFAULT_CDN_BASE = "https://novac2c.cdn.weixin.qq.com/c2c";
export declare const DEFAULT_BOT_TYPE = "3";
export declare const UploadMediaType: {
    readonly IMAGE: 1;
    readonly VIDEO: 2;
    readonly FILE: 3;
    readonly VOICE: 4;
};
export declare const WireItemType: {
    readonly TEXT: 1;
    readonly IMAGE: 2;
    readonly VOICE: 3;
    readonly FILE: 4;
    readonly VIDEO: 5;
};
export declare const MessageType: {
    readonly USER: 1;
    readonly BOT: 2;
};
export declare const MessageState: {
    readonly NEW: 0;
    readonly GENERATING: 1;
    readonly FINISH: 2;
};
export interface BaseInfo {
    channel_version?: string;
    bot_agent?: string;
}
export interface CDNMedia {
    encrypt_query_param?: string;
    aes_key?: string;
    encrypt_type?: number;
    full_url?: string;
}
export interface TextItem {
    text?: string;
}
export interface ImageItem {
    media?: CDNMedia;
    /** hex 编码的 16 字节 AES key（入站优先来源之一） */
    aeskey?: string;
    mid_size?: number;
}
export interface VoiceItem {
    media?: CDNMedia;
    /** 服务器已转写的文字（按用户决策不使用） */
    text?: string;
    encode_type?: number;
    sample_rate?: number;
    playtime?: number;
}
export interface FileItem {
    media?: CDNMedia;
    file_name?: string;
    md5?: string;
    len?: string;
}
export interface VideoItem {
    media?: CDNMedia;
    video_size?: number;
    play_length?: number;
    thumb_media?: CDNMedia;
}
export interface RefMessage {
    message_item?: WireItem;
    title?: string;
}
export interface WireItem {
    type?: number;
    msg_id?: string;
    ref_msg?: RefMessage;
    text_item?: TextItem;
    image_item?: ImageItem;
    voice_item?: VoiceItem;
    file_item?: FileItem;
    video_item?: VideoItem;
}
export interface ILinkMessage {
    seq?: number;
    message_id?: string | number;
    from_user_id?: string;
    to_user_id?: string;
    room_id?: string;
    chat_room_id?: string;
    context_token?: string;
    message_type?: number;
    message_state?: number;
    create_time_ms?: number;
    item_list?: WireItem[];
}
export interface UpdatesResponse {
    ret?: number;
    errcode?: number;
    errmsg?: string;
    msgs?: ILinkMessage[];
    get_updates_buf?: string;
    longpolling_timeout_ms?: number;
    /** legacy 扁平形态（协议漂移兼容） */
    updates?: Array<{
        update_type?: string;
        message?: {
            message_id?: string | number;
            chat_id?: string;
            chat_type?: string;
            from?: {
                user_id?: string;
            };
            text?: string;
        };
    }>;
}
export interface SendMessageResp {
    ret?: number;
    errmsg?: string;
}
export interface GetConfigResp {
    ret?: number;
    errmsg?: string;
    typing_ticket?: string;
}
export interface NotifyResp {
    ret?: number;
    errmsg?: string;
}
export interface QRCodeResponse {
    qrcode: string;
    qrcode_img_content: string;
}
export type QRStatus = 'wait' | 'scaned' | 'confirmed' | 'expired' | 'scaned_but_redirect' | 'need_verifycode' | 'verify_code_blocked' | 'binded_redirect';
export interface QRStatusResponse {
    status: QRStatus;
    bot_token?: string;
    ilink_bot_id?: string;
    ilink_user_id?: string;
    baseurl?: string;
    redirect_host?: string;
}
export interface UploadUrlResp {
    ret?: number;
    errmsg?: string;
    upload_param?: string;
    upload_full_url?: string;
}
/** 归一化后的入站消息（协议两种形态 → 统一结构） */
export interface InboundMessage {
    /** 去重键：message_id || seq || (create_time_ms + from_user_id)（计划 M2） */
    dedupeKey: string;
    chatId: string;
    userId: string;
    group: boolean;
    contextToken?: string;
    text: string;
    items: WireItem[];
    seq?: number;
}
/** 本地持久化的恰一次处理队列条目 */
export interface PendingInbound {
    dedupeKey: string;
    /** 恰一次处理所需的最小消息体（不含媒体二进制） */
    raw: Record<string, unknown>;
    enqueuedAt: string;
}
export interface OutboxEntry {
    chunks: string[];
    next: number;
    createdAt: string;
}
export interface GatewayState {
    version: 1;
    updatesBuffer: string;
    contextTokens: Record<string, string>;
    /** 恰一次处理队列（计划 M3：先落盘→游标推进→串行处理→删条目） */
    pendingQueue: PendingInbound[];
    /** 命令执行日志（幂等：hash(chatId+dedupeKey+op)） */
    executedCommands: string[];
    outbox: Record<string, OutboxEntry>;
    /** chatId → sessionId 映射 */
    chats: Record<string, string>;
    /** 反向映射 agentSessionId→chatId（W26：与 chats 同次 save 原子持久化） */
    agentChats: Record<string, string>;
    /** /new 之后「下次消息强制新建会话」标记 */
    nextIsNew: Record<string, boolean>;
    /** /stop 之后投递前丢弃标记 */
    cancelled: Record<string, boolean>;
    /** B7/B13：每 chat 已投递进度持久化（重启后不重扫历史、不丢进度） */
    sentSeq: Record<string, number>;
    /** 命令清单已发标记（每 chat 只自动发一次；/help 可随时手动召唤） */
    helpSent: Record<string, boolean>;
}
