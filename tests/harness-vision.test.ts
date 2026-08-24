import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { createGatewayHarness } from '../src/harness.js'

function jpegBytes(): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
}

function makeHarness(options: {
  attachments?: { saveImage: (input: { data: Uint8Array; mediaType: string; name?: string }) => Promise<unknown> }
  attachmentsThrow?: boolean
  onFollowup?: (message: unknown) => void
}) {
  const agent = {
    status: 'idle' as const,
    session: { id: 's1', events: [] as unknown[], seq: 0 },
    followup(message: unknown) { options.onFollowup?.(message) },
    cancel() {},
  }
  const ctx: Record<string, unknown> = {
    on: () => () => {},
    logger: { error() {}, info() {} },
  }
  if (options.attachmentsThrow === true) {
    Object.defineProperty(ctx, 'attachments', {
      get() { throw new Error('cannot get property "attachments" without inject') },
    })
  } else if (options.attachments !== undefined) {
    ctx.attachments = options.attachments
  }
  const harness = createGatewayHarness({
    ctx: ctx as never,
    agents: {
      get: () => agent as never,
      create: async () => { throw new Error('unused') },
      resume: async () => { throw new Error('unused') },
    },
    sessions: { async flush() { return true } },
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash-vision-exp' }) },
    toSessionId: (value: string) => value,
    toolTarget: { current: undefined },
    weixinToolEnabled: false,
  })
  return { harness, handle: { sessionId: 's1', status: 'idle' as const, dispose: async () => {}, maxEventSeq: async () => 0 } }
}

describe('入站图片注入 DSH ImageBlock', () => {
  it('JPEG 走 attachments.saveImage，followup 同时带 text 与 image 块', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'vis-'))
    const filePath = path.join(dir, 'file-1-deadbeefcafebabe')
    writeFileSync(filePath, jpegBytes())
    const saved: Array<{ mediaType: string; name?: string; bytes: number }> = []
    const messages: unknown[] = []
    const { harness, handle } = makeHarness({
      attachments: {
        async saveImage(input) {
          saved.push({ mediaType: input.mediaType, name: input.name, bytes: input.data.byteLength })
          return { attachmentId: 'att-1', mediaType: input.mediaType, bytes: input.data.byteLength, width: 1, height: 1 }
        },
      },
      onFollowup: (message) => { messages.push(message) },
    })

    await harness.followup(handle, '[收到文件] /tmp/a.jpg（共 1 个）', [filePath])

    expect(saved).toEqual([{ mediaType: 'image/jpeg', name: 'file-1-deadbeefcafebabe', bytes: 6 }])
    const content = (messages[0] as { content: Array<{ type: string; text?: string; attachment?: { attachmentId: string } }> }).content
    expect(content[0]).toEqual({ type: 'text', text: '[收到文件] /tmp/a.jpg（共 1 个）' })
    expect(content[1]).toEqual({
      type: 'image',
      attachment: { attachmentId: 'att-1', mediaType: 'image/jpeg', bytes: 6, width: 1, height: 1 },
    })
  })

  it('非图片或 attachments 缺失时仍只发文本，不中断会话', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'vis-'))
    const pdfPath = path.join(dir, 'doc.pdf')
    writeFileSync(pdfPath, Buffer.from('%PDF-1.4'))
    const messages: unknown[] = []
    const { harness, handle } = makeHarness({
      onFollowup: (message) => { messages.push(message) },
    })

    await harness.followup(handle, '[收到文件] doc.pdf（共 1 个）', [pdfPath])

    const content = (messages[0] as { content: Array<{ type: string }> }).content
    expect(content).toEqual([{ type: 'text', text: '[收到文件] doc.pdf（共 1 个）' }])
  })

  it('saveImage 失败时降级为纯文本，不抛给 pipeline', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'vis-'))
    const filePath = path.join(dir, 'pic.jpg')
    writeFileSync(filePath, jpegBytes())
    const messages: unknown[] = []
    const { harness, handle } = makeHarness({
      attachments: {
        async saveImage() { throw new Error('too many pixels') },
      },
      onFollowup: (message) => { messages.push(message) },
    })

    await harness.followup(handle, '[收到文件] pic.jpg（共 1 个）', [filePath])

    const content = (messages[0] as { content: Array<{ type: string }> }).content
    expect(content).toEqual([{ type: 'text', text: '[收到文件] pic.jpg（共 1 个）' }])
  })

  it('Cordis 未 inject attachments 抛错时仍只发文本，不中断会话', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'vis-'))
    const filePath = path.join(dir, 'pic.jpg')
    writeFileSync(filePath, jpegBytes())
    const messages: unknown[] = []
    const { harness, handle } = makeHarness({
      attachmentsThrow: true,
      onFollowup: (message) => { messages.push(message) },
    })

    await harness.followup(handle, '[收到文件] pic.jpg（共 1 个）', [filePath])

    const content = (messages[0] as { content: Array<{ type: string }> }).content
    expect(content).toEqual([{ type: 'text', text: '[收到文件] pic.jpg（共 1 个）' }])
  })
})
