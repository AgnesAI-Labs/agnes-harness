import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { hasPrivateDaclSync } from '../src/index.js'
import { openObserverContinuityStore } from '../src/observer-continuity.js'

function deferred() {
  let resolve: () => void = () => {
    throw Error('deferred not initialized')
  }
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const held = vi.hoisted(() => ({ cleanup: undefined as (() => Promise<void>) | undefined }))
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (String(args[0]).includes('.pending-')) await held.cleanup?.()
      return actual.rm(...args)
    },
  }
})

it('atomically preserves isolated private witnesses across reopen and refuses unsafe keys/symlinks/cancellation', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'observer-store-'))
  const signal = new AbortController().signal
  try {
    const root = join(temp, 'registry')
    const store = await openObserverContinuityStore({ root }, signal)
    const key = 'a'.repeat(64)
    expect(await store.read(key, signal)).toBeUndefined()
    await store.writeIfAbsent(key, { version: 1, streamId: 'synthetic', seq: 99 }, signal)
    const initial = await readFile(join(root, `${key}.json`))
    for (const value of [{ version: 1, streamId: 'synthetic', seq: 99 }, { seq: 999 }]) {
      await expect(store.writeIfAbsent(key, value, signal)).rejects.toThrow(
        'observerContinuityWitnessChanged',
      )
      expect((await readFile(join(root, `${key}.json`))).equals(initial)).toBe(true)
    }
    await store.write(key, { version: 1, streamId: 'synthetic', seq: 100 }, signal)
    const reopened = await openObserverContinuityStore({ root }, signal)
    expect(reopened.continuityId).toBe(store.continuityId)
    expect(await reopened.read(key, signal)).toEqual({ version: 1, streamId: 'synthetic', seq: 100 })
    expect(hasPrivateDaclSync(root)).toBe(true)
    expect(hasPrivateDaclSync(join(root, `${key}.json`))).toBe(true)
    await expect(store.read('../escape', signal)).rejects.toThrow()
    await symlink(root, join(temp, 'alias'), 'junction')
    await expect(openObserverContinuityStore({ root: join(temp, 'alias') }, signal)).rejects.toThrow()
    const ac = new AbortController()
    ac.abort()
    await expect(store.write(key, { seq: 101 }, ac.signal)).rejects.toThrow()
    expect(JSON.parse(await readFile(join(root, `${key}.json`), 'utf8')).seq).toBe(100)
    await store.write(key, { seq: 101 }, signal, undefined)
    await expect(store.write(key, { seq: 102 }, signal, null)).rejects.toThrow(
      'observerContinuityWitnessChanged',
    )
    expect(await store.read(key, signal)).toEqual({ seq: 101 })
    await store.write(key, { seq: 102 }, signal, { seq: 101 })
    await expect(store.write(key, { seq: 103 }, signal, { seq: 101 })).rejects.toThrow(
      'observerContinuityWitnessChanged',
    )
    expect(await store.read(key, signal)).toEqual({ seq: 102 })
    await expect(store.writeIfAbsent('../escape', {}, signal)).rejects.toThrow()
    await expect(store.writeIfAbsent('d'.repeat(64), {}, ac.signal)).rejects.toThrow()
    const another = 'b'.repeat(64)
    const competing = await Promise.allSettled([
      store.writeIfAbsent(another, { winner: 1 }, signal),
      reopened.writeIfAbsent(another, { winner: 2 }, signal),
    ])
    expect(competing.map((value) => value.status)).toEqual(['fulfilled', 'rejected'])
    expect(await reopened.read(another, signal)).toEqual({ winner: 1 })
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

it('drains exclusive creation through abort while ordinary default writes retain early cancellation', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'observer-create-drain-'))
  const signal = new AbortController().signal
  try {
    const store = await openObserverContinuityStore({ root: join(temp, 'registry') }, signal)
    for (const mode of ['writeIfAbsent', 'write'] as const) {
      const entered = deferred(),
        release = deferred()
      held.cleanup = async () => {
        entered.resolve()
        await release.promise
      }
      const abort = new AbortController()
      let settled = false
      const pending = store[mode]('c'.repeat(64), { mode }, abort.signal).finally(() => {
        settled = true
      })
      const rejected = expect(pending).rejects.toThrow('cancel original')
      try {
        await entered.promise
        abort.abort(Error('cancel original'))
        if (mode === 'write') await rejected
        else {
          await Promise.resolve()
          await Promise.resolve()
          expect(settled).toBe(false)
        }
      } finally {
        held.cleanup = undefined
        release.resolve()
      }
      await rejected
      expect(await store.read('c'.repeat(64), signal)).toEqual({ mode })
    }
  } finally {
    held.cleanup = undefined
    await rm(temp, { recursive: true, force: true })
  }
})

it('keeps owned witness cleanup draining after the legacy outward result is cancelled', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'observer-owned-store-'))
  const signal = new AbortController().signal
  const store = await openObserverContinuityStore({ root: join(temp, 'registry') }, signal)
  const entered = deferred(),
    release = deferred()
  const abort = new AbortController()
  held.cleanup = async () => {
    entered.resolve()
    await release.promise
  }
  const execution = store.writeOwned('e'.repeat(64), { version: 1, seq: 1 }, abort.signal)
  const rejected = expect(execution.result).rejects.toThrow('cancel owned')
  let drained = false
  void execution.drained.then(() => {
    drained = true
  })
  try {
    await entered.promise
    abort.abort(Error('cancel owned'))
    await rejected
    await Promise.resolve()
    expect(drained).toBe(false)
  } finally {
    held.cleanup = undefined
    release.resolve()
    await execution.drained
    await rm(temp, { recursive: true, force: true })
  }
  expect(drained).toBe(true)
})
