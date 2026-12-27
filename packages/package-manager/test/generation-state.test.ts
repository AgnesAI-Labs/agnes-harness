import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { SEAM_KINDS } from '@agnes/extension-api/seams'
import { buildRuntimeTarget } from '@agnes/plugin-runtime/host'
import { renameWriteThrough } from '@agnes/system-node'
import * as ownerLock from '@agnes/system-node/owner-lock'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadPackagePlugins } from '../src/package-plugin-loader.js'
import {
  DurableStateError,
  type PinnedSeam,
  type ProcessLiveness,
  RuntimeGenerationSnapshotStore,
} from '../src/runtime-snapshots-generations.js'
import * as sources from '../src/sources.js'
import { hashDirectory } from '../src/sources.js'
import {
  invalidatePackageVerification,
  verifiedDirectoryDigest,
  withoutPackageVerification,
  withPackageVerification,
} from '../src/verification-operation.js'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, copyFileSync: vi.fn(actual.copyFileSync) }
})
vi.mock('@agnes/system-node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agnes/system-node')>()
  return { ...actual, renameWriteThrough: vi.fn(actual.renameWriteThrough) }
})

const { copyFileSync: realCopyFileSync } = await vi.importActual<typeof import('node:fs')>('node:fs')
const { renameWriteThrough: realRenameWriteThrough } =
  await vi.importActual<typeof import('@agnes/system-node')>('@agnes/system-node')

const homes: string[] = []
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.mocked(copyFileSync).mockImplementation(realCopyFileSync)
  vi.mocked(renameWriteThrough).mockReset()
  invalidatePackageVerification()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const SELECTIONS = Object.fromEntries(
  SEAM_KINDS.map((kind) => [kind, { provider: `${kind}-provider`, version: '1.0.0' }]),
)
const SEAMS = { formatVersion: 1 as const, selections: SELECTIONS }
const PINS: readonly PinnedSeam[] = [
  {
    kind: 'approval',
    provider: 'approval-provider',
    version: '1.0.0',
    sourcePackage: 'p',
    integrity: 'sha512-x',
  },
]
const digest = (key: string) => createHash('sha256').update(key).digest('hex')

function fixture(options: { liveness?: ProcessLiveness } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'agh-generation-state-'))
  homes.push(home)
  const store = new RuntimeGenerationSnapshotStore(home, options)
  const target = buildRuntimeTarget({
    rows: [],
    resources: { mcp: [], skills: {} },
    resourceRevision: 'a'.repeat(64),
    compositeRevision: 'b'.repeat(64),
  })
  const generation = () => store.create(target, [], 'compat', [], undefined, SEAMS)
  const pinFile = (key: string) => join(store.root, 'sessions', `${digest(key)}.json`)
  return { home, store, target, generation, pinFile }
}

