import { createHash } from 'node:crypto'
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

it('streams each bounded range into a typed document and rejects a tampered or cancelled body', async () => {
  const window = ARTIFACT_READ_RPC_MAX_BYTES
  const bytes = new Uint8Array(window + 56)
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + 19) & 255
  // Node's hash stays off crypto.subtle. The download spy must still see no whole-buffer digest.
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  // Encode each real range once. The join is checked by the bytes on either side of the boundary
  // plus the whole-file digest, not by diffing every element of the megabyte body.
  const encoded = [encodeBytes(bytes.subarray(0, window)), encodeBytes(bytes.subarray(window))]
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
    const cached = part.start === 0 ? encoded[0] : part.start === window ? encoded[1] : undefined
    return {
      ok: true as const,
      status: 206 as const,
      artifact: { sha256, size: bytes.length, mime: args.artifact.mime },
      contentLength: part.end - part.start,
      contentRange: `bytes ${part.start}-${part.end - 1}/${bytes.length}`,
      base64: cached ?? encodeBytes(part.data),
    }
  })
  const client = { call } as unknown as Pick<HostAgnesClient, 'call'>
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:streamed')
  const expectDelivered = async (blob: Blob, mime: string) => {
    expect(blob.type).toBe(mime)
    expect(blob.size).toBe(bytes.length)
    const actual = new Uint8Array(await blob.arrayBuffer())
    expect([actual[0], actual[window - 1], actual[window], actual[actual.length - 1]]).toEqual([
      bytes[0],
      bytes[window - 1],
      bytes[window],
      bytes[bytes.length - 1],
    ])
    expect(createHash('sha256').update(actual).digest('hex')).toBe(sha256)
  }
  for (const mime of ['application/pdf', 'text/plain'] as const) {
    const artifact = { sha256, size: bytes.length, mime }
    call.mockClear()
    await downloadArtifact(client, 'session', 'main', artifact)
    // Two ranges, then stop. A third read would mean the tail did not end the transfer.
    expect(call.mock.calls.map((row) => row[1]?.range)).toEqual([
      `bytes=0-${window - 1}`,
      `bytes=${window}-${bytes.length - 1}`,
    ])
    await expectDelivered(create.mock.calls.at(-1)?.[0] as Blob, mime)
  }
  expect(hashed).not.toHaveBeenCalled()
  expect(create).toHaveBeenCalledTimes(2)

  await withoutNativeBase64(async () => {
    call.mockClear()
    await downloadArtifact(client, 'session', 'main', { sha256, size: bytes.length, mime: 'application/pdf' })
    await expectDelivered(create.mock.calls.at(-1)?.[0] as Blob, 'application/pdf')
  })
  expect(create).toHaveBeenCalledTimes(3)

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
      base64: part.start === 0 ? encoded[0]! : encodeBytes(data),
    }
  })
  await expect(downloadArtifact(client, 'session', 'main', artifact)).rejects.toThrow(
    'deliverable digest mismatch',
  )
  expect(create).toHaveBeenCalledTimes(3)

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
      base64: part.start === 0 ? encoded[0]! : encoded[1]!,
    }
  })
  await expect(downloadArtifact(client, 'session', 'main', artifact, cancelled.signal)).rejects.toMatchObject(
    {
      name: 'AbortError',
    },
  )
  expect(create).toHaveBeenCalledTimes(3)
})

