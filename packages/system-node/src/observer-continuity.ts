import { randomUUID } from 'node:crypto'
import { closeSync, constants, fsync, writeFile as writeDescriptor } from 'node:fs'
import { link, lstat, open, realpath, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import {
  createPrivateDirectorySync,
  createPrivateFileSync,
  hasPrivateDaclSync,
  renameWriteThrough,
  syncDirectory,
  windowsReadPrivateFileSync,
} from './index.js'

export type ObserverContinuityStore = Awaited<ReturnType<typeof openObserverContinuityStore>>
const queues = new Map<string, Promise<unknown>>()
const KEY = /^[0-9a-f]{64}$/
const MAX_BYTES = 1024 * 1024
const privateMode = (mode: number) => (mode & 0o077) === 0
const windows = process.platform === 'win32' // guards-allow-platform: shared private filesystem leaf.
async function ensureRoot(path: string): Promise<void> {
  try {
    await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error
    await ensureRoot(dirname(path))
    try {
      createPrivateDirectorySync(path)
    } catch (createError) {
      if ((createError as NodeJS.ErrnoException).code !== 'EEXIST') throw createError
    }
  }
}

/** Private atomic witnesses. The caller owns namespace/binding and managed-root separation. */
export async function openObserverContinuityStore(
  input: { root: string; drainOnAbort?: boolean },
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  if (!isAbsolute(input.root)) throw new Error('observerContinuityRootInvalid')
  await ensureRoot(input.root)
  const info = await lstat(input.root)
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    !hasPrivateDaclSync(input.root) ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw new Error('observerContinuityRootUnsafe')
  const root = await realpath(input.root)
  const originalSerial = <T>(work: () => Promise<T>, abort = signal, forceDrain = false) => {
    const combined = AbortSignal.any([signal, abort])
    combined.throwIfAborted()
    const previous = queues.get(root) ?? Promise.resolve()
    const pending = previous
      .catch(() => undefined)
      .then(() => {
        combined.throwIfAborted()
        return work()
      })
    queues.set(root, pending)
    const original = pending.finally(() => {
      if (queues.get(root) === pending) queues.delete(root)
    })
    const drained = original.then(
      () => undefined,
      () => undefined,
    )
    if (input.drainOnAbort || forceDrain)
      return {
        result: original.then((value) => {
          if (forceDrain) combined.throwIfAborted()
          return value
        }),
        drained,
      }
    const result = new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(combined.reason)
      combined.addEventListener('abort', onAbort, { once: true })
      original.then(resolve, reject).finally(() => combined.removeEventListener('abort', onAbort))
      if (combined.aborted) onAbort()
    })
    return { result, drained }
  }
  const serial = async <T>(work: () => Promise<T>, abort = signal, forceDrain = false): Promise<T> =>
    originalSerial(work, abort, forceDrain).result
  const readFile = async (path: string, abort: AbortSignal): Promise<unknown | undefined> => {
    abort.throwIfAborted()
    if (windows) {
      try {
        return JSON.parse(windowsReadPrivateFileSync(path, MAX_BYTES).toString('utf8')) as unknown
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
    }
    let handle: Awaited<ReturnType<typeof open>>
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    try {
      const stat = await handle.stat()
      if (
        !stat.isFile() ||
        !privateMode(stat.mode) ||
        stat.size > MAX_BYTES ||
        (process.getuid && stat.uid !== process.getuid())
      )
        throw new Error('observerContinuityWitnessUnsafe')
      const bytes = await handle.readFile({ signal: abort })
      return JSON.parse(bytes.toString('utf8')) as unknown
    } finally {
      await handle.close()
    }
  }
  const writeFile = async (path: string, value: unknown, abort: AbortSignal, exclusive = false) => {
    abort.throwIfAborted()
    const encoded = JSON.stringify(value)
    if (encoded === undefined) throw new Error('observerContinuityWitnessInvalid')
    const bytes = Buffer.from(encoded + '\n')
    if (bytes.length > MAX_BYTES) throw new Error('observerContinuityWitnessTooLarge')
    const temp = join(root, `.pending-${randomUUID()}`)
    const fd = createPrivateFileSync(temp)
    let closed = false
    try {
      await promisify(writeDescriptor)(fd, bytes, { signal: abort })
      await promisify(fsync)(fd)
      abort.throwIfAborted()
      closeSync(fd)
      closed = true
      if (exclusive) {
        await link(temp, path)
        await syncDirectory(root)
      } else await renameWriteThrough(temp, path)
    } finally {
      if (!closed) closeSync(fd)
      await rm(temp, { force: true })
    }
  }

  const continuityId = await serial(async () => {
    const path = join(root, 'registry.json'),
      previous = await readFile(path, signal)
    if (previous !== undefined) {
      const value = previous as { version?: unknown; continuityId?: unknown }
      if (
        value.version !== 1 ||
        typeof value.continuityId !== 'string' ||
        !/^[0-9a-f-]{36}$/.test(value.continuityId)
      )
        throw new Error('observerContinuityRegistryInvalid')
      return value.continuityId
    }
    const id = randomUUID()
    try {
      await writeFile(path, { version: 1, continuityId: id }, signal, true)
      return id
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const existing = (await readFile(path, signal)) as
        | { version?: number; continuityId?: string }
        | undefined
      if (existing?.version !== 1 || !existing.continuityId || !/^[0-9a-f-]{36}$/.test(existing.continuityId))
        throw new Error('observerContinuityRegistryInvalid')
      return existing.continuityId
    }
  })
  const path = (key: string) => {
    if (!KEY.test(key)) throw new Error('observerContinuityKeyInvalid')
    return join(root, `${key}.json`)
  }
  const write = async (key: string, value: unknown, abort: AbortSignal, expected?: unknown) => {
    if (
      expected !== undefined &&
      JSON.stringify(await readFile(path(key), abort)) !== JSON.stringify(expected)
    )
      throw new Error('observerContinuityWitnessChanged')
    await writeFile(path(key), value, abort)
  }
  return {
    root,
    continuityId,
    read: (key: string, abort: AbortSignal) => serial(() => readFile(path(key), abort), abort),
    readOwned: (key: string, abort: AbortSignal) => originalSerial(() => readFile(path(key), abort), abort),
    write: (key: string, value: unknown, abort: AbortSignal, expected?: unknown) =>
      serial(() => write(key, value, abort, expected), abort),
    writeOwned: (key: string, value: unknown, abort: AbortSignal, expected?: unknown) =>
      originalSerial(() => write(key, value, abort, expected), abort),
    /** Exclusive creation always drains original work, including under legacy early-cancel mode. */
    writeIfAbsent: (key: string, value: unknown, abort: AbortSignal): Promise<void> =>
      serial(
        async () => {
          try {
            await writeFile(path(key), value, abort, true)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST')
              throw new Error('observerContinuityWitnessChanged')
            throw error
          }
        },
        abort,
        true,
      ),
  }
}
