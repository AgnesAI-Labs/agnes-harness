import { ARTIFACT_READ_RPC_MAX_BYTES } from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { downloadArtifact } from '../src/artifact-download.js'
import type { HostAgnesClient } from '../src/services.js'

afterEach(() => vi.restoreAllMocks())
it('downloads bounded authorized ranges, checks identity/digest, and releases the object URL', async () => {
  const bytes = new Uint8Array(ARTIFACT_READ_RPC_MAX_BYTES + 7).fill(120)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  const base64 = (data: Uint8Array) => btoa(Array.from(data, (b) => String.fromCharCode(b)).join(''))
  const artifact = { sha256: sha256, size: bytes.length, mime: 'text/html' }
  const call = vi.fn(async (_method, args: { range: string }) => {
    const [, from, through] = /^bytes=(\d+)-(\d+)$/.exec(args.range)!
    const start = Number(from),
      end = Number(through) + 1
    return {
      ok: true,
      status: 206,
      artifact,
      contentLength: end - start,
      contentRange: `bytes ${start}-${end - 1}/${bytes.length}`,
      base64: base64(bytes.subarray(start, end)),
    }
  })
  const wholeFileDigest = vi.spyOn(crypto.subtle, 'digest')
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:deliverable')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const client = { call } as unknown as Pick<HostAgnesClient, 'call'>
  const loaded = await downloadArtifact(client, 'session', 'main', artifact)
  expect(call.mock.calls.map((row) => row[1])).toEqual([
    { sessionId: 'session', laneId: 'main', artifact, range: `bytes=0-${ARTIFACT_READ_RPC_MAX_BYTES - 1}` },
    {
      sessionId: 'session',
      laneId: 'main',
      artifact,
      range: `bytes=${ARTIFACT_READ_RPC_MAX_BYTES}-${bytes.length - 1}`,
    },
  ])
  expect((create.mock.calls[0]?.[0] as Blob | undefined)?.type).toBe('application/octet-stream')
  expect((create.mock.calls[0]?.[0] as Blob | undefined)?.size).toBe(bytes.length)
  // The fixture digest ran before this spy. The download must not hash the assembled file again.
  expect(wholeFileDigest).not.toHaveBeenCalled()
  loaded.release()
  expect(revoke).toHaveBeenCalledWith('blob:deliverable')
  call.mockImplementation(async () => ({
    ok: true,
    status: 206,
    artifact,
    contentLength: ARTIFACT_READ_RPC_MAX_BYTES,
    contentRange: `bytes 0-${ARTIFACT_READ_RPC_MAX_BYTES - 1}/${bytes.length}`,
    base64: base64(new Uint8Array(ARTIFACT_READ_RPC_MAX_BYTES).fill(121)),
  }))
  await expect(downloadArtifact(client, 'session', 'main', artifact)).rejects.toThrow('identity mismatch')
  const small = { ...artifact, size: 1 }
  call.mockImplementation(
    async () => ({ ok: true, status: 200, artifact: small, contentLength: 1, base64: 'eA==' }) as never,
  )
  await expect(downloadArtifact(client, 'session', 'main', small)).rejects.toThrow('digest mismatch')
  for (const code of [
    'artifact_not_found',
    'artifact_reclaimed',
    'artifact_identity_mismatch',
    'artifact_unavailable',
  ]) {
    call.mockImplementation(async () => ({ ok: false, status: 500, code }) as never)
    await expect(downloadArtifact(client, 'session', 'main', small)).rejects.toMatchObject({ code })
  }
  const cancelled = new AbortController()
  cancelled.abort()
  await expect(downloadArtifact(client, 'session', 'main', artifact, cancelled.signal)).rejects.toMatchObject(
    { name: 'AbortError' },
  )
  expect(create).toHaveBeenCalledTimes(1)
})

it('reads the next range only after the previous chunk is accepted', async () => {
  // Before: one Uint8Array(size), then crypto.subtle.digest of that buffer, then a Blob copy.
  // After: each range updates IncrementalSha256 (one 64-byte block) and is written into the Blob
  // before the next range is requested. Recipe: download N > ARTIFACT_READ_RPC_MAX_BYTES while
  // Response.blob is held. The second artifact.read must not start, and subtle.digest stays idle.
  const window = ARTIFACT_READ_RPC_MAX_BYTES
  const bytes = new Uint8Array(window + 1).fill(120)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const sha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  const artifact = { sha256, size: bytes.length, mime: 'application/pdf' }
  const encode = (data: Uint8Array) => btoa(Array.from(data, (byte) => String.fromCharCode(byte)).join(''))
  let openedResolve: () => void = () => undefined
  const opened = new Promise<void>((resolve) => {
    openedResolve = resolve
  })
  const call = vi.fn(async (_method: string, args: { range?: string }) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(args.range ?? '')
    const start = Number(match?.[1] ?? 0)
    const end = Number(match?.[2] ?? bytes.length - 1) + 1
    if (start === 0) openedResolve()
    return {
      ok: true as const,
      status: 206 as const,
      artifact,
      contentLength: end - start,
      contentRange: `bytes ${start}-${end - 1}/${bytes.length}`,
      base64: encode(bytes.subarray(start, end)),
    }
  })
  let drainResolve: () => void = () => undefined
  const drain = new Promise<void>((resolve) => {
    drainResolve = resolve
  })
  const materialize = Response.prototype.blob
  vi.spyOn(Response.prototype, 'blob').mockImplementationOnce(async function (this: Response) {
    await drain
    return materialize.call(this)
  })
  const hashed = vi.spyOn(crypto.subtle, 'digest')
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:streamed')
  const download = downloadArtifact(
    { call } as unknown as Pick<HostAgnesClient, 'call'>,
    'session',
    'main',
    artifact,
  )
  await opened
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  expect(call).toHaveBeenCalledTimes(1)
  expect(create).not.toHaveBeenCalled()
  expect(hashed).not.toHaveBeenCalled()
  drainResolve()
  await download
  expect(call).toHaveBeenCalledTimes(2)
  expect((create.mock.calls[0]?.[0] as Blob | undefined)?.size).toBe(bytes.length)
  expect((create.mock.calls[0]?.[0] as Blob | undefined)?.type).toBe('application/pdf')
})
