/**
 * 媒体底座（P1）：入站下载落盘 + 出站上传发送 + 唯一路径校验。
 * 依赖纪律（计划铁律）：只依赖 node:* / types.ts 类型 / protocol 纯函数与类型 / semaphore.ts（中立信号量），
 * 绝不 import gateway/contracts（防环）。IlinkClient 仅 type-only 引用，实例由装配层注入。
 *
 * 协议事实依据：docs/protocol-notes.md（对照官方 SDK v2.4.6：pic-decrypt.js / upload.js /
 * cdn-upload.js / send-media.js / send.js）。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import {
  ILinkClient, buildCdnDownloadUrl, decryptAesEcb, encryptAesEcb, parseAesKey,
} from './protocol.js'
import { Semaphore } from './semaphore.js'
import { UploadMediaType, WireItemType, type CDNMedia, type WireItem } from './types.js'

/** 单文件下载超时（超时按失败标注，不重试） */
export const MEDIA_DOWNLOAD_TIMEOUT_MS = 60_000
/** 全局下载信号量并发上限（R7） */
export const DOWNLOAD_CONCURRENCY = 3

/** CDN HTTP 失败（4xx/5xx）——只有这类错误才触发 encrypt_query_param 回退重取一次 */
export class CdnHttpError extends Error {
  constructor(readonly status: number) {
    super(`CDN 下载 HTTP ${status}`)
    this.name = 'CdnHttpError'
  }
}

// ── 通用纯工具 ──

/** 文件名字符消毒（R6）：路径分隔符/控制字符 → _；保留原扩展名；超长截断 */
export function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(/[\u0000-\u001f/\\:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '') // 防隐藏文件/伪装目录名
  const base = cleaned === '' ? 'file' : cleaned
  const ext = path.extname(base).slice(0, 16)
  const stem = path.basename(base, ext).slice(0, 80)
  return `${stem}${ext}`
}

/** 稳定入站文件名 = <消毒原名>-<sha256(dedupeKey) 前 16 hex><ext>（防重下单一机制的一半） */
export function stableInboundFileName(originalName: string, dedupeKey: string): string {
  const hash = createHash('sha256').update(dedupeKey).digest('hex').slice(0, 16)
  const sanitized = sanitizeFileName(originalName || 'file')
  const ext = path.extname(sanitized)
  const stem = path.basename(sanitized, ext)
  return `${stem}-${hash}${ext}`
}