it('decodes with the native base64 path and the bounded fallback', async () => {
  const bytes = new Uint8Array([120, 121])
  const sha256 = await sha256Hex(bytes)
  const base64 = encodeBytes(bytes)
  const expectRoundTrip = async () => {
    const artifact = { sha256, size: bytes.length, mime: 'text/plain' }
    const call = vi.fn(async () => ({
      ok: true,
      status: 200,
      artifact,
      contentLength: bytes.length,
      base64,
    }))
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:decoded')
    const loaded = await downloadArtifact(
      { call } as unknown as Pick<HostAgnesClient, 'call'>,
      's',
      'main',
      artifact,
    )
    const published = create.mock.calls[0]?.[0]
    expect(published).toBeInstanceOf(Blob)
    expect(new Uint8Array(await (published as Blob).arrayBuffer())).toEqual(bytes)
    loaded.release()
    create.mockRestore()
  }
  await expectRoundTrip()
  await withoutNativeBase64(expectRoundTrip)

  const artifact = { sha256, size: 1, mime: 'text/plain' }
  const rejectDownload = async (
    payload: { base64: string; contentLength: number; size?: number },
    assert: (error: unknown) => boolean,
  ) => {
    const body = { ...artifact, size: payload.size ?? artifact.size }
    const call = vi.fn(async () => ({
      ok: true,
      status: 200,
      artifact: body,
      contentLength: payload.contentLength,
      base64: payload.base64,
    }))
    const create = vi.spyOn(URL, 'createObjectURL')
    await expect(
      downloadArtifact({ call } as unknown as Pick<HostAgnesClient, 'call'>, 's', 'main', body),
    ).rejects.toSatisfy(assert)
    expect(create).not.toHaveBeenCalled()
    create.mockRestore()
  }
  const lengthMismatch = (error: unknown) => {
    expect(error).toMatchObject({ message: 'deliverable length mismatch' })
    return true
  }
  const malformed = (error: unknown) => {
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).not.toBe('deliverable length mismatch')
    return true
  }
  const fallbackMalformed = (error: unknown) => {
    malformed(error)
    expect(error).toMatchObject({ name: 'InvalidCharacterError' })
    return true
  }
  if (typeof (Uint8Array as { fromBase64?: unknown }).fromBase64 === 'function')
    await rejectDownload({ base64: '*', contentLength: 1 }, malformed)
  await withoutNativeBase64(() => rejectDownload({ base64: '*', contentLength: 1 }, fallbackMalformed))
  await rejectDownload({ base64: 'eA==', contentLength: 2, size: 2 }, lengthMismatch)
  await withoutNativeBase64(() =>
    rejectDownload({ base64: 'eA==', contentLength: 2, size: 2 }, lengthMismatch),
  )
  await rejectDownload({ base64: 'eA==eA==', contentLength: 1 }, lengthMismatch)
  await withoutNativeBase64(() => rejectDownload({ base64: 'eA==eA==', contentLength: 1 }, lengthMismatch))
})

