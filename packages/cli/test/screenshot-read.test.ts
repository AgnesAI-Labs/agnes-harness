import {
  ARTIFACT_RECLAIMED_FAILURE,
  REQUEST_MEDIA_ARTIFACT_RECLAIMED,
  REQUEST_MEDIA_ARTIFACT_TOO_LARGE,
} from '@agnes/host'
import { describe, expect, it, vi } from 'vitest'
import { readScreenshotBytes, requestMediaOriginIsValid } from '../src/boot/screenshot-read.js'

const sha256 = 'a'.repeat(64)
const signal = new AbortController().signal

function store(get: (mime: string) => Promise<Uint8Array>) {
  return {
    stat: vi.fn(async ({ mime }: { sha256: string; mime: string }) => ({ sha256, size: 1, mime })),
    get: vi.fn(async (ref: { mime: string }) => get(ref.mime)),
  }
}

describe('local screenshot read for request media', () => {
  it.each([
    ['tool:read', 'trusted', true],
    ['tool:read', 'untrusted', false],
    ['tool:computer_use', 'untrusted', true],
    ['tool:computer_use', 'trusted', false],
    ['tool:document_read', 'untrusted', true],
    ['tool:document_read', 'trusted', false],
    ['tool:other', 'trusted', false],
    ['tool:other', 'untrusted', false],
  ] as const)('checks image result origin %s and trust %s', (origin, trust, allowed) => {
    expect(requestMediaOriginIsValid({ origin, trust })).toBe(allowed)
  })
  it('checks authorized sizes before reading bytes and never discloses stale metadata', async () => {
    const artifacts = store(async () => new Uint8Array([1, 2]))
    artifacts.stat.mockImplementation(async ({ mime }) => ({ sha256, mime, size: 2 }))
    await expect(readScreenshotBytes(artifacts, sha256, signal, () => true, 1)).resolves.toBe(
      REQUEST_MEDIA_ARTIFACT_TOO_LARGE,
    )
    await expect(readScreenshotBytes(artifacts, sha256, signal, () => false, 1)).resolves.toBeUndefined()
    expect(artifacts.get).not.toHaveBeenCalled()
  })

  it('returns the reclaimed sentinel at the first MIME, after re-checking the reader', async () => {
    const artifacts = store(async () => {
      throw ARTIFACT_RECLAIMED_FAILURE
    })
    const stillAuthorized = vi.fn(() => true)
    await expect(readScreenshotBytes(artifacts, sha256, signal, stillAuthorized)).resolves.toBe(
      REQUEST_MEDIA_ARTIFACT_RECLAIMED,
    )
    expect(artifacts.stat).toHaveBeenCalledOnce()
    expect(stillAuthorized).toHaveBeenCalledOnce()
  })

  it('gives nothing once the reader lost its authority, reclaimed or not', async () => {
    const reclaimed = store(async () => {
      throw ARTIFACT_RECLAIMED_FAILURE
    })
    await expect(readScreenshotBytes(reclaimed, sha256, signal, () => false)).resolves.toBeUndefined()
    const present = store(async () => new Uint8Array([1]))
    await expect(readScreenshotBytes(present, sha256, signal, () => false)).resolves.toBeUndefined()
  })

  it('tries the other MIME after an ordinary failure and fails closed when both fail', async () => {
    const jpeg = store(async (mime) => {
      if (mime === 'image/png') throw new Error('not png')
      return new Uint8Array([2])
    })
    await expect(readScreenshotBytes(jpeg, sha256, signal, () => true)).resolves.toEqual(new Uint8Array([2]))
    const missing = store(async () => {
      throw new Error('artifact bytes unavailable')
    })
    await expect(readScreenshotBytes(missing, sha256, signal, () => true)).resolves.toBeUndefined()
    expect(missing.stat).toHaveBeenCalledTimes(2)
  })
})
