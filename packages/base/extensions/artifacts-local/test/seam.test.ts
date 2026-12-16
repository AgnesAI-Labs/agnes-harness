import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeSeamInit } from '../../../testkit/seam-init.js'
import { artifactsLocal } from '../src/seam.js'

const SHA_HELLO = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'

afterEach(() => vi.useRealTimers())

describe('artifacts-local put/get', () => {
  it('stores content-addressed under dataDir/artifacts/sha256/<2>/<hex> and reads it back', async () => {
    const init = fakeSeamInit()
    const seam = await artifactsLocal(init)
    const bytes = new TextEncoder().encode('hello')
    const ref = await seam.put(bytes, { mime: 'text/plain' })
    expect(ref).toEqual({ sha256: SHA_HELLO, size: 5, mime: 'text/plain' })
    expect(
      await init.adapters.dataFs.stat(`${init.profile.dataDir}/artifacts/sha256/2c/${ref.sha256}`),
    ).toMatchObject({ kind: 'file', size: 5 })
    expect(new TextDecoder().decode(await seam.get(ref))).toBe('hello')
  })

  it('put is idempotent and get of unknown ref throws', async () => {
    const init = fakeSeamInit()
    const seam = await artifactsLocal(init)
    // Counted, not inferred from the file being there afterwards: writing the same bytes over the
    // same path twice leaves an identical store, so only the call itself shows the skip happened.
    const writes: string[] = []
    const write = init.adapters.dataFs.write.bind(init.adapters.dataFs)
    init.adapters.dataFs.write = async (p, d) => {
      writes.push(p)
      return write(p, d)
    }
    const a = await seam.put(new Uint8Array([1, 2, 3]))
    const b = await seam.put(new Uint8Array([1, 2, 3]))
    expect(a).toEqual(b)
    expect(writes).toHaveLength(1)
    expect(init.data.size).toBe(1)
    await expect(seam.get({ sha256: 'f'.repeat(64), size: 1, mime: 'x' })).rejects.toThrow(/not found/)
  })

  it('defaults the mime type rather than leaving the ref short a required field', async () => {
    const init = fakeSeamInit()
    const seam = await artifactsLocal(init)
    expect((await seam.put(new Uint8Array([7]))).mime).toBe('application/octet-stream')
  })

  it('persists immutable Computer Use retention metadata without classifying other artifacts', async () => {
    vi.useFakeTimers().setSystemTime(123_456)
    const init = fakeSeamInit()
    const seam = await artifactsLocal(init)
    const screenshot = await seam.put(new TextEncoder().encode('screen'), {
      mime: 'image/png',
      name: 'computer-use-screenshot.png',
    })
    const metadata = `${init.profile.dataDir}/artifacts/computer-use-meta/${screenshot.sha256.slice(0, 2)}/${screenshot.sha256}.json`
    expect(JSON.parse(new TextDecoder().decode(await init.adapters.dataFs.read(metadata)))).toEqual({
      schemaVersion: 1,
      sha256: screenshot.sha256,
      size: screenshot.size,
      createdAtMs: 123_456,
    })
    vi.setSystemTime(999_999)
    await seam.put(new TextEncoder().encode('screen'), {
      mime: 'image/png',
      name: 'computer-use-screenshot.png',
    })
    expect(JSON.parse(new TextDecoder().decode(await init.adapters.dataFs.read(metadata)))).toMatchObject({
      createdAtMs: 123_456,
    })
    const ordinary = await seam.put(new TextEncoder().encode('ordinary'), {
      mime: 'image/png',
      name: 'image.png',
    })
    expect([...init.data.keys()].some((path) => path.endsWith(`${ordinary.sha256}.json`))).toBe(false)
  })

  it('hands screenshot bytes and classification metadata only to the Host private writer', async () => {
    vi.useFakeTimers().setSystemTime(321_000)
    const init = fakeSeamInit()
    const writes: Array<{ kind: 'artifact' | 'metadata'; sha256: string; bytes: Uint8Array }> = []
    init.privateArtifactStore = {
      async put(sha256, bytes) {
        writes.push({ kind: 'artifact', sha256, bytes })
      },
      async putComputerUseMetadata(sha256, bytes) {
        writes.push({ kind: 'metadata', sha256, bytes })
      },
    }
    const seam = await artifactsLocal(init)
    const ref = await seam.put(new TextEncoder().encode('screen'), {
      mime: 'image/png',
      name: 'computer-use-screenshot.png',
    })
    expect(writes.map(({ kind, sha256 }) => ({ kind, sha256 }))).toEqual([
      { kind: 'metadata', sha256: ref.sha256 },
      { kind: 'artifact', sha256: ref.sha256 },
    ])
    expect(JSON.parse(new TextDecoder().decode(writes[0]?.bytes))).toEqual({
      schemaVersion: 1,
      sha256: ref.sha256,
      size: ref.size,
      createdAtMs: 321_000,
    })
    expect(init.data.size).toBe(0)
  })

  it('does not expose screenshot bytes when private classification fails', async () => {
    const init = fakeSeamInit()
    const put = vi.fn(async () => undefined)
    init.privateArtifactStore = {
      put,
      async putComputerUseMetadata() {
        throw new Error('metadata unavailable')
      },
    }
    const seam = await artifactsLocal(init)

    await expect(
      seam.put(new TextEncoder().encode('screen'), {
        mime: 'image/png',
        name: 'computer-use-screenshot.png',
      }),
    ).rejects.toThrow('metadata unavailable')
    expect(put).not.toHaveBeenCalled()
  })

  it('writes into dataDir, which the workspace file handle cannot reach', async () => {
    const init = fakeSeamInit({ workspaceRoot: '/work/proj', dataDir: '/home/u/.agh' })
    const seam = await artifactsLocal(init)
    await seam.put(new TextEncoder().encode('hello'))
    // The store is in the data directory and nowhere else.
    expect([...init.data.keys()]).toEqual([`/home/u/.agh/artifacts/sha256/2c/${SHA_HELLO}`])
    expect(init.mem.size).toBe(0)
    // And this is why: the workspace handle refuses the path the seam just wrote to.
    await expect(init.adapters.fs.read(`/home/u/.agh/artifacts/sha256/2c/${SHA_HELLO}`)).rejects.toThrow(
      /E_FS_DENIED/,
    )
  })

  it('re-throws a read failure that is not a missing file, rather than calling it not found', async () => {
    const init = fakeSeamInit()
    const seam = await artifactsLocal(init)
    const ref = await seam.put(new TextEncoder().encode('hello'))
    const boom = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    init.adapters.dataFs.read = () => Promise.reject(boom)
    // A disk that is failing is not an artifact that was never stored; a caller told "not found"
    // would produce the bytes again instead of stopping.
    await expect(seam.get(ref)).rejects.toThrow(/EACCES/)
  })

  it('rejects malformed artifact identities before reading the data store', async () => {
    const init = fakeSeamInit()
    const seam = await artifactsLocal(init)
    let reads = 0
    const read = init.adapters.dataFs.read.bind(init.adapters.dataFs)
    init.adapters.dataFs.read = async (...args) => {
      reads += 1
      return read(...args)
    }

    await expect(
      seam.get({ sha256: `../${'a'.repeat(61)}`, size: 1, mime: 'application/octet-stream' }),
    ).rejects.toThrow(/invalid artifact ref/)
    await expect(
      seam.get({ sha256: 'A'.repeat(64), size: 1, mime: 'application/octet-stream' }),
    ).rejects.toThrow(/invalid artifact ref/)
    await expect(
      seam.get({ sha256: 'a'.repeat(64), size: -1, mime: 'application/octet-stream' }),
    ).rejects.toThrow(/invalid artifact ref/)
    expect(reads).toBe(0)
  })

  it('recomputes digest and size so corrupt or swapped bytes cannot satisfy a ref', async () => {
    const init = fakeSeamInit()
    const seam = await artifactsLocal(init)
    const ref = await seam.put(new TextEncoder().encode('hello'))
    const path = `${init.profile.dataDir}/artifacts/sha256/2c/${ref.sha256}`

    init.data.set(path, new TextEncoder().encode('jello'))
    await expect(seam.get(ref)).rejects.toThrow(`artifact integrity mismatch: ${ref.sha256}`)

    init.data.set(path, new TextEncoder().encode('hello'))
    await expect(seam.get({ ...ref, size: ref.size + 1 })).rejects.toThrow(
      `artifact size mismatch: ${ref.sha256}`,
    )
  })

  it('rejects a replaced file with the wrong size before allocating it through read', async () => {
    const init = fakeSeamInit()
    const seam = await artifactsLocal(init)
    const ref = await seam.put(new TextEncoder().encode('hello'))
    const path = `${init.profile.dataDir}/artifacts/sha256/2c/${ref.sha256}`
    init.data.set(path, new Uint8Array(1024 * 1024))
    let reads = 0
    const read = init.adapters.dataFs.read.bind(init.adapters.dataFs)
    init.adapters.dataFs.read = async (...args) => {
      reads += 1
      return read(...args)
    }

    await expect(seam.get(ref)).rejects.toThrow(`artifact size mismatch: ${ref.sha256}`)
    expect(reads).toBe(0)
  })

  it('rejects accessor-backed ref identity without evaluating it or reading storage', async () => {
    const init = fakeSeamInit()
    const seam = await artifactsLocal(init)
    const ref = await seam.put(new TextEncoder().encode('hello'))
    let evaluated = false
    let reads = 0
    const read = init.adapters.dataFs.read.bind(init.adapters.dataFs)
    init.adapters.dataFs.read = async (...args) => {
      reads += 1
      return read(...args)
    }
    const unstable = {
      get sha256() {
        evaluated = true
        return ref.sha256
      },
      size: ref.size,
      mime: ref.mime,
    }

    await expect(seam.get(unstable)).rejects.toThrow(/identity fields must be own data properties/)
    expect(evaluated).toBe(false)
    expect(reads).toBe(0)
  })

  it('refuses the job half instead of answering with an id nothing is running', async () => {
    const seam = await artifactsLocal(fakeSeamInit())
    await expect(seam.submitJob({ idempotencyKey: 'k', payload: null })).rejects.toThrow(
      /artifact jobs are not implemented/,
    )
    await expect(seam.poll('j1')).rejects.toThrow(/artifact jobs are not implemented/)
    await expect(seam.cancel('j1')).rejects.toThrow(/artifact jobs are not implemented/)
  })

  it('reopens private image holds per lane and releases them without deleting shared content', async () => {
    const init = fakeSeamInit()
    const seam = await artifactsLocal(init)
    const bytes = new TextEncoder().encode('hello')
    const ref = { sha256: SHA_HELLO, size: bytes.length, mime: 'image/png' }
    const batch = { id: 'decision', after: 1, refs: [ref] }
    const one = seam.resultImages!('session', 'main')
    one.hold(batch, [bytes])
    expect(seam.resultImages!('session', 'other').pending()).toEqual([])
    await expect(seam.get(ref)).rejects.toThrow()
    const reopen = (await artifactsLocal(init)).resultImages!('session', 'main')
    expect(reopen.pending()).toEqual([batch])
    expect(Array.from(reopen.read(batch.id, 0))).toEqual(Array.from(bytes))
    await seam.put(bytes, { mime: ref.mime })
    reopen.release(batch)
    expect(one.pending()).toEqual([])
    expect(Array.from(await seam.get(ref))).toEqual(Array.from(bytes))
  })
})

