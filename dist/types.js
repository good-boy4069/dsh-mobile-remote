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
export const CHANNEL_VERSION = '2.4.6';
export const ILINK_APP_ID = 'bot';
/** 0x00MMNNPP：major<<16 | minor<<8 | patch（2.4.6 → 0x020406） */
export const CLIENT_VERSION = (2 << 16) | (4 << 8) | 6;
export const DEFAULT_API_BASE = 'https://ilinkai.weixin.qq.com';
export const DEFAULT_CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c';
export const DEFAULT_BOT_TYPE = '3';
// ── 上传 media_type ──
export const UploadMediaType = { IMAGE: 1, VIDEO: 2, FILE: 3, VOICE: 4 };
// ── wire item type ──
export const WireItemType = { TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 };
export const MessageType = { USER: 1, BOT: 2 };
export const MessageState = { NEW: 0, GENERATING: 1, FINISH: 2 };
//# sourceMappingURL=types.js.map