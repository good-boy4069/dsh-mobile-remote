import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { waitUntil } from './helpers.js'

import {
  ILinkClient, buildCdnDownloadUrl, buildCdnUploadUrl, decryptAesEcb, encryptAesEcb, parseAesKey,
} from '../src/protocol.js'
import {
  MediaService, dateDirName, detectImageMediaType, downloadMedia, mediaKindOf, processInboundMedia,
  resolveSendablePath, sanitizeFileName, stableInboundFileName, validateInboxDir,
  type DownloadMediaOptions,
} from '../src/media.js'
import { Semaphore } from '../src/semaphore.js'
import { WireItemType, type WireItem } from '../src/types.js'

const CDN = 'https://novac2c.cdn.weixin.qq.com/c2c'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

function streamResponse(chunks: Uint8Array[], headers: Record<string, string> = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close() },
  })
  return new Response(stream, { status: 200, headers })
}

function imageItem(plain: Buffer, key = randomBytes(16)): { item: WireItem; cipher: Buffer } {
  const cipher = encryptAesEcb(plain, key)
  return {
    item: {
      type: WireItemType.IMAGE,
      image_item: { media: { full_url: 'https://cdn.example.com/m/1', encrypt_query_param: 'q-param a&b', aes_key: key.toString('base64') } },
    },
    cipher,
  }
}

function fileItem(plain: Buffer, key = randomBytes(16), md5?: string): { item: WireItem; cipher: Buffer } {
  const cipher = encryptAesEcb(plain, key)
  return {
    item: {
      type: WireItemType.FILE,
      file_item: {
        media: { full_url: 'https://cdn.example.com/f/1', aes_key: key.toString('base64') },
        file_name: '报告.pdf',
        ...(md5 === undefined ? {} : { md5 }),
      },
    },
    cipher,
  }
}

function dlOptions(fetchImpl: typeof fetch, extra: Partial<DownloadMediaOptions> = {}): DownloadMediaOptions {
  return {
    cdnBase: CDN, maxMediaBytes: 1024 * 1024, fetchImpl,
    signal: new AbortController().signal, ...extra,
  }
}

/** 挂起直至 abort 的 fetch（模拟慢 CDN，验证超时/abort 释放）；已中止的 signal 立即拒绝 */
function hangingFetch(): typeof fetch {
  return ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    if (init?.signal?.aborted) { reject(new Error('aborted')); return }
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
  })) as typeof fetch
}

describe('AES-128-ECB 与 aes_key 两态（协议组 1）', () => {
  it('加密解密往返；parseAesKey 两态均可解析出同一 key', () => {
    const key = randomBytes(16)
    const plain = Buffer.from('hello 世界 123')
    const cipher = encryptAesEcb(plain, key)
    expect(cipher.length).toBe(ILinkClient.paddedSize(plain.length))
    expect(decryptAesEcb(cipher, key).toString()).toBe(plain.toString())
    // 第一态：base64(16 原始字节)
    expect(parseAesKey(key.toString('base64')).equals(key)).toBe(true)
    // 第二态：base64(32 位 hex 字符串字节)
    const hex = key.toString('hex')
    expect(parseAesKey(Buffer.from(hex).toString('base64')).equals(key)).toBe(true)
  })

  it('坏 key / 坏格式报错（无截断降级）', () => {
    expect(() => parseAesKey(Buffer.from('short').toString('base64'))).toThrow()
    expect(() => parseAesKey(Buffer.from('zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz').toString('base64'))).toThrow()
    const key = randomBytes(16)
    const cipher = encryptAesEcb(Buffer.from('data'), key)
    expect(() => decryptAesEcb(cipher, randomBytes(16))).toThrow()
  })
})

describe('CDN URL 构造（encodeURIComponent）', () => {
  it('download/upload 参数均被编码', () => {
    expect(buildCdnDownloadUrl(CDN, 'a b&c=/')).toBe(`${CDN}/download?encrypted_query_param=a%20b%26c%3D%2F`)
    expect(buildCdnUploadUrl(CDN, 'p 1', 'fk 2')).toBe(`${CDN}/upload?encrypted_query_param=p%201&filekey=fk%202`)
  })
})

