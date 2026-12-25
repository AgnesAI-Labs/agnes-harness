import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { SEAM_KINDS } from '@agnes/extension-api/seams'
import { buildRuntimeTarget, encodeRuntimeTargetArtifact } from '@agnes/plugin-runtime/host'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { matchesGenerationBuildInputs, sameGenerationCodeAndSources } from '../src/generation-equivalence.js'
import type { RuntimePluginSnapshot } from '../src/package-plugin-loader.js'
import { RuntimeGenerationSnapshotStore } from '../src/runtime-snapshots-generations.js'
import { generationResourcesDigest } from '../src/runtime-snapshots-resources.js'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    readdirSync: vi.fn(actual.readdirSync),
    renameSync: vi.fn(actual.renameSync),
    rmSync: vi.fn(actual.rmSync),
  }
})
const fs = await vi.importActual<typeof import('node:fs')>('node:fs')

const homes: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  vi.mocked(readdirSync).mockReset()
  vi.mocked(renameSync).mockReset()
  vi.mocked(rmSync).mockReset()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const SELECTIONS = Object.fromEntries(
  SEAM_KINDS.map((kind) => [kind, { provider: `${kind}-provider`, version: '1.0.0' }]),
)
const holder = (pid: number): string => JSON.stringify({ pid })
const HOUR_MS = 60 * 60_000

function publishReference(
  root: string,
  kind: 'sessions' | 'heads',
  key: string,
  generationId: string,
  damaged = false,
): string {
  const directory = join(root, kind)
  mkdirSync(directory, { recursive: true })
  const file = join(directory, `${createHash('sha256').update(key).digest('hex')}.json`)
  writeFileSync(
    file,
    damaged
      ? '{'
      : JSON.stringify({
          ...(kind === 'sessions'
            ? { sessionKey: key, formatVersion: 1, seams: [] }
            : { compositionKey: key }),
          generationId,
        }),
  )
  return file
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''])
  return child.pid
}

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'agh-generation-collect-'))
  homes.push(home)
  const store = new RuntimeGenerationSnapshotStore(home)
  const generation = (files: Record<string, string>, ageMs = 0): string => {
    const id = randomUUID(),
      directory = join(store.root, id)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(directory, name), bytes)
    const when = new Date(Date.now() - ageMs)
    utimesSync(directory, when, when)
    return id
  }
  return { store, generation }
}

describe('generation collection with unreadable owner metadata', () => {
  it('removes a torn generation whose recorded owner is gone', async () => {
    const { store, generation } = fixture()
    const id = generation({ 'generation.json': '{"id":', 'owner.json': holder(deadPid()) })
    expect(await store.collect(new Set())).toEqual([id])
  })

  it('keeps a torn generation whose recorded owner is alive', async () => {
    const { store, generation } = fixture()
    const id = generation({ 'generation.json': '{"id":', 'owner.json': holder(process.pid) })
    expect(await store.collect(new Set())).toEqual([])
    expect(existsSync(join(store.root, id))).toBe(true)
  })

  it('removes an ownerless torn generation only after the creation grace', async () => {
    const { store, generation } = fixture()
    const fresh = generation({ 'generation.json': '{"id":' })
    const stale = generation({ 'generation.json': '{"id":' }, 60 * 60_000)
    expect(await store.collect(new Set())).toEqual([stale])
    expect(existsSync(join(store.root, fresh))).toBe(true)
  })

  it('never removes a generation a session pin references', async () => {
    const { store, generation } = fixture()
    const id = generation({ 'generation.json': '{"id":' }, 60 * 60_000)
    store.pin('session-a', id, [])
    expect(await store.collect(new Set())).toEqual([])
  })
})