it('stops a blocked download and keeps the first stream or artifact failure', async () => {
  const length = ARTIFACT_READ_RPC_MAX_BYTES
  const bytes = new Uint8Array(length)
  bytes[0] = 9
  const artifact = { sha256: 'cd'.repeat(32), size: length + 1, mime: 'application/pdf' }
  const payload = {
    ok: true as const,
    status: 206 as const,
    artifact,
    contentLength: length,
    contentRange: `bytes 0-${length - 1}/${artifact.size}`,
    base64: encodeBytes(bytes),
  }
  const sample = new TransformStream<Uint8Array, Uint8Array>()
  const sampleWriter = sample.writable.getWriter()
  const writerProto = Object.getPrototypeOf(sampleWriter) as {
    write: (chunk: Uint8Array) => Promise<void>
  }
  sampleWriter.releaseLock()
  const originalWrite = writerProto.write
  let pendingWrites = 0
  writerProto.write = function (this: unknown, chunk: Uint8Array) {
    pendingWrites += 1
    return originalWrite.call(this, chunk).then(
      (value) => {
        pendingWrites -= 1
        return value
      },
      (error: unknown) => {
        pendingWrites -= 1
        throw error
      },
    )
  }
  const realBlob = Response.prototype.blob
  let releaseGate = () => {}
  let releaseHeld = () => {}
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:blocked')
  try {
    let calls = 0
    let active = 0
    const call = vi.fn(async () => {
      active += 1
      calls += 1
      try {
        return payload
      } finally {
        active -= 1
      }
    })
    const client = { call } as unknown as Pick<HostAgnesClient, 'call'>
    let opened = false
    const gate = new Promise<void>((resolve) => {
      releaseGate = () => {
        opened = true
        resolve()
      }
    })
    Response.prototype.blob = async function (this: Response) {
      await gate
      return realBlob.call(this)
    }
    const controller = new AbortController()
    const pending = downloadArtifact(client, 'session', 'main', artifact, controller.signal)
    const settled = pending.then(
      () => 'published' as const,
      (error: unknown) => error,
    )
    await vi.waitFor(() => expect(pendingWrites).toBe(1))
    controller.abort()
    await vi.waitFor(() => expect(pendingWrites).toBe(0))
    const before = await Promise.race([
      settled,
      new Promise((resolve) => setTimeout(() => resolve('pending'), 300)),
    ])
    expect(opened).toBe(false)
    expect(before).toMatchObject({ name: 'AbortError' })
    expect(calls).toBe(1)
    expect(active).toBe(0)
    expect(create).not.toHaveBeenCalled()
    releaseGate()
    expect(await settled).toMatchObject({ name: 'AbortError' })

    const heldGate = new Promise<void>((resolve) => {
      releaseHeld = resolve
    })
    let held: ReadableStreamDefaultReader<Uint8Array> | undefined
    Response.prototype.blob = async function (this: Response) {
      const body = this.body
      if (!body) throw new Error('missing download body')
      held = body.getReader()
      await heldGate
      return new Blob([])
    }
    calls = 0
    pendingWrites = 0
    const paused = new AbortController()
    const pausedDownload = downloadArtifact(client, 'session', 'main', artifact, paused.signal)
    const pausedSettled = pausedDownload.then(
      () => 'published' as const,
      (error: unknown) => error,
    )
    await vi.waitFor(() => expect(pendingWrites).toBe(1))
    expect(held).toBeDefined()
    paused.abort()
    await vi.waitFor(() => expect(pendingWrites).toBe(0))
    const pausedResult = await Promise.race([
      pausedSettled,
      new Promise((resolve) => setTimeout(() => resolve('pending'), 300)),
    ])
    const closed = await Promise.race([
      held?.closed.then(
        () => 'open' as const,
        (error: unknown) => error,
      ),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 200)),
    ])
    const read = await held?.read().then(
      (next) => ({ done: next.done, bytes: next.value?.byteLength ?? 0 }),
      (error: unknown) => error,
    )
    expect(pausedResult).toMatchObject({ name: 'AbortError' })
    expect(closed).toMatchObject({ name: 'AbortError' })
    expect(read).toMatchObject({ name: 'AbortError' })
    expect(calls).toBe(1)
    expect(active).toBe(0)
    expect(create).not.toHaveBeenCalled()
    releaseHeld()
    expect(await pausedSettled).toMatchObject({ name: 'AbortError' })

    Response.prototype.blob = () => Promise.reject(new Error('fixture Blob reader failed before reading'))
    let readerActive = 0
    const stalled = vi.fn((_method: string, _args: unknown, options?: { signal?: AbortSignal }) => {
      readerActive += 1
      return new Promise((_resolve, reject) => {
        const onAbort = () => {
          readerActive -= 1
          reject(options?.signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
        }
        if (options?.signal?.aborted) onAbort()
        else options?.signal?.addEventListener('abort', onAbort, { once: true })
      })
    })
    await expect(
      downloadArtifact(
        { call: stalled } as unknown as Pick<HostAgnesClient, 'call'>,
        'session',
        'main',
        artifact,
      ),
    ).rejects.toThrow('fixture Blob reader failed before reading')
    expect(readerActive).toBe(0)
    expect(stalled).toHaveBeenCalledTimes(1)
    expect(create).not.toHaveBeenCalled()

    Response.prototype.blob = realBlob
    const reclaimed = vi.fn(async () => ({ ok: false, status: 500, code: 'artifact_reclaimed' }))
    await expect(
      downloadArtifact(
        { call: reclaimed } as unknown as Pick<HostAgnesClient, 'call'>,
        'session',
        'main',
        artifact,
      ),
    ).rejects.toMatchObject({ code: 'artifact_reclaimed' })
    expect(create).not.toHaveBeenCalled()
  } finally {
    writerProto.write = originalWrite
    releaseGate()
    releaseHeld()
    Response.prototype.blob = realBlob
  }
})

function encodeBytes(data: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < data.length; i += 0x8000)
    binary += String.fromCharCode(...data.subarray(i, Math.min(data.length, i + 0x8000)))
  return btoa(binary)
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function withoutNativeBase64(run: () => Promise<void>): Promise<void> {
  const descriptor = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64')
  Object.defineProperty(Uint8Array, 'fromBase64', { configurable: true, writable: true, value: undefined })
  try {
    await run()
  } finally {
    if (descriptor) Object.defineProperty(Uint8Array, 'fromBase64', descriptor)
  }
}
