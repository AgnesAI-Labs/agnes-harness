import type { ArtifactRef, MediaGenerationPort } from '@agnes/extension-api'
import { describe, expect, it, vi } from 'vitest'
import { createGenerateImageTool, createGenerateVideoTool, createMediaGenExtension } from '../src/index.js'

const VALID_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const VALID_WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1, 2])
const SHA_1 = 'a'.repeat(64)
const SHA_2 = 'b'.repeat(64)

describe('agnes/media-gen extension', () => {
  it('registers generate_image and generate_video dynamically with requiresApproval=never', async () => {
    let listener: (() => void) | undefined
    let imageAvailable = false
    let videoAvailable = false
    const port: MediaGenerationPort = {
      hasCapability: async (kind) => (kind === 'image' ? imageAvailable : videoAvailable),
      subscribe: (fn) => {
        listener = fn
        return () => {
          listener = undefined
        }
      },
      generateImage: async () => [],
      generateVideo: async () => ({
        bytes: new Uint8Array([1]),
        mimeType: 'video/mp4',
        route: 'openai',
        model: 'sora-2',
      }),
    }

    const registered = new Map<string, { meta: { requiresApproval: string } }>()
    const plugin = createMediaGenExtension(port)
    const dispose = plugin.apply({
      tools: {
        register: (tool: { name: string; meta: { requiresApproval: string } }) => {
          registered.set(tool.name, tool)
          return () => registered.delete(tool.name)
        },
      },
    } as never)

    await new Promise((r) => setTimeout(r, 10))
    expect(Array.from(registered.keys())).toEqual([])

    imageAvailable = true
    videoAvailable = true
    listener?.()
    await new Promise((r) => setTimeout(r, 10))
    expect(Array.from(registered.keys()).sort()).toEqual(['generate_image', 'generate_video'])
    expect(registered.get('generate_image')?.meta.requiresApproval).toBe('never')
    expect(registered.get('generate_video')?.meta.requiresApproval).toBe('never')

    imageAvailable = false
    listener?.()
    await new Promise((r) => setTimeout(r, 10))
    expect(Array.from(registered.keys())).toEqual(['generate_video'])

    if (typeof dispose === 'function') dispose()
    expect(Array.from(registered.keys())).toEqual([])
  })

  it('generates an image into session artifacts, supports artifact:// follow-up editing, and guards WebP refs', async () => {
    const calls: Array<{ prompt: string; refCount: number }> = []
    const port: MediaGenerationPort = {
      hasCapability: async () => true,
      generateImage: async (req) => {
        calls.push({ prompt: req.prompt, refCount: req.referenceImages?.length ?? 0 })
        return [
          {
            bytes: req.prompt.includes('webp') ? VALID_WEBP : VALID_PNG,
            mimeType: req.prompt.includes('webp') ? 'image/webp' : 'image/png',
            route: 'account-relay',
            model: 'gpt-image-2',
          },
        ]
      },
    }

    const store = new Map<string, Uint8Array>()
    const refs = new Map<string, ArtifactRef>()
    let counter = 0
    const writeSpy = vi.fn()
    const tool = createGenerateImageTool(port, refs)
    const makeCtx = () =>
      ({
        signal: new AbortController().signal,
        session: { toolUseId: `call-${++counter}`, lane: 'main' },
        artifacts: {
          put: async (bytes: Uint8Array, meta?: { mime?: string; name?: string }): Promise<ArtifactRef> => {
            const sha256 = counter === 1 ? SHA_1 : SHA_2
            store.set(sha256, bytes)
            return {
              sha256,
              size: bytes.byteLength,
              mime: meta?.mime ?? 'image/png',
              name: meta?.name ?? 'generated.png',
            }
          },
          get: async (ref: ArtifactRef) => store.get(ref.sha256) ?? new Uint8Array(),
        },
        fs: { write: writeSpy },
        tools: { list: () => [] },
      }) as never

    // Turn 1: text-to-image PNG -> attaches Core-safe ref block, does NOT write workspace
    const first = await tool.execute({ prompt: 'a cute orange cat' }, makeCtx())
    expect(first.isError).toBeUndefined()
    expect(writeSpy).not.toHaveBeenCalled()
    expect(first.content.some((c: { type: string }) => c.type === 'ref')).toBe(true)

    // Turn 2: edit previous image via artifact:// URI, returns WebP -> does NOT attach unsafe ref block
    const second = await tool.execute(
      { prompt: 'add sunglasses (webp)', referenceImages: [`artifact://${SHA_1}`] },
      makeCtx(),
    )
    expect(second.isError).toBeUndefined()
    expect(calls[1]).toEqual({ prompt: 'add sunglasses (webp)', refCount: 1 })
    expect(second.content.some((c: { type: string }) => c.type === 'ref')).toBe(false)
  })

  it('generates a video into session artifacts without attaching image ref blocks', async () => {
    const mp4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70])
    const port: MediaGenerationPort = {
      hasCapability: async () => true,
      generateImage: async () => [],
      generateVideo: async () => ({
        bytes: mp4,
        mimeType: 'video/mp4',
        route: 'account-oai',
        model: 'sora-2',
        durationSec: 8,
        jobId: 'vid-1',
      }),
    }
    const tool = createGenerateVideoTool(port)
    const res = await tool.execute(
      { prompt: 'waves at sunset', durationSec: 8, aspectRatio: '16:9' },
      {
        signal: new AbortController().signal,
        session: { toolUseId: 'call-vid', lane: 'main' },
        artifacts: {
          put: async (bytes: Uint8Array, meta?: { mime?: string; name?: string }): Promise<ArtifactRef> => ({
            sha256: SHA_1,
            size: bytes.byteLength,
            mime: meta?.mime ?? 'video/mp4',
            name: meta?.name ?? 'generated-video.mp4',
          }),
        },
        fs: { write: vi.fn() },
        tools: { list: () => [] },
      } as never,
    )
    expect(res.isError).toBeUndefined()
    expect(res.content).toHaveLength(1)
    expect(res.content[0]?.type).toBe('text')
    expect((res.content[0] as { text: string }).text).toContain(`artifact://${SHA_1}`)
  })
})