describe('generation claim batches', () => {
  const expiredClaim = (root: string, id: string) => join(root, `${id}.deleting-${Date.now() - HOUR_MS}-old`)

  it.each(['vacant', 'occupied'])(
    'protects an expired claim with a live owner when the destination is %s',
    async (destination) => {
      const { store, generation } = fixture()
      const owner = holder(process.pid)
      const id = generation({ 'owner.json': owner, 'generation.json': 'original' })
      const directory = join(store.root, id)
      renameSync(directory, expiredClaim(store.root, id))
      if (destination === 'occupied') mkdirSync(directory)

      expect(await store.collect(new Set())).toEqual([])
      if (destination === 'vacant') {
        expect(readdirSync(store.root)).toEqual([id])
        expect(readFileSync(join(directory, 'owner.json'), 'utf8')).toBe(owner)
      } else {
        expect(readdirSync(directory)).toEqual([])
        const claims = readdirSync(store.root).filter((name) => name.startsWith(`${id}.deleting-`))
        expect(claims).toHaveLength(1)
        const [claim] = claims
        if (!claim) throw new Error('The expired claim was lost')
        expect(readFileSync(join(store.root, claim, 'owner.json'), 'utf8')).toBe(owner)
        expect(readFileSync(join(store.root, claim, 'generation.json'), 'utf8')).toBe('original')
      }
    },
  )

  it('protects an unknown owner while collecting a dead owner in the same batch', async () => {
    const { store, generation } = fixture()
    const unknownOwner = JSON.stringify({ pid: process.pid, startId: 'unverifiable' })
    const unknown = generation({ 'owner.json': unknownOwner })
    const dead = generation({ 'owner.json': holder(deadPid()) })
    for (const id of [unknown, dead]) renameSync(join(store.root, id), expiredClaim(store.root, id))
    const collector = new RuntimeGenerationSnapshotStore(join(store.root, '..'), {
      liveness: {
        startId: 'collector',
        isRunning: async () => {
          throw new Error('process identity unavailable')
        },
      },
    })

    expect(await collector.collect(new Set())).toEqual([dead])
    expect(readdirSync(store.root)).toEqual([unknown])
    expect(readFileSync(join(store.root, unknown, 'owner.json'), 'utf8')).toBe(unknownOwner)
  })

  it('rechecks the owner record after probing an expired claim', async () => {
    const { store, generation } = fixture()
    const id = generation({ 'owner.json': JSON.stringify({ pid: deadPid(), startId: 'exited' }) })
    renameSync(join(store.root, id), expiredClaim(store.root, id))
    const liveOwner = holder(process.pid)
    const collector = new RuntimeGenerationSnapshotStore(join(store.root, '..'), {
      liveness: {
        startId: 'collector',
        isRunning: async () => {
          const claim = readdirSync(store.root).find((name) => name.startsWith(`${id}.deleting-`))
          if (!claim) throw new Error('The generation was not claimed')
          writeFileSync(join(store.root, claim, 'owner.json'), liveOwner)
          return false
        },
      },
    })

    expect(await collector.collect(new Set())).toEqual([])
    expect(readFileSync(join(store.root, id, 'owner.json'), 'utf8')).toBe(liveOwner)
  })

  it('honors both grace periods when recovering empty claims', async () => {
    const { store, generation } = fixture()
    const freshClaim = generation({}, HOUR_MS)
    const recent = join(store.root, `${freshClaim}.deleting-${Date.now()}-recent`)
    renameSync(join(store.root, freshClaim), recent)
    const freshDirectory = generation({})
    renameSync(join(store.root, freshDirectory), expiredClaim(store.root, freshDirectory))
    const stale = generation({}, HOUR_MS)
    renameSync(join(store.root, stale), expiredClaim(store.root, stale))

    expect(await store.collect(new Set())).toEqual([stale])
    expect(readdirSync(store.root).sort()).toEqual([freshDirectory, basename(recent)].sort())
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + HOUR_MS)
    expect([...(await store.collect(new Set()))].sort()).toEqual([freshClaim, freshDirectory].sort())
    expect(readdirSync(store.root)).toEqual([])
  })

  it('honors keep and permits explicitly retired owners when recovering expired claims', async () => {
    const { store, generation } = fixture()
    const id = generation({ 'owner.json': holder(process.pid) })
    const directory = join(store.root, id)
    const retired = new Set([id])
    renameSync(directory, expiredClaim(store.root, id))

    expect(await store.collect(new Set([id]), retired)).toEqual([])
    expect(readdirSync(store.root)).toEqual([id])
    renameSync(directory, expiredClaim(store.root, id))
    expect(await store.collect(new Set(), retired)).toEqual([id])
    expect(readdirSync(store.root)).toEqual([])
  })

  it('rereads both kinds of reference after the last claim in each batch', async () => {
    const { store, generation } = fixture()
    const owner = holder(deadPid())
    const ids = Array.from({ length: 9 }, () => generation({ 'owner.json': owner, 'generation.json': '{}' }))
    const claimed: string[] = []
    let restoredBeforeNextBatch = false
    vi.mocked(renameSync).mockImplementation((from, to) => {
      fs.renameSync(from, to)
      if (!String(to).includes('.deleting-')) return
      const id = basename(String(from))
      claimed.push(id)
      const [first] = claimed
      if (first && claimed.length === 2) publishReference(store.root, 'sessions', 'first-batch', first)
      if (first && claimed.length === 9) {
        restoredBeforeNextBatch = existsSync(join(store.root, first))
        publishReference(store.root, 'heads', 'next-batch', id)
      }
    })

    const removed = await store.collect(new Set())
    expect(restoredBeforeNextBatch).toBe(true)
    const kept = [store.session('first-batch')?.generationId, store.headId('next-batch')]
    expect(kept).toEqual([claimed[0], claimed[8]])
    expect([...removed].sort()).toEqual(ids.filter((id) => !kept.includes(id)).sort())
    expect(readdirSync(store.root).sort()).toEqual([...kept, 'heads', 'sessions'].sort())
  })

  it.each(['one store', 'separate instances'])(
    'counts each successful deletion once with concurrent collectors sharing %s',
    async (mode) => {
      const { store, generation } = fixture()
      const other = mode === 'one store' ? store : new RuntimeGenerationSnapshotStore(join(store.root, '..'))
      const owner = holder(deadPid())
      const first = generation({ 'owner.json': owner })
      const stale = generation({ 'owner.json': owner })
      renameSync(join(store.root, stale), expiredClaim(store.root, stale))
      const live = generation({ 'owner.json': holder(process.pid) })
      renameSync(join(store.root, live), expiredClaim(store.root, live))

      const results = await Promise.all([store.collect(new Set()), other.collect(new Set())])
      expect(results.flat().sort()).toEqual([first, stale].sort())
      expect(readdirSync(store.root)).toEqual([live])
      expect(readFileSync(join(store.root, live, 'owner.json'), 'utf8')).toBe(holder(process.pid))
      expect(await store.collect(new Set())).toEqual([])
    },
  )

  it.each(['damaged pin', 'unreadable heads directory'])(
    'restores the entire pending batch when it encounters %s',
    async (reason) => {
      const { store, generation } = fixture()
      const owner = holder(deadPid())
      const ids = Array.from({ length: 3 }, () =>
        generation({ 'owner.json': owner, 'generation.json': '{}' }),
      )
      const [stale] = ids
      if (!stale) throw new Error('The expired claim fixture was not created')
      renameSync(join(store.root, stale), expiredClaim(store.root, stale))
      const error = Object.assign(new Error('cannot list heads'), { code: 'EIO' })
      let damage: string | undefined
      let claims = 0
      vi.mocked(renameSync).mockImplementation((from, to) => {
        fs.renameSync(from, to)
        if (String(to).includes('.deleting-') && ++claims === 2) {
          if (reason === 'damaged pin')
            damage = publishReference(store.root, 'sessions', 'damaged', basename(String(from)), true)
          else
            vi.mocked(readdirSync).mockImplementation((path, options) => {
              if (path === join(store.root, 'heads')) throw error
              return fs.readdirSync(path, options)
            })
        }
      })

      const collecting = store.collect(new Set())
      if (reason === 'damaged pin') {
        await expect(collecting).resolves.toEqual([])
        if (!damage) throw new Error('The damaged pin was not published')
        expect(store.corruptEntries()).toEqual([expect.objectContaining({ file: damage })])
        rmSync(damage)
      } else {
        await expect(collecting).rejects.toBe(error)
        vi.mocked(readdirSync).mockReset()
      }
      expect(readdirSync(store.root).filter((name) => name.includes('.deleting-'))).toEqual([])
      expect(ids.map((id) => readFileSync(join(store.root, id, 'generation.json'), 'utf8'))).toEqual([
        '{}',
        '{}',
        '{}',
      ])
      vi.mocked(renameSync).mockReset()
      expect([...(await store.collect(new Set()))].sort()).toEqual(ids.sort())
    },
  )

  it('restores the pending batch and leaves later candidates for retry after a claim error', async () => {
    const { store, generation } = fixture()
    const owner = holder(deadPid())
    const ids = Array.from({ length: 3 }, () => generation({ 'owner.json': owner, 'generation.json': '{}' }))
    vi.mocked(renameSync)
      .mockImplementationOnce(fs.renameSync)
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('cannot claim generation'), { code: 'EIO' })
      })

    expect(await store.collect(new Set())).toEqual([])
    expect(readdirSync(store.root).sort()).toEqual([...ids].sort())
    expect([...(await store.collect(new Set()))].sort()).toEqual(ids.sort())
  })

  it('leaves a failed removal recoverable and restores every other pending claim', async () => {
    const { store, generation } = fixture()
    const owner = holder(deadPid())
    const ids = Array.from({ length: 3 }, () => generation({ 'owner.json': owner, 'generation.json': '{}' }))
    const error = Object.assign(new Error('cannot finish removing claim'), { code: 'EBUSY' })
    vi.mocked(rmSync).mockImplementationOnce((path) => {
      fs.rmSync(join(String(path), 'generation.json'))
      throw error
    })
    await expect(store.collect(new Set())).rejects.toBe(error)
    const left = readdirSync(store.root)
    const claims = left.filter((name) => name.includes('.deleting-'))
    expect(claims).toHaveLength(1)
    const [failedClaim] = claims
    if (!failedClaim) throw new Error('The partial claim was lost')
    expect(existsSync(join(store.root, failedClaim, 'owner.json'))).toBe(true)
    expect(left.filter((name) => !claims.includes(name)).sort()).toEqual(
      ids.filter((id) => !failedClaim.startsWith(id)).sort(),
    )
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + HOUR_MS)
    expect([...(await store.collect(new Set()))].sort()).toEqual(ids.sort())
  })

  it('leaves the claim intact when restoration would replace a new empty directory', async () => {
    const { store, generation } = fixture()
    const id = generation({ 'owner.json': holder(deadPid()), 'generation.json': 'original' })
    const original = join(store.root, id)
    let claim: string | undefined
    vi.mocked(renameSync).mockImplementationOnce((from, to) => {
      fs.renameSync(from, to)
      claim = String(to)
      mkdirSync(original, { mode: 0o700 })
      publishReference(store.root, 'sessions', 'in-flight', id)
    })

    expect(await store.collect(new Set())).toEqual([])
    expect(readdirSync(original)).toEqual([])
    if (!claim) throw new Error('The generation was not claimed')
    expect(readFileSync(join(claim, 'generation.json'), 'utf8')).toBe('original')
    rmSync(original, { recursive: true })
    expect(await store.collect(new Set())).toEqual([])
    expect(existsSync(original)).toBe(false)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + HOUR_MS)
    expect(await store.collect(new Set())).toEqual([])
    expect(readFileSync(join(original, 'generation.json'), 'utf8')).toBe('original')
    expect(readdirSync(store.root).sort()).toEqual([id, 'sessions'].sort())
  })
})

