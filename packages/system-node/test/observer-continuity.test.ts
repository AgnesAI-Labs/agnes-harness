import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { hasPrivateDaclSync } from '../src/index.js'
import { openObserverContinuityStore } from '../src/observer-continuity.js'

it('atomically preserves isolated private witnesses across reopen and refuses unsafe keys/symlinks/cancellation', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'observer-store-'))
  const signal = new AbortController().signal
  try {
    const root = join(temp, 'registry')
    const store = await openObserverContinuityStore({ root }, signal)
    const key = 'a'.repeat(64)
    expect(await store.read(key, signal)).toBeUndefined()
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
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
