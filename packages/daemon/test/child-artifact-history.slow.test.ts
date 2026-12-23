import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import * as host from '@agnes/host'
import type { EventEnvelope } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import {
  MemorySessionPrincipalOwnership,
  SessionPrincipalOwnershipIndex,
} from '../src/storage/session-ownership.js'
import { AssemblyLifetime } from '../src/supervisor/assembly-lifetime.js'
import type { AssemblyBase } from '../src/supervisor/assembly-options.js'
import { openStores } from '../src/supervisor/assembly-stores.js'
import { createWorkerRequests } from '../src/supervisor/assembly-worker-requests.js'
import { buildConfig } from '../src/supervisor/config.js'
import { openDefaultSessionLedger } from '../src/supervisor/session-reads.js'
import { adaptHostTables } from '../src/supervisor/storage-adapters.js'
import type { WorkerLink } from '../src/supervisor/worker-link.js'
import { bindWorkerRequests } from '../src/supervisor/worker-media-permits.js'
import { baselineCapture } from './baseline-capture-fixture.js'

const root = 'session-a'
const branch = `${root}/branch`
const child = `${branch}/child`
const claim = { writerRunId: 'synthetic-writer', ttlMs: 60_000 }
const principal = 'owner-a'
const mime = 'image/png'
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const onMac = it.skipIf(process.platform !== 'darwin')

function event(
  index: number,
  type: EventEnvelope['type'],
  origin: string,
  data: EventEnvelope['data'],
): Omit<EventEnvelope, 'seq'> {
  return {
    ts: '2026-09-17T00:00:00.000Z',
    id: `01J6ZM2Q3R4S5T6V7W8X9Y${String(index).padStart(4, '0')}`,
    lane: 'main',
    type,
    v: 1,
    actor: { id: principal, org: 'local', role: 'owner', deptPath: [], attrs: {} },
    origin,
    trust: 'trusted',
    data,
    ...(type === 'x/core/artifact.registered' ? { ignorable: true as const } : {}),
  }
}