describe('durable composition head', () => {
  const target = (revision: string) =>
    buildRuntimeTarget({
      rows: [],
      resources: { mcp: [], skills: {} },
      resourceRevision: revision.repeat(64).slice(0, 64),
      compositeRevision: 'b'.repeat(64),
    })
  const create = (store: RuntimeGenerationSnapshotStore, revision: string) =>
    store.create(target(revision), [], 'compat', [], undefined, { formatVersion: 1, selections: SELECTIONS })
  const expected = (revision: string) => ({
    artifactDigest: encodeRuntimeTargetArtifact(target(revision)).digest,
    compatibility: 'compat',
    packages: [],
    seams: { formatVersion: 1 as const, selections: SELECTIONS },
  })

  it('lets a later worker reuse the recorded head only for identical inputs', async () => {
    const { store } = fixture()
    const snapshot = create(store, 'a')
    store.setHead('composition-a', snapshot.id)
    const later = new RuntimeGenerationSnapshotStore(join(store.root, '..'))
    expect(later.reusableHead('composition-a', expected('a'))?.id).toBe(snapshot.id)
    expect(later.reusableHead('composition-a', expected('c'))).toBeUndefined()
    expect(later.reusableHead('composition-a', { ...expected('a'), compatibility: 'other' })).toBeUndefined()
    expect(later.reusableHead('composition-b', expected('a'))).toBeUndefined()
  })

  it('keeps a head generation after its creator is gone and ignores an unreadable pointer', async () => {
    const { store } = fixture()
    const snapshot = create(store, 'a')
    store.setHead('composition-a', snapshot.id)
    // A worker in another process: nothing here created or keeps the generation.
    const other = new RuntimeGenerationSnapshotStore(join(store.root, '..'))
    writeFileSync(join(store.root, snapshot.id, 'owner.json'), holder(deadPid()))
    const adopters = join(store.root, snapshot.id, 'adopters')
    for (const name of readdirSync(adopters)) writeFileSync(join(adopters, name), holder(deadPid()))
    expect(await other.collect(new Set())).toEqual([])
    const next = create(store, 'c')
    store.setHead('composition-a', next.id)
    expect(await other.collect(new Set())).toEqual([snapshot.id])
    publishReference(store.root, 'heads', 'composition-a', next.id, true)
    expect(other.reusableHead('composition-a', expected('c'))).toBeUndefined()
  })

  it('keeps a reused head generation for its adopter after the creator publishes a newer head and closes', async () => {
    const { store } = fixture()
    const home = join(store.root, '..')
    const adopter = new RuntimeGenerationSnapshotStore(home)
    const shared = create(store, 'a')
    store.setHead('composition-a', shared.id)
    expect(adopter.reusableHead('composition-a', expected('a'))?.id).toBe(shared.id)
    const newer = create(store, 'c')
    store.setHead('composition-a', newer.id)
    // The creator closes with nothing of its own to keep; the adopter has no session pin yet.
    expect(await store.collect(new Set())).toEqual([])
    expect(adopter.pin('session-a', shared.id, []).generationId).toBe(shared.id)
    adopter.releaseSession('session-a')
    expect(await adopter.collect(new Set([shared.id]))).toEqual([])
    // Once the creator is gone and the adopter lets go, the generation is reclaimed.
    writeFileSync(join(store.root, shared.id, 'owner.json'), holder(deadPid()))
    expect(await adopter.collect(new Set())).toEqual([shared.id])
  })

  it('ignores an adopter whose process is gone', async () => {
    const { store } = fixture()
    const adopter = new RuntimeGenerationSnapshotStore(join(store.root, '..'))
    const shared = create(store, 'a')
    store.setHead('composition-a', shared.id)
    expect(adopter.reusableHead('composition-a', expected('a'))?.id).toBe(shared.id)
    const newer = create(store, 'c')
    store.setHead('composition-a', newer.id)
    const adopters = join(store.root, shared.id, 'adopters')
    for (const name of readdirSync(adopters)) writeFileSync(join(adopters, name), holder(deadPid()))
    expect(await store.collect(new Set())).toEqual([shared.id])
  })
})