const messageOf = (action: () => unknown): string => {
  try {
    action()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  return ''
}

describe('session pin shape gate', () => {
  it('lists a pin whose content names another key as a located corruption, never as undefined', async () => {
    const { store, generation, pinFile } = fixture()
    const snapshot = generation()
    store.pin('healthy', snapshot.id, PINS)
    mkdirSync(join(store.root, 'sessions'), { recursive: true })
    writeFileSync(
      pinFile('original-key'),
      JSON.stringify({
        formatVersion: 1,
        sessionKey: 'different-key',
        generationId: randomUUID(),
        seams: [],
      }),
    )
    const pins = store.sessions()
    expect(pins.map((pin) => pin.sessionKey)).toEqual(['healthy'])
    expect(pins.every((pin) => pin !== undefined)).toBe(true)
    expect(store.corruptEntries().map((entry) => entry.file)).toEqual([pinFile('original-key')])
    await expect(store.collect(new Set())).resolves.toEqual([])
    expect(existsSync(join(store.root, snapshot.id))).toBe(true)
  })

  it('scans pins and heads afresh so a damaged head is located like a damaged pin', () => {
    const { store, generation, pinFile } = fixture()
    store.pin('healthy', generation().id, PINS)
    expect(store.scanDamage()).toEqual([])
    mkdirSync(join(store.root, 'heads'), { recursive: true })
    const head = join(store.root, 'heads', `${digest('composition')}.json`)
    writeFileSync(head, '{')
    writeFileSync(pinFile('torn'), '{')
    expect(
      store
        .scanDamage()
        .map((entry) => entry.file)
        .sort(),
    ).toEqual([head, pinFile('torn')].sort())
    rmSync(head)
    rmSync(pinFile('torn'))
    expect(store.scanDamage()).toEqual([])
  })

  it.each([
    ['null', 'null'],
    ['no seams', JSON.stringify({ formatVersion: 1, sessionKey: 'k', generationId: randomUUID() })],
    [
      'non-array seams',
      JSON.stringify({ formatVersion: 1, sessionKey: 'k', generationId: randomUUID(), seams: {} }),
    ],
    [
      'null seam element',
      JSON.stringify({ formatVersion: 1, sessionKey: 'k', generationId: randomUUID(), seams: [null] }),
    ],
    ['no format', JSON.stringify({ sessionKey: 'k', generationId: randomUUID(), seams: [] })],
    [
      'bad generation id',
      JSON.stringify({ formatVersion: 1, sessionKey: 'k', generationId: '../x', seams: [] }),
    ],
    [
      'bad loop',
      JSON.stringify({ formatVersion: 1, sessionKey: 'k', generationId: randomUUID(), seams: [], loop: 3 }),
    ],
    ['not json', '{'],
  ])(
    'refuses a damaged pin (%s) with a file-located integrity error and keeps the file',
    (_name, content) => {
      const { store, pinFile } = fixture()
      mkdirSync(join(store.root, 'sessions'), { recursive: true })
      writeFileSync(pinFile('k'), content)
      let caught: unknown
      try {
        store.session('k')
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DurableStateError)
      expect((caught as DurableStateError).code).toBe('E_GENERATION_INTEGRITY')
      expect((caught as DurableStateError).file).toBe(pinFile('k'))
      expect(readFileSync(pinFile('k'), 'utf8')).toBe(content)
      expect(store.sessions()).toEqual([])
      expect(store.corruptEntries()).toHaveLength(1)
    },
  )

  it('keeps a newer-format pin distinct from damage and keeps its generation', async () => {
    const { store, generation, pinFile } = fixture()
    const snapshot = generation()
    mkdirSync(join(store.root, 'sessions'), { recursive: true })
    writeFileSync(
      pinFile('future'),
      JSON.stringify({ formatVersion: 99, sessionKey: 'future', generationId: snapshot.id, extra: 1 }),
    )
    expect(messageOf(() => store.session('future'))).toContain('E_GENERATION_PIN_NEWER')
    expect(store.sessions().map((pin) => pin.generationId)).toEqual([snapshot.id])
    expect(store.corruptEntries()).toEqual([])
    expect(await store.collect(new Set())).toEqual([])
    expect(existsSync(join(store.root, snapshot.id))).toBe(true)
  })

  it('round-trips a valid pin including its loop and resources digest', async () => {
    const { store, generation } = fixture()
    const snapshot = generation()
    store.pin('s', snapshot.id, PINS)
    await store.recordLoop('s', { id: 'loop', version: '1.0.0' })
    expect(store.session('s')).toMatchObject({ generationId: snapshot.id, seams: PINS, loop: { id: 'loop' } })
  })
})

describe('generation record shape gate', () => {
  it.each(['sync', 'cooperative'] as const)(
    'keeps reads equally strict for private resources after %s creation',
    async (mode) => {
      const { home, store, target } = fixture()
      const resources = join(home, 'resource-source')
      mkdirSync(resources)
      writeFileSync(join(resources, 'content.txt'), 'original')
      const snapshot = await store[mode === 'sync' ? 'create' : 'createAsync'](
        target,
        [],
        'compat',
        [],
        { data: { name: 'fixture' }, directories: [resources] },
        SEAMS,
      )
      await withPackageVerification(async () => {
        expect(await store.readAsync(snapshot.id)).toEqual(store.read(snapshot.id))
      })
      const file = join(store.root, snapshot.id, 'resources', '0', 'content.txt')
      const before = statSync(file)
      writeFileSync(file, 'modified')
      utimesSync(file, before.atime, before.mtime)
      // Listing historical ownership is not an archive-health verdict or executable source.
      expect(store.describe(snapshot.id)).toEqual({ id: snapshot.id, packages: snapshot.packages })
      await withPackageVerification(async () => {
        expect(() => store.read(snapshot.id)).toThrow('E_GENERATION_RESOURCE_MISSING')
        await expect(store.readAsync(snapshot.id)).rejects.toThrow('E_GENERATION_RESOURCE_MISSING')
      })
      writeFileSync(file, 'original')
      await withPackageVerification(async () => {
        expect(await store.readAsync(snapshot.id)).toEqual(snapshot)
        await withoutPackageVerification(async () => {
          writeFileSync(file, 'modified')
        })
        await expect(store.readAsync(snapshot.id)).rejects.toThrow('E_GENERATION_RESOURCE_MISSING')
      })
    },
  )

  const corrupted = (mutate: (record: Record<string, unknown>) => unknown) => {
    const { store, generation } = fixture()
    const snapshot = generation()
    const file = join(store.root, snapshot.id, 'generation.json')
    const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    writeFileSync(file, JSON.stringify(mutate(record)))
    expect(() => store.describe(snapshot.id)).toThrow()
    let caught: unknown
    try {
      store.read(snapshot.id)
    } catch (error) {
      caught = error
    }
    return { caught, file }
  }

  it.each([
    ['null record', () => null],
    ['null package', (record: Record<string, unknown>) => ({ ...record, packages: [null] })],
    ['null source', (record: Record<string, unknown>) => ({ ...record, sources: [null] })],
    [
      'untrusted source',
      (record: Record<string, unknown>) => ({ ...record, sources: [{ trusted: false, snapshot: {} }] }),
    ],
    [
      'empty seam selections',
      (record: Record<string, unknown>) => ({ ...record, seams: { formatVersion: 1, selections: {} } }),
    ],
    [
      'one seam kind missing',
      (record: Record<string, unknown>) => ({
        ...record,
        seams: { formatVersion: 1, selections: { ...SELECTIONS, approval: undefined } },
      }),
    ],
    ['bad artifact', (record: Record<string, unknown>) => ({ ...record, artifact: 7 })],
  ])('reports %s as a located integrity error', (_name, mutate) => {
    const { caught, file } = corrupted(mutate as never)
    expect(caught).toBeInstanceOf(DurableStateError)
    expect((caught as DurableStateError).code).toBe('E_GENERATION_INTEGRITY')
    expect((caught as DurableStateError).file).toBe(file)
  })

  it('still refuses a newer snapshot as newer, not corrupt', () => {
    const { caught } = corrupted((record) => ({ ...record, version: 99 }))
    expect((caught as Error).message).toContain('E_GENERATION_SNAPSHOT_NEWER')
  })
})

describe('pin read-modify-write', () => {
  it('checks the expected generation under the pin lock before filling a missing loop', async () => {
    const { store, generation, pinFile } = fixture()
    const expected = generation().id
    const winner = store.pin('s', generation().id, PINS)
    const loop = { id: 'loop', version: '1.0.0' }
    const before = readFileSync(pinFile('s'), 'utf8')
    await expect(store.recordLoop('s', loop, expected)).rejects.toThrow('E_GENERATION_BINDING_CONFLICT')
    expect(readFileSync(pinFile('s'), 'utf8')).toBe(before)
    await store.recordLoop('s', loop, winner.generationId)
    expect(store.session('s')).toEqual({ ...winner, loop })
  })

  it('keeps the loop and resources digest across successive writers', async () => {
    const { store, generation, pinFile } = fixture()
    const snapshot = generation()
    store.pin('s', snapshot.id, PINS)
    const other = new RuntimeGenerationSnapshotStore(join(store.root, '..'))
    await store.recordLoop('s', { id: 'loop', version: '1.0.0' })
    const pinned = other.pinSessionResources('s', { data: { a: 1 }, directories: [] })
    const before = statSync(pinFile('s'))
    await store.recordLoop('s', { id: 'loop', version: '1.0.0' })
    expect(statSync(pinFile('s'))).toMatchObject({
      dev: before.dev,
      ino: before.ino,
      mtimeMs: before.mtimeMs,
    })
    await expect(store.recordLoop('s', { id: 'loop', version: '2.0.0' })).rejects.toThrow(
      'E_GENERATION_LOOP_INCOMPATIBLE',
    )
    expect(store.session('s')).toMatchObject({ loop: { id: 'loop' }, resourcesDigest: expect.any(String) })
    expect(other.sessionResources('s')).toEqual(pinned)
    expect(readdirSync(join(store.root, 'sessions')).filter((name) => name.endsWith('.lock'))).toEqual([])
  })

  it.each(['1.0.0', '2.0.0'])('rereads the pin when a second store records version %s', async (version) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const { home, store, generation, pinFile } = fixture()
    const other = new RuntimeGenerationSnapshotStore(home, { lockWaitMs: 125 })
    const loop = { id: 'loop', version: '1.0.0' }
    store.pin('s', generation().id, PINS)
    let allowPublish!: () => void
    const publish = new Promise<void>((resolve) => {
      allowPublish = resolve
    })
    vi.mocked(renameWriteThrough).mockImplementationOnce(async (from, to) => {
      await publish
      await realRenameWriteThrough(from, to)
    })

    const first = store.recordLoop('s', loop)
    const filesWhileWriting = readdirSync(join(store.root, 'sessions'))
    const second = other.recordLoop('s', { ...loop, version })
    const settled = Promise.allSettled([first, second])
    queueMicrotask(allowPublish)
    await first
    await vi.runAllTimersAsync()

    // The uncontended writer already staged the pin before yielding to its async publication.
    expect(filesWhileWriting).toEqual(
      expect.arrayContaining([basename(pinFile('s')), `${basename(pinFile('s'))}.lock`]),
    )
    expect(filesWhileWriting.filter((file) => file.endsWith('.tmp'))).toHaveLength(1)
    const [, result] = await settled
    if (version === loop.version) expect(result.status).toBe('fulfilled')
    else
      expect(result).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({
          message: expect.stringContaining('E_GENERATION_LOOP_INCOMPATIBLE'),
        }),
      })
    expect(other.session('s')?.loop).toEqual(loop)
    expect(readdirSync(join(store.root, 'sessions'))).toEqual([basename(pinFile('s'))])
  })

  it('lets a waiting writer publish after the first writer fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const { home, store, generation, pinFile } = fixture()
    const other = new RuntimeGenerationSnapshotStore(home, { lockWaitMs: 125 })
    const loop = { id: 'loop', version: '2.0.0' }
    store.pin('s', generation().id, PINS)
    const failure = new Error('pin publication failed')
    vi.mocked(renameWriteThrough).mockRejectedValueOnce(failure)

    const first = store.recordLoop('s', { ...loop, version: '1.0.0' })
    const second = other.recordLoop('s', loop)
    const settled = Promise.allSettled([first, second])
    await expect(first).rejects.toBe(failure)
    await vi.runAllTimersAsync()

    expect(await settled).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'fulfilled', value: undefined },
    ])
    expect(store.session('s')?.loop).toEqual(loop)
    expect(readdirSync(join(store.root, 'sessions'))).toEqual([basename(pinFile('s'))])
  })

  const lockOwner = (pid: number, token = 'foreign') => JSON.stringify({ pid, token })
  const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid as number

  it.each([
    ['default', {}],
    ['0 ms', { lockWaitMs: 0 }],
    ['3 ms', { lockWaitMs: 3 }],
    ['5 ms', { lockWaitMs: 5 }],
  ])(
    'takes over the lock of a writer whose process is gone with a %s wait budget',
    async (_budget, options) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
      const { home, store, generation, pinFile } = fixture()
      const waiting = new RuntimeGenerationSnapshotStore(home, options)
      const loop = { id: 'loop', version: '1.0.0' }
      const pin = store.pin('s', generation().id, PINS)
      const lock = `${pinFile('s')}.lock`
      writeFileSync(lock, lockOwner(deadPid()))
      const recorded = expect(waiting.recordLoop('s', loop)).resolves.toBeUndefined()
      await Promise.all([recorded, vi.runAllTimersAsync()])
      expect(existsSync(lock)).toBe(false)
      expect(store.session('s')).toEqual({ ...pin, loop })
      expect(JSON.parse(readFileSync(pinFile('s'), 'utf8'))).toEqual({ ...pin, loop })
    },
  )

  it('never takes over a live holder by age and leaves its lock untouched', async () => {
    const fresh = fixture()
    const { store, generation, pinFile } = fresh
    const stalled = new RuntimeGenerationSnapshotStore(fresh.home, { lockWaitMs: 50 })
    store.pin('s', generation().id, PINS)
    const lock = `${pinFile('s')}.lock`
    // A paused or slow holder: its process exists, so no amount of age makes the lock reclaimable.
    writeFileSync(lock, lockOwner(process.pid, 'paused-holder'))
    const old = new Date(Date.now() - 60 * 60_000)
    utimesSync(lock, old, old)
    let caught: unknown
    try {
      await stalled.recordLoop('s', { id: 'loop', version: '1.0.0' })
    } catch (error) {
      caught = error
    }
    expect((caught as DurableStateError).code).toBe('E_GENERATION_PIN_BUSY')
    expect(readFileSync(lock, 'utf8')).toBe(lockOwner(process.pid, 'paused-holder'))
    expect(store.session('s')?.loop).toBeUndefined()
  })

  it('keeps one wait budget when a different live owner takes the lock', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const { home, store, generation, pinFile } = fixture()
    const waiting = new RuntimeGenerationSnapshotStore(home, { lockWaitMs: 12 })
    store.pin('s', generation().id, PINS)
    const lock = `${pinFile('s')}.lock`
    writeFileSync(lock, lockOwner(process.pid, 'first-holder'))
    let caught: unknown
    const result = waiting.recordLoop('s', { id: 'loop', version: '1.0.0' }).catch((error) => {
      caught = error
    })
    await vi.advanceTimersByTimeAsync(6)
    expect(caught).toBeUndefined()
    writeFileSync(lock, lockOwner(process.pid, 'next-holder'))
    await vi.advanceTimersByTimeAsync(6)
    expect(caught).toMatchObject({ code: 'E_GENERATION_PIN_BUSY', file: lock })
    await result
    expect(readFileSync(lock, 'utf8')).toBe(lockOwner(process.pid, 'next-holder'))
    expect(store.session('s')?.loop).toBeUndefined()
  })

  it('yields and keeps one wait budget when dead owners repeatedly replace the lock', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const { home, store, generation, pinFile } = fixture()
    const waiting = new RuntimeGenerationSnapshotStore(home, { lockWaitMs: 12 })
    const pin = store.pin('s', generation().id, PINS)
    const lock = `${pinFile('s')}.lock`
    const pid = deadPid()
    const takeOver = ownerLock.takeOverOwnerFileLock
    let replacement = 0
    writeFileSync(lock, lockOwner(pid, 'original-holder'))
    vi.spyOn(ownerLock, 'takeOverOwnerFileLock').mockImplementation((file, token) => {
      takeOver(file, token)
      // Model another process winning the just-freed lock and exiting before the next attempt.
      if (++replacement <= 4) writeFileSync(file, lockOwner(pid, `replacement-${replacement}`))
    })

    let caught: unknown
    const result = waiting.recordLoop('s', { id: 'loop', version: '1.0.0' }).catch((error) => {
      caught = error
    })
    await vi.advanceTimersByTimeAsync(6)
    expect(caught).toBeUndefined()
    expect(store.session('s')).toEqual(pin)
    await vi.advanceTimersByTimeAsync(6)
    expect(caught).toMatchObject({ code: 'E_GENERATION_PIN_BUSY', file: lock })
    await result
    expect(JSON.parse(readFileSync(lock, 'utf8'))).toMatchObject({
      pid,
      token: expect.stringMatching(/^replacement-/),
    })
    expect(store.session('s')).toEqual(pin)
    expect(readdirSync(join(store.root, 'sessions')).sort()).toEqual([basename(pinFile('s')), basename(lock)])
  })

  it('does not report a filesystem error as a busy lock', async () => {
    const { store, generation } = fixture()
    store.pin('s', generation().id, PINS)
    // The lock path is unreachable (not a directory), which is neither contention nor a stale lock.
    rmSync(join(store.root, 'sessions'), { recursive: true, force: true })
    writeFileSync(join(store.root, 'sessions'), 'not a directory')
    let caught: unknown
    try {
      await store.recordLoop('s', { id: 'loop', version: '1.0.0' })
    } catch (error) {
      caught = error
    }
    expect((caught as { code?: string }).code).not.toBe('E_GENERATION_PIN_BUSY')
    expect(caught).toBeInstanceOf(Error)
  })

  it('releases only the lock it holds', async () => {
    const { store, generation, pinFile } = fixture()
    store.pin('s', generation().id, PINS)
    const lock = `${pinFile('s')}.lock`
    const original = store.session.bind(store)
    // While the body runs, the lock is replaced by another holder's.
    const spy = vi.spyOn(store, 'session').mockImplementationOnce((key) => {
      rmSync(lock, { force: true })
      writeFileSync(lock, lockOwner(process.pid, 'someone-else'))
      return original(key)
    })
    await store.recordLoop('s', { id: 'loop', version: '1.0.0' })
    spy.mockRestore()
    expect(readFileSync(lock, 'utf8')).toBe(lockOwner(process.pid, 'someone-else'))
  })

  it('does not resurrect a released pin', async () => {
    const { store, generation } = fixture()
    const snapshot = generation()
    store.pin('s', snapshot.id, PINS)
    store.releaseSession('s')
    await expect(store.recordLoop('s', { id: 'loop', version: '1.0.0' })).rejects.toThrow(
      'E_GENERATION_PIN_MISSING',
    )
    expect(store.session('s')).toBeUndefined()
  })

  it('releases a damaged pin without reading it', () => {
    const { store, pinFile } = fixture()
    mkdirSync(join(store.root, 'sessions'), { recursive: true })
    writeFileSync(pinFile('s'), '{')
    store.releaseSession('s')
    expect(existsSync(pinFile('s'))).toBe(false)
  })
})