/** 本地日期目录名 YYYY-MM-DD */
export function dateDirName(now = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 按扩展名路由媒体类型（官方 send-media.js 按 MIME 路由，本项目按扩展名保守判定） */
export function mediaKindOf(fileName: string): 'image' | 'video' | 'file' {
  const ext = path.extname(fileName).toLowerCase()
  if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'].includes(ext)) return 'image'
  if (['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v'].includes(ext)) return 'video'
  return 'file'
}

/** DSH ImageBlock 支持的栅格类型（与 @deepseek-ai/dsh-attachment ImageMediaType 对齐） */
export type DetectedImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/**
 * 按文件头魔数识别图片 MIME。微信入站常无扩展名（file-1-<hash>），不能只靠 mediaKindOf。
 * 非图片或过短字节返回 undefined。
 */
export function detectImageMediaType(data: Uint8Array): DetectedImageMediaType | undefined {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (
    data.length >= 8
    && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
  ) return 'image/png'
  if (data.length >= 6) {
    const header = String.fromCharCode(data[0]!, data[1]!, data[2]!, data[3]!, data[4]!, data[5]!)
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif'
  }
  if (data.length >= 12) {
    const riff = String.fromCharCode(data[0]!, data[1]!, data[2]!, data[3]!)
    const fourcc = String.fromCharCode(data[8]!, data[9]!, data[10]!, data[11]!)
    if (riff === 'RIFF' && fourcc === 'WEBP') return 'image/webp'
  }
  return undefined
}

// ── 下载信号量（R7：acquire 后 try/finally 恒释放，含超时/abort/异常；唯一实现 semaphore.Semaphore） ──

// ── 入站下载 ──

export interface DownloadMediaOptions {
  cdnBase: string
  maxMediaBytes: number
  fetchImpl?: typeof globalThis.fetch
  signal: AbortSignal
  timeoutMs?: number
}

export interface DownloadedMedia {
  data: Buffer
  fileName: string | undefined
  size: number
}

/**
 * 下载并解密单个媒体 item（官方 pic-decrypt.js 同构 + 本项目增强）：
 *   - URL：media.full_url 优先；4xx/网络错误 → encrypt_query_param 回退重取一次（SDK 只在构造期回退）
 *   - content-length 预检 + 流式累计超限 abort（绝不整段缓冲后判大小）
 *   - 密钥：image 优先 image_item.aeskey（hex → base64），否则 media.aes_key（两态解析）
 *   - 解密后若带 file_item.md5（明文）校验（非 SDK 行为，本项目增强）
 */
export async function downloadMedia(item: WireItem, opts: DownloadMediaOptions): Promise<DownloadedMedia> {
  let media: CDNMedia | undefined
  let aesKeyBase64: string | undefined
  let fileName: string | undefined
  let plainMd5: string | undefined
  if (item.type === WireItemType.IMAGE) {
    media = item.image_item?.media
    if (item.image_item?.aeskey !== undefined && item.image_item.aeskey !== '') {
      aesKeyBase64 = Buffer.from(item.image_item.aeskey, 'hex').toString('base64')
    } else {
      aesKeyBase64 = media?.aes_key
    }
  } else if (item.type === WireItemType.FILE) {
    media = item.file_item?.media
    aesKeyBase64 = media?.aes_key
    fileName = item.file_item?.file_name
    plainMd5 = item.file_item?.md5
  } else if (item.type === WireItemType.VIDEO) {
    media = item.video_item?.media
    aesKeyBase64 = media?.aes_key
  } else {
    throw new Error(`不支持下载的 item 类型: ${String(item.type)}`)
  }
  if (aesKeyBase64 === undefined || aesKeyBase64 === '') throw new Error('媒体缺少 aes_key')
  const key = parseAesKey(aesKeyBase64)
  const primaryUrl = media?.full_url?.trim()
  const fallbackParam = media?.encrypt_query_param
  if ((primaryUrl === undefined || primaryUrl === '') && (fallbackParam === undefined || fallbackParam === '')) {
    throw new Error('媒体缺少下载地址（full_url 与 encrypt_query_param 均为空）')
  }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const timeoutsignal = AbortSignal.timeout(opts.timeoutMs ?? MEDIA_DOWNLOAD_TIMEOUT_MS)
  const requestSignal = AbortSignal.any([opts.signal, timeoutsignal])

  const fetchBody = async (url: string): Promise<Buffer> => {
    // 流式累计，超限立即 abort（R7）：controller 接入 fetch signal，abort 会真正切断下载
    const controller = new AbortController()
    const combined = AbortSignal.any([requestSignal, controller.signal])
    const response = await fetchImpl(url, { signal: combined }) // 红队A P1：对齐官方 SDK 默认 follow（CDN 存在区域分片 302）
    if (!response.ok) throw new CdnHttpError(response.status)
    const declared = Number(response.headers.get('content-length') ?? 'NaN')
    if (Number.isFinite(declared) && declared > opts.maxMediaBytes) {
      controller.abort()
      throw new Error(`媒体超过大小上限（${declared} 字节）`)
    }
    const reader = response.body?.getReader()
    if (reader === undefined) throw new Error('CDN 响应无 body')
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > opts.maxMediaBytes) {
          controller.abort()
          throw new Error(`媒体超过大小上限（>${opts.maxMediaBytes} 字节）`)
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(chunks)
  }

  let ciphertext: Buffer
  if (primaryUrl !== undefined && primaryUrl !== '') {
    try {
      ciphertext = await fetchBody(primaryUrl)
    } catch (error) {
      // 运行期 4xx/5xx → encrypt_query_param 回退重取一次（R2）；
      // 大小上限/超时/abort/网络错误等非 HTTP 失败不回退（回退只解决 URL 过期问题）
      if (!(error instanceof CdnHttpError)) throw error
      if (fallbackParam === undefined || fallbackParam === '' || opts.signal.aborted) throw error
      ciphertext = await fetchBody(buildCdnDownloadUrl(opts.cdnBase, fallbackParam))
    }
  } else {
    ciphertext = await fetchBody(buildCdnDownloadUrl(opts.cdnBase, fallbackParam!))
  }
  if (ciphertext.length % 16 !== 0) throw new Error('密文长度不是 16 字节倍数，无法解密')
  const plain = decryptAesEcb(ciphertext, key)
  if (plainMd5 !== undefined && plainMd5 !== '') {
    const actual = createHash('md5').update(plain).digest('hex')
    if (actual !== plainMd5.toLowerCase()) throw new Error('文件 md5 校验失败（明文与文件 md5 不一致）')
  }
  return { data: plain, fileName, size: plain.length }
}

// ── 入站落盘 ──

export interface InboundMediaDeps {
  cdnBase: string
  workspace: string
  /** 已校验的收件根目录（'' 表示用默认 <workspace>/.wechat-inbox） */
  inboxDir: string
  maxMediaBytes: number
  fetchImpl?: typeof globalThis.fetch
  signal: AbortSignal
  log: { info(message: string): void; error(message: string): void }
  limiter: Semaphore
}

export interface InboundMediaFailure { name: string; reason: string }
export interface InboundMediaResult { paths: string[]; failures: InboundMediaFailure[] }

/**
 * 逐 item 下载落盘（item type 2/4/5；type 3 语音不触达——维持拒识）。
 * 防重复下载机制作用域：仅保证同 dedupeKey 的崩溃重放不重复下载
 * （最终文件存在且大小一致 → 跳过）；用户跨消息重发同一文件会重复落盘（内容级去重不在范围）。
 * tmp+rename 原子落盘：崩溃只留 tmp，并发同哈希互不覆盖、无半成品。
 */
export async function processInboundMedia(
  items: WireItem[], dedupeKey: string, deps: InboundMediaDeps,
): Promise<InboundMediaResult> {
  const paths: string[] = []
  const failures: InboundMediaFailure[] = []
  const inboxRoot = deps.inboxDir === '' ? path.join(deps.workspace, '.wechat-inbox') : deps.inboxDir
  let index = 0
  for (const item of items) {
    if (item.type !== WireItemType.IMAGE && item.type !== WireItemType.FILE && item.type !== WireItemType.VIDEO) continue
    index += 1
    const originalName = item.file_item?.file_name ?? `file-${index}`
    const release = await deps.limiter.acquire()
    try {
      const { data, fileName } = await downloadMedia(item, {
        cdnBase: deps.cdnBase,
        maxMediaBytes: deps.maxMediaBytes,
        fetchImpl: deps.fetchImpl,
        signal: deps.signal,
      })
      const dir = path.join(inboxRoot, dateDirName())
      mkdirSync(dir, { recursive: true })
      const finalName = stableInboundFileName(fileName ?? originalName, dedupeKey)
      const finalPath = path.join(dir, finalName)
      // 存在性 + 大小一致 → 崩溃重放跳过（防重下单一机制的另一半）
      let skip = false
      try {
        skip = (await stat(finalPath)).size === data.length
      } catch { skip = false }
      if (!skip) {
        const tmp = `${finalPath}-${randomUUID()}.tmp`
        await writeFile(tmp, data)
        await rename(tmp, finalPath)
      }
      deps.log.info(`入站媒体落盘: ${finalPath} (${data.length} 字节${skip ? '，已存在跳过' : ''})`)
      paths.push(finalPath)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      deps.log.error(`入站媒体下载失败: ${originalName}: ${reason}`)
      failures.push({ name: originalName, reason })
    } finally {
      release()
    }
  }
  return { paths, failures }
}

// ── 出站校验与准备 ──

/** realpath 但允许路径尚不存在（最近存在祖先 realpath 后拼接剩余段） */
async function realpathAllowMissing(p: string): Promise<string> {
  let current = path.resolve(p)
  const tail: string[] = []
  for (;;) {
    try { return path.join(await realpath(current), ...tail.reverse()) } catch { /* 继续上溯 */ }
    const parent = path.dirname(current)
    if (parent === current) return path.resolve(p)
    tail.push(path.basename(current))
    current = parent
  }
}

/**
 * 唯一出站校验函数（R5）：/send 与 weixin_send.filePath 双入口强制共用。
 * path.resolve 归一 → 必须为文件（拒绝尾斜杠目录/不存在）→ 最终 realpath →
 * 必须落在某个 realpath(root) 前缀内，否则拒绝。无黑名单、无 ~ 展开歧义。
 * @returns 最终 realpath 绝对路径
 */
export async function resolveSendablePath(input: string, roots: string[]): Promise<string> {
  const trimmed = input.trim()
  if (trimmed === '') throw new Error('路径为空')
  if (/[\\/]$/.test(trimmed)) throw new Error('路径是目录（拒绝尾斜杠）')
  const absolute = path.resolve(trimmed)
  let finalPath: string
  try {
    finalPath = await realpath(absolute)
  } catch {
    throw new Error('路径不存在')
  }
  let fileStat
  try {
    fileStat = await stat(finalPath)
  } catch {
    throw new Error('路径不可访问')
  }
  if (!fileStat.isFile()) throw new Error('路径不是文件')
  for (const root of roots) {
    let realRoot: string
    try {
      realRoot = await realpath(root)
    } catch {
      continue // root 不存在/不可访问：该基准失效，跳过
    }
    if (finalPath === realRoot || finalPath.startsWith(realRoot + path.sep)) return finalPath
  }
  throw new Error('路径不在允许范围内（工作区或收件目录）')
}

/**
 * inboxDir 校验（基准链定死：realpath(workspace) 为唯一基准；registry/resolved 已在装配层完成解析）。
 * 请求目录（可能尚不存在）realpath 后必须落在基准内，否则回退默认并警告。
 */
export function validateInboxDir(
  requested: string, base: string, defaultInboxRoot: string,
): Promise<{ dir: string; warning?: string }> {
  return (async () => {
    // 红队A P2：默认目录同样 realpath 归一（与覆盖路径同规格；符号链接工作区下路径一致）
    if (requested.trim() === '') return { dir: await realpathAllowMissing(defaultInboxRoot) }
    const realBase = await realpathAllowMissing(base)
    const resolved = await realpathAllowMissing(requested)
    const inside = resolved === realBase || resolved.startsWith(realBase + path.sep)
    if (inside) return { dir: resolved }
    return { dir: await realpathAllowMissing(defaultInboxRoot), warning: `inboxDir 越界已回退默认（${resolved} 不在 ${realBase} 内）` }
  })()
}

export interface PreparedUpload {
  data: Buffer
  fileName: string
  rawsize: number
  md5: string
  filekey: string
  aeskeyHex: string
  filesize: number
}

/** 读文件 + 计算明文 md5 + 生成 filekey/aeskey（官方 upload.js uploadMediaToCdn 同构） */
export async function prepareUpload(filePath: string, maxMediaBytes: number): Promise<PreparedUpload> {
  const data = await readFile(filePath)
  const rawsize = data.length
  if (rawsize > maxMediaBytes) throw new Error(`文件超过大小上限（${rawsize} 字节 > ${maxMediaBytes}）`)
  return {
    data,
    fileName: path.basename(filePath),
    rawsize,
    md5: createHash('md5').update(data).digest('hex'),
    filekey: randomBytes(16).toString('hex'),
    aeskeyHex: randomBytes(16).toString('hex'),
    filesize: ILinkClient.paddedSize(rawsize),
  }
}

/** 构造单 item 媒体消息（官方 send.js sendImage/Video/FileMessageWeixin 逐字同构） */
export function buildMediaWireItem(
  kind: 'image' | 'video' | 'file',
  uploaded: { downloadParam: string; aeskeyHex: string; fileName: string; rawsize: number; filesize: number },
): WireItem {
  // 出站 aes_key = base64(32 位 hex 字符串的字节)——与 SDK 逐字一致，不是 base64(16 原始字节)
  const media = {
    encrypt_query_param: uploaded.downloadParam,
    aes_key: Buffer.from(uploaded.aeskeyHex).toString('base64'),
    encrypt_type: 1,
  }
  if (kind === 'image') {
    return { type: WireItemType.IMAGE, image_item: { media, mid_size: uploaded.filesize } }
  }
  if (kind === 'video') {
    return { type: WireItemType.VIDEO, video_item: { media, video_size: uploaded.filesize } }
  }
  return {
    type: WireItemType.FILE,
    file_item: { media, file_name: uploaded.fileName, len: String(uploaded.rawsize) },
  }
}

// ── 服务装配（gateway 持有；实现 contracts.MediaHandle 结构，但不 import contracts） ──

export interface MediaServiceOptions {
  client: ILinkClient
  cdnBase: string
  workspace: string
  inboxDir: string
  maxMediaBytes: number
  signal: AbortSignal
  log: { info(message: string): void; error(message: string): void }
  fetchImpl?: typeof globalThis.fetch
}

export interface SendFileResult {
  ok: boolean
  fileName?: string
  size?: number
  error?: string
}

export class MediaService {
  readonly #options: MediaServiceOptions
  readonly #limiter = new Semaphore(DOWNLOAD_CONCURRENCY)

  constructor(options: MediaServiceOptions) { this.#options = options }

  /** 入站：逐 item 下载落盘（契约实现） */
  processInbound(items: WireItem[], dedupeKey: string): Promise<InboundMediaResult> {
    return processInboundMedia(items, dedupeKey, {
      cdnBase: this.#options.cdnBase,
      workspace: this.#options.workspace,
      inboxDir: this.#options.inboxDir,
      maxMediaBytes: this.#options.maxMediaBytes,
      fetchImpl: this.#options.fetchImpl,
      signal: this.#options.signal,
      log: this.#options.log,
      limiter: this.#limiter,
    })
  }

  /** 出站：校验 → 上传 → 发送（caption + 单 item 媒体消息）；永不 throw，错误进 result */
  async sendFile(chatId: string, filePath: string, caption?: string): Promise<SendFileResult> {
    const { client, workspace, inboxDir, maxMediaBytes, signal } = this.#options
    if (signal.aborted) return { ok: false, error: '网关已停止' }
    try {
      const inboxRoot = inboxDir === '' ? path.join(workspace, '.wechat-inbox') : inboxDir
      const resolved = await resolveSendablePath(filePath, [workspace, inboxRoot])
      const prepared = await prepareUpload(resolved, maxMediaBytes)
      const kind = mediaKindOf(prepared.fileName)
      const uploadType = kind === 'image' ? UploadMediaType.IMAGE : kind === 'video' ? UploadMediaType.VIDEO : UploadMediaType.FILE
      const uploadUrl = await client.requestUploadUrl({
        filekey: prepared.filekey,
        mediaType: uploadType,
        toUserId: chatId,
        rawsize: prepared.rawsize,
        rawfilemd5: prepared.md5,
        filesize: prepared.filesize,
        aeskey: prepared.aeskeyHex,
      }, signal)
      const ciphertext = encryptAesEcb(prepared.data, Buffer.from(prepared.aeskeyHex, 'hex'))
      const { downloadParam } = await client.uploadToCdn({
        uploadFullUrl: uploadUrl.upload_full_url,
        uploadParam: uploadUrl.upload_param,
        filekey: prepared.filekey,
        ciphertext,
      }, signal)
      const item = buildMediaWireItem(kind, {
        downloadParam,
        aeskeyHex: prepared.aeskeyHex,
        fileName: prepared.fileName,
        rawsize: prepared.rawsize,
        filesize: prepared.filesize,
      })
      const trimmedCaption = caption?.trim()
      await client.sendMedia(chatId, trimmedCaption === '' ? undefined : trimmedCaption, item, signal)
      return { ok: true, fileName: prepared.fileName, size: prepared.rawsize }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
}