describe('reusing an identical generation for a publication', () => {
  const target = (revision: string) =>
    buildRuntimeTarget({
      rows: [],
      resources: { mcp: [], skills: {} },
      resourceRevision: revision.repeat(64).slice(0, 64),
      compositeRevision: 'b'.repeat(64),
    })
  const seams = { formatVersion: 1 as const, selections: SELECTIONS }
  const resources = { data: { rows: [] }, directories: [] }
  const create = (store: RuntimeGenerationSnapshotStore, revision: string) =>
    store.create(target(revision), [], 'compat', [{ id: 'pkg', version: '1.0.0' }], resources, seams)
  const expected = (revision: string) => ({
    artifactDigest: encodeRuntimeTargetArtifact(target(revision)).digest,
    compatibility: 'compat',
    packages: [{ id: 'pkg', version: '1.0.0' }],
    resourcesDigest: generationResourcesDigest(resources),
    seams,
  })
  /** A worker that boots on a snapshot of its own target replaces the previous worker's head. */
  const restarted = (home: string, previous: string) => {
    const worker = new RuntimeGenerationSnapshotStore(home)
    const boot = create(worker, 'c')
    worker.setHead('composition-a', boot.id)
    expect(worker.headId('composition-a')).not.toBe(previous)
    return worker
  }

  it('takes the head it replaced when the publication matches it, and adopts it', () => {
    const { store } = fixture()
    const previous = create(store, 'a')
    store.setHead('composition-a', previous.id)
    const worker = restarted(join(store.root, '..'), previous.id)
    const reused = worker.reusableGeneration('composition-a', expected('a'), new Set())
    expect(reused?.id).toBe(previous.id)
    expect(matchesGenerationBuildInputs(previous, expected('a'))).toBe(true)
    expect(sameGenerationCodeAndSources(previous, { ...previous, id: 'another-id' })).toBe(true)
    const source: RuntimePluginSnapshot = {
      snapshot: {
        packageId: 'pkg',
        snapshotId: 'other-source',
        directory: '/synthetic',
        version: '1.0.0',
        profile: 'local-dev',
        integrity: 'sha256-source',
        treeIntegrity: 'tree',
        capabilityHash: 'capabilities',
        contributions: [],
      },
      generation: 1,
      trusted: true,
    }
    const changedSources = { ...previous, sources: [source] }
    expect(matchesGenerationBuildInputs(changedSources, expected('a'))).toBe(false)
    expect(sameGenerationCodeAndSources(previous, changedSources)).toBe(false)
    expect(matchesGenerationBuildInputs(changedSources, { ...expected('a'), sources: [source] })).toBe(true)
    expect(
      matchesGenerationBuildInputs(changedSources, {
        ...expected('a'),
        sources: [
          { ...source, snapshot: { ...source.snapshot, source: { type: 'file', ref: 'file:./new' } } },
        ],
      }),
    ).toBe(false)
    expect(
      sameGenerationCodeAndSources(changedSources, {
        ...changedSources,
        sources: [{ ...source, snapshot: { ...source.snapshot, directory: '/archive' } }],
      }),
    ).toBe(true)
    expect(readdirSync(join(store.root, previous.id, 'adopters'))).toHaveLength(2)
  })

  it('takes a generation a session pin names', () => {
    const { store } = fixture()
    const pinned = create(store, 'a')
    store.pin('session-a', pinned.id, [])
    const worker = restarted(join(store.root, '..'), pinned.id)
    expect(worker.reusableGeneration('composition-a', expected('a'), new Set())?.id).toBe(pinned.id)
    // The caller already runs it: a publication must not take over that generation's identity.
    expect(worker.reusableGeneration('composition-a', expected('a'), new Set([pinned.id]))).toBeUndefined()
  })

  it.each([
    ['target digest', { artifactDigest: expected('d').artifactDigest }],
    ['compatibility', { compatibility: 'other' }],
    ['package list', { packages: [{ id: 'pkg', version: '1.0.1' }] }],
    ['resources digest', { resourcesDigest: generationResourcesDigest({ data: {}, directories: [] }) }],
    ['seam selections', { seams: { ...seams, selections: { ...SELECTIONS, approval: { provider: 'x' } } } }],
  ])('snapshots afresh when the recorded %s does not match', (_field, change) => {
    const { store } = fixture()
    const previous = create(store, 'a')
    store.setHead('composition-a', previous.id)
    const worker = restarted(join(store.root, '..'), previous.id)
    expect(
      worker.reusableGeneration('composition-a', { ...expected('a'), ...change }, new Set()),
    ).toBeUndefined()
    expect(worker.reusableGeneration('composition-a', expected('a'), new Set())?.id).toBe(previous.id)
  })

  it('skips a candidate with accepted live configuration or a damaged record, without adopting it', () => {
    const { store } = fixture()
    const configured = create(store, 'a')
    store.saveLiveConfig(configured.id, encodeRuntimeTargetArtifact(target('a')))
    store.pin('session-a', configured.id, [])
    const damaged = create(store, 'a')
    store.pin('session-b', damaged.id, [])
    writeFileSync(join(store.root, damaged.id, 'resources', 'resources.json'), '{}')
    const worker = restarted(join(store.root, '..'), damaged.id)
    expect(worker.reusableGeneration('composition-a', expected('a'), new Set())).toBeUndefined()
    for (const id of [configured.id, damaged.id])
      expect(readdirSync(join(store.root, id, 'adopters'))).toHaveLength(1)
    const intact = create(store, 'a')
    store.pin('session-c', intact.id, [])
    expect(worker.reusableGeneration('composition-a', expected('a'), new Set())?.id).toBe(intact.id)
  })
})

