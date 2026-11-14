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
    await storage.close()
    real.rmSync(dir, { recursive: true, force: true })
  }
})
