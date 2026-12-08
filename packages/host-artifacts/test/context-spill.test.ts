import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { expect, it } from 'vitest'
import { createLocalArtifactReadStore } from '../src/artifact-read-store.js'
import { collectContextSpills, createContextSpillStore } from '../src/context-spill.js'

function latch() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

it('keeps private holds recoverable, checks expiry under the publishing lock and protects every holder of a digest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-spill-'))
  const path = join(dir, 'sessions.db')
  const storage = createSqliteStorage({ file: path })
  const ledger = new DatabaseSync(path)
  let now = 10
  const store = () => createContextSpillStore(dir, () => now)
  const scope = { session: 's', incarnation: 'start', lane: 'main', resultId: 'row', effectId: 'effect' }
  try {
    const producer = store()
    const candidate = await producer.stage(
      { session: 's', incarnation: 'start', lane: 'main', effectId: 'effect' },
      'same',
      5,
    )
    await expect(producer.publish([candidate], async () => true)).rejects.toThrow('final receipt')
    const first = await store().stage(scope, 'same', 5)
    const other = await store().stage({ ...scope, effectId: 'other' }, 'same', 30)
    const ref = { sha256: first.objectSha, size: first.size, mime: 'text/plain' }
    const publicStore = createLocalArtifactReadStore({ dataDir: dir, maxArtifactBytes: 100 })
    await expect(publicStore.get(ref, new AbortController().signal)).rejects.toThrow()
    expect(await store().approval({ ...scope, ref })).toBeUndefined()
    const publicPath = join(dir, 'artifacts', 'sha256', ref.sha256.slice(0, 2))
    mkdirSync(publicPath, { recursive: true })
    writeFileSync(join(publicPath, ref.sha256), 'same')
    expect(Buffer.from(await publicStore.get(ref, new AbortController().signal)).toString()).toBe('same')
    now = 20
    await expect(store().publish([first], async () => true)).rejects.toThrow('expired')
    expect(await collectContextSpills(dir, ledger, now)).toBe(0)
    const recovered = store()
    const acquired = latch(),
      resume = latch()
    const writing = recovered.publish([other], async () => {
      const evidence = await recovered.approval({ ...other, ref })
      expect(evidence?.current()).toBe(true)
      acquired.resolve()
      await resume.promise
      throw new Error('commit rolled back')
    })
    await acquired.promise
    now = 50
    let gcFinished = false
    const collecting = collectContextSpills(dir, ledger, now).then((n) => {
      gcFinished = true
      return n
    })
    await Promise.resolve()
    expect(gcFinished).toBe(false)
    resume.resolve()
    await expect(writing).rejects.toThrow('rolled back')
    expect(await collecting).toBe(1)
    expect(Buffer.from(await publicStore.get(ref, new AbortController().signal)).toString()).toBe('same')
    await expect(recovered.publish([other], async () => true)).rejects.toThrow('expired')
    const content = [{ type: 'text' as const, text: 'z'.repeat(9000) }]
    const receipt = {
      id: scope.resultId,
      type: 'tool/result' as const,
      actor: { id: 'worker', role: 'system', org: 'test', deptPath: [], attrs: {} },
      origin: 'tool:read',
      trust: 'untrusted' as const,
      data: { content },
    }
    await recovered.approval.withSettlement!(scope, receipt, async () => {
      const data = receipt.data as { artifactRefs?: (typeof ref)[] }
      if (data.artifactRefs) {
        const approval = await recovered.approval({ ...scope, ref: data.artifactRefs[0]! })
        now += 100000
        approval!.current()
      }
    })
    expect(receipt.data.content).toEqual([
      { type: 'text', text: '[Tool output unavailable after its staging hold expired.]' },
    ])
  } finally {
    ledger.close()
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('enforces raw, effect and total object quotas even while expired objects await GC', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-spill-quota-'))
  let now = 0
  const limits = { objectBytes: 8, storedBytes: 12, effectBytes: 10, effectHolds: 2, holds: 4 }
  const store = createContextSpillStore(dir, () => now, limits)
  const scope = { session: 's', incarnation: 'i', lane: 'm', effectId: 'one' }
  try {
    await expect(store.stage(scope, '九'.repeat(3))).rejects.toThrow('object quota')
    const raw = await store.stage(scope, '01234567', 1)
    expect(await store.stage(scope, '01234567', 1)).toEqual(raw)
    await expect(store.stage(scope, 'x')).rejects.toThrow('effect capture quota')
    await expect(store.stage({ ...scope, resultId: 'r' }, '123')).rejects.toThrow('hold quota')
    await store.stage({ ...scope, effectId: 'two' }, 'abcd', 1)
    now = 2
    await expect(store.stage({ ...scope, effectId: 'three' }, 'z')).rejects.toThrow('store quota')
    const shared = await store.stage({ ...scope, effectId: 'three' }, 'abcd')
    expect(shared.size).toBe(4)
    await expect(store.publish([shared], async () => true)).rejects.toThrow('final receipt')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
