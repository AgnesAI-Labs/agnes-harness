import { createHash } from 'node:crypto'
import { close, fstat, fstatSync, ftruncate, read, readFile, writeFile } from 'node:fs'
import { promisify } from 'node:util'
import { WorkspaceOpenRefusal } from '@agnes/core'
import { canonicalFs, openCanonicalFileSync, openCanonicalWritableFileSync } from '@agnes/system-node'
import { nativeRealpathSync } from '@agnes/system-node/realpath'
import type { FsIo } from './fs-io.js'
import { createWin32Platform } from './platform.js'

const onWindows = createWin32Platform().matches()
const closeFd = promisify(close)
const statFd = promisify(fstat)
const truncateFd = promisify(ftruncate)
const readFd = promisify(read)
const readAllFd = promisify(readFile)
const writeFd = promisify(writeFile)

const stale = () => Object.assign(new Error('File changed since read'), { code: 'FS_STALE_VERSION' })
function identity(fd: number) {
  const st = fstatSync(fd, { bigint: true })
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':')
}

const primitives: FsIo = {
  async readVersioned(abs, limit) {
    const fd = openCanonicalFileSync(abs)
    try {
      const version = identity(fd)
      const bytes =
        limit === undefined
          ? await readAllFd(fd)
          : await (async () => {
              const bytes = Buffer.alloc(Math.min(limit, fstatSync(fd).size))
              let at = 0
              while (at < bytes.length) {
                const { bytesRead } = await readFd(fd, bytes, at, bytes.length - at, at)
                if (!bytesRead) break
                at += bytesRead
              }
              return bytes.subarray(0, at)
            })()
      if (identity(fd) !== version) throw stale()
      return { bytes, version }
    } finally {
      await closeFd(fd)
    }
  },
  async writeVersioned(abs, data, expected) {
    let fd: number
    try {
      fd = openCanonicalWritableFileSync(abs, expected === null ? true : 'existing')
    } catch (error) {
      if (['ESTALE', 'EEXIST', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw stale()
      throw WorkspaceOpenRefusal.from(error) ?? error
    }
    let mutationStarted = expected === null
    try {
      try {
        if (expected !== null && identity(fd) !== expected) throw stale()
        mutationStarted = true
        if (expected !== null) await truncateFd(fd, 0)
        await writeFd(fd, data)
        const version = identity(fd)
        const named = openCanonicalFileSync(abs)
        try {
          if (identity(named) !== version) throw new Error('Directory entry changed during write')
        } finally {
          await closeFd(named)
        }
        return version
      } finally {
        await closeFd(fd)
      }
    } catch (error) {
      if (!mutationStarted) throw error
      throw Object.assign(
        new Error('Write outcome unknown. Verify file state before retrying.', { cause: error }),
        {
          code: 'FS_WRITE_OUTCOME_UNKNOWN',
        },
      )
    }
  },
  async lstat(abs) {
    try {
      return await canonicalFs('stat', abs)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return undefined
      throw error
    }
  },
  readlink: (abs) => canonicalFs('readlink', abs),
  async readFile(abs) {
    const fd = openCanonicalFileSync(abs)
    try {
      return await readAllFd(fd)
    } finally {
      await closeFd(fd)
    }
  },
  async readRange(abs, opts) {
    const fd = openCanonicalFileSync(abs)
    try {
      const meta = await statFd(fd)
      const length = Math.max(0, Math.min(opts.limit ?? meta.size, meta.size - opts.offset))
      const bytes = new Uint8Array(length)
      let count = 0
      while (count < length) {
        const result = await readFd(fd, bytes, count, length - count, opts.offset + count)
        if (!result.bytesRead) break
        count += result.bytesRead
      }
      return bytes.subarray(0, count)
    } finally {
      await closeFd(fd)
    }
  },
  async createFile(abs, data) {
    const fd = openCanonicalWritableFileSync(abs, true)
    try {
      await writeFd(fd, data)
      const meta = await statFd(fd)
      if (meta.size !== data.length) throw new Error('Exclusive create wrote an incomplete file')
      const digest = createHash('sha256')
      const window = new Uint8Array(Math.min(64 * 1024, data.length))
      for (let at = 0; at < data.length; ) {
        const { bytesRead } = await readFd(fd, window, 0, Math.min(window.length, data.length - at), at)
        if (!bytesRead) throw new Error('Exclusive create verification failed')
        digest.update(window.subarray(0, bytesRead))
        at += bytesRead
      }
      return { size: meta.size, sha256: digest.digest('hex') }
    } finally {
      await closeFd(fd)
    }
  },
  async writeFile(abs, data) {
    let fd: number
    try {
      fd = openCanonicalWritableFileSync(abs)
    } catch (error) {
      throw WorkspaceOpenRefusal.from(error) ?? error
    }
    try {
      await truncateFd(fd, 0)
      await writeFd(fd, data)
    } finally {
      await closeFd(fd)
    }
  },
  mkdir: (abs) => canonicalFs('mkdir', abs, true),
  readdir: (abs) => canonicalFs('list', abs),
  rm: (abs, opts) => canonicalFs('rm', abs, opts.recursive),
}

/** Every operation holds real no-follow parents. No path-based fallback is permitted. */
export function createLocalFsIo(windows: boolean = onWindows): FsIo {
  return Object.freeze({
    ...primitives,
    ...(windows ? { finalPath: (abs: string) => canonicalFs('finalPath', abs) } : {}),
  })
}
export const localFsIo: FsIo = createLocalFsIo()
/** Initialization canonicalization only; never used to reopen an authorized operation. */
export function localRealpathSync(path: string): string {
  return nativeRealpathSync(path)
}
