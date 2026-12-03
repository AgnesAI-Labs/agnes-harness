import { ARTIFACT_READ_RPC_MAX_BYTES } from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { downloadArtifact } from '../src/artifact-download.js'
import { DownloadSha256 } from '../src/artifact-sha256.js'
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
  // The fixture digest ran before this spy. A multi-range body is not hashed again as one buffer.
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

it('matches SHA-256 across the padding boundaries a bounded range can end on', async () => {
  const vectors: Array<[string, Uint8Array]> = [
    ['e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', new Uint8Array()],
    ['ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', new TextEncoder().encode('abc')],
  ]
  for (const [hex, bytes] of vectors) expect(new DownloadSha256().update(bytes).digest()).toBe(hex)
  for (const size of [55, 56, 63, 64, 65]) {
    const bytes = new Uint8Array(size)
    for (let i = 0; i < size; i++) bytes[i] = (i * 37 + 19) & 255
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
    expect(new DownloadSha256().update(bytes).digest()).toBe(hex)
  }
})

it('streams each bounded range into a typed document and rejects a tampered or cancelled body', async () => {
  const window = ARTIFACT_READ_RPC_MAX_BYTES
  const bytes = new Uint8Array(window + 56)
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + 19) & 255
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const sha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  const encode = (data: Uint8Array) => btoa(Array.from(data, (byte) => String.fromCharCode(byte)).join(''))
  const hashed = vi.spyOn(crypto.subtle, 'digest')
  const slice = (args: { range?: string }, body = bytes) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(args.range ?? '')
    expect(match).not.toBeNull()
    const start = Number(match?.[1])
    const end = Number(match?.[2]) + 1
    expect(end - start).toBeLessThanOrEqual(window)
    expect(end - start).toBeGreaterThan(0)
    return { start, end, data: body.subarray(start, end) }
  }
  const call = vi.fn(async (_method: string, args: { range?: string; artifact: { mime: string } }) => {
    expect(hashed).not.toHaveBeenCalled()
    const part = slice(args)
    return {
      ok: true as const,
      status: 206 as const,
      artifact: { sha256, size: bytes.length, mime: args.artifact.mime },
      contentLength: part.end - part.start,
      contentRange: `bytes ${part.start}-${part.end - 1}/${bytes.length}`,
      base64: encode(part.data),
    }
  })
  const client = { call } as unknown as Pick<HostAgnesClient, 'call'>
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:streamed')
  for (const mime of ['application/pdf', 'text/plain'] as const) {
    const artifact = { sha256, size: bytes.length, mime }
    call.mockClear()
    await downloadArtifact(client, 'session', 'main', artifact)
    expect(call.mock.calls.map((row) => row[1]?.range)).toEqual([
      `bytes=0-${window - 1}`,
      `bytes=${window}-${bytes.length - 1}`,
    ])
    const published = create.mock.calls.at(-1)?.[0] as Blob
    expect(published.type).toBe(mime)
    expect(published.size).toBe(bytes.length)
    expect(new Uint8Array(await published.arrayBuffer())).toEqual(bytes)
  }
  expect(hashed).not.toHaveBeenCalled()
  expect(create).toHaveBeenCalledTimes(2)

  const artifact = { sha256, size: bytes.length, mime: 'application/pdf' }
  call.mockImplementation(async (_method: string, args: { range?: string }) => {
    const part = slice(args)
    const data = new Uint8Array(part.data)
    if (part.start === window) data[0] = data[0] === 0 ? 1 : 0
    return {
      ok: true as const,
      status: 206 as const,
      artifact,
      contentLength: data.byteLength,
      contentRange: `bytes ${part.start}-${part.end - 1}/${bytes.length}`,
      base64: encode(data),
    }
  })
  await expect(downloadArtifact(client, 'session', 'main', artifact)).rejects.toThrow(
    'deliverable digest mismatch',
  )
  expect(create).toHaveBeenCalledTimes(2)

  const cancelled = new AbortController()
  let reads = 0
  call.mockImplementation(async (_method: string, args: { range?: string }) => {
    reads += 1
    if (reads === 2) cancelled.abort()
    const part = slice(args)
    return {
      ok: true as const,
      status: 206 as const,
      artifact,
      contentLength: part.end - part.start,
      contentRange: `bytes ${part.start}-${part.end - 1}/${bytes.length}`,
      base64: encode(part.data),
    }
  })
  await expect(downloadArtifact(client, 'session', 'main', artifact, cancelled.signal)).rejects.toMatchObject(
    {
      name: 'AbortError',
    },
  )
  expect(create).toHaveBeenCalledTimes(2)
})
