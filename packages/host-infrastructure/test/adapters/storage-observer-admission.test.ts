import * as nodeFs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { observerReadAdmission } from '../../src/adapters/storage-observer-admission.js'
import { createSqliteStorage } from '../../src/adapters/storage-sqlite.js'

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return { ...actual, closeSync: vi.fn(actual.closeSync) }
})

it('keeps native admission close uncertainty and its original binding error', async () => {
  const real = await vi.importActual<typeof import('node:fs')>('node:fs')
  const dir = real.mkdtempSync(join(tmpdir(), 'agnes-strict-native-'))
  const storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
  const signal = new AbortController().signal
  const alias = join(dir, 'hardlink.db')
  real.linkSync(storage.file, alias)
  const closeFailure = Error('native admission close failed')
  let descriptor: number | undefined
  vi.mocked(nodeFs.closeSync).mockImplementation((fd) => {
    if (descriptor === undefined) {
      descriptor = fd
      throw closeFailure
    }
    real.closeSync(fd)
  })
  try {
    const failure = await storage.observer.openVerifiedWalk!('one', 1, signal).catch(
      (error: unknown) => error,
    )
    const errors = (error: unknown): unknown[] =>
      error instanceof AggregateError ? error.errors.flatMap(errors) : [error]
    expect(errors(failure)).toContain(closeFailure)
    expect(errors(failure).some((e) => String(e).includes('strict source binding unavailable'))).toBe(true)
    await expect(storage.observer.list(undefined, 1, signal)).rejects.toThrow(/drain unavailable/)
    await expect(storage.close()).rejects.toThrow(/drain/)
  } finally {
    vi.mocked(nodeFs.closeSync).mockImplementation(real.closeSync)
    if (descriptor !== undefined) real.closeSync(descriptor)
    await storage.close().catch(() => undefined)
    real.rmSync(dir, { recursive: true, force: true })
  }
})

it('retains the original admitted reader until an aborted operation and connection actually drain', async () => {
  const real = await vi.importActual<typeof import('node:fs')>('node:fs')
  const dir = real.mkdtempSync(join(tmpdir(), 'agnes-strict-active-'))
  const storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
  const lifetime = new AbortController(),
    caller = new AbortController()
  const admission = observerReadAdmission(storage.file, lifetime.signal)
  let entered!: () => void, release!: () => void, original: DatabaseSync | undefined
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const barrier = new Promise<void>((resolve) => {
    release = resolve
  })
  const operation = admission.run(
    caller.signal,
    async (db) => {
      original = db
      entered()
      await barrier
      return 'unpublished'
    },
    {},
  )
  const rejection = expect(operation).rejects.toThrow()
  let settled = false
  void operation.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    },
  )
  try {
    await started
    caller.abort(Error('caller canceled'))
    await expect(admission.run(lifetime.signal, async () => 'second')).rejects.toThrow(/busy/)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    release()
    await rejection
    expect(() => original?.prepare('SELECT 1')).toThrow()
    expect(await admission.run(lifetime.signal, async (db) => db.prepare('SELECT 7 AS value').get())).toEqual(
      { value: 7 },
    )
  } finally {
    release()
    await operation.catch(() => undefined)
    // The last read leaves its connection idle for reuse; ending the lifetime closes it, as shutdown does.
    // Windows refuses to remove a directory while that connection still holds the database open.
    lifetime.abort()
    await storage.close()
    real.rmSync(dir, { recursive: true, force: true })
  }
})

it('reuses one idle read connection for consecutive reads of an unchanged file only', async () => {
  const real = await vi.importActual<typeof import('node:fs')>('node:fs')
  const dir = real.mkdtempSync(join(tmpdir(), 'agnes-observer-reuse-'))
  const storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
  const lifetime = new AbortController()
  const admission = observerReadAdmission(storage.file, lifetime.signal)
  const used: DatabaseSync[] = []
  const read = (fail = false) =>
    admission.run(lifetime.signal, async (db) => {
      used.push(db)
      expect(db.isTransaction).toBe(true)
      if (fail) throw Error('read failed')
      return (db.prepare('PRAGMA cache_size').get() as { cache_size: number }).cache_size
    })
  try {
    // Consecutive reads share one connection, each in its own transaction, with a bounded cache.
    expect(await read()).toBe(-512)
    expect(await read()).toBe(-512)
    expect(used[1] === used[0]).toBe(true)
    expect(used[0]!.isTransaction).toBe(false)
    // A failed read never hands its connection on.
    await expect(read(true)).rejects.toThrow('read failed')
    await read()
    expect(used[3] === used[2]).toBe(false)
    expect(() => used[2]!.prepare('SELECT 1')).toThrow()
    // A replaced file is read through a fresh connection; the old one is closed. (Windows refuses
    // to replace a file SQLite holds open, so no replacement generation can appear there.)
    if (process.platform !== 'win32') {
      const moved = join(dir, 'moved.db')
      real.renameSync(storage.file, moved)
      real.copyFileSync(moved, storage.file)
      await read()
      expect(used[4] === used[3]).toBe(false)
      expect(() => used[3]!.prepare('SELECT 1')).toThrow()
    }
    // Once reads stop the idle connection closes.
    const last = used.at(-1)!
    await vi.waitFor(() => expect(() => last.prepare('SELECT 1')).toThrow(), { timeout: 3000 })
  } finally {
    admission.close()
    await storage.close().catch(() => undefined)
    real.rmSync(dir, { recursive: true, force: true })
  }
})