describe('downloadMedia（协议组 1）', () => {
  it('content-length 预检：超限直接拒，不读 body', async () => {
    const { item } = imageItem(Buffer.from('x'))
    let calls = 0
    const fetchImpl = (async () => { calls += 1; return streamResponse([Buffer.from('tiny')], { 'content-length': String(2 * 1024 * 1024) }) }) as typeof fetch
    await expect(downloadMedia(item, dlOptions(fetchImpl))).rejects.toThrow(/大小上限/)
    expect(calls).toBe(1)
  })

  it('流式超限立即 abort，且不触发回退重取', async () => {
    const { item } = imageItem(Buffer.from('x'))
    const seen: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input)
      seen.push(url)
      if (url === 'https://cdn.example.com/m/1') return streamResponse([Buffer.alloc(700 * 1024), Buffer.alloc(700 * 1024)])
      throw new Error('不应走到回退')
    }) as typeof fetch
    await expect(downloadMedia(item, dlOptions(fetchImpl, { maxMediaBytes: 1024 * 1024 }))).rejects.toThrow(/大小上限/)
    expect(seen).toEqual(['https://cdn.example.com/m/1'])
  })

  it('full_url 4xx → encrypt_query_param 回退重取一次成功', async () => {
    const plain = Buffer.from('回退成功')
    const { item, cipher } = imageItem(plain)
    const seen: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input)
      seen.push(url)
      if (url === 'https://cdn.example.com/m/1') return new Response('gone', { status: 404 })
      return streamResponse([cipher])
    }) as typeof fetch
    const result = await downloadMedia(item, dlOptions(fetchImpl))
    expect(result.data.toString()).toBe(plain.toString())
    expect(seen[1]).toBe(buildCdnDownloadUrl(CDN, 'q-param a&b'))
  })

  it('明文 md5 校验：匹配通过、不匹配报错', async () => {
    const plain = Buffer.from('md5-target')
    const md5 = createHash('md5').update(plain).digest('hex')
    const good = fileItem(plain, randomBytes(16), md5)
    const bad = fileItem(plain, randomBytes(16), '0'.repeat(32))
    const okFetch = (async () => streamResponse([good.cipher])) as typeof fetch
    const result = await downloadMedia(good.item, dlOptions(okFetch))
    expect(result.data.toString()).toBe(plain.toString())
    const badFetch = (async () => streamResponse([bad.cipher])) as typeof fetch
    await expect(downloadMedia(bad.item, dlOptions(badFetch))).rejects.toThrow(/md5 校验失败/)
  })

  it('image 优先 item.image_item.aeskey（hex）', async () => {
    const key = randomBytes(16)
    const plain = Buffer.from('hex-key')
    const cipher = encryptAesEcb(plain, key)
    const item: WireItem = {
      type: WireItemType.IMAGE,
      image_item: { aeskey: key.toString('hex'), media: { full_url: 'https://cdn.example.com/m/2' } },
    }
    const fetchImpl = (async () => streamResponse([cipher])) as typeof fetch
    const result = await downloadMedia(item, dlOptions(fetchImpl))
    expect(result.data.toString()).toBe(plain.toString())
  })

  it('超时（timeoutMs）抛错且不重试', async () => {
    const { item } = imageItem(Buffer.from('x'))
    let calls = 0
    const base = hangingFetch()
    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1
      return base(input, init)
    }) as typeof fetch
    await expect(downloadMedia(item, dlOptions(fetchImpl, { timeoutMs: 40 }))).rejects.toThrow()
    expect(calls).toBe(1)
  })
})

describe('文件名消毒与稳定命名（协议组 1）', () => {
  it('sanitizeFileName 去除路径分隔与控制字符、防隐藏名', () => {
    expect(sanitizeFileName('../../etc/passwd')).not.toContain('/')
    expect(sanitizeFileName('a<b>c:d?.txt')).toBe('a_b_c_d_.txt')
    expect(sanitizeFileName('..hidden')).toBe('hidden')
    expect(sanitizeFileName('   ')).toBe('file')
  })

  it('stableInboundFileName 确定且含 16 位哈希', () => {
    const a = stableInboundFileName('报告.pdf', 'key-1')
    const b = stableInboundFileName('报告.pdf', 'key-1')
    expect(a).toBe(b)
    expect(a).toMatch(/^报告-[0-9a-f]{16}\.pdf$/)
    expect(stableInboundFileName('报告.pdf', 'key-2')).not.toBe(a)
  })
})