async function fixture(
  onTestFinished: (dispose: () => Promise<void>) => void,
  options: {
    unproven?: boolean
    verificationOnly?: boolean
    imageCount?: number
    registrationCount?: number
    secondLane?: boolean
  } = {},
) {
  const dataDir = await mkdtemp(join(tmpdir(), 'agnes-child-artifact-history-'))
  const lifetime = new AssemblyLifetime()
  onTestFinished(async () => {
    try {
      await lifetime.dispose()
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })
  const file = join(dataDir, 'sessions.db')
  // The production ownership proof observes an existing owner database when assembly opens it.
  const seeded = openDefaultSessionLedger({ file }).storage
  try {
    const tables = adaptHostTables(seeded.tables('@agnes/daemon'))
    const owner = new SessionPrincipalOwnershipIndex(tables.table('session_principal_ownership'))
    expect(owner.bindNew(root, principal)).toBe(true)
    expect(owner.activateNew(root, principal)).toBe(true)
  } finally {
    await seeded.close()
  }
  const { storage, sessionFactRead } = openDefaultSessionLedger({ file })
  lifetime.own({ dispose: () => storage.close() })
  const peer = new DatabaseSync(file)
  lifetime.own({ dispose: () => peer.close() })
  const platform = host.createPlatform().snapshot()
  const profile = await host.resolveProfile(
    { builtin: 'local-dev', user: { name: 'local-dev', dataDir } },
    { platform, agnesVersion: '0.0.0', now: '2026-09-17T00:00:00.000Z', homeDir: dataDir },
  )
  const base = {
    o: {
      config: buildConfig({
        args: { profile: profile.name },
        profile,
        home: dataDir,
        ipc: platform.os === 'win32' ? 'pipe' : 'unix',
      }),
      profile,
      profileDir: join(dataDir, 'profiles', profile.name),
      profileFile: join(dataDir, 'profile.json'),
      jobTables: adaptHostTables(storage.tables('@agnes/daemon')),
      artifactAuthorityTable: adaptHostTables(storage.tables('@agnes/daemon/artifact-read-authority')).table(
        'artifact_read_authority',
      ),
      sessionFactRead: options.unproven ? (key: string) => sessionFactRead(key) : sessionFactRead,
    },
    clock: Date.now,
    ownerHome: dataDir,
    storageLocked: true,
  } as AssemblyBase
  const { ready: stores } = await lifetime.assemble((phase) => openStores(base, phase))
  const owner = stores.sessionOwnership
  const state = { ...base, ...stores, savedSkills: { installers: {} }, profilePorts: { managedSessions: {} } }
  const dispatch = createWorkerRequests(state as Parameters<typeof createWorkerRequests>[0], lifetime)
  const channels = new Map([[root, { alive: true }]])
  const workerProcess = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null })
  const link = {
    alive: true,
    hello: Promise.resolve({ artifactMedia: 1, workerGeneration: 3 }),
  } as WorkerLink
  const slot = { generation: 3, link, child: workerProcess as unknown as ChildProcess, channels }
  const send = bindWorkerRequests(link, () => slot, dispatch)
  const request = (params: unknown, signal = new AbortController().signal) =>
    send(
      { kind: 'request', method: 'artifact-media-read', sessionKey: child, requestId: 'image', params },
      signal,
      true,
    )

  const images = await Promise.all(
    Array.from({ length: options.imageCount ?? 10 }, async (_, index) => {
      const bytes = Buffer.alloc(32 * 1024, index)
      const artifact = { sha256: sha256(bytes), size: bytes.length, mime }
      const directory = join(dataDir, 'artifacts', 'sha256', artifact.sha256.slice(0, 2))
      const path = join(directory, artifact.sha256)
      await mkdir(directory, { recursive: true })
      await writeFile(path, bytes)
      return { artifact, bytes, path }
    }),
  )
  const registrations = [
    ...images.map(({ artifact }) => artifact),
    ...Array.from({ length: (options.registrationCount ?? 110) - images.length }, (_, i) => ({
      sha256: i.toString(16).padStart(64, '0'),
      size: 1,
      mime,
    })),
  ].map((artifact, index) => event(index, 'x/core/artifact.registered', 'system', { artifact }))
  if (options.verificationOnly) {
    const image = images[0]
    if (!image) throw new Error('missing synthetic image')
    const receipt = await baselineCapture(image.artifact, false)
    registrations.splice(0, 1, ...receipt.map(({ seq: _seq, ...row }) => row))
  }
  await storage.open(root, claim)
  await storage.commit(root, { expectedWriterRunId: claim.writerRunId, events: registrations })
  await storage.createChild(root, registrations.length, branch)
  await storage.createChild(branch, registrations.length, child)
  await storage.open(child, claim)
  const result = (artifact: (typeof images)[number]['artifact'], index: number) =>
    event(registrations.length + index, 'tool/result', 'tool:read', {
      toolUseId: `synthetic-${index}`,
      isError: false,
      content: [
        { type: 'resource_link', name: 'image', uri: `artifact://${artifact.sha256}`, mimeType: mime },
      ],
      enforcement: { level: 'full', scope: [] },
      authz: { decisionId: 'synthetic' },
    })
  const otherLaneEvents = options.secondLane
    ? images.slice(1, 3).flatMap(({ artifact }, index) => {
        const offset = images.length + index * 2
        return [
          {
            ...event(registrations.length + offset, 'x/core/artifact.registered', 'system', { artifact }),
            lane: 'other',
          },
          { ...result(artifact, offset + 1), lane: 'other' },
        ]
      })
    : []
  await storage.commit(child, {
    expectedWriterRunId: claim.writerRunId,
    events: [...images.map(({ artifact }, index) => result(artifact, index)), ...otherLaneEvents],
  })

  const counts = { history: 0, exact: 0, head: 0 }
  let onScan: ((kind: keyof typeof counts) => void) | undefined
  const prototype: StatementSync = Object.getPrototypeOf(peer.prepare('SELECT 1'))
  const all = prototype.all
  const pages = vi.spyOn(prototype, 'all').mockImplementation(function (
    this: StatementSync,
    ...params: unknown[]
  ) {
    const rows = Reflect.apply(all, this, params) as ReturnType<StatementSync['all']>
    if (params[0] !== child || !this.sourceSQL.startsWith('SELECT * FROM events WHERE')) return rows
    const kind = this.sourceSQL.includes('type IN')
      ? 'history'
      : this.sourceSQL.includes('ORDER BY seq DESC')
        ? 'head'
        : 'exact'
    counts[kind]++
    onScan?.(kind)
    return rows
  })
  onTestFinished(async () => {
    pages.mockRestore()
  })

  const permit = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
  const read = (
    index: number,
    options?: {
      maxBytes?: number
      signal?: AbortSignal
      legacy?: boolean
      otherLane?: boolean
      resultIndex?: number
    },
  ) => {
    const image = images[index]
    if (!image) throw new Error('invalid synthetic image index')
    const resultIndex = options?.resultIndex ?? index
    const offset = options?.otherLane ? images.length + (resultIndex - 1) * 2 + 1 : resultIndex
    const identity = {
      lane: options?.otherLane ? 'other' : 'main',
      nodeSeq: registrations.length + offset + 1,
      sha256: image.artifact.sha256,
    }
    return request(
      options?.legacy
        ? identity
        : { ...identity, maxBytes: options?.maxBytes ?? image.bytes.length, permit: permit(index) },
      options?.signal,
    )
  }
  const release = (index: number) => request({ release: permit(index) })
  const expectMedia = async (index: number, options?: Parameters<typeof read>[1]) => {
    const image = images[index]
    if (!image) throw new Error('invalid synthetic image index')
    await expect(read(index, options)).resolves.toMatchObject({
      ...image.artifact,
      data: image.bytes.toString('base64'),
    })
  }
  const replaceRegistration = (seq: number, artifact: { sha256: string; size: number; mime: string }) => {
    peer
      .prepare('UPDATE events SET data = ? WHERE session_key = ? AND seq = ?')
      .run(JSON.stringify({ artifact }), root, seq)
  }
  const reopenChannel = () => {
    const channel = channels.get(root)
    if (channel) channel.alive = false
    channels.delete(root)
    channels.set(root, { alive: true })
  }
  return {
    counts,
    dataDir,
    images,
    owner,
    peer,
    state,
    storage,
    workerProcess,
    expectMedia,
    read,
    release,
    replaceRegistration,
    reopenChannel,
    async replaceHistoryRoot() {
      const replacement = 'session-b'
      await storage.open(replacement, claim)
      await storage.commit(replacement, {
        expectedWriterRunId: claim.writerRunId,
        events: registrations.map((row, index) =>
          index === 0 ? { ...row, data: { artifact: { sha256: 'f'.repeat(64), size: 1, mime } } } : row,
        ),
      })
      const update = peer.prepare('UPDATE sessions SET parent_key = ? WHERE session_key = ?')
      update.run(replacement, branch)
      return () => update.run(root, branch)
    },
    onNextScan(target: keyof typeof counts, fn: () => void) {
      onScan = (kind) => {
        if (kind !== target) return
        onScan = undefined
        fn()
      }
    },
  }
}

