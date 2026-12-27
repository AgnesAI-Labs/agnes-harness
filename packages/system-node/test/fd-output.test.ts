import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, constants, mkdtempSync, openSync, readSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createConnection, createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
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

// XNU answers ENOTCONN, not EPIPE, to a send that lands while the reader is closing.
it.skipIf(process.platform !== 'darwin')(
  'reports a reader that closes during a send as a broken pipe',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'agh-send-'))
    const path = join(root, 's')
    const reader = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads')
       require('node:net')
         .createServer((socket) => socket.once('data', () => socket.destroy()))
         .listen(workerData, () => parentPort.postMessage('listening'))`,
      { eval: true, workerData: path },
    )
    const bytes = Buffer.alloc(1024, 65)
    const reported = new Map<string, number>()
    try {
      await once(reader, 'message')
      for (let round = 0; round < 60; round++) {
        const writers = Array.from({ length: 50 }, () => createConnection(path))
        await Promise.all(writers.map((writer) => once(writer, 'connect')))
        for (const writer of writers) {
          const fd = (writer as unknown as { _handle: { fd: number } })._handle.fd
          try {
            for (;;) tryWriteSocketNonBlocking(fd, bytes, 0, bytes.length)
          } catch (error) {
            const code = String((error as NodeJS.ErrnoException).code)
            reported.set(code, (reported.get(code) ?? 0) + 1)
          }
          writer.destroy()
        }
      }
    } finally {
      await reader.terminate()
      rmSync(root, { recursive: true, force: true })
    }
    expect(Object.fromEntries(reported)).toEqual({ EPIPE: 3000 })
  },
  30_000,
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