describe('入站落盘（tmp+rename 原子、并发无半成品）', () => {
  function depsFor(ws: string, fetchImpl: typeof fetch, signal = new AbortController().signal, limiter = new Semaphore(3)) {
    return {
      cdnBase: CDN, workspace: ws, inboxDir: '', maxMediaBytes: 1024 * 1024,
      fetchImpl, signal, log: { info: () => {}, error: () => {} }, limiter,
    }
  }

  it('成功落盘：最终文件名稳定、无 tmp 残留', async () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'media-ws-'))
    const plain = Buffer.from('photo-data')
    const { item, cipher } = imageItem(plain)
    const fetchImpl = (async () => streamResponse([cipher])) as typeof fetch
    const result = await processInboundMedia([item], 'm1', depsFor(ws, fetchImpl))
    expect(result.paths).toHaveLength(1)
    expect(result.failures).toEqual([])
    const dir = path.join(ws, '.wechat-inbox', dateDirName())
    const files = readdirSync(dir)
    expect(files).toEqual([stableInboundFileName('file-1', 'm1')])
    expect(readFileSync(path.join(dir, files[0]!)).toString()).toBe(plain.toString())
    expect(readdirSync(dir).some((f) => f.endsWith('.tmp'))).toBe(false)
    rmSync(ws, { recursive: true, force: true })
  })

  it('并发同 dedupeKey：双写无半成品、恰好一个文件', async () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'media-ws-'))
    const plain = Buffer.from('race-data')
    const { item, cipher } = imageItem(plain)
    const fetchImpl = (async () => { await new Promise((r) => setTimeout(r, 20)); return streamResponse([cipher]) }) as typeof fetch
    const deps = depsFor(ws, fetchImpl)
    const [r1, r2] = await Promise.all([
      processInboundMedia([item], 'same-key', deps),
      processInboundMedia([item], 'same-key', deps),
    ])
    expect(r1.paths.length + r2.paths.length).toBe(2)
    const dir = path.join(ws, '.wechat-inbox', dateDirName())
    const files = readdirSync(dir).filter((f) => !f.endsWith('.tmp'))
    expect(files).toHaveLength(1)
    expect(readFileSync(path.join(dir, files[0]!)).toString()).toBe(plain.toString())
    expect(readdirSync(dir).some((f) => f.endsWith('.tmp'))).toBe(false)
    rmSync(ws, { recursive: true, force: true })
  })

  it('下载失败逐文件标注，不阻塞其他文件', async () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'media-ws-'))
    const { item: good, cipher } = imageItem(Buffer.from('ok'))
    const badKey = randomBytes(16)
    const bad: WireItem = { type: WireItemType.IMAGE, image_item: { media: { full_url: 'https://cdn.example.com/bad', aes_key: badKey.toString('base64') } } }
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input) === 'https://cdn.example.com/bad') return new Response('nope', { status: 404 })
      return streamResponse([cipher])
    }) as typeof fetch
    const result = await processInboundMedia([bad, good], 'm1', depsFor(ws, fetchImpl))
    expect(result.paths).toHaveLength(1)
    expect(result.failures).toEqual([{ name: 'file-1', reason: expect.stringContaining('404') }])
    rmSync(ws, { recursive: true, force: true })
  })

  it('下载信号量：槽位 finally 恒释放（超时/abort 后立即可再 acquire）', async () => {
    const limiter = new Semaphore(1)
    const { item } = imageItem(Buffer.from('x'))
    const release = await limiter.acquire()
    const attempt = downloadMedia(item, dlOptions(hangingFetch(), { timeoutMs: 40 })).finally(() => release())
    await expect(attempt).rejects.toThrow()
    let acquired = false
    void limiter.acquire().then((r) => { acquired = true; r() })
    await waitUntil(() => acquired)
  })

  it('outer signal abort：失败标注 + 槽位释放', async () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'media-ws-'))
    const { item } = imageItem(Buffer.from('x'))
    const ac = new AbortController()
    const limiter = new Semaphore(1)
    const promise = processInboundMedia([item], 'm1', depsFor(ws, hangingFetch(), ac.signal, limiter))
    await waitUntil(() => true) // 让 acquire 先发生（微任务）
    ac.abort()
    const result = await promise
    expect(result.paths).toEqual([])
    expect(result.failures).toHaveLength(1)
    let acquired = false
    void limiter.acquire().then((r) => { acquired = true; r() })
    await waitUntil(() => acquired)
    rmSync(ws, { recursive: true, force: true })
  })
})