onMac(
  'reuses a complete native registration replay across distinct child image results',
  async ({ onTestFinished }) => {
    const { counts, expectMedia, read, release, reopenChannel } = await fixture(onTestFinished, {
      imageCount: 24,
    })
    const expectOriginal = async (index: number) => {
      await expectMedia(index)
      await expect(release(index)).resolves.toBe(true)
    }
    const replayQueries = () => counts.history + counts.head

    await expectOriginal(0)
    expect(counts.history).toBeGreaterThan(0)
    const coldReplay = replayQueries()
    await expectOriginal(1)
    await expect(read(23, { resultIndex: 1 })).resolves.toBeUndefined()
    expect(replayQueries()).toBe(coldReplay)

    reopenChannel()
    for (let index = 2; index < 12; index++) await expectOriginal(index)
    const sequentialReplay = replayQueries() - coldReplay
    expect(sequentialReplay).toBeGreaterThan(0)
    expect(sequentialReplay).toBeLessThan(coldReplay * 2)

    reopenChannel()
    // Legacy requests have no original-render permit, so cold replays can actually overlap.
    const beforeConcurrent = replayQueries()
    const concurrent = Array.from({ length: 10 }, (_, index) => expectMedia(index + 12, { legacy: true }))
    await Promise.all(concurrent)
    const afterConcurrent = replayQueries()
    expect(afterConcurrent - beforeConcurrent).toBeGreaterThan(0)
    expect(afterConcurrent - beforeConcurrent).toBeLessThanOrEqual(coldReplay * concurrent.length)
    await expectOriginal(22)
    expect(replayQueries()).toBe(afterConcurrent)
  },
)

