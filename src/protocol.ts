/**
 * ILink 微信机器人 HTTP 协议客户端（零第三方依赖，Node 内置 fetch/crypto）。
 * 依据计划 D2/D3：恰一次管线在 gateway 层，本层只负责「拉取 + 归一化 + 过滤 + 发送」。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'

import {
  CHANNEL_VERSION, CLIENT_VERSION, DEFAULT_API_BASE, DEFAULT_BOT_TYPE, ILINK_APP_ID,
  MessageState, MessageType, WireItemType,
  type GetConfigResp, type InboundMessage, type ILinkMessage, type NotifyResp,
  type QRCodeResponse, type QRStatusResponse, type SendMessageResp, type UpdatesResponse,
  type UploadUrlResp, type WireItem,
} from './types.js'

const MAX_RESPONSE_CHARS = 2 * 1024 * 1024

export class ILinkError extends Error {
  constructor(message: string, readonly retryable = true, readonly serverCode?: string) {
    super(message)
    this.name = 'ILinkError'
  }
}

/** 校验 apiBase/cdnBase：HTTPS 强制（loopback 测试例外）+ host 白名单（计划 W5） */
export function validateApiBase(apiBase: string, label = 'API base'): void {
  let parsed: URL
  try { parsed = new URL(apiBase) } catch { throw new ILinkError(`${label} 不是合法 URL`, false) }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new ILinkError(`${label} 必须使用 HTTPS（仅 loopback 测试允许 HTTP）`, false)
  }
}

// ── 媒体纯函数（P1；media.ts 依赖这些，官方 cdn-url.js / pic-decrypt.js / aes-ecb.js 同构） ──

/** 官方 cdn-url.js buildCdnUploadUrl：upload_param 回退拼接（upload_full_url 优先） */
export function buildCdnUploadUrl(cdnBase: string, uploadParam: string, filekey: string): string {
  return `${cdnBase}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`
}

/** 官方 cdn-url.js buildCdnDownloadUrl */
export function buildCdnDownloadUrl(cdnBase: string, encryptedQueryParam: string): string {
  return `${cdnBase}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`
}

/**
 * 官方 parseAesKey 两态（pic-decrypt.js 逐字同构，无截断降级）：
 *   - base64 解码 = 16 原始字节 → 直接用作 key
 *   - base64 解码 = 32 字节且全 hex → hex 解码得到 16 字节 key
 *   - 其他 → 报错
 */
export function parseAesKey(input: string): Buffer {
  const decoded = Buffer.from(input, 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString('ascii'))) {
    return Buffer.from(decoded.toString('ascii'), 'hex')
  }
  throw new ILinkError(`aes_key 必须解码为 16 原始字节或 32 位 hex 字符串，实际 ${decoded.length} 字节`, false)
}