describe('generation holder identity', () => {
  const dead = (pid: number): string => JSON.stringify({ pid, startId: 'old-start' })

  it('treats a live pid whose start identity changed as a gone holder', async () => {
    const liveness: ProcessLiveness = {
      startId: 'start-now',
      isRunning: async (_pid, startId) => startId === 'start-now',
    }
    const { store, generation } = fixture({ liveness })
    const snapshot = generation()
    const other = new RuntimeGenerationSnapshotStore(join(store.root, '..'), { liveness })
    // The creator's recorded identity belongs to a process that has since exited and whose pid was reused.
    writeFileSync(join(store.root, snapshot.id, 'owner.json'), dead(process.pid))
    const adopters = join(store.root, snapshot.id, 'adopters')
    for (const name of readdirSync(adopters)) writeFileSync(join(adopters, name), dead(process.pid))
    expect(await other.collect(new Set())).toEqual([snapshot.id])
  })

  it('keeps a generation whose holder still has the recorded start identity', async () => {
    const liveness: ProcessLiveness = { startId: 'start-now', isRunning: async () => true }
    const { store, generation } = fixture({ liveness })
    const snapshot = generation()
    const other = new RuntimeGenerationSnapshotStore(join(store.root, '..'), { liveness })
    expect(JSON.parse(readFileSync(join(store.root, snapshot.id, 'owner.json'), 'utf8'))).toEqual({
      pid: process.pid,
      startId: 'start-now',
    })
    expect(await other.collect(new Set())).toEqual([])
  })

  it('treats an unknown identity as running', async () => {
    const liveness: ProcessLiveness = { startId: 's', isRunning: async () => true }
    const { store, generation } = fixture({ liveness })
    const snapshot = generation()
    writeFileSync(join(store.root, snapshot.id, 'owner.json'), dead(process.pid))
    const adopters = join(store.root, snapshot.id, 'adopters')
    for (const name of readdirSync(adopters)) rmSync(join(adopters, name))
    expect(
      await new RuntimeGenerationSnapshotStore(join(store.root, '..'), { liveness }).collect(new Set()),
    ).toEqual([])
  })
})