onMac(
  'refuses originals queued against a prior root channel on the same worker',
  async ({ onTestFinished }) => {
    const { counts, read, release, reopenChannel, workerProcess } = await fixture(onTestFinished)
    await expect(read(0)).resolves.toHaveProperty('data')
    const beforeReopen = { ...counts }
    const pending = read(1)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(counts).toEqual(beforeReopen)
    reopenChannel()
    await release(0)
    await expect(pending).resolves.toBeUndefined()
    expect(counts).toEqual(beforeReopen)
    await expect(read(1)).resolves.toHaveProperty('data')
    expect(counts.history).toBeGreaterThan(beforeReopen.history)
    const beforeExit = { ...counts }
    workerProcess.emit('exit')
    await expect(read(2)).resolves.toBeUndefined()
    expect(counts).toEqual(beforeExit)
  },
)

onMac.for(['fact reader', 'native scan', 'ownership'] as const)(
  'refuses originals queued against a replaced %s and replays through the replacement',
  async (source, { onTestFinished }) => {
    const { counts, dataDir, read, release, state, storage } = await fixture(onTestFinished)
    const replacement = openDefaultSessionLedger({ file: join(dataDir, 'sessions.db') })
    onTestFinished(() => replacement.storage.close())
    const owner = new MemorySessionPrincipalOwnership()
    expect(owner.bindNew(root, principal)).toBe(true)
    expect(owner.activateNew(root, principal)).toBe(true)
    const scan = storage.scan
    await expect(read(0)).resolves.toHaveProperty('data')
    const beforeReplacement = { ...counts }
    const pending = read(1)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(counts).toEqual(beforeReplacement)
    if (source === 'fact reader') state.o.sessionFactRead = replacement.sessionFactRead
    else if (source === 'native scan') storage.scan = (...args) => scan(...args)
    else state.sessionOwnership = owner
    await release(0)
    await expect(pending).resolves.toBeUndefined()
    expect(counts).toEqual(beforeReplacement)
    for (const index of [1, 2]) {
      const before = counts.history
      await expect(read(index)).resolves.toHaveProperty('data')
      await release(index)
      expect(counts.history).toBeGreaterThan(before)
    }
  },
)

it.for([false, true])(
  'withholds reads when the live fact reader changes after the exact row (unproven=%s)',
  async (unproven, { onTestFinished }) => {
    const { counts, onNextScan, read, release, state } = await fixture(onTestFinished, { unproven })
    const factRead = state.o.sessionFactRead
    if (!factRead) throw new Error('missing synthetic fact reader')
    await expect(read(0)).resolves.toHaveProperty('data')
    await release(0)
    const beforeChange = counts.history
    onNextScan('exact', () => {
      state.o.sessionFactRead = (key) => factRead(key)
    })
    await expect(read(1)).resolves.toBeUndefined()
    expect(counts.history).toBe(beforeChange)
    await expect(read(1)).resolves.toHaveProperty('data')
    await release(1)
    expect(counts.history).toBeGreaterThan(beforeChange)
  },
)

