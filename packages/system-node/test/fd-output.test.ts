import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, constants, mkdtempSync, openSync, readSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createConnection, createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  getFdBlocking,
  getPipeQueuedBytes,
  setFdBlocking,
  tryWritePipeNonBlocking,
  tryWriteSocketNonBlocking,
} from '../src/index.js'

it.skipIf(process.platform === 'win32')(
  'sends from a byte view on a blocking socket without changing its flags',
  async () => {
    const server = createServer()
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as { port: number }
    const connected = once(server, 'connection')
    const writer = createConnection(port, '127.0.0.1')
    const [[reader]] = await Promise.all([connected as Promise<[Socket]>, once(writer, 'connect')])
    const fd = (writer as unknown as { _handle: { fd: number } })._handle.fd
    const original = getFdBlocking(fd)
    try {
      setFdBlocking(fd, true)
      const received = once(reader, 'data')
      const bytes = Uint8Array.from([0, 1, 2, 3, 4]).subarray(1)
      expect(tryWriteSocketNonBlocking(fd, bytes, 1, 2)).toBe(2)
      expect((await received)[0]).toEqual(Buffer.from([2, 3]))
      expect(() => tryWriteSocketNonBlocking(fd, bytes, 3, 2)).toThrow()
      reader.pause()
      const bulk = Buffer.alloc(65536)
      let accepted = 0
      while (accepted < 64 * 1024 * 1024) {
        const n = tryWriteSocketNonBlocking(fd, bulk, 0, bulk.length)
        if (!n) break
        accepted += n
      }
      expect(accepted).toBeLessThan(64 * 1024 * 1024)
      expect(getFdBlocking(fd)).toBe(true)
    } finally {
      setFdBlocking(fd, original)
      writer.destroy()
      reader.destroy()
      server.close()
    }
  },
)

it.skipIf(process.platform === 'win32')(
  'reports progress on a reblocked FIFO without changing its flags',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'agh-pipe-'))
    const path = join(root, 'fifo')
    execFileSync('mkfifo', [path])
    const reader = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const writer = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK)
    const bytes = Buffer.alloc(4096, 65)
    try {
      const addon = createRequire(import.meta.url)('@agnes/system-node/native')
      expect(Number.isInteger(addon.fdOutputPipeVersion)).toBe(true)
      expect(addon.fdOutputPipeVersion).toBeGreaterThanOrEqual(2)
      if (process.platform === 'linux') {
        execFileSync('python3', ['-c', 'import fcntl; fcntl.fcntl(3, fcntl.F_SETPIPE_SZ, 4096)'], {
          stdio: ['ignore', 'ignore', 'inherit', writer],
        })
        setFdBlocking(writer, true)
        expect(tryWritePipeNonBlocking(writer, bytes, 0, 512)).toBe(512)
        expect(readSync(reader, bytes, 0, 512, null)).toBe(512)
        setFdBlocking(writer, false)
      }
      while (tryWritePipeNonBlocking(writer, bytes, 0, bytes.length)) {}
      const queued = getPipeQueuedBytes(writer)
      if (process.platform === 'linux') expect(queued).toBeGreaterThanOrEqual(bytes.length)
      else expect(queued).toBeNull()
      setFdBlocking(writer, true)
      expect(tryWritePipeNonBlocking(writer, bytes, 0, 12)).toBe(0)
      const size = process.platform === 'darwin' ? 3 : 4096
      expect(readSync(reader, bytes, 0, size, null)).toBe(size)
      if (queued !== null) expect(getPipeQueuedBytes(writer)).toBe(queued - size)
      expect(tryWritePipeNonBlocking(writer, bytes.subarray(1), 1, 3)).toBeGreaterThan(0)
      expect(getFdBlocking(writer)).toBe(true)
      expect(() => tryWritePipeNonBlocking(writer, bytes, bytes.length, 1)).toThrow()
    } finally {
      closeSync(reader)
      closeSync(writer)
      rmSync(root, { recursive: true, force: true })
    }
  },
)