/**
 * Two stores over one profile stand in for two processes. The collector's liveness probe is the stop
 * point: it answers "gone" for the recorded adopter, but only when the test opens the numbered gate, so
 * the other store acts exactly between the collector's checks and its delete.
 */
describe('adopt, pin and collect across stores', () => {
  const target = (revision: string) =>
    buildRuntimeTarget({
      rows: [],
      resources: { mcp: [], skills: {} },
      resourceRevision: revision.repeat(64).slice(0, 64),
      compositeRevision: 'b'.repeat(64),
    })
  const seams = { formatVersion: 1 as const, selections: SELECTIONS }
  const create = (store: RuntimeGenerationSnapshotStore, revision: string) =>
    store.create(target(revision), [], 'compat', [], undefined, seams)
  const expected = (revision: string) => ({
    artifactDigest: encodeRuntimeTargetArtifact(target(revision)).digest,
    compatibility: 'compat',
    packages: [],
    seams,
  })

  function scenario() {
    const home = mkdtempSync(join(tmpdir(), 'agh-generation-race-'))
    homes.push(home)
    const stops = new Map<
      number,
      { reached: Promise<void>; open: () => void; mark: () => void; gate: Promise<void> }
    >()
    const stop = (turn: number) => {
      let entry = stops.get(turn)
      if (!entry) {
        let mark!: () => void, open!: () => void
        const reached = new Promise<void>((resolve) => (mark = resolve))
        const gate = new Promise<void>((resolve) => (open = resolve))
        entry = { reached, gate, mark, open }
        stops.set(turn, entry)
      }
      return entry
    }
    let probes = 0
    const collector = new RuntimeGenerationSnapshotStore(home, {
      liveness: {
        startId: 'collector',
        isRunning: async (_pid, startId) => {
          if (startId === 'collector') return true
          const entry = stop(++probes)
          entry.mark()
          await entry.gate
          return false
        },
      },
    })
    const worker = new RuntimeGenerationSnapshotStore(home)
    const old = create(worker, 'a')
    // The generation's creator is gone; the only record left is an adopter the collector must probe.
    writeFileSync(join(worker.root, old.id, 'owner.json'), holder(deadPid()))
    const adopters = join(worker.root, old.id, 'adopters')
    for (const name of readdirSync(adopters))
      writeFileSync(join(adopters, name), JSON.stringify({ pid: deadPid(), startId: 'gone' }))
    // The composition's head has moved on, so nothing references the old generation at the first scan.
    const newer = create(worker, 'c')
    worker.setHead('composition-a', newer.id)
    return { worker, collector, old, newer, stop }
  }

  it.each(['the collector', 'another store'])(
    'keeps a generation adopted by %s after the first holder check',
    async (mode) => {
      const { worker, collector, old, newer, stop } = scenario()
      const adopter =
        mode === 'the collector' ? collector : new RuntimeGenerationSnapshotStore(join(worker.root, '..'))
      const collecting = collector.collect(new Set())
      await stop(1).reached
      // The head returns to the old generation long enough for the adopter to bind it.
      worker.setHead('composition-a', old.id)
      expect(adopter.reusableHead('composition-a', expected('a'))?.id).toBe(old.id)
      worker.setHead('composition-a', newer.id)
      // Whether the verdict probes the dead adopter again depends on which adopter it meets first.
      stop(1).open()
      stop(2).open()
      expect(await collecting).toEqual([])
      expect(worker.read(old.id).id).toBe(old.id)
    },
  )

  it('keeps a generation another worker pinned after the collector checked it', async () => {
    const { worker, collector, old, stop } = scenario()
    const collecting = collector.collect(new Set())
    await stop(1).reached
    const loop = { id: 'loop', version: '1.0.0' }
    worker.pin('session-a', old.id, [], loop)
    stop(1).open()
    stop(2).open()
    expect(await collecting).toEqual([])
    expect(worker.session('session-a')).toMatchObject({ generationId: old.id, loop })
    expect(worker.read(old.id).id).toBe(old.id)
  })

  it.each(['sessions', 'heads'] as const)(
    'keeps a claimed generation when an in-flight writer publishes to %s during the holder probe',
    async (kind) => {
      const { worker, collector, old, stop } = scenario()
      const collecting = collector.collect(new Set())
      await stop(1).reached
      stop(1).open()
      await stop(2).reached
      // The writer already checked the generation before the rename and is about to confirm it.
      publishReference(worker.root, kind, 'in-flight', old.id)
      stop(2).open()
      expect(await collecting).toEqual([])
      expect(worker.read(old.id).id).toBe(old.id)
    },
  )

  it('keeps a claimed generation when an adopter record arrives during the final holder probe', async () => {
    const { worker, collector, old, stop } = scenario()
    const collecting = collector.collect(new Set())
    await stop(1).reached
    stop(1).open()
    await stop(2).reached
    const claim = readdirSync(worker.root).find((name) => name.startsWith(`${old.id}.deleting-`))
    if (!claim) throw new Error('The generation was not claimed')
    writeFileSync(join(worker.root, claim, 'adopters', 'new-holder'), holder(process.pid))
    stop(2).open()
    expect(await collecting).toEqual([])
    expect(worker.read(old.id).id).toBe(old.id)
  })

  it('refuses every new reference once the generation is claimed, and removes it', async () => {
    const { worker, collector, old, stop } = scenario()
    const collecting = collector.collect(new Set())
    await stop(1).reached
    stop(1).open()
    // The claim is made; the verdict (second probe) has not been reached.
    await stop(2).reached
    expect(() => worker.pin('session-a', old.id, [], { id: 'loop', version: '1.0.0' })).toThrow(
      'E_GENERATION_SNAPSHOT_MISSING',
    )
    expect(worker.session('session-a')).toBeUndefined()
    expect(() => worker.setHead('composition-b', old.id)).toThrow('E_GENERATION_SNAPSHOT_MISSING')
    expect(worker.headId('composition-b')).toBeUndefined()
    expect(
      new RuntimeGenerationSnapshotStore(join(worker.root, '..')).reusableHead(
        'composition-a',
        expected('a'),
      ),
    ).toBeUndefined()
    stop(2).open()
    expect(await collecting).toEqual([old.id])
    expect(existsSync(join(worker.root, old.id))).toBe(false)
  })

  it('keeps a generation a publication reused after the collector checked it', async () => {
    const { worker, collector, old, newer, stop } = scenario()
    // This worker once recorded the old generation as its head, so a publication may take it again.
    worker.setHead('composition-a', old.id)
    worker.setHead('composition-a', newer.id)
    const collecting = collector.collect(new Set())
    await stop(1).reached
    expect(worker.reusableGeneration('composition-a', expected('a'), new Set())?.id).toBe(old.id)
    stop(1).open()
    stop(2).open()
    expect(await collecting).toEqual([])
    expect(worker.read(old.id).id).toBe(old.id)
  })

  it('reuses nothing once the generation is claimed', async () => {
    const { worker, collector, old, newer, stop } = scenario()
    worker.setHead('composition-a', old.id)
    worker.setHead('composition-a', newer.id)
    const collecting = collector.collect(new Set())
    await stop(1).reached
    stop(1).open()
    await stop(2).reached
    expect(worker.reusableGeneration('composition-a', expected('a'), new Set())).toBeUndefined()
    stop(2).open()
    expect(await collecting).toEqual([old.id])
    expect(existsSync(join(worker.root, old.id))).toBe(false)
  })
})