describe('durable head', () => {
  it('blocks collection while a head file is damaged and recovers once it is republished', async () => {
    const { store, generation } = fixture()
    const first = generation()
    store.setHead('c', first.id)
    const second = generation()
    writeFileSync(join(store.root, 'heads', readdirSync(join(store.root, 'heads'))[0] as string), 'null')
    const other = new RuntimeGenerationSnapshotStore(join(store.root, '..'))
    expect(await other.collect(new Set())).toEqual([])
    expect(other.corruptEntries()).toHaveLength(1)
    store.setHead('c', second.id)
    expect(store.headId('c')).toBe(second.id)
  })
})

describe('generation package trees', () => {
  /** A small immutable package tree and the runtime source that names it. */
  function source(home: string, packageId = '@acme/tree') {
    const directory = join(home, 'snapshot')
    mkdirSync(join(directory, 'src'), { recursive: true })
    writeFileSync(join(directory, 'index.mjs'), 'export const main = 1\n')
    writeFileSync(join(directory, 'src', 'data.json'), '{"v":1}\n')
    const snapshot = {
      snapshotId: `sha256-${'c'.repeat(64)}`,
      profile: 'test',
      packageId,
      version: '1.0.0',
      integrity: hashDirectory(directory),
      treeIntegrity: hashDirectory(directory, { exclude: [] }),
      capabilityHash: 'd'.repeat(64),
      directory,
      contributions: [],
    }
    return { directory, plugin: { snapshot, generation: 1, trusted: true } }
  }

  it('preserves verified source through archive restore and accepts a legacy missing source', async () => {
    const { home, store, target } = fixture()
    const { plugin } = source(home)
    const provenance = { type: 'file' as const, ref: 'file:./bundled-plugins/judgment' }
    const created = store.create(
      target,
      [{ ...plugin, snapshot: { ...plugin.snapshot, source: provenance } }],
      'compat',
      [],
    )
    expect((await store.readAsync(created.id)).sources[0]?.snapshot.source).toEqual(provenance)
    const file = join(store.root, created.id, 'generation.json')
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    delete raw.sources[0].snapshot.source
    writeFileSync(file, JSON.stringify(raw))
    expect(store.read(created.id).sources[0]?.snapshot.source).toBeUndefined()
  })
  it.each([
    null,
    { type: 'npm', ref: 'file:./bundled-plugins/judgment' },
    { type: 'file', ref: 'file:./bundled-plugins/judgment', extra: true },
    { type: 'file', ref: '' },
    { type: 'file', ref: 'not-a-source' },
  ])('refuses malformed or noncanonical archived source %j', (provenance) => {
    const { home, store, target } = fixture()
    const { plugin } = source(home)
    const created = store.create(target, [plugin], 'compat', [])
    const file = join(store.root, created.id, 'generation.json')
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    raw.sources[0].snapshot.source = provenance
    writeFileSync(file, JSON.stringify(raw))
    expect(() => store.read(created.id)).toThrow('E_GENERATION_INTEGRITY')
  })

  // Writes through one generation must leave the source snapshot and sibling generation intact.
  it('isolates writes through a generation path from its snapshot and sibling generation', () => {
    const { home, store, target } = fixture()
    const { directory, plugin } = source(home)
    const first = store.create(target, [plugin], 'compat', undefined, undefined, SEAMS)
    const sibling = store.create(target, [plugin], 'compat', undefined, undefined, SEAMS)
    const file = (root: string) => join(root, 'index.mjs')
    // The same-user runtime can write the path handed to the plugin loader.
    try {
      writeFileSync(file(first.sources[0]!.snapshot.directory), 'export const main = 2\n')
    } catch (error) {
      expect(['EACCES', 'EPERM', 'EROFS']).toContain((error as NodeJS.ErrnoException).code)
    }
    expect([
      readFileSync(file(directory), 'utf8'),
      readFileSync(file(sibling.sources[0]!.snapshot.directory), 'utf8'),
    ]).toEqual(['export const main = 1\n', 'export const main = 1\n'])
  })

  it('refuses damaged generation bytes on fresh reads and before import despite a settled digest', async () => {
    const { home, store, target } = fixture()
    const { plugin } = source(home)
    const created = store.create(target, [plugin], 'compat', undefined, undefined, SEAMS)
    const snapshot = created.sources[0]!.snapshot
    await withPackageVerification(
      async () => verifiedDirectoryDigest(snapshot.directory, snapshot, false, true),
      { settleTrees: true },
    )
    writeFileSync(join(snapshot.directory, 'index.mjs'), 'export const main = 2\n')
    const importModule = vi.fn(async () => ({}))
    await expect(loadPackagePlugins({ snapshot, generation: 1, importModule })).rejects.toMatchObject({
      legacyCode: 'E_LOCK_MISMATCH',
      detail: { reason: 'snapshot-stale' },
    })
    expect(importModule).not.toHaveBeenCalled()
    expect(() => store.read(created.id)).toThrow('E_GENERATION_INTEGRITY')
    await expect(store.readAsync(created.id)).rejects.toThrow('E_GENERATION_INTEGRITY')
  })

  it.each(['supported', 'EXDEV', 'EPERM', 'ENOTSUP', 'ENOSYS'])(
    'copies and freshly verifies destination bytes with clone outcome %s',
    async (code) => {
      const { home, store, target } = fixture()
      const { directory, plugin } = source(home)
      await withPackageVerification(
        async () => verifiedDirectoryDigest(directory, plugin.snapshot, false, true),
        { settleTrees: true },
      )
      let corruptCopy = false
      vi.mocked(copyFileSync).mockImplementation((from, to, mode) => {
        if (mode === constants.COPYFILE_FICLONE && code !== 'supported')
          throw Object.assign(new Error(code), { code })
        realCopyFileSync(from, to, mode)
        if (corruptCopy && basename(String(to)) === 'index.mjs') writeFileSync(to, 'export const main = 2\n')
      })
      const created = await store.createAsync(target, [plugin], 'compat', undefined, undefined, SEAMS)
      writeFileSync(join(directory, 'index.mjs'), 'export const main = 2\n')
      expect(readFileSync(join(created.sources[0]!.snapshot.directory, 'index.mjs'), 'utf8')).toBe(
        'export const main = 1\n',
      )
      expect((await store.readAsync(created.id)).id).toBe(created.id)
      // A settled source digest must not excuse bytes copied by the fallback.
      await expect(
        store.createAsync(target, [plugin], 'compat', undefined, undefined, SEAMS),
      ).rejects.toThrow('E_GENERATION_INTEGRITY')
      // The source is healthy again, but a damaged destination must still block publication.
      writeFileSync(join(directory, 'index.mjs'), 'export const main = 1\n')
      corruptCopy = true
      await expect(
        store.createAsync(target, [plugin], 'compat', undefined, undefined, SEAMS),
      ).rejects.toThrow('E_GENERATION_INTEGRITY')
      expect(hashDirectory(directory, { exclude: [] })).toBe(plugin.snapshot.treeIntegrity)
      expect(readdirSync(store.root)).toEqual([created.id])
    },
  )

  // A completed Worker read must never supply evidence to the next archive creation.
  it.each(['sync', 'cooperative'] as const)(
    'refuses an in-place edit after a completed worker read before %s generation creation',
    async (mode) => {
      const { home, store, target } = fixture()
      const { directory, plugin } = source(home)
      await withPackageVerification(
        async () => verifiedDirectoryDigest(directory, plugin.snapshot, false, true),
        { settleTrees: true },
      )
      const file = join(directory, 'index.mjs')
      const before = statSync(file)
      writeFileSync(file, 'export const main = 2\n')
      utimesSync(file, before.atime, before.mtime)
      // The completed read belongs to another request; the file and root inodes still match.
      const create = () =>
        store[mode === 'sync' ? 'create' : 'createAsync'](
          target,
          [plugin],
          'compat',
          undefined,
          undefined,
          SEAMS,
        )
      await expect(Promise.resolve().then(create)).rejects.toThrow('E_GENERATION_INTEGRITY')
    },
  )

  // Source edits after copying must not change the published archive.
  it.each(['sync', 'cooperative'] as const)(
    'rechecks the first package changed after its hash while creating a %s multi-package archive',
    async (mode) => {
      const { home, store, target } = fixture()
      const first = source(home)
      const second = source(fixture().home, '@acme/second').plugin
      const mutateFirst = (directory: string) => {
        // Interleave at the second package's completed hash, after the first passed its check.
        if (basename(directory) === '1')
          writeFileSync(join(first.directory, 'index.mjs'), 'export const main = 2\n')
      }
      if (mode === 'sync') {
        const original = sources.hashDirectory
        vi.spyOn(sources, 'hashDirectory').mockImplementation((directory, options) => {
          const digest = original(directory, options)
          mutateFirst(directory)
          return digest
        })
      } else {
        const original = sources.hashDirectoryAsync
        vi.spyOn(sources, 'hashDirectoryAsync').mockImplementation(async (directory, options) => {
          const digest = await original(directory, options)
          mutateFirst(directory)
          return digest
        })
      }
      let created: ReturnType<typeof store.create>
      try {
        created = await store[mode === 'sync' ? 'create' : 'createAsync'](
          target,
          [first.plugin, second],
          'compat',
          undefined,
          undefined,
          SEAMS,
        )
      } catch (error) {
        expect(String(error)).toContain('E_GENERATION_INTEGRITY')
        return
      }
      // Refusal or an intact independent copy are both safe; publishing changed bytes is not.
      for (const { snapshot } of created.sources)
        expect(sources.hashDirectory(snapshot.directory, { exclude: [] })).toBe(snapshot.treeIntegrity)
    },
  )

  it('archives independently verified bytes even after a Worker read, and survives source collection', async () => {
    const { home, store, target } = fixture()
    const { directory, plugin } = source(home)
    await withPackageVerification(
      async () => verifiedDirectoryDigest(directory, plugin.snapshot, false, true),
      { settleTrees: true },
    )
    const created = await store.createAsync(target, [plugin], 'compat', undefined, undefined, SEAMS)
    const archived = join(created.sources[0]!.snapshot.directory, 'index.mjs')
    expect(created.sources[0]!.snapshot.directory).not.toBe(directory)
    // NTFS file ids exceed 2^53, so only the bigint form tells two different files apart there.
    expect(statSync(archived, { bigint: true }).ino).not.toBe(
      statSync(join(directory, 'index.mjs'), { bigint: true }).ino,
    )
    rmSync(directory, { recursive: true })
    expect(readFileSync(archived, 'utf8')).toBe('export const main = 1\n')
    expect((await store.readAsync(created.id)).sources).toHaveLength(1)
  })

  it('hashes a new archive and refuses one whose source bytes changed', async () => {
    const { home, store, target } = fixture()
    const { directory, plugin } = source(home)
    const created = await store.createAsync(target, [plugin], 'compat', undefined, undefined, SEAMS)
    expect(hashDirectory(created.sources[0]!.snapshot.directory, { exclude: [] })).toBe(
      plugin.snapshot.treeIntegrity,
    )
    writeFileSync(join(directory, 'index.mjs'), 'export const main = 2\n')
    await expect(store.createAsync(target, [plugin], 'compat', undefined, undefined, SEAMS)).rejects.toThrow(
      'E_GENERATION_INTEGRITY',
    )
  })

  it.each(['success', 'refusal'] as const)(
    'invalidates earlier Worker evidence at a generation write gate on %s',
    async (outcome) => {
      const settled = source(fixture().home)
      const read = () =>
        withPackageVerification(
          async () => verifiedDirectoryDigest(settled.directory, settled.plugin.snapshot, false, true),
          { settleTrees: true },
        )
      expect(await read()).toBe(settled.plugin.snapshot.treeIntegrity)
      writeFileSync(join(settled.directory, 'index.mjs'), 'export const main = 2\n')
      const { home, store, target } = fixture()
      const { directory, plugin } = source(home)
      if (outcome === 'refusal') writeFileSync(join(directory, 'index.mjs'), 'export const main = 2\n')
      const creating = store.createAsync(target, [plugin], 'compat', undefined, undefined, SEAMS)
      if (outcome === 'refusal') await expect(creating).rejects.toThrow('E_GENERATION_INTEGRITY')
      else await creating
      expect(await read()).not.toBe(settled.plugin.snapshot.treeIntegrity)
    },
  )
})