it('keeps independent, durable scoped upload receipts and fails closed on damaged roots', async () => {
  const { createAttachmentStore } = await import('../src/attachments.js')
  const values = new Map<string, unknown>()
  const metadata: import('@agnes/extension-api').PersistenceMetadataNamespace = {
    get: (key) => structuredClone(values.get(key)),
    set: (key, value) => {
      values.set(key, structuredClone(value))
    },
    delete: (key) => {
      values.delete(key)
    },
    entries: () => [...values].map(([key, value]) => ({ key, value: structuredClone(value) })),
    transaction: (fn) => fn(),
  }
  const init = fakeSeamInit()
  init.adapters.storage.namespace = () => metadata
  const seam = await artifactsLocal(init)
  expect(seam.attachments).toBeDefined()
  const store = seam.attachments ?? createAttachmentStore(metadata, seam)
  const scope = { sessionKey: 'session', lane: 'main' }
  const signal = new AbortController().signal
  const bytes = new TextEncoder().encode('receipt original')
  const first = await store.store(scope, bytes, 'text/plain', signal)
  const second = await store.store(scope, bytes, 'text/plain', signal)
  expect(first.artifact).toEqual(second.artifact)
  expect(first.id).not.toBe(second.id)
  const cold = createAttachmentStore(metadata, seam)
  expect(await cold.authorize(scope, first, signal)).toBe(true)
  for (const other of [
    { sessionKey: 'foreign', lane: 'main' },
    { sessionKey: 'session', lane: 'other' },
  ]) {
    expect(await cold.authorize(other, first, signal)).toBe(false)
    await expect(cold.discard(other, first.id)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_AUTHORIZED' })
  }
  expect(
    await cold.authorize(
      scope,
      { ...first, artifact: { ...first.artifact, size: bytes.length - 1 } },
      signal,
    ),
  ).toBe(false)
  expect(
    await cold.authorize(
      scope,
      { ...first, artifact: { ...first.artifact, mime: 'application/pdf' } },
      signal,
    ),
  ).toBe(false)
  await cold.discard(scope, first.id)
  expect(await cold.authorize(scope, first, signal)).toBe(false)
  expect(await cold.authorize(scope, second, signal)).toBe(true)
  expect(await cold.pendingRoots()).toEqual({ complete: true, roots: [second.artifact] })
  await cold.confirm(scope, second.id)
  await cold.confirm(scope, second.id)
  expect(await cold.pendingRoots()).toEqual({ complete: true, roots: [] })
  values.set('damaged', { artifact: { sha256: 'fake' } })
  expect(await cold.pendingRoots()).toEqual({ complete: false, roots: [] })
  await expect(cold.store(scope, bytes, 'text/plain', signal)).rejects.toMatchObject({
    code: 'ATTACHMENT_UNAVAILABLE',
  })
})

it('discards cancelled publication without consuming another receipt or retaining a failed quota reservation', async () => {
  const { createAttachmentStore } = await import('../src/attachments.js')
  const values = new Map<string, unknown>()
  const metadata: import('@agnes/extension-api').PersistenceMetadataNamespace = {
    get: (key) => structuredClone(values.get(key)),
    set: (key, value) => {
      values.set(key, structuredClone(value))
    },
    delete: (key) => {
      values.delete(key)
    },
    entries: () => [...values].map(([key, value]) => ({ key, value })),
    transaction: (fn) => fn(),
  }
  const seam = await artifactsLocal(fakeSeamInit())
  const abort = new AbortController()
  const store = createAttachmentStore(metadata, {
    put: async (...args) => {
      const ref = await seam.put(...args)
      abort.abort()
      return ref
    },
  })
  await expect(
    store.store({ sessionKey: 's', lane: 'main' }, new Uint8Array([1]), 'text/plain', abort.signal),
  ).rejects.toMatchObject({ code: 'ATTACHMENT_CANCELLED' })
  expect(await store.pendingRoots()).toEqual({ complete: true, roots: [] })
  const { createHash } = await import('node:crypto')
  const data = new Uint8Array([1, 2, 3])
  const artifact = { sha256: createHash('sha256').update(data).digest('hex'), size: 3, mime: 'text/plain' }
  const streamed = createAttachmentStore(metadata, seam, async (ref, source, signal) => {
    expect((await streamed.pendingRoots()).roots).toContainEqual(ref)
    for await (const chunk of source) {
      expect(chunk).toEqual(data)
      signal.throwIfAborted()
    }
  })
  async function* source() {
    yield data
  }
  const storeStream = streamed.storeStream
  if (!storeStream) throw new Error('Missing streaming capability')
  const scope = { sessionKey: 's', lane: 'main' }
  const signal = new AbortController().signal
  const receipt = await storeStream(scope, source(), artifact, signal)
  expect(await streamed.authorize(scope, receipt, signal)).toBe(true)
  const cancel = new AbortController()
  async function* cancelled() {
    yield data
    cancel.abort()
  }
  await expect(storeStream(scope, cancelled(), artifact, cancel.signal)).rejects.toMatchObject({
    code: 'ATTACHMENT_CANCELLED',
  })
  expect(await streamed.pendingRoots()).toEqual({ complete: true, roots: [artifact] })
  await streamed.discard(scope, receipt.id)
  expect(await streamed.pendingRoots()).toEqual({ complete: true, roots: [] })
})

it('caches model-specific renditions and thumbnails under independent receipt roots without modifying originals', async () => {
  const { createRequire } = await import('node:module')
  const { decodeSafeImageBytes, USER_MESSAGE_IMAGE_LIMITS } = await import('@agnes/protocol-validation')
  const sharp = createRequire(import.meta.url)('sharp') as typeof import('sharp')
  const namespaces = new Map<string, Map<string, unknown>>()
  const init = fakeSeamInit()
  init.adapters.storage.namespace = (name) => {
    let values = namespaces.get(name)
    if (!values) {
      values = new Map()
      namespaces.set(name, values)
    }
    const rows = values
    return {
      get: (key) => structuredClone(rows.get(key)),
      set: (key, value) => {
        rows.set(key, structuredClone(value))
      },
      delete: (key) => {
        rows.delete(key)
      },
      entries: () => [...rows].map(([key, value]) => ({ key, value: structuredClone(value) })),
      transaction: (fn) => fn(),
    }
  }
  const seam = await artifactsLocal(init)
  const store = seam.attachments!
  const source = await sharp({ create: { width: 128, height: 64, channels: 3, background: 'white' } })
    .png()
    .toBuffer()
  const original = await seam.put(source, { mime: 'image/png' })
  const scope = { sessionKey: 's', lane: 'main' },
    signal = new AbortController().signal
  const policy = { maxWidth: 32, maxHeight: 32, maxBytes: 4096, jpegQuality: 85 }
  const { imageVersions } = await import('../src/image-versions.js')
  const { createAttachmentStore } = await import('../src/attachments.js')
  const derived = createAttachmentStore(init.adapters.storage.namespace('small-derived'), seam)
  const delayed = { get: seam.get.bind(seam) }
  const cache = imageVersions(derived, delayed, init.adapters.storage.namespace('small-cache'), 1)
  const old = await cache(scope, original, policy, signal)
  const get = delayed.get,
    wait = new AbortController()
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  delayed.get = async (r) => {
    await gate
    return get(r)
  }
  const cancelled = cache(scope, original, policy, wait.signal),
    retained = cache(scope, original, policy, signal)
  wait.abort()
  await expect(cancelled).rejects.toMatchObject({ code: 'ATTACHMENT_CANCELLED' })
  release()
  expect(await retained).toEqual(old)
  const replacement = await cache(scope, original, { ...policy, maxWidth: 16 }, signal)
  expect(await derived.authorize(scope, old, signal)).toBe(false)
  expect(await derived.pendingRoots()).toEqual({ complete: true, roots: [replacement.artifact] })
  const uploaded = await store.store({ ...scope, sessionKey: 'other' }, source, 'image/png', signal)
  expect(uploaded.artifact).toEqual(original)
  await store.discard({ ...scope, sessionKey: 'other' }, uploaded.id)
  const first = await store.imageVersion!(scope, original, policy, signal)
  expect(await store.imageVersion!(scope, original, policy, signal)).toEqual(first)
  expect(
    decodeSafeImageBytes(
      { bytes: await seam.get(first.artifact), mimeType: 'image/png' },
      USER_MESSAGE_IMAGE_LIMITS,
    ),
  ).toMatchObject({ width: 32, height: 16 })
  for (const orientation of [1, 5, 6, 7, 8]) {
    const data = await sharp({ create: { width: 240, height: 120, channels: 3, background: 'green' } })
      .jpeg()
      .withMetadata({ orientation })
      .toBuffer()
    const ref = await seam.put(data, { mime: 'image/jpeg' })
    const delivery = await store.imageVersion!(
      scope,
      ref,
      { ...policy, maxWidth: 512, maxHeight: 512, maxBytes: 4 * 1024 * 1024 },
      signal,
    )
    const meta = await sharp(await seam.get(delivery.artifact)).metadata()
    expect(meta.width).toBe(orientation === 1 ? 240 : 120)
    expect(meta.height).toBe(orientation === 1 ? 120 : 240)
    expect(meta.exif).toBeUndefined()
    expect(meta.orientation).toBeUndefined()
    expect(Buffer.from(await seam.get(ref))).toEqual(data)
  }
  const odd = await sharp({ create: { width: 29, height: 15, channels: 3, background: 'blue' } })
    .jpeg()
    .toBuffer()
  const rot = await sharp(odd).withMetadata({ orientation: 6 }).jpeg().toBuffer()
  for (const [source, w, h] of [
    [odd, 27, 14],
    [rot, 14, 27],
  ] as const) {
    const ref = await seam.put(source, { mime: 'image/jpeg' })
    const spec = { ...policy, maxWidth: w, maxHeight: h, minDimension: 14 }
    const copies = await Promise.all([
      store.imageVersion!(scope, ref, spec, signal),
      store.imageVersion!(scope, ref, spec, signal),
    ])
    expect(copies[0]).toEqual(copies[1])
    expect(copies[0]).toMatchObject({ width: w, height: h })
    await expect(store.imageVersion!(scope, ref, { ...spec, minDimension: 15 }, signal)).rejects.toThrow()
  }
  const panorama = await sharp({ create: { width: 1000, height: 2, channels: 3, background: 'blue' } })
    .jpeg()
    .toBuffer()
  for (const [source, width, height] of [
    [panorama, 100, 1],
    [await sharp(panorama).withMetadata({ orientation: 6 }).jpeg().toBuffer(), 1, 100],
  ] as const) {
    const ref = await seam.put(source, { mime: 'image/jpeg' })
    const copy = await store.imageVersion!(
      scope,
      ref,
      { ...policy, maxWidth: 100, maxHeight: 100, minDimension: 1 },
      signal,
    )
    expect(await sharp(await seam.get(copy.artifact)).metadata()).toMatchObject({ width, height })
  }
  const colors = Buffer.from(Array.from({ length: 16 * 16 }, (_, i) => [15, 40, 90, i % 2 ? 128 : 0]).flat())
  const pixels = await sharp(colors, { raw: { width: 16, height: 16, channels: 4 } })
    .png()
    .toBuffer()
  const originalPixels = await seam.put(pixels, { mime: 'image/png' })
  for (const quality of [75, 85, 75]) {
    const copy = await store.imageVersion!(scope, originalPixels, { ...policy, jpegQuality: quality }, signal)
    const data = await sharp(await seam.get(copy.artifact))
      .raw()
      .toBuffer()
    expect([...data.subarray(0, 8)]).toEqual([0, 0, 0, 0, 15, 40, 90, 128])
  }
  expect(Buffer.from(await seam.get(originalPixels))).toEqual(pixels)
  const resizedAlpha = await store.imageVersion!(
    scope,
    originalPixels,
    { ...policy, maxWidth: 8, maxHeight: 8 },
    signal,
  )
  const expectedRgba = await sharp(pixels)
    .rotate()
    .toColourspace('srgb')
    .resize({ width: 8, fit: 'inside' })
    .raw()
    .toBuffer()
  const actualRgba = await sharp(await seam.get(resizedAlpha.artifact))
    .raw()
    .toBuffer()
  expect(actualRgba).toEqual(expectedRgba)

  const trailer = Buffer.from('synthetic-private-trailer')
  const jpeg = Buffer.concat([
    await sharp({ create: { width: 32, height: 24, channels: 3, background: 'green' } })
      .jpeg()
      .toBuffer(),
    trailer,
  ])
  const jpegRef = await seam.put(jpeg, { mime: 'image/jpeg' })
  const sanitized = await store.imageVersion!(scope, jpegRef, policy, signal)
  expect(Buffer.from(await seam.get(sanitized.artifact)).includes(trailer)).toBe(false)
  expect(Buffer.from(await seam.get(jpegRef))).toEqual(jpeg)
  const rgba = await sharp({
    create: { width: 32, height: 32, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 0.5 } },
  })
    .png()
    .withExif({ IFD0: { Artist: 'synthetic' } })
    .toBuffer()
  const ref = await seam.put(rgba, { mime: 'image/png' })
  const copy = await store.imageVersion!(scope, ref, policy, signal)
  const { data, info } = await sharp(await seam.get(copy.artifact))
    .raw()
    .toBuffer({ resolveWithObject: true })
  expect(info.channels).toBe(4)
  expect(data[3]).toBe(128)
  const { randomBytes } = await import('node:crypto')
  const landscape = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#0088aa' } })
    .png()
    .toBuffer()
  const landscapeRef = await seam.put(landscape, { mime: 'image/png' })
  const small = await store.imageVersion!(
    scope,
    landscapeRef,
    { ...policy, maxWidth: 90, maxHeight: 90 },
    signal,
  )
  expect(small).toMatchObject({ width: 90, height: 60 })
  expect((await sharp(await seam.get(small.artifact)).metadata()).width).toBe(90)
  const noisy = await sharp(randomBytes(1400 * 1400 * 3), { raw: { width: 1400, height: 1400, channels: 3 } })
    .png()
    .toBuffer()
  const maxBytes = 4 * 1024 * 1024
  expect(noisy.length).toBeGreaterThan(maxBytes)
  const noisyRef = await seam.put(noisy, { mime: 'image/png' })
  const reduced = await store.imageVersion!(
    scope,
    noisyRef,
    { ...policy, maxWidth: 1456, maxHeight: 1456, maxBytes, minDimension: 14 },
    signal,
  )
  expect(reduced.artifact.size).toBeLessThanOrEqual(maxBytes)
  expect(Math.min(reduced.width, reduced.height)).toBeGreaterThanOrEqual(14)
  const other = await store.imageVersion!(scope, original, { ...policy, maxWidth: 16, maxHeight: 16 }, signal)
  expect(other.artifact.sha256).not.toBe(first.artifact.sha256)
  expect([...(await seam.get(original))]).toEqual([...source])
  expect((await store.pendingRoots()).roots).toEqual(expect.arrayContaining([first.artifact, other.artifact]))
  expect(await store.authorize({ sessionKey: 's', lane: 'foreign' }, first, signal)).toBe(false)
  await store.discard(scope, first.id)
  const refreshed = await store.imageVersion!(scope, original, policy, signal)
  expect(refreshed.id).not.toBe(first.id)
  expect(refreshed.artifact).toEqual(first.artifact)
})