describe('resolveSendablePath 矩阵（R5）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rs-'))
  const ws = path.join(dir, 'ws')
  mkdirSync(ws)
  writeFileSync(path.join(ws, 'in.txt'), 'x')
  writeFileSync(path.join(dir, 'out.txt'), 'y')
  symlinkSync(path.join(dir, 'out.txt'), path.join(ws, 'link.txt'))

  it('根内文件 → 返回 realpath', async () => {
    const result = await resolveSendablePath(path.join(ws, 'in.txt'), [ws])
    expect(result).toBe(await realpath(path.join(ws, 'in.txt')))
  })
  it('根外文件 → 拒绝', async () => {
    await expect(resolveSendablePath(path.join(dir, 'out.txt'), [ws])).rejects.toThrow(/不在允许范围/)
  })
  it('symlink 穿透 → realpath 落根外 → 拒绝', async () => {
    await expect(resolveSendablePath(path.join(ws, 'link.txt'), [ws])).rejects.toThrow(/不在允许范围/)
  })
  it('尾斜杠目录 → 拒绝', async () => {
    await expect(resolveSendablePath(`${path.join(ws, 'in.txt')}/`, [ws])).rejects.toThrow(/目录/)
  })
  it('.. 归一化回根内 → 允许；逃逸根外 → 拒绝', async () => {
    await expect(resolveSendablePath(path.join(ws, 'sub', '..', 'in.txt'), [ws])).resolves.toBeTruthy()
    await expect(resolveSendablePath(path.join(ws, '..', 'out.txt'), [ws])).rejects.toThrow(/不在允许范围/)
  })
  it('不存在 → 明确报错', async () => {
    await expect(resolveSendablePath(path.join(ws, 'nope.txt'), [ws])).rejects.toThrow(/不存在/)
  })
  it('目录 → 拒绝', async () => {
    await expect(resolveSendablePath(ws, [ws])).rejects.toThrow(/不是文件/)
  })
  it('大小写不匹配（大小写敏感 fs）→ 不存在', async () => {
    const upper = `${path.dirname(ws).toUpperCase()}${path.sep}${path.basename(ws)}${path.sep}in.txt`
    await expect(resolveSendablePath(upper, [ws])).rejects.toThrow(/不存在|不在允许范围/)
  })
})

describe('validateInboxDir（基准链）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ib-'))
  const ws = path.join(dir, 'ws')
  mkdirSync(ws)
  const def = path.join(ws, '.wechat-inbox')

  it('空请求 → 默认目录', async () => {
    expect(await validateInboxDir('', ws, def)).toEqual({ dir: def })
  })
  it('根内已存在目录 → realpath 后采用', async () => {
    const sub = path.join(ws, 'sub')
    mkdirSync(sub)
    const result = await validateInboxDir(sub, ws, def)
    expect(result.dir).toBe(await realpath(sub))
    expect(result.warning).toBeUndefined()
  })
  it('根外目录 → 回退默认并警告', async () => {
    const result = await validateInboxDir('/etc', ws, def)
    expect(result.dir).toBe(def)
    expect(result.warning).toContain('越界')
  })
  it('根内尚不存在目录 → 允许（祖先 realpath 拼接）', async () => {
    const result = await validateInboxDir(path.join(ws, 'not-yet', 'deep'), ws, def)
    expect(result.warning).toBeUndefined()
    expect(result.dir).toContain('not-yet')
  })
})