it('withholds bytes when the projected reader changes during file delivery and releases the permit', async ({
  onTestFinished,
}) => {
  const { read, release, state } = await fixture(onTestFinished)
  const projection = state.projectedArtifactRead
  if (!projection) throw new Error('missing synthetic artifact projection')
  const create = host.createLocalArtifactReadStore
  const reader = vi.spyOn(host, 'createLocalArtifactReadStore').mockImplementationOnce((input) => {
    const store = create(input)
    return {
      ...store,
      async get(ref, signal) {
        const bytes = await store.get(ref, signal)
        state.projectedArtifactRead = {
          ...projection,
          workerRead: async (...args) => projection.workerRead(...args),
        }
        return bytes
      },
    }
  })
  onTestFinished(() => {
    reader.mockRestore()
  })
  await expect(read(0)).resolves.toBeUndefined()
  await expect(read(0)).resolves.toHaveProperty('data')
  await release(0)
})

it('releases an original already delivered when the projected reader is removed', async ({
  onTestFinished,
}) => {
  const { read, release, state } = await fixture(onTestFinished)
  const projection = state.projectedArtifactRead
  await expect(read(0)).resolves.toHaveProperty('data')
  state.projectedArtifactRead = undefined
  await expect(release(0)).resolves.toBe(true)
  state.projectedArtifactRead = projection
  await expect(read(1)).resolves.toHaveProperty('data')
  await release(1)
})

onMac(
  'replays an edited ancestor below the same child head and checks late conflicts',
  async ({ onTestFinished }) => {
    const { counts, images, peer, read, release, replaceRegistration } = await fixture(onTestFinished)
    const first = images[0]?.artifact
    if (!first) throw new Error('missing synthetic image')
    const head = peer.prepare('SELECT max(seq) AS seq FROM events WHERE session_key = ?')
    const before = head.get(child)
    await expect(read(0)).resolves.toHaveProperty('data')
    await release(0)
    const initialReplay = counts.history
    replaceRegistration(1, { ...first, sha256: 'e'.repeat(64) })
    expect(head.get(child)).toEqual(before)
    await expect(read(0)).resolves.toBeUndefined()
    expect(counts.history).toBeGreaterThan(initialReplay)
    const missingReplay = counts.history
    replaceRegistration(1, first)
    replaceRegistration(110, { ...first, size: first.size + 1 })
    await expect(read(0)).resolves.toBeUndefined()
    expect(counts.history).toBeGreaterThan(missingReplay)
    const conflictingReplay = counts.history
    replaceRegistration(110, { ...first, sha256: 'f'.repeat(64) })
    await expect(read(0)).resolves.toHaveProperty('data')
    await release(0)
    expect(counts.history).toBeGreaterThan(conflictingReplay)
    // Keep the child's own head fixed while cutting the only matching inherited registration.
    replaceRegistration(1, { ...first, sha256: 'e'.repeat(64) })
    replaceRegistration(110, first)
    await expect(read(0)).resolves.toHaveProperty('data')
    await release(0)
    const beforeBoundaryChange = counts.history
    peer.prepare('UPDATE sessions SET boundary_seq = 109 WHERE session_key = ?').run(child)
    expect(head.get(child)).toEqual(before)
    await expect(read(0)).resolves.toBeUndefined()
    expect(counts.history).toBeGreaterThan(beforeBoundaryChange)
  },
)

onMac(
  'refuses a warm image after replacing the inherited root under the same child head',
  async ({ onTestFinished }) => {
    const { counts, peer, read, release, replaceHistoryRoot } = await fixture(onTestFinished)
    const head = peer.prepare('SELECT max(seq) AS seq FROM events WHERE session_key = ?')
    const before = head.get(child)
    await expect(read(0)).resolves.toHaveProperty('data')
    await release(0)
    const beforeReplacement = counts.history
    const restore = await replaceHistoryRoot()
    expect(head.get(child)).toEqual(before)
    await expect(read(0)).resolves.toBeUndefined()
    expect(counts.history).toBeGreaterThan(beforeReplacement)
    const beforeRestore = counts.history
    restore()
    await expect(read(0)).resolves.toHaveProperty('data')
    await release(0)
    expect(counts.history).toBeGreaterThan(beforeRestore)
  },
)