it('delivers compactly only when the policy asks: small PNGs as they are, large ones as JPEG under the ceiling', async () => {
  const { createRequire } = await import('node:module')
  const sharp = createRequire(import.meta.url)('sharp') as typeof import('sharp')
  const seam = await artifactsLocal(fakeSeamInit())
  const store = seam.attachments!
  const scope = { sessionKey: 's', lane: 'main' }
  const signal = new AbortController().signal
  const policy = { maxWidth: 1456, maxHeight: 1456, maxBytes: 4 * 1024 * 1024, jpegQuality: 85 }
  const compact = { pngBytes: 288 * 1024, maxBytes: 512 * 1024, jpegQualities: [80, 70, 55, 40] }
  const version = async (bytes: Buffer, mime: string, spec: typeof policy & { compact?: typeof compact }) => {
    const made = await store.imageVersion!(scope, await seam.put(bytes, { mime }), spec, signal)
    return { ...made, bytes: Buffer.from(await seam.get(made.artifact)) }
  }
  // Photo-like pixels: a smooth field with grain, which PNG stores at several megabytes.
  let seed = 1
  const grain = Buffer.alloc(1456 * 819 * 3)
  for (let i = 0; i < grain.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    grain[i] = 96 + ((i / 3) % 1456) / 16 + (seed >>> 27)
  }
  const photo = await sharp(grain, { raw: { width: 1456, height: 819, channels: 3 } })
    .png()
    .toBuffer()
  const text = await sharp({ create: { width: 800, height: 600, channels: 3, background: 'white' } })
    .composite([{ input: { create: { width: 300, height: 4, channels: 3, background: 'black' } } }])
    .png()
    .toBuffer()

  // Without the key nothing changes: the same format, and the bytes the plain encoding gives.
  const plain = await version(photo, 'image/png', policy)
  expect(plain.artifact.mime).toBe('image/png')
  expect(plain.artifact.size).toBeGreaterThan(compact.maxBytes)
  expect(plain.bytes).toEqual(await sharp(photo).rotate().toColourspace('srgb').png().toBuffer())

  const small = await version(text, 'image/png', { ...policy, compact })
  expect(small.artifact.mime).toBe('image/png')
  expect(small.bytes).toEqual((await version(text, 'image/png', policy)).bytes)

  const large = await version(photo, 'image/png', { ...policy, compact })
  expect(large.artifact.mime).toBe('image/jpeg')
  expect(large.artifact.size).toBeLessThanOrEqual(compact.maxBytes)
  expect(large).toMatchObject({ width: 1456, height: 819 })
  expect(await sharp(large.bytes).metadata()).toMatchObject({ format: 'jpeg', width: 1456, height: 819 })
  // The same request again is served from the cache, as a JPEG of a PNG original.
  expect(
    await store.imageVersion!(
      scope,
      await seam.put(photo, { mime: 'image/png' }),
      { ...policy, compact },
      signal,
    ),
  ).toMatchObject({ id: large.id, artifact: large.artifact })

  // A ceiling no quality reaches scales the picture down, a quarter per step.
  const tight = await version(photo, 'image/png', {
    ...policy,
    compact: { ...compact, pngBytes: 1024, maxBytes: 24 * 1024 },
  })
  expect(tight.artifact.mime).toBe('image/jpeg')
  expect(tight.artifact.size).toBeLessThanOrEqual(24 * 1024)
  expect(tight.width).toBeLessThan(1456)

  // A picture that is see-through over much of its area stays a PNG while that fits the ceiling;
  // one that is see-through only at its corners is treated as opaque and put on white.
  const alpha = (clear: (x: number, y: number) => boolean) => {
    const rgba = Buffer.alloc(1456 * 819 * 4)
    for (let p = 0; p < 1456 * 819; p++) {
      seed = (seed * 1664525 + 1013904223) >>> 0
      const see = clear(p % 1456, Math.floor(p / 1456))
      rgba.set(see ? [0, 0, 0, 0] : [seed >>> 24, 80, 160, 255], p * 4)
    }
    return sharp(rgba, { raw: { width: 1456, height: 819, channels: 4 } })
      .png()
      .toBuffer()
  }
  const clear = await version(await alpha((x) => x > 300), 'image/png', { ...policy, compact })
  expect(clear.artifact.size).toBeGreaterThan(compact.pngBytes)
  expect(await sharp(clear.bytes).metadata()).toMatchObject({ format: 'png', hasAlpha: true })
  const corners = await version(await alpha((x, y) => x < 24 && y < 24), 'image/png', { ...policy, compact })
  expect(corners.artifact.mime).toBe('image/jpeg')
  const { data } = await sharp(corners.bytes).raw().toBuffer({ resolveWithObject: true })
  expect(Math.min(data[0] as number, data[1] as number, data[2] as number)).toBeGreaterThan(240)

  // A JPEG original goes down the same quality steps.
  const camera = await sharp(grain, { raw: { width: 1456, height: 819, channels: 3 } })
    .jpeg({ quality: 98 })
    .toBuffer()
  expect(camera.length).toBeGreaterThan(compact.maxBytes)
  const shot = await version(camera, 'image/jpeg', { ...policy, compact })
  expect(shot.artifact.mime).toBe('image/jpeg')
  expect(shot.artifact.size).toBeLessThanOrEqual(compact.maxBytes)

  for (const bad of [
    { ...compact, maxBytes: 5 * 1024 * 1024 },
    { ...compact, pngBytes: 0 },
    { ...compact, jpegQualities: [] },
    { ...compact, jpegQualities: [101] },
  ])
    await expect(version(text, 'image/png', { ...policy, compact: bad })).rejects.toMatchObject({
      code: 'ATTACHMENT_DATA',
    })
})