describe('mediaKindOf', () => {
  it('按扩展名路由（大小写不敏感）', () => {
    expect(mediaKindOf('a.PNG')).toBe('image')
    expect(mediaKindOf('b.MP4')).toBe('video')
    expect(mediaKindOf('c.zip')).toBe('file')
  })
})

describe('MediaService.sendFile 端到端（wire 字段逐字断言）', () => {
  interface Captured {
    uploadBodies: Array<Record<string, unknown>>
    cdnPosts: Array<{ body: Uint8Array; headers: Headers }>
    messages: Array<{ msg: { item_list: Array<Record<string, any>> } }>
  }

  function mediaClient(captured: Captured): ILinkClient {
    return new ILinkClient({
      token: 't',
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/ilink/bot/getuploadurl')) {
          captured.uploadBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
          return jsonResponse({ ret: 0, upload_full_url: 'https://cdn.example.com/up/1' })
        }
        if (url === 'https://cdn.example.com/up/1') {
          captured.cdnPosts.push({ body: new Uint8Array(init?.body as Uint8Array), headers: new Headers(init?.headers) })
          return new Response(null, { status: 200, headers: { 'x-encrypted-param': 'dl-param-1' } })
        }
        if (url.endsWith('/ilink/bot/sendmessage')) {
          captured.messages.push(JSON.parse(String(init?.body)) as { msg: { item_list: Array<Record<string, any>> } })
          return jsonResponse({ ret: 0 })
        }
        return jsonResponse({ ret: 0, msgs: [] })
      }) as typeof fetch,
    })
  }

  function serviceFor(dir: string, client: ILinkClient, maxMediaBytes = 1024 * 1024): MediaService {
    return new MediaService({
      client, cdnBase: CDN, workspace: dir, inboxDir: '', maxMediaBytes,
      signal: new AbortController().signal, log: { info: () => {}, error: () => {} },
    })
  }

  it('image：getuploadurl 体 + CDN POST 密文 + caption/媒体两条消息 + aes_key 编码', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sf-'))
    const plain = Buffer.from('png-bytes-here')
    writeFileSync(path.join(dir, 'photo.png'), plain)
    const captured: Captured = { uploadBodies: [], cdnPosts: [], messages: [] }
    const service = serviceFor(dir, mediaClient(captured))
    const result = await service.sendFile('chat-1', path.join(dir, 'photo.png'), '看图')

    expect(result).toEqual({ ok: true, fileName: 'photo.png', size: plain.length })
    // getuploadurl 请求体
    const up = captured.uploadBodies[0]!
    expect(up.media_type).toBe(1)
    expect(up.to_user_id).toBe('chat-1')
    expect(up.rawsize).toBe(plain.length)
    expect(up.rawfilemd5).toBe(createHash('md5').update(plain).digest('hex'))
    expect(up.filesize).toBe(ILinkClient.paddedSize(plain.length))
    expect(up.no_need_thumb).toBe(true)
    expect(up.filekey).toMatch(/^[0-9a-f]{32}$/)
    expect(up.aeskey).toMatch(/^[0-9a-f]{32}$/)
    // CDN POST：octet-stream 密文（AES 往返一致）
    expect(captured.cdnPosts).toHaveLength(1)
    expect(captured.cdnPosts[0]!.headers.get('content-type')).toBe('application/octet-stream')
    expect(captured.cdnPosts[0]!.body.length).toBe(ILinkClient.paddedSize(plain.length))
    expect(decryptAesEcb(captured.cdnPosts[0]!.body, Buffer.from(String(up.aeskey), 'hex')).toString()).toBe(plain.toString())
    // 两条消息：caption TEXT + 媒体 image
    expect(captured.messages).toHaveLength(2)
    expect(captured.messages[0]!.msg.item_list[0]!.text_item!.text).toBe('看图')
    const img = captured.messages[1]!.msg.item_list[0]!
    expect(img.type).toBe(2)
    expect(img.image_item!.media!.encrypt_query_param).toBe('dl-param-1')
    expect(img.image_item!.media!.encrypt_type).toBe(1)
    // 出站 aes_key = base64(32 位 hex 字符串字节)（与 SDK send.js 逐字一致）
    expect(img.image_item!.media!.aes_key).toBe(Buffer.from(String(up.aeskey)).toString('base64'))
    expect(img.image_item!.mid_size).toBe(captured.cdnPosts[0]!.body.length)
    rmSync(dir, { recursive: true, force: true })
  })

  it('file：media_type=3、wire type=4、file_name 与 len=明文长度字符串', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sf-'))
    const plain = Buffer.from('zip-content')
    writeFileSync(path.join(dir, 'data.zip'), plain)
    const captured: Captured = { uploadBodies: [], cdnPosts: [], messages: [] }
    const service = serviceFor(dir, mediaClient(captured))
    await service.sendFile('chat-2', path.join(dir, 'data.zip'))
    expect(captured.uploadBodies[0]!.media_type).toBe(3)
    // 无 caption → 只发一条媒体消息
    expect(captured.messages).toHaveLength(1)
    const item = captured.messages[0]!.msg.item_list[0]!
    expect(item.type).toBe(4)
    expect(item.file_item!.file_name).toBe('data.zip')
    expect(item.file_item!.len).toBe(String(plain.length))
    rmSync(dir, { recursive: true, force: true })
  })

  it('video：media_type=2、wire type=5、video_size=密文长度', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sf-'))
    const plain = Buffer.from('mp4-content')
    writeFileSync(path.join(dir, 'clip.mp4'), plain)
    const captured: Captured = { uploadBodies: [], cdnPosts: [], messages: [] }
    const service = serviceFor(dir, mediaClient(captured))
    await service.sendFile('chat-3', path.join(dir, 'clip.mp4'))
    expect(captured.uploadBodies[0]!.media_type).toBe(2)
    const item = captured.messages[0]!.msg.item_list[0]!
    expect(item.type).toBe(5)
    expect(item.video_item!.video_size).toBe(ILinkClient.paddedSize(plain.length))
    rmSync(dir, { recursive: true, force: true })
  })

  it('明文大小校验：超 maxMediaBytes 拒绝且不发起上传', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sf-'))
    writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(100))
    const captured: Captured = { uploadBodies: [], cdnPosts: [], messages: [] }
    const service = serviceFor(dir, mediaClient(captured), 10)
    const result = await service.sendFile('chat-4', path.join(dir, 'big.bin'))
    expect(result.ok).toBe(false)
    expect(result.error).toContain('大小上限')
    expect(captured.uploadBodies).toHaveLength(0)
    expect(captured.messages).toHaveLength(0)
    rmSync(dir, { recursive: true, force: true })
  })

  it('CDN 上传 4xx → 错误对象、不发媒体消息', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sf-'))
    writeFileSync(path.join(dir, 'a.txt'), 'x'.repeat(20))
    const client = new ILinkClient({
      token: 't',
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/ilink/bot/getuploadurl')) return jsonResponse({ ret: 0, upload_full_url: 'https://cdn.example.com/up/2' })
        if (url === 'https://cdn.example.com/up/2') {
          return new Response(null, { status: 400, headers: { 'x-error-message': 'bad key' } })
        }
        if (url.endsWith('/ilink/bot/sendmessage')) return jsonResponse({ ret: 0 })
        return jsonResponse({ ret: 0, msgs: [] })
      }) as typeof fetch,
    })
    const service = serviceFor(dir, client)
    const result = await service.sendFile('chat-5', path.join(dir, 'a.txt'))
    expect(result.ok).toBe(false)
    expect(result.error).toContain('400')
    expect(result.error).not.toContain('dl-param')
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('入站图片魔数识别（视觉注入）', () => {
  it('识别 jpeg/png/gif/webp，非图片返回 undefined', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const gif = Buffer.from('GIF89a..............')
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])
    const pdf = Buffer.from('%PDF-1.4')
    const empty = Buffer.alloc(0)
    expect(detectImageMediaType(jpeg)).toBe('image/jpeg')
    expect(detectImageMediaType(png)).toBe('image/png')
    expect(detectImageMediaType(gif)).toBe('image/gif')
    expect(detectImageMediaType(webp)).toBe('image/webp')
    expect(detectImageMediaType(pdf)).toBeUndefined()
    expect(detectImageMediaType(empty)).toBeUndefined()
  })
})
