import type { ArtifactRef, MediaGenerationPort } from '@agnes/extension-api'
import { describe, expect, it, vi } from 'vitest'
import { createGenerateImageTool, createGenerateVideoTool, createMediaGenExtension } from '../src/index.js'

describe('agnes/media-gen extension', () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  it('dynamically registers and unregisters generate_image when capability changes', async () => {
    let available = false
    let notify: (() => void) | undefined
    const port: MediaGenerationPort = {
      hasCapability: async () => available,
      subscribe: (listener) => {
        notify = listener
        return () => {
          notify = undefined
        }
      },
      generateImage: async () => [],
    }
    const registered = new Set<string>()
    const plugin = createMediaGenExtension(port)
    const dispose = plugin.apply({
      tools: {
        register: (tool: { name: string }) => {
          registered.add(tool.name)
          return () => registered.delete(tool.name)
        },
      },
    } as never)

    const flush = () => new Promise<void>((r) => setTimeout(r, 0))
    await flush()
    expect(registered.has('generate_image')).toBe(false)

    available = true
    notify?.()
    await flush()
    expect(registered.has('generate_image')).toBe(true)

    available = false
    notify?.()
    await flush()
    expect(registered.has('generate_image')).toBe(false)

    if (typeof dispose === 'function') dispose()
  })

  it('stores artifact, only writes workspace when outputPath is given, and feeds visual thumbnail', async () => {
    const put = vi.fn(
      async (bytes: Uint8Array, meta: { name?: string; mime?: string }): Promise<ArtifactRef> => ({
        sha256: 'a'.repeat(64),
        size: bytes.byteLength,
        mime: meta.mime ?? 'image/png',
      }),
    )
    const write = vi.fn(async () => undefined)
    const imageInput = vi.fn(async () => ({
      content: [{ type: 'image' as const, ref: { sha256: 'b'.repeat(64), size: 8, mime: 'image/png' }, mime: 'image/png' }],
    }))
    const port: MediaGenerationPort = {
      hasCapability: async () => true,
      generateImage: async () => [
        {
          bytes: pngBytes,
          mimeType: 'image/png',
          route: 'account-or',
          model: 'google/gemini-2.5-flash-image',
          revisedPrompt: 'bright cat',
        },
      ],
    }

    const tool = createGenerateImageTool(port)
    const makeCtx = () => ({
      signal: new AbortController().signal,
      artifacts: { put },
      fs: { write, read: vi.fn() },
      tools: { list: () => [] },
      session: { lane: 'main', toolUseId: 'tu-1', imageInput },
    })

    const resNoPath = await tool.execute({ prompt: 'a cat' }, makeCtx() as never)
    expect(resNoPath.isError).toBeUndefined()
    expect(put).toHaveBeenCalledTimes(1)
    expect(write).not.toHaveBeenCalled()
    expect(imageInput).toHaveBeenCalledTimes(1)
    expect(resNoPath.content.some((c) => c.type === 'image')).toBe(true)

    await tool.execute({ prompt: 'a cat', outputPath: 'out/cat.png' }, makeCtx() as never)
    expect(write).toHaveBeenCalledWith('out/cat.png', pngBytes)
  })

  it('dynamically registers generate_video with always approval and stores video artifact', async () => {
    const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])
    let videoAvailable = false
    let notify: (() => void) | undefined
    const port: MediaGenerationPort = {
      hasCapability: async (kind) => (kind === 'video' ? videoAvailable : false),
      subscribe: (listener) => {
        notify = listener
        return () => {
          notify = undefined
        }
      },
      generateImage: async () => [],
      generateVideo: async () => ({
        bytes: mp4Bytes,
        mimeType: 'video/mp4',
        route: 'account-sora',
        model: 'sora-2',
        durationSec: 4,
        jobId: 'vid-1',
      }),
    }

    const registered = new Set<string>()
    const plugin = createMediaGenExtension(port)
    const dispose = plugin.apply({
      tools: {
        register: (tool: { name: string }) => {
          registered.add(tool.name)
          return () => registered.delete(tool.name)
        },
      },
    } as never)

    const flush = () => new Promise<void>((r) => setTimeout(r, 0))
    await flush()
    expect(registered.has('generate_video')).toBe(false)

    videoAvailable = true
    notify?.()
    await flush()
    expect(registered.has('generate_video')).toBe(true)

    const tool = createGenerateVideoTool(port)
    expect(tool.meta.requiresApproval).toBe('always')

    const put = vi.fn(
      async (bytes: Uint8Array, meta: { name?: string; mime?: string }): Promise<ArtifactRef> => ({
        sha256: 'c'.repeat(64),
        size: bytes.byteLength,
        mime: meta.mime ?? 'video/mp4',
      }),
    )
    const write = vi.fn(async () => undefined)
    const ctx = {
      signal: new AbortController().signal,
      artifacts: { put },
      fs: { write, read: vi.fn() },
      tools: { list: () => [] },
      session: { lane: 'main', toolUseId: 'tu-v1' },
    }
    const res = await tool.execute({ prompt: 'a wave crashing', durationSec: 4 }, ctx as never)
    expect(res.isError).toBeUndefined()
    expect(put).toHaveBeenCalledWith(mp4Bytes, { name: 'generated-video.mp4', mime: 'video/mp4' })
    expect(write).not.toHaveBeenCalled()

    await tool.execute({ prompt: 'a wave crashing', outputPath: 'out/wave.mp4' }, ctx as never)
    expect(write).toHaveBeenCalledWith('out/wave.mp4', mp4Bytes)

    if (typeof dispose === 'function') dispose()
  })
})