onMac(
  'rejects drift between the exact event and replay, revoke and restore during replay, and cancellation',
  async ({ onTestFinished }) => {
    const { counts, images, onNextScan, owner, read, release, replaceRegistration } =
      await fixture(onTestFinished)
    const first = images[0]?.artifact
    if (!first) throw new Error('missing synthetic image')
    onNextScan('exact', () => replaceRegistration(1, { ...first, sha256: 'e'.repeat(64) }))
    await expect(read(0)).resolves.toBeUndefined()
    expect(counts.history).toBe(0)
    replaceRegistration(1, first)
    onNextScan('history', () => {
      expect(owner.withdraw(root, principal)).toBe(true)
      expect(owner.activateNew(root, principal)).toBe(true)
    })
    await expect(read(0)).resolves.toBeUndefined()
    const afterRevocation = counts.history
    expect(afterRevocation).toBeGreaterThan(0)
    const controller = new AbortController()
    onNextScan('history', () => controller.abort())
    await expect(read(0, { signal: controller.signal })).resolves.toBeUndefined()
    expect(controller.signal.aborted).toBe(true)
    const afterCancellation = counts.history
    expect(afterCancellation).toBeGreaterThan(afterRevocation)
    await expect(read(0)).resolves.toHaveProperty('data')
    await release(0)
    expect(counts.history).toBeGreaterThan(afterCancellation)
    expect(owner.bindNew(child, principal)).toBe(true)
    expect(owner.activateNew(child, principal)).toBe(true)
    await expect(read(0)).resolves.toBeUndefined()
    const beforeRestore = counts.history
    expect(owner.withdraw(child, principal)).toBe(true)
    await expect(read(0)).resolves.toHaveProperty('data')
    await release(0)
    expect(counts.history).toBeGreaterThan(beforeRestore)
  },
)