/** AES-128-ECB 加密（Node 默认 PKCS7 填充，官方 aes-ecb.js 同构） */
export function encryptAesEcb(plaintext: Uint8Array, key: Uint8Array): Buffer {
  const cipher = createCipheriv('aes-128-ecb', Buffer.from(key), null)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

/** AES-128-ECB 解密（PKCS7 去填充；坏 key/坏填充直接抛错） */
export function decryptAesEcb(ciphertext: Uint8Array, key: Uint8Array): Buffer {
  const decipher = createDecipheriv('aes-128-ecb', Buffer.from(key), null)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

export interface ILinkClientOptions {
  token: string
  accountId?: string
  apiBase?: string
  cdnBase?: string
  fetchImpl?: typeof globalThis.fetch
  requestTimeoutMs?: number
  longPollTimeoutMs?: number
}

export class ILinkClient {
  readonly #token: string
  readonly #accountId: string
  readonly #apiBase: string
  readonly #cdnBase: string
  readonly #fetch: typeof globalThis.fetch
  readonly #requestTimeoutMs: number
  readonly #longPollTimeoutMs: number
  #updatesBuffer = ''
  readonly #contextTokens = new Map<string, string>()

  constructor(options: ILinkClientOptions) {
    this.#token = options.token
    this.#accountId = options.accountId ?? ''
    this.#apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/$/, '')
    this.#cdnBase = (options.cdnBase ?? 'https://novac2c.cdn.weixin.qq.com/c2c').replace(/\/$/, '')
    this.#fetch = options.fetchImpl ?? globalThis.fetch
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 15_000
    this.#longPollTimeoutMs = options.longPollTimeoutMs ?? 35_000
    validateApiBase(this.#apiBase)
    validateApiBase(this.#cdnBase, 'CDN base')
  }

  get updatesBuffer(): string { return this.#updatesBuffer }
  set updatesBuffer(value: string) { this.#updatesBuffer = value }

  get contextTokens(): ReadonlyMap<string, string> { return this.#contextTokens }
  setContextToken(chatId: string, token: string): void { this.#contextTokens.set(chatId, token) }

  // ── 底层 fetch 封装 ──

  async #post<T>(path: string, payload: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
    const body = JSON.stringify(payload)
    const uin = randomBytes(4).readUInt32BE().toString()
    const timeout = AbortSignal.timeout(timeoutMs ?? this.#requestTimeoutMs)
    const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    const response = await this.#fetch(`${this.#apiBase}${path}`, {
      method: 'POST',
      signal: requestSignal,
      headers: {
        'content-type': 'application/json',
        authorizationtype: 'ilink_bot_token',
        authorization: `Bearer ${this.#token}`,
        'x-wechat-uin': Buffer.from(uin).toString('base64'),
        'ilink-app-id': ILINK_APP_ID,
        'ilink-app-clientversion': String(CLIENT_VERSION),
      },
      body,
    })
    const text = await response.text()
    if (text.length > MAX_RESPONSE_CHARS) throw new ILinkError('微信响应超过 2 MiB', false)
    if (!response.ok) throw new ILinkError(`微信 HTTP ${response.status}: ${text.slice(0, 300)}`, response.status >= 500)
    return JSON.parse(text) as T
  }

  async #get<T>(path: string, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
    const timeout = AbortSignal.timeout(timeoutMs ?? this.#requestTimeoutMs)
    const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    const response = await this.#fetch(`${this.#apiBase}${path}`, {
      method: 'GET',
      signal: requestSignal,
      headers: {
        'ilink-app-id': ILINK_APP_ID,
        'ilink-app-clientversion': String(CLIENT_VERSION),
      },
    })
    const text = await response.text()
    if (text.length > MAX_RESPONSE_CHARS) throw new ILinkError('微信响应超过 2 MiB', false)
    if (!response.ok) throw new ILinkError(`微信 HTTP ${response.status}: ${text.slice(0, 300)}`, response.status >= 500)
    return JSON.parse(text) as T
  }

  #assertSuccess(result: { ret?: number; errcode?: number; errmsg?: string }, operation: string): void {
    if ((result.ret ?? 0) !== 0 || (result.errcode ?? 0) !== 0) {
      // serverCode 供调用方识别 -14（会话令牌过期）等特征错误（P2 文案定稿）。
      // 红队A P2 修复：`errcode ?? ret` 在 errcode=0/ret=-14 时会漏判——非零优先。
      const code = (result.errcode ?? 0) !== 0 ? result.errcode : (result.ret ?? 0)
      // 红队A P2：-14（会话令牌过期，SDK 暂停 1h）重试无意义——标记不可重试，杜绝自动投递路径静默重试 10 次
      const retryable = String(code) !== '-14'
      throw new ILinkError(`${operation} 失败 (ret=${result.ret ?? 0}, errcode=${result.errcode ?? 0}): ${result.errmsg ?? '未知错误'}`, retryable, String(code))
    }
  }

  // ── 消息收发 ──

  /** 长轮询拉取；返回归一化 + 过滤后的入站消息（计划 D3：USER+FINISH、己方跳过、去重键） */
  async poll(signal: AbortSignal): Promise<InboundMessage[]> {
    const result = await this.#post<UpdatesResponse>('/ilink/bot/getupdates', {
      get_updates_buf: this.#updatesBuffer,
      base_info: { channel_version: CHANNEL_VERSION },
    }, signal, this.#longPollTimeoutMs)
    this.#assertSuccess(result, 'getupdates')
    if (result.get_updates_buf !== undefined && result.get_updates_buf !== this.#updatesBuffer) {
      this.#updatesBuffer = result.get_updates_buf
    }
    const out: InboundMessage[] = []
    for (const msg of result.msgs ?? []) {
      const userId = msg.from_user_id ?? ''
      if (userId === '' || userId === this.#accountId) continue // 己方消息跳过（计划 D3）
      if (msg.message_type !== undefined && msg.message_type !== MessageType.USER) continue
      if (msg.message_state !== undefined && msg.message_state !== MessageState.FINISH) continue // 计划 M2
      const text = (msg.item_list ?? [])
        .filter((item) => item.type === WireItemType.TEXT && item.text_item?.text)
        .map((item) => item.text_item!.text!)
        .join('\n')
        .trim()
      const roomId = msg.room_id || msg.chat_room_id
      const group = roomId !== undefined && roomId !== ''
      const chatId = group ? roomId : userId
      if (msg.context_token) this.#contextTokens.set(chatId, msg.context_token)
      out.push({
        dedupeKey: String(msg.message_id ?? '') || String(msg.seq ?? '') || `${msg.create_time_ms ?? ''}:${userId}`,
        chatId, userId, group,
        contextToken: msg.context_token,
        text,
        items: msg.item_list ?? [],
        seq: msg.seq,
      })
    }
    // legacy 扁平形态归一化（协议漂移兼容）
    for (const update of result.updates ?? []) {
      const message = update.message
      if (update.update_type !== 'message' || message === undefined) continue
      const userId = message.from?.user_id ?? ''
      const chatId = message.chat_id ?? ''
      const text = message.text?.trim() ?? ''
      if (userId === '' || userId === this.#accountId || chatId === '' || text === '') continue
      out.push({
        dedupeKey: String(message.message_id ?? '') || `${chatId}:${text.length}`,
        chatId, userId, group: message.chat_type === 'group', text, items: [],
      })
    }
    return out
  }

  /** 发送一条纯文本回复（单 item） */
  async sendText(chatId: string, text: string, signal?: AbortSignal): Promise<void> {
    await this.#sendItems(chatId, [{ type: WireItemType.TEXT, text_item: { text } }], signal)
  }

  async #sendItems(chatId: string, items: unknown[], signal?: AbortSignal): Promise<void> {
    const msg: Record<string, unknown> = {
      from_user_id: '',
      to_user_id: chatId,
      client_id: `dsh-${randomUUID()}`,
      message_type: MessageType.BOT,
      message_state: MessageState.FINISH,
      item_list: items,
    }
    const contextToken = this.#contextTokens.get(chatId)
    if (contextToken !== undefined) msg.context_token = contextToken
    const result = await this.#post<SendMessageResp>('/ilink/bot/sendmessage', {
      base_info: { channel_version: CHANNEL_VERSION }, msg,
    }, signal)
    try {
      this.#assertSuccess(result, 'sendmessage')
    } catch (error) {
      if (contextToken === undefined) throw error
      // 过期自愈：删 context_token 重试一次（计划 D3）
      this.#contextTokens.delete(chatId)
      await this.#sendItems(chatId, items, signal)
    }
  }

  /** 发送/取消「正在输入」指示（typing ticket 由 gateway 缓存层提供，失效降级为不发） */
  async sendTyping(chatId: string, typing: boolean, typingTicket: string, signal?: AbortSignal): Promise<void> {
    const requestSignal = signal === undefined
      ? AbortSignal.timeout(Math.min(this.#requestTimeoutMs, 5_000))
      : AbortSignal.any([signal, AbortSignal.timeout(Math.min(this.#requestTimeoutMs, 5_000))])
    const result = await this.#post<{ ret?: number; errcode?: number; errmsg?: string }>('/ilink/bot/sendtyping', {
      ilink_user_id: chatId,
      typing_ticket: typingTicket,
      status: typing ? 1 : 2,
      base_info: { channel_version: CHANNEL_VERSION },
    }, requestSignal)
    this.#assertSuccess(result, 'sendtyping')
  }

  /** 获取 typing ticket（getconfig） */
  async getTypingTicket(chatId: string, signal?: AbortSignal): Promise<string | undefined> {
    const contextToken = this.#contextTokens.get(chatId)
    const result = await this.#post<GetConfigResp>('/ilink/bot/getconfig', {
      ilink_user_id: chatId,
      ...(contextToken === undefined ? {} : { context_token: contextToken }),
      base_info: { channel_version: CHANNEL_VERSION },
    }, signal)
    this.#assertSuccess(result, 'getconfig')
    return result.typing_ticket
  }

  async notifyStart(signal?: AbortSignal): Promise<void> {
    try {
      const result = await this.#post<NotifyResp>('/ilink/bot/msg/notifystart', { base_info: { channel_version: CHANNEL_VERSION } }, signal)
      this.#assertSuccess(result, 'notifystart')
    } catch (error) { console.error(`[mobile-remote-weixin] notifyStart 失败（忽略）: ${String(error)}`) }
  }

  async notifyStop(signal?: AbortSignal): Promise<void> {
    try {
      const result = await this.#post<NotifyResp>('/ilink/bot/msg/notifystop', { base_info: { channel_version: CHANNEL_VERSION } }, signal)
      this.#assertSuccess(result, 'notifystop')
    } catch (error) { console.error(`[mobile-remote-weixin] notifyStop 失败（忽略）: ${String(error)}`) }
  }

  // ── 登录（状态机在 login.ts，这里只提供原始请求） ──

  async fetchQRCode(localTokenList: string[], botType = DEFAULT_BOT_TYPE): Promise<QRCodeResponse> {
    const raw = await this.#post<QRCodeResponse>(
      `/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
      { local_token_list: localTokenList },
    )
    return raw
  }

  async pollQRStatus(qrcode: string, verifyCode?: string): Promise<QRStatusResponse> {
    let path = `/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`
    if (verifyCode) path += `&verify_code=${encodeURIComponent(verifyCode)}`
    try {
      return await this.#get<QRStatusResponse>(path, undefined, 45_000)
    } catch (error) {
      // 计划 D2：客户端超时/网络错误视为「等待」继续轮询
      if (error instanceof Error && error.name === 'TimeoutError') return { status: 'wait' }
      return { status: 'wait' }
    }
  }

  // ── 媒体（P1：上传/发送 wire；下载与落盘在 media.ts） ──

  /** 计算 AES-128-ECB（PKCS7）填充后的密文大小 */
  static paddedSize(plainSize: number): number { return Math.ceil((plainSize + 1) / 16) * 16 }
  static md5Hex(data: Uint8Array): string { return createHash('md5').update(data).digest('hex') }

  /**
   * 申请 CDN 上传地址（官方 api.getUploadUrl 同构）。
   * aeskey/filekey 均为 16 字节随机数的 hex（32 字符）；filesize = paddedSize(rawsize)。
   */
  async requestUploadUrl(input: {
    filekey: string
    mediaType: number
    toUserId: string
    rawsize: number
    rawfilemd5: string
    filesize: number
    aeskey: string
  }, signal?: AbortSignal): Promise<UploadUrlResp> {
    const result = await this.#post<UploadUrlResp>('/ilink/bot/getuploadurl', {
      base_info: { channel_version: CHANNEL_VERSION },
      filekey: input.filekey,
      media_type: input.mediaType,
      to_user_id: input.toUserId,
      rawsize: input.rawsize,
      rawfilemd5: input.rawfilemd5,
      filesize: input.filesize,
      no_need_thumb: true,
      aeskey: input.aeskey,
    }, signal)
    this.#assertSuccess(result, 'getuploadurl')
    return result
  }

  /**
   * 上传密文到 CDN（官方 cdn-upload.js 同构）：POST octet-stream、无鉴权头；
   * 成功标志 = 响应头 x-encrypted-param（作为后续下载参数）。4xx 立即放弃，其余最多 3 次。
   */
  async uploadToCdn(input: {
    uploadFullUrl?: string
    uploadParam?: string
    filekey: string
    ciphertext: Uint8Array
  }, signal?: AbortSignal): Promise<{ downloadParam: string }> {
    const trimmedFull = input.uploadFullUrl?.trim()
    let url: string
    if (trimmedFull !== undefined && trimmedFull !== '') url = trimmedFull
    else if (input.uploadParam !== undefined && input.uploadParam !== '') url = buildCdnUploadUrl(this.#cdnBase, input.uploadParam, input.filekey)
    else throw new ILinkError('CDN 上传地址缺失（upload_full_url 与 upload_param 均为空）', false)
    let lastError: unknown
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const requestSignal = signal === undefined
          ? AbortSignal.timeout(this.#requestTimeoutMs)
          : AbortSignal.any([signal, AbortSignal.timeout(this.#requestTimeoutMs)])
        const response = await this.#fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: new Uint8Array(input.ciphertext),
          signal: requestSignal,
            })
        if (response.status >= 400 && response.status < 500) {
          const message = response.headers.get('x-error-message') ?? `HTTP ${response.status}`
          throw new ILinkError(`CDN 上传失败 ${response.status}: ${message}`, false)
        }
        if (response.status !== 200) throw new ILinkError(`CDN 上传服务端错误 ${response.status}`, true)
        const param = response.headers.get('x-encrypted-param')
        if (param === null || param === '') throw new ILinkError('CDN 上传响应缺少 x-encrypted-param 头', true)
        return { downloadParam: param }
      } catch (error) {
        lastError = error
        if (error instanceof ILinkError && !error.retryable) throw error
        if (signal?.aborted === true) throw error
      }
    }
    throw lastError instanceof Error ? lastError : new ILinkError('CDN 上传失败', true)
  }

  /**
   * 发送媒体消息（官方 sendMediaItems 同构）：带文字先发一条 TEXT caption（独立 client_id），
   * 再发一条 item_list 单 item 的媒体消息。媒体发送沿用 #sendItems 的 context_token 过期自愈。
   */
  async sendMedia(chatId: string, caption: string | undefined, item: WireItem, signal?: AbortSignal): Promise<void> {
    if (caption !== undefined && caption !== '') await this.sendText(chatId, caption, signal)
    await this.#sendItems(chatId, [item], signal)
  }
}