onMac(
  'revalidates the file on a hit and preserves size and reclamation responses',
  async ({ onTestFinished }) => {
    const { counts, dataDir, images, read, release } = await fixture(onTestFinished)
    const image = images[0]
    if (!image) throw new Error('missing synthetic image')
    await expect(read(0, { maxBytes: 1 })).resolves.toEqual({ sha256: image.artifact.sha256, tooLarge: true })
    const afterTooLarge = counts.history
    await expect(read(0)).resolves.toHaveProperty('data')
    await release(0)
    const afterDelivery = counts.history
    expect(afterDelivery).toBeGreaterThan(afterTooLarge)
    const rootPath = join(dataDir, 'artifacts', 'sha256')
    const previousRoot = `${rootPath}.old`
    await rename(rootPath, previousRoot)
    await mkdir(join(rootPath, image.artifact.sha256.slice(0, 2)), { recursive: true })
    await writeFile(image.path, Buffer.alloc(image.bytes.length, 0xff))
    await expect(read(0)).resolves.toBeUndefined()
    await rm(rootPath, { recursive: true })
    await rename(previousRoot, rootPath)
    await writeFile(image.path, 'short')
    await expect(read(0, { maxBytes: 1 })).resolves.toBeUndefined()
    await rm(image.path)
    const digest = image.artifact.sha256
    const artifactDir = join(dataDir, 'artifacts')
    const shard = join(artifactDir, 'computer-use-meta', digest.slice(0, 2))
    await chmod(artifactDir, 0o700)
    await mkdir(shard, { recursive: true, mode: 0o700 })
    await writeFile(
      join(shard, `${digest}.json`),
      `${JSON.stringify(
        { schemaVersion: 2, sha256: digest, size: image.bytes.length, createdAtMs: 0, collectedAtMs: 1 },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    )
    await expect(read(0)).resolves.toEqual({ sha256: digest, reclaimed: true })
    await expect(read(0, { maxBytes: 1 })).resolves.toEqual({ sha256: digest, reclaimed: true })
    await writeFile(image.path, image.bytes)
    await expect(read(0)).resolves.toHaveProperty('data')
    await release(0)
    expect(counts.history).toBe(afterDelivery)
  },
)

onMac('expires the replay summary even when a warm image read succeeds', async ({ onTestFinished }) => {
  const { counts, read, release } = await fixture(onTestFinished)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  try {
    await expect(read(0)).resolves.toHaveProperty('data')
    await release(0)
    const coldReplay = counts.history
    vi.advanceTimersByTime(3_000)
    await expect(read(1)).resolves.toHaveProperty('data')
    await release(1)
    expect(counts.history).toBe(coldReplay)
    vi.advanceTimersByTime(3_000)
    await expect(read(2)).resolves.toHaveProperty('data')
    await release(2)
    expect(counts.history).toBeGreaterThan(coldReplay)
  } finally {
    vi.useRealTimers()
  }
})

onMac.for([
  { scenario: 'within both bounds', count: 110, retained: true },
  { scenario: 'over the byte budget', count: 1_950, retained: false },
  { scenario: 'over both budgets', count: 2_200, retained: false },
])(
  'keeps a complete registration summary within its bounds ($scenario)',
  async ({ count, retained }, { onTestFinished }) => {
    const { counts, expectMedia, release } = await fixture(onTestFinished, { registrationCount: count })
    await expectMedia(0)
    await release(0)
    const coldReplay = counts.history
    expect(coldReplay).toBeGreaterThan(0)
    await expectMedia(1)
    await release(1)
    if (retained) expect(counts.history).toBe(coldReplay)
    else expect(counts.history).toBeGreaterThan(coldReplay)
  },
)

onMac('keeps the successor lane summary when an earlier replay delivers late', async ({ onTestFinished }) => {
  const { counts, expectMedia } = await fixture(onTestFinished, { secondLane: true })
  let entered!: () => void
  let resume!: () => void
  const reading = new Promise<void>((resolve) => {
    entered = resolve
  })
  const waiting = new Promise<void>((resolve) => {
    resume = resolve
  })
  const create = host.createLocalArtifactReadStore
  const reader = vi.spyOn(host, 'createLocalArtifactReadStore').mockImplementationOnce((input) => {
    const store = create(input)
    return {
      ...store,
      async get(ref, signal) {
        const bytes = await store.get(ref, signal)
        entered()
        await waiting
        return bytes
      },
    }
  })
  onTestFinished(() => {
    reader.mockRestore()
  })
  const earlier = expectMedia(0, { legacy: true })
  try {
    await Promise.race([
      reading,
      earlier.then(() => {
        throw new Error('earlier read returned before blocking')
      }),
    ])
    const beforeSuccessor = counts.history
    await expectMedia(1, { legacy: true, otherLane: true })
    expect(counts.history).toBeGreaterThan(beforeSuccessor)
  } finally {
    resume()
    await earlier
  }
  const afterBoth = counts.history
  await expectMedia(2, { legacy: true, otherLane: true })
  expect(counts.history).toBe(afterBoth)
})

it('keeps replaying with an unproven reader', async ({ onTestFinished }) => {
  const { counts, expectMedia, release } = await fixture(onTestFinished, { unproven: true })
  for (const index of [0, 1]) {
    const before = counts.history
    await expectMedia(index)
    await release(index)
    expect(counts.history).toBeGreaterThan(before)
  }
})

onMac(
  'a warm registration summary cannot deliver a verification-only capture',
  async ({ onTestFinished }) => {
    const { counts, read, release } = await fixture(onTestFinished, { verificationOnly: true })
    await expect(read(1)).resolves.toHaveProperty('data')
    await release(1)
    const before = counts.history
    await expect(read(0)).resolves.toBeUndefined()
    expect(counts.history).toBe(before)
  },
)
