import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import * as asyncFs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { setTimeout as delay, setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import {
  createPackageManager,
  emptyLock,
  hashDirectory,
  packageDir,
  parseSource,
  readInventory,
  stableInventoryRows,
  withPackageVerification,
  writeLock,
} from '../src/index.js'
import { inspectStaged } from '../src/inspect.js'
import { canonical, capabilityHash } from '../src/integrity.js'
import {
  isRuntimePackageEligible,
  isSnapshotPackageEligible,
  verifyHashedPackageDirectory,
} from '../src/inventory.js'
import { previousSnapshot } from '../src/lifecycle.js'
import { type LockEntry, withLock } from '../src/lockfile.js'
import * as sources from '../src/sources.js'
import { previousPackageDir } from '../src/store.js'

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const roots: string[] = []

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function currentFixture(withUiEntries = false, extraFiles = 0) {
  const root = mkdtempSync(join(tmpdir(), 'agnes-inventory-round-'))
  roots.push(root)
  const profileDir = join(root, 'profiles', 'local-dev')
  mkdirSync(profileDir, { recursive: true })
  const id = '@acme/round'
  const directory = packageDir(root, 'local-dev', id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({
      name: id,
      version: '1.0.0',
      license: 'MIT',
      exports: './index.mjs',
      agnes: {
        plugins: [
          {
            id: 'ext:acme/round',
            export: 'main',
            apiRange: '^5.0.0',
            runtime: 'in-process',
            ...(withUiEntries
              ? {
                  uiEntries: [
                    { id: 'help', placement: 'sidebar', title: { en: 'Start here' }, configure: true },
                  ],
                }
              : {}),
            capabilities: {
              ui: true,
              streams: [
                {
                  name: 'events',
                  scope: 'profile',
                  lane: 'events',
                  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                  directions: ['outbound'],
                  maxFrameBytes: 1024,
                  maxBufferedBytes: 2048,
                  maxBytesPerSecond: 4096,
                },
              ],
            },
          },
        ],
        clientDescriptors: [{ rowId: 'ext:acme/round', path: './agnes.client.json' }],
      },
    }),
  )
  writeFileSync(join(directory, 'index.mjs'), 'export const main = () => {}\n')
  writeFileSync(join(directory, 'client.js'), 'export {}')
  writeFileSync(
    join(directory, 'agnes.client.json'),
    JSON.stringify({ client: { entry: './client.js', streams: ['events'] } }),
  )
  if (extraFiles) {
    const resources = join(directory, 'resources')
    mkdirSync(resources)
    for (let index = 0; index < extraFiles; index++) writeFileSync(join(resources, `${index}.txt`), '')
  }
  const tree = hashDirectory(directory, { exclude: [] })
  const source = { type: 'file' as const, ref: 'file:./round' }
  const checked = await inspectStaged({
    dir: directory,
    source,
    ceiling: ['ui', 'streams'],
    fetched: {
      dir: directory,
      version: '1.0.0',
      integrity: tree,
      license: 'MIT',
      dependencies: {},
    },
  })
  const lock = emptyLock('local-dev', '0.1.0')
  lock.policySnapshot.capabilityCeiling = ['ui', 'streams']
  lock.resolvedProfileHash = `sha256-${'0'.repeat(64)}`
  lock.seams = Object.fromEntries(
    ['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals'].map((name) => [
      name,
      { provider: 'local' },
    ]),
  )
  const entry = {
    version: '1.0.0',
    source,
    integrity: tree,
    treeIntegrity: tree,
    license: 'MIT',
    trust: 'trusted' as const,
    state: { installed: '2026-01-01T00:00:00Z', trusted: '2026-01-01T00:00:00Z', enabled: true },
    dependencies: {},
    previous: null,
    contributions: checked.preview.contributions,
    ...(checked.preview.declaredCapabilities
      ? { declaredCapabilities: checked.preview.declaredCapabilities }
      : {}),
  }
  lock.packages[id] = {
    ...entry,
    trustDecision: {
      integrity: tree,
      capabilityHash: capabilityHash(entry),
      decidedAt: '2026-01-01T00:00:00Z',
    },
  }
  writeLock(profileDir, lock)
  return {
    root,
    profileDir,
    id,
    directory,
    lock,
    manager: createPackageManager({ dataDir: root, agnesVersion: '0.1.0', references: async () => [] }),
  }
}

const assetDelivery = { fresh: true, purpose: 'asset-delivery' } as const

it.each([
  ['ordinary', {}, true],
  ['fresh', { fresh: true }, false],
  ['asset delivery', assetDelivery, false],
] as const)('%s inventory and a concurrent uninstall', async (_name, options, canWrite) => {
  const f = await currentFixture()
  const writer = createPackageManager({ dataDir: f.root, agnesVersion: '0.1.0', references: async () => [] })
  const entered = deferred<void>()
  const release = deferred<void>()
  const root = await asyncFs.realpath(f.directory)
  const readdir = asyncFs.readdir
  let held = false
  const spy = vi.spyOn(asyncFs, 'readdir').mockImplementation((async (
    ...args: Parameters<typeof readdir>
  ) => {
    if (!held && String(args[0]) === root) {
      held = true
      entered.resolve()
      await release.promise
    }
    return readdir(...args)
  }) as typeof readdir)
  const read = () => f.manager.inventory(f.profileDir, options)
  const reading = canWrite ? withPackageVerification(read) : read()
  const readOutcome = Promise.allSettled([reading])
  let removing: Promise<void> | undefined
  try {
    await entered.promise
    removing = writer.remove(f.profileDir, f.id)
    const window = delay(180, false)
    const wroteDuringHash = await Promise.race([removing.then(() => true), window])
    await window
    release.resolve()
    const [inventory] = await Promise.all([reading, removing])
    expect(wroteDuringHash).toBe(canWrite)
    expect(inventory.packages.map((row) => row.id)).toEqual(canWrite ? [] : [f.id])
    expect((await f.manager.inventory(f.profileDir, { settled: true })).packages).toEqual([])
  } finally {
    release.resolve()
    await Promise.allSettled([readOutcome, removing])
    spy.mockRestore()
  }
})

function pauseAfterOrdinaryHash(directory: string) {
  const entered = deferred<void>()
  const release = deferred<void>()
  const hash = sources.hashDirectoryAsync
  let held = false
  const spy = vi.spyOn(sources, 'hashDirectoryAsync').mockImplementation(async (path, options) => {
    const digest = await hash(path, options)
    if (path === directory && !held) {
      held = true
      entered.resolve()
      await release.promise
    }
    return digest
  })
  return { entered, release, spy }
}

it.each(['disable', 'update', 'deny capability', 'deny source', 'lower ceiling'] as const)(
  'revalidates an ordinary inventory when the administrator changes %s',
  async (change) => {
    const f = await currentFixture()
    const writer = createPackageManager({
      dataDir: f.root,
      agnesVersion: '0.1.0',
      references: async () => [],
    })
    const source = parseSource('file:./next')
    const next = join(f.profileDir, 'next')
    cpSync(f.directory, next, { recursive: true })
    const manifest = join(next, 'package.json')
    writeFileSync(
      manifest,
      JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), version: '2.0.0' }),
    )
    const { entered, release, spy } = pauseAfterOrdinaryHash(f.directory)
    const reading = f.manager.inventory(f.profileDir)
    const outcome = Promise.allSettled([reading])
    try {
      await entered.promise
      expect(existsSync(join(f.profileDir, '.agnes-lock.lock'))).toBe(false)
      switch (change) {
        case 'disable':
          await writer.setEnabled(f.profileDir, f.id, false)
          break
        case 'update': {
          const preview = await writer.inspect(f.profileDir, source)
          await writer.update(f.profileDir, f.id, source, { expectedIntegrity: preview.integrity })
          break
        }
        case 'deny capability':
          writeFileSync(join(f.profileDir, 'plugin-capabilities.json'), JSON.stringify({ deny: ['ui'] }))
          break
        case 'deny source':
          writeFileSync(
            join(f.profileDir, 'package-sources.json'),
            JSON.stringify({ allowedSources: 'official-only' }),
          )
          break
        case 'lower ceiling':
          f.lock.policySnapshot.capabilityCeiling = []
          await withLock(f.profileDir, async () => writeLock(f.profileDir, f.lock))
          break
      }
      release.resolve()
      if (change === 'deny source') {
        await expect(reading).rejects.toMatchObject({ code: 'E_PACKAGE_SOURCE_POLICY' })
        await expect(f.manager.inventory(f.profileDir, { settled: true })).rejects.toMatchObject({
          code: 'E_PACKAGE_SOURCE_POLICY',
        })
      } else {
        const current = await reading
        const row = current.packages[0]
        if (change === 'disable') expect(row?.enabled).toBe(false)
        if (change === 'update') {
          expect(row?.entry.version).toBe('2.0.0')
          expect(row?.verifiedRollbackTarget?.version).toBe('1.0.0')
        }
        if (change === 'deny capability')
          expect(row?.blockers).toContainEqual({
            code: 'policy',
            references: ['capability-blocked', 'ui'],
          })
        if (change === 'lower ceiling') expect(row?.blockers).not.toHaveLength(0)
        expect(current).toEqual(await f.manager.inventory(f.profileDir, { fresh: true }))
      }
    } finally {
      release.resolve()
      await outcome
      spy.mockRestore()
    }
  },
)

it('refuses bytes changed after ordinary hashing and discards the settled result', async () => {
  const f = await currentFixture()
  await f.manager.inventory(f.profileDir)
  const { entered, release, spy } = pauseAfterOrdinaryHash(f.directory)
  const reading = f.manager.inventory(f.profileDir)
  const outcome = Promise.allSettled([reading])
  try {
    await entered.promise
    writeFileSync(join(f.directory, 'index.mjs'), 'damaged bytes')
    release.resolve()
    await expect(reading).rejects.toMatchObject({ detail: { reason: 'tree-changed' } })
    await expect(f.manager.inventory(f.profileDir, { settled: true })).rejects.toBeDefined()
  } finally {
    release.resolve()
    await outcome
    spy.mockRestore()
  }
})

it.each(['policy', 'recovery', 'file and policy', 'directory'] as const)(
  'checks %s changes during an ordinary inventory’s final locked scan',
  async (change) => {
    const f = await currentFixture(false, 800)
    const { entered, release, spy } = pauseAfterOrdinaryHash(f.directory)
    const reading = f.manager.inventory(f.profileDir)
    const outcome = Promise.allSettled([reading])
    const policy = join(f.profileDir, 'plugin-capabilities.json')
    const runtimeTemp = join(f.profileDir, '.agnes-runtime-snapshots.json.tmp')
    try {
      await entered.promise
      const mutation = setImmediate().then(() => {
        if (!existsSync(join(f.profileDir, '.agnes-lock.lock'))) return false
        if (change === 'policy' || change === 'file and policy')
          writeFileSync(policy, JSON.stringify({ deny: ['ui'] }))
        if (change === 'recovery') writeFileSync(runtimeTemp, 'abandoned temporary state')
        if (change === 'file and policy') writeFileSync(join(f.directory, 'resources', '799.txt'), 'changed')
        if (change === 'directory') {
          const resources = join(f.directory, 'resources')
          renameSync(resources, join(f.root, 'moved'))
          writeFileSync(resources, 'directory replaced with a file')
        }
        return true
      })
      release.resolve()
      expect(await mutation).toBe(true)
      if (change === 'policy') {
        expect((await reading).packages[0]?.blockers).toContainEqual({
          code: 'policy',
          references: ['capability-blocked', 'ui'],
        })
      } else if (change === 'recovery') {
        expect((await reading).packages[0]?.id).toBe(f.id)
        expect(existsSync(runtimeTemp)).toBe(false)
      } else {
        await expect(reading).rejects.toMatchObject({ detail: { reason: 'tree-changed' } })
        await expect(f.manager.inventory(f.profileDir, { settled: true })).rejects.toBeDefined()
      }
    } finally {
      release.resolve()
      await outcome
      spy.mockRestore()
    }
  },
)

it('rechecks an ordinary inventory after an installed file is linked by a concurrent reader', async () => {
  const f = await currentFixture()
  const before = await f.manager.inventory(f.profileDir, { fresh: true })
  const { entered, release, spy } = pauseAfterOrdinaryHash(f.directory)
  const reading = f.manager.inventory(f.profileDir)
  const outcome = Promise.allSettled([reading])
  try {
    await entered.promise
    const file = join(f.directory, 'index.mjs')
    linkSync(file, join(f.root, 'linked.mjs'))
    release.resolve()
    expect(await reading).toEqual(before)
  } finally {
    release.resolve()
    await outcome
    spy.mockRestore()
  }
})

it.each(['valid', 'damaged'] as const)(
  'revalidates a %s runtime snapshot added during an ordinary scan',
  async (content) => {
    const f = await currentFixture()
    const writer = createPackageManager({ dataDir: f.root, agnesVersion: '0.1.0' })
    const entry = f.lock.packages[f.id]
    assert(entry?.treeIntegrity)
    const { entered, release, spy } = pauseAfterOrdinaryHash(f.directory)
    const reading = f.manager.inventory(f.profileDir)
    const outcome = Promise.allSettled([reading])
    try {
      await entered.promise
      expect(existsSync(join(f.profileDir, '.agnes-lock.lock'))).toBe(false)
      const pin = await writer.pinRuntimeSnapshot(f.profileDir, {
        pinId: 'inventory-pin',
        operationId: 'inventory-pin',
        purpose: 'recovery',
        packageId: f.id,
        selector: {
          kind: 'installed',
          expectedIntegrity: entry.integrity,
          expectedTreeIntegrity: entry.treeIntegrity,
        },
      })
      if (content === 'damaged') {
        const file = join(pin.snapshot.directory, 'index.mjs')
        // Replace rather than write through the pin's possible hard link to the installed file.
        rmSync(file)
        writeFileSync(file, 'invalid runtime code')
        release.resolve()
        await expect(reading).rejects.toMatchObject({ detail: { reason: 'runtime-tree-mismatch' } })
        await expect(f.manager.inventory(f.profileDir, { settled: true })).rejects.toMatchObject({
          detail: { reason: 'runtime-tree-mismatch' },
        })
      } else {
        release.resolve()
        const current = await reading
        expect(current.packages[0]?.id).toBe(f.id)
        expect(current).toEqual(await f.manager.inventory(f.profileDir, { fresh: true }))
        expect(await writer.listRuntimePins(f.profileDir)).toContainEqual(pin)
      }
    } finally {
      release.resolve()
      await outcome
      spy.mockRestore()
    }
  },
)

it('does not settle an older read when a newer scan has completed at the same boundary', async () => {
  const f = await currentFixture()
  const policy = join(f.profileDir, 'plugin-capabilities.json')
  const { entered, release, spy } = pauseAfterOrdinaryHash(f.directory)
  const reading = f.manager.inventory(f.profileDir)
  const outcome = Promise.allSettled([reading])
  try {
    await entered.promise
    writeFileSync(policy, JSON.stringify({ deny: ['ui'] }))
    const denied = await f.manager.inventory(f.profileDir)
    expect(denied.packages[0]?.blockers).not.toHaveLength(0)
    rmSync(policy)
    const newer = await f.manager.inventory(f.profileDir)
    release.resolve()
    expect(await reading).toEqual(newer)
    expect(await f.manager.inventory(f.profileDir, { settled: true })).toBe(newer)
  } finally {
    release.resolve()
    await outcome
    spy.mockRestore()
  }
})

async function assetInventoryFixture() {
  const f = await currentFixture()
  const external = join(f.root, 'release')
  const storeOptions = {
    dataDir: f.root,
    profileDir: f.profileDir,
    builtinDirectory: (id: string) => (id === '@acme/release' ? external : undefined),
  }
  const manager = createPackageManager({ ...storeOptions, agnesVersion: '0.1.0' })
  const parent = '@acme/asset-b'
  async function seed(
    id: string,
    { version = '1.0.0', directory = packageDir(f.root, f.lock.profile, id) } = {},
  ) {
    const installed = '2026-01-01T00:00:00Z'
    const example = id === '@acme/asset-a'
    const dependencies: Record<string, string> = example ? { [parent]: '^1.0.0' } : {}
    const metadata = example
      ? { displayName: 'Example', summary: 'Example', description: 'Example', exampleOf: parent }
      : undefined
    const source =
      id === '@acme/local'
        ? ({ type: 'local', ref: 'local:workspace/local' } as const)
        : ({ type: 'file', ref: `file:./${id.slice(id.indexOf('/') + 1)}` } as const)
    mkdirSync(directory, { recursive: true })
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({
        name: id,
        version,
        dependencies,
        license: 'MIT',
        exports: './index.mjs',
        agnes: {
          ...(metadata && { metadata }),
          plugins: [{ id: `ext:${id.slice(1)}`, export: 'main', apiRange: '^5.0.0', runtime: 'in-process' }],
        },
      }),
    )
    const payload = join(directory, 'index.mjs')
    writeFileSync(payload, 'export const main = () => {}\n')
    const integrity = hashDirectory(directory, { exclude: [] })
    const { preview } = await inspectStaged({
      dir: directory,
      source,
      fetched: { dir: directory, version, integrity, dependencies, license: 'MIT' },
    })
    const entry: LockEntry = {
      source,
      version,
      integrity,
      treeIntegrity: integrity,
      license: 'MIT',
      trust: id === '@acme/release' ? 'builtin' : 'trusted',
      dependencies,
      state: { installed, trusted: installed, enabled: id !== parent },
      contributions: preview.contributions,
      ...(preview.metadata && { metadata: preview.metadata }),
      ...(preview.declaredCapabilities && { declaredCapabilities: preview.declaredCapabilities }),
      previous: null,
    }
    entry.trustDecision = { integrity, capabilityHash: capabilityHash(entry), decidedAt: installed }
    f.lock.packages[id] = entry
    return { id, directory, entry, payload, integrity }
  }
  const release = await seed('@acme/release', { directory: external })
  const local = await seed('@acme/local')
  const c = await seed('@acme/asset-c')
  const b = await seed(parent)
  const rollback = await seed('@acme/asset-a', {
    directory: previousPackageDir({ dataDir: f.root, profile: f.lock.profile }, '@acme/asset-a'),
  })
  const a = await seed(rollback.id, { version: '1.1.0' })
  a.entry.previous = previousSnapshot(rollback.entry)
  f.lock.policySnapshot.workspacePackages = 'deny'
  writeLock(f.profileDir, f.lock)
  return { ...f, manager, storeOptions, a, b, c, local, release, rollback }
}

it('keeps the same full inventory and serial boundaries for asset delivery', async () => {
  const f = await assetInventoryFixture()
  const keys = generateKeyPairSync('ed25519')
  const statement = {
    keyId: 'test',
    issuedAt: '2026-01-01T00:00:00Z',
    entries: [
      {
        id: f.a.id,
        source: f.a.entry.source,
        version: f.a.entry.version,
        treeIntegrity: f.a.integrity,
        publisher: 'Inventory fixture',
      },
    ],
  }
  writeFileSync(
    join(f.profileDir, 'package-sources.json'),
    JSON.stringify({
      officialCatalog: {
        statement,
        signature: sign(null, Buffer.from(canonical(statement)), keys.privateKey).toString('base64'),
      },
      officialKeys: { test: keys.publicKey.export({ type: 'spki', format: 'pem' }) },
    }),
  )
  writeFileSync(join(f.profileDir, 'plugin-capabilities.json'), JSON.stringify({ deny: ['ui'] }))
  const ordinary = await f.manager.inventory(f.profileDir, { purpose: 'asset-delivery' })
  expect(ordinary).toEqual(readInventory(f.lock, f.storeOptions))
  expect(ordinary.packages.map((row) => row.id)).toEqual([
    f.a.id,
    f.b.id,
    f.c.id,
    f.local.id,
    f.release.id,
    f.id,
  ])
  expect(ordinary.packages[0]).toMatchObject({
    entry: { provenance: { verification: 'official-ed25519' } },
    verifiedRollbackTarget: { integrity: f.rollback.integrity, version: '1.0.0' },
    blockers: [{ code: 'dependency', references: ['example-parent-unavailable', f.b.id] }],
  })
  expect(ordinary.packages[3]?.blockers).toContainEqual({
    code: 'policy',
    references: ['workspace-packages-denied'],
  })
  expect(ordinary.packages[4]?.directory).toBe(f.release.directory)
  expect(ordinary.packages[5]?.blockers).toContainEqual({
    code: 'policy',
    references: ['capability-blocked', 'ui'],
  })

  const aGate = deferred<void>()
  const bGate = deferred<void>()
  const localGate = deferred<void>()
  const releaseGate = deferred<void>()
  const gates = new Map([
    [f.a.directory, aGate],
    [f.b.directory, bGate],
    [f.local.directory, localGate],
    [f.release.directory, releaseGate],
  ])
  const started: string[] = []
  const realHash = sources.hashDirectoryAsync
  const hash = vi.spyOn(sources, 'hashDirectoryAsync').mockImplementation(async (directory, options) => {
    started.push(directory)
    await gates.get(directory)?.promise
    return realHash(directory, options)
  })
  const reading = f.manager.inventory(f.profileDir, assetDelivery)
  const settled = Promise.allSettled([reading])
  try {
    await vi.waitFor(() => expect(started).toEqual([f.a.directory, f.b.directory]))
    bGate.resolve()
    await vi.waitFor(() => expect(started).toEqual([f.a.directory, f.b.directory, f.c.directory]))
    aGate.resolve()
    await vi.waitFor(() =>
      expect(started).toEqual([
        f.a.directory,
        f.b.directory,
        f.c.directory,
        f.rollback.directory,
        f.local.directory,
      ]),
    )
    localGate.resolve()
    await vi.waitFor(() => expect(started.at(-1)).toBe(f.release.directory))
    expect(started).not.toContain(f.directory)
    releaseGate.resolve()
    const fast = await reading
    expect(fast).toEqual(ordinary)
    expect(Object.isFrozen(fast.packages[0]?.verifiedRollbackTarget)).toBe(true)
  } finally {
    for (const gate of gates.values()) gate.resolve()
    await settled
    hash.mockRestore()
  }
})

it('drains held asset rows before reporting the earliest failure and releasing the package lock', async () => {
  const f = await assetInventoryFixture()
  const original = readFileSync(f.a.payload)
  writeFileSync(f.rollback.payload, 'broken rollback')
  writeFileSync(f.b.payload, 'broken unrelated package')
  const hold = deferred<void>()
  const firstEntered = deferred<void>()
  const siblingHashed = deferred<void>()
  const started: string[] = []
  const realHash = sources.hashDirectoryAsync
  const hash = vi.spyOn(sources, 'hashDirectoryAsync').mockImplementation(async (directory, options) => {
    started.push(directory)
    if (directory === f.a.directory) {
      firstEntered.resolve()
      await hold.promise
    }
    const digest = await realHash(directory, options)
    if (directory === f.b.directory) siblingHashed.resolve()
    return digest
  })
  let finished = false
  const reading = f.manager.inventory(f.profileDir, assetDelivery).then(
    () => {
      finished = true
      return undefined
    },
    (error: unknown) => {
      finished = true
      return error
    },
  )
  let writer: Promise<void> | undefined
  let wrote = false
  try {
    await firstEntered.promise
    writer = withLock(f.profileDir, async () => {
      f.b.entry.state.enabled = true
      writeLock(f.profileDir, f.lock)
      wrote = true
    })
    await vi.waitFor(() => expect(started).toEqual([f.a.directory, f.b.directory]))
    await siblingHashed.promise
    await setImmediate()
    expect(finished).toBe(false)
    expect(wrote).toBe(false)
    expect(existsSync(join(f.profileDir, '.agnes-lock.lock'))).toBe(true)
    expect(started).toEqual([f.a.directory, f.b.directory])
    hold.resolve()
    expect(await reading).toMatchObject({ code: 'E_PACKAGE_INTEGRITY', detail: { id: f.a.id } })
    expect(started).toEqual([f.a.directory, f.b.directory, f.rollback.directory])
    await writer
    writeFileSync(f.rollback.payload, original)
    writeFileSync(f.b.payload, original)
    const fresh = await f.manager.inventory(f.profileDir, assetDelivery)
    expect(fresh.packages[1]).toMatchObject({ id: f.b.id, enabled: true })
    expect(fresh.packages[0]?.blockers).toEqual([])
  } finally {
    hold.resolve()
    await Promise.allSettled([reading, writer])
    hash.mockRestore()
  }
})

it('preflights asset store collisions without changing normal read error order', async () => {
  const f = await assetInventoryFixture()
  f.lock.packages['acme/collision'] = f.c.entry
  f.lock.packages.acme__collision = f.c.entry
  writeLock(f.profileDir, f.lock)
  writeFileSync(f.a.payload, 'broken first package')
  await expect(f.manager.inventory(f.profileDir, { purpose: 'asset-delivery' })).rejects.toMatchObject({
    code: 'E_PACKAGE_INTEGRITY',
    detail: { id: f.a.id },
  })
  await expect(f.manager.inventory(f.profileDir, assetDelivery)).rejects.toThrow(
    'package store path collision',
  )
})

it('discards file observations made by a sibling that succeeds after an asset row fails', async () => {
  const f = await assetInventoryFixture()
  const aged = new Date('2025-01-01T00:00:00Z')
  utimesSync(f.b.payload, aged, aged)
  utimesSync(join(f.b.directory, 'package.json'), aged, aged)
  const original = readFileSync(f.a.payload)
  writeFileSync(f.a.payload, 'broken first package')
  const firstHashed = deferred<void>()
  const allowSibling = deferred<void>()
  const realHash = sources.hashDirectoryAsync
  const hash = vi.spyOn(sources, 'hashDirectoryAsync').mockImplementation(async (directory, options) => {
    if (directory === f.b.directory) await allowSibling.promise
    const digest = await realHash(directory, options)
    if (directory === f.a.directory) firstHashed.resolve()
    return digest
  })
  const reading = f.manager.inventory(f.profileDir, assetDelivery)
  const settled = Promise.allSettled([reading])
  try {
    await firstHashed.promise
    await setImmediate()
    allowSibling.resolve()
    await expect(reading).rejects.toMatchObject({
      code: 'E_PACKAGE_INTEGRITY',
      detail: { id: f.a.id },
    })
  } finally {
    allowSibling.resolve()
    await settled
    hash.mockRestore()
  }
  // With the original metadata restored, only invalidation of the late observation forces a reread.
  writeFileSync(f.a.payload, original)
  writeFileSync(f.b.payload, Buffer.alloc(original.length, 'x'))
  utimesSync(f.b.payload, aged, aged)
  await expect(f.manager.inventory(f.profileDir, assetDelivery)).rejects.toMatchObject({
    code: 'E_PACKAGE_INTEGRITY',
    detail: { id: f.b.id },
  })
})

it('shares an ordinary in-flight read, then verifies bytes again even without a manager mutation', async () => {
  const f = await currentFixture()
  const root = await asyncFs.realpath(f.directory)
  const walks = vi.spyOn(asyncFs, 'readdir')
  try {
    await withPackageVerification(async () => {
      const first = await f.manager.inventory(f.profileDir)
      expect(await f.manager.inventory(f.profileDir)).toEqual(first)
      expect(walks.mock.calls.filter(([path]) => path === root)).toHaveLength(1)
      const displaced = join(f.root, 'displaced')
      renameSync(f.directory, displaced)
      cpSync(displaced, f.directory, { recursive: true })
      writeFileSync(join(f.directory, 'index.mjs'), 'changed in the replacement tree')
      try {
        await expect(f.manager.inventory(f.profileDir)).rejects.toMatchObject({ code: 'E_PACKAGE_INTEGRITY' })
      } finally {
        rmSync(f.directory, { recursive: true })
        renameSync(displaced, f.directory)
      }
    })
  } finally {
    walks.mockRestore()
  }
  const [first, second] = await Promise.all([
    f.manager.inventory(f.profileDir),
    f.manager.inventory(f.profileDir),
  ])
  expect(first).toBe(second)
  expect(Object.isFrozen(first.packages)).toBe(true)
  const warm = await f.manager.inventory(f.profileDir)
  expect(warm).toEqual(first)
  expect(await f.manager.inventory(f.profileDir, { fresh: true })).toEqual(first)
  const [fresh, follower] = await Promise.all([
    f.manager.inventory(f.profileDir, { fresh: true }),
    f.manager.inventory(f.profileDir),
  ])
  expect(fresh).toBe(follower)
  expect(fresh).toEqual(first)
  writeFileSync(join(f.directory, 'index.mjs'), 'changed bytes')
  const failures = await Promise.allSettled([
    f.manager.inventory(f.profileDir),
    f.manager.inventory(f.profileDir),
    f.manager.inventory(f.profileDir, { fresh: true }),
  ])
  expect(failures.every((result) => result.status === 'rejected')).toBe(true)
  writeFileSync(join(f.directory, 'index.mjs'), 'export const main = () => {}\n')
  expect((await f.manager.inventory(f.profileDir)).packages[0]?.enabled).toBe(true)
})

it('carries only the verified installed annotation and leaves the lock-derived identity unchanged', async () => {
  const f = await currentFixture(true)
  const first = await f.manager.inventory(f.profileDir)
  const [row] = first.packages
  expect(row?.uiEntries).toEqual([
    {
      id: 'help',
      placement: 'sidebar',
      title: { en: 'Start here' },
      configure: true,
      rowId: 'ext:acme/round',
    },
  ])
  expect(row?.entry).not.toHaveProperty('uiEntries')
  expect(stableInventoryRows(first.packages)[0]).not.toHaveProperty('uiEntries')
  expect(row?.contributions[0]).not.toHaveProperty('uiEntries')
  const treeIntegrity = row?.entry.treeIntegrity
  if (!row || !treeIntegrity) throw new Error('fixture has no verified tree')
  const manifestPath = join(f.directory, 'package.json')
  writeFileSync(manifestPath, readFileSync(manifestPath, 'utf8').replace('Start here', 'Other text'))
  expect(() =>
    verifyHashedPackageDirectory(
      f.id,
      row.entry,
      f.directory,
      f.lock.policySnapshot.capabilityCeiling,
      treeIntegrity,
    ),
  ).toThrow(/UI entries differ from the verified package manifest/)
  expect((await f.manager.inventory(f.profileDir, { settled: true })).packages[0]?.uiEntries).toEqual(
    row?.uiEntries,
  )
  await expect(f.manager.inventory(f.profileDir, { fresh: true })).rejects.toMatchObject({
    code: 'E_PACKAGE_INTEGRITY',
  })
  await expect(f.manager.inventory(f.profileDir, { settled: true })).rejects.toMatchObject({
    code: 'E_PACKAGE_INTEGRITY',
  })
})

it('shares fresh verification only while waiting for the lock and for the same purpose', async () => {
  const f = await currentFixture()
  const fresh = () => f.manager.inventory(f.profileDir, { fresh: true })
  const queued = await withLock(f.profileDir, async () => [
    ...Array.from({ length: 5 }, fresh),
    f.manager.inventory(f.profileDir, { fresh: true, purpose: 'asset-delivery' }),
  ])
  const [first, ...rest] = await Promise.all(queued)
  expect(rest.pop()).not.toBe(first)
  for (const result of rest) expect(result).toBe(first)
  expect(await fresh()).not.toBe(first)

  // Finishing a scan must leave the next waiting batch available to join.
  const running = fresh()
  // Queue the barrier before the next scan so the FIFO lock still holds that scan when we join.
  const barrier = withLock(f.profileDir, async () => {
    await running
    return [fresh()]
  })
  const waiting = fresh()
  const [joining] = await barrier
  const [next, joined] = await Promise.all([waiting, joining])
  expect(joined).toBe(next)

  const file = join(f.directory, 'index.mjs')
  const original = readFileSync(file)
  writeFileSync(file, 'invalid')
  const failed = await withLock(f.profileDir, async () => [fresh(), fresh()])
  const [one, two] = await Promise.allSettled(failed)
  expect(one).toMatchObject({ status: 'rejected', reason: { code: 'E_PACKAGE_INTEGRITY' } })
  if (one?.status !== 'rejected' || two?.status !== 'rejected') throw Error('expected both reads to fail')
  expect(two.reason).toBe(one.reason)
  writeFileSync(file, original)
  expect(await fresh()).toEqual(first)
})

it.each([false, true])('rejects a late fresh reader after hashing old bytes (queued: %s)', async (queued) => {
  const f = await currentFixture()
  const hashed = deferred<void>()
  const release = deferred<void>()
  const hash = sources.hashDirectoryAsync
  const spy = vi.spyOn(sources, 'hashDirectoryAsync').mockImplementation(async (directory, options) => {
    const digest = await hash(directory, options)
    if (directory === f.directory) {
      hashed.resolve()
      await release.promise
    }
    return digest
  })
  const fresh = () => f.manager.inventory(f.profileDir, { fresh: true })
  try {
    const [first] = queued ? await withLock(f.profileDir, async () => [fresh()]) : [fresh()]
    await hashed.promise
    writeFileSync(join(f.directory, 'index.mjs'), 'changed after hashing')
    const late = fresh()
    release.resolve()
    await first
    await expect(late).rejects.toMatchObject({ code: 'E_PACKAGE_INTEGRITY' })
  } finally {
    release.resolve()
    spy.mockRestore()
  }
})

it('cuts read boundaries on mutations, fresh verification and administrator policy changes', async () => {
  const f = await currentFixture()
  expect((await f.manager.inventory(f.profileDir)).packages[0]?.enabled).toBe(true)
  const alias = join(f.root, 'profile-alias')
  symlinkSync(dirname(f.profileDir), alias, 'junction')
  const release = deferred<void>()
  const held = withLock(f.profileDir, () => release.promise)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const disable = f.manager.enable(f.profileDir, f.id, false)
    await vi.advanceTimersByTimeAsync(11)
    const during = f.manager.inventory(join(alias, f.lock.profile))
    // Release between the disable's first lock retry and the inventory's first retry.
    await vi.advanceTimersByTimeAsync(13)
    release.resolve()
    await held
    let settled = false
    const operations = Promise.all([disable, during])
    void operations.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    await vi.waitFor(() => expect(settled).toBe(true))
    const [, inventory] = await operations
    expect(inventory.packages[0]?.enabled).toBe(false)
  } finally {
    release.resolve()
    await held
    vi.useRealTimers()
  }
  await f.manager.enable(f.profileDir, f.id, true)
  const ordinary = f.manager.inventory(f.profileDir)
  const fresh = f.manager.inventory(f.profileDir, { fresh: true })
  expect(await ordinary).not.toBe(await fresh)
  const oldPolicy = f.manager.inventory(f.profileDir)
  writeFileSync(join(f.profileDir, 'plugin-capabilities.json'), JSON.stringify({ deny: ['ui'] }))
  const denied = f.manager.inventory(f.profileDir)
  expect(await oldPolicy).not.toBe(await denied)
  expect((await denied).packages[0]?.blockers).toContainEqual({
    code: 'policy',
    references: ['capability-blocked', 'ui'],
  })
  expect((await f.manager.inventory(f.profileDir, { fresh: true })).packages[0]?.blockers).toContainEqual({
    code: 'policy',
    references: ['capability-blocked', 'ui'],
  })
  writeFileSync(join(f.profileDir, 'plugin-capabilities.json'), '{}')
  writeFileSync(
    join(f.profileDir, 'package-sources.json'),
    JSON.stringify({ allowedSources: 'official-only' }),
  )
  await expect(f.manager.inventory(f.profileDir)).rejects.toMatchObject({ code: 'E_PACKAGE_SOURCE_POLICY' })
  writeFileSync(join(f.profileDir, 'package-sources.json'), '{}')
  expect((await f.manager.inventory(f.profileDir)).packages[0]?.blockers).toEqual([])
  const entry = f.lock.packages[f.id]
  if (!entry) throw new Error('missing fixture entry')
  await f.manager.untrust(f.profileDir, f.id, {
    integrity: entry.integrity,
    capabilityHash: capabilityHash(entry),
  })
  expect((await f.manager.inventory(f.profileDir)).packages[0]).toMatchObject({
    trusted: false,
    enabled: false,
  })
})

it('blocks one package with removed package-level agnes.capabilities without aborting inventory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-inventory-isolation-'))
  roots.push(root)
  const profileDir = join(root, 'profiles', 'local-dev')
  mkdirSync(profileDir, { recursive: true })
  const lock = emptyLock('local-dev', '0.1.0')
  lock.resolvedProfileHash = `sha256-${'0'.repeat(64)}`
  lock.seams = Object.fromEntries(
    ['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals'].map((name) => [
      name,
      { provider: 'local' },
    ]),
  )
  lock.policySnapshot = { capabilityCeiling: [], workspacePackages: 'require-project-trust' }
  for (const [id, agnes] of [
    [
      'acme/stale-skill',
      { provides: ['skills'], capabilities: {}, plugins: [{ export: 'main', apiRange: '^5.0.0' }] },
    ],
    ['acme/good', { plugins: [{ export: 'main', apiRange: '^5.0.0' }] }],
  ] as const) {
    const directory = packageDir(root, 'local-dev', id)
    mkdirSync(directory, { recursive: true })
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({ name: id, version: '1.0.0', license: 'MIT', exports: './index.mjs', agnes }),
    )
    writeFileSync(join(directory, 'index.mjs'), 'export const main = () => {}\n')
    const treeIntegrity = hashDirectory(directory, { exclude: [] })
    lock.packages[id] = {
      version: '1.0.0',
      source: { type: 'file', ref: `file:./${id}` },
      integrity: treeIntegrity,
      trust: 'trusted',
      license: 'MIT',
      state: { installed: '2026-09-21T00:00:00.000Z', trusted: null, enabled: false },
      dependencies: {},
      previous: null,
      contributions: [],
      treeIntegrity,
    }
  }
  writeLock(profileDir, lock)
  const inventory = readInventory(lock, { dataDir: root, profileDir, ceiling: [] })
  const stale = inventory.packages.find((p) => p.id === 'acme/stale-skill')
  expect(stale?.blockers).toEqual([
    { code: 'incompatible', references: ['agnes-metadata', 'docs/guide/packages.md'] },
  ])
  if (!stale) throw new Error('missing stale row')
  expect(isRuntimePackageEligible({ ...stale, trusted: true, enabled: true })).toBe(false)
  expect(inventory.packages.find((p) => p.id === 'acme/good')).toBeDefined()
})

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it.each([
  [{ apiRange: '^5.0.0', export: 'panel', id: 'web:legacy/panel' }, ['reserved-row-id:web:']],
  [{ export: 'panel', id: 'ext:legacy/panel' }, ['plugin-api-range-required', 'docs/guide/packages.md']],
  [
    { apiRange: '^99.0.0', export: 'panel', id: 'ext:legacy/panel' },
    ['plugin-api-range-incompatible', 'docs/guide/packages.md'],
  ],
])('keeps a legacy package %j in inventory as a deletable blocker', async (plugin, references) => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-inventory-legacy-web-'))
  roots.push(root)
  const profileDir = join(root, 'profiles', 'local-dev')
  mkdirSync(profileDir, { recursive: true })
  const id = 'acme/pkg-a'
  const directory = packageDir(root, 'local-dev', id)
  mkdirSync(dirname(directory), { recursive: true })
  cpSync(join(fixtures, 'pkg-a'), directory, { recursive: true })
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({
      name: id,
      version: '1.0.0',
      license: 'MIT',
      exports: './index.mjs',
      agnes: { plugins: [plugin] },
    }),
  )
  writeFileSync(join(directory, 'index.mjs'), 'export default () => ({})\n')
  const treeIntegrity = hashDirectory(directory, { exclude: [] })
  const lock = emptyLock('local-dev', '0.1.0')
  lock.resolvedProfileHash = `sha256-${'0'.repeat(64)}`
  lock.seams = Object.fromEntries(
    ['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals'].map((name) => [
      name,
      { provider: 'local' },
    ]),
  )
  lock.policySnapshot = { capabilityCeiling: [], workspacePackages: 'require-project-trust' }
  lock.packages[id] = {
    version: '1.0.0',
    source: { type: 'file', ref: 'file:./legacy' },
    integrity: treeIntegrity,
    trust: 'trusted',
    license: 'MIT',
    state: { installed: '2026-09-21T00:00:00.000Z', trusted: null, enabled: false },
    dependencies: {},
    previous: null,
    contributions: [],
    treeIntegrity,
  }
  const entry = lock.packages[id]
  if (!entry) throw new Error('missing legacy package')
  const { previous: _previous, ...snapshot } = entry
  entry.previous = snapshot
  cpSync(directory, previousPackageDir({ dataDir: root, profile: 'local-dev' }, id), { recursive: true })
  writeLock(profileDir, lock)

  const inventory = readInventory(lock, { dataDir: root, profileDir, ceiling: [] })
  expect(inventory.packages[0]?.blockers).toEqual([{ code: 'incompatible', references }])
  expect(inventory.packages[0]?.verifiedRollbackTarget).toBeNull()
  const row = inventory.packages[0]
  if (!row) throw new Error('missing legacy inventory')
  expect(isRuntimePackageEligible({ ...row, trusted: true, enabled: true })).toBe(false)
  expect(isSnapshotPackageEligible({ ...row, trusted: true })).toBe(false)
  const manager = createPackageManager({
    dataDir: root,
    cwd: root,
    agnesVersion: '0.1.0',
    references: async () => [],
  })
  await expect(
    manager.trust(profileDir, id, { integrity: treeIntegrity, capabilityHash: row.capabilityHash }),
  ).rejects.toMatchObject({ code: 'E_PACKAGE_BLOCKED' })
  await expect(manager.enable(profileDir, id, true)).rejects.toMatchObject({ code: 'E_PACKAGE_BLOCKED' })
  const sourceDir = join(root, 'migrated')
  cpSync(directory, sourceDir, { recursive: true })
  writeFileSync(
    join(sourceDir, 'package.json'),
    JSON.stringify({
      name: id,
      version: '1.0.1',
      license: 'MIT',
      exports: './index.mjs',
      agnes: { plugins: [{ apiRange: '^5.0.0', export: 'panel', id: 'ext:legacy/panel' }] },
    }),
  )
  const source = parseSource('file:./migrated')
  const preview = await manager.inspect(profileDir, source)
  await manager.update(profileDir, id, source, { expectedIntegrity: preview.integrity })
  expect((await manager.inventory(profileDir)).packages[0]?.verifiedRollbackTarget).toBeNull()
  if (!preview.capabilityHash) throw new Error('missing migrated capability hash')
  await manager.trust(profileDir, id, {
    integrity: preview.integrity,
    capabilityHash: preview.capabilityHash,
  })
  await manager.enable(profileDir, id, true)
  const migrated = (await manager.inventory(profileDir)).packages[0]
  if (!migrated) throw new Error('missing migrated package')
  expect(isRuntimePackageEligible(migrated)).toBe(true)
  await manager.remove(profileDir, id)
  expect((await manager.inventory(profileDir)).packages).toEqual([])
  expect(existsSync(directory)).toBe(false)
})

// The immutable tree is unchanged; older normalization lost only the client stream grants.
it('opens an earlier reviewed snapshot without granting newly discovered streams, then requires a reviewed update', async () => {
  const f = await currentFixture()
  const entry = f.lock.packages[f.id]
  assert(entry?.contributions && entry.trustDecision)
  entry.contributions = entry.contributions.map((row) => {
    if (!('client' in row) || !row.client) return row
    const { streams: _streams, ...client } = row.client
    return { ...row, client }
  })
  const priorHash = capabilityHash(entry)
  entry.trustDecision = { ...entry.trustDecision, capabilityHash: priorHash }
  writeLock(f.profileDir, f.lock)
  const old = (await f.manager.inventory(f.profileDir)).packages[0]
  assert(old)
  expect(old.trusted).toBe(true)
  expect(old.capabilityHash).toBe(priorHash)
  expect(old.contributions.every((row) => !('client' in row) || !row.client?.streams)).toBe(true)
  const source = parseSource(`file:${f.directory.split(sep).join('/')}`)
  const preview = await f.manager.inspect(f.profileDir, source)
  assert(preview.capabilityHash)
  expect(preview.capabilityHash).not.toBe(priorHash)
  expect(
    preview.contributions.some((row) => 'client' in row && row.client?.streams?.includes('events')),
  ).toBe(true)
  await f.manager.update(f.profileDir, f.id, source, {
    expectedIntegrity: preview.integrity,
    expectedInstalledIntegrity: old.entry.integrity,
    activation: {
      expectedInstalledIntegrity: old.entry.integrity,
      trust: { integrity: preview.integrity, capabilityHash: preview.capabilityHash },
    },
  })
  const updated = (await f.manager.inventory(f.profileDir)).packages[0]
  assert(updated)
  expect(updated).toMatchObject({ trusted: true, enabled: true, capabilityHash: preview.capabilityHash })
  expect(updated.contributions).toEqual(preview.contributions)
  const changed = structuredClone(f.lock)
  const changedEntry = changed.packages[f.id]
  assert(changedEntry)
  changedEntry.contributions = preview.contributions.map((row) =>
    'client' in row && row.client ? { ...row, client: { ...row.client, streams: ['unreviewed'] } } : row,
  )
  expect(() => readInventory(changed, { dataDir: f.root, profileDir: f.profileDir })).toThrow(
    'metadata differs',
  )
})

it('serves a settled read from the last complete one: no lock, no re-hash, until a write or a boundary change', async () => {
  const f = await currentFixture()
  const first = await f.manager.inventory(f.profileDir)
  const index = join(f.directory, 'index.mjs')
  const lockFile = join(f.profileDir, '.agnes-lock.lock')
  // A live holder of the package lock and an edit to installed bytes: nothing an ordinary read tolerates.
  writeFileSync(lockFile, String(process.pid))
  writeFileSync(index, 'changed bytes')
  try {
    const settled = await Promise.race([
      f.manager.inventory(f.profileDir, { settled: true }),
      new Promise<'waited'>((done) => setTimeout(() => done('waited'), 2000)),
    ])
    expect(settled).toBe(first)
  } finally {
    rmSync(lockFile, { force: true })
  }
  // Ordinary and fresh reads keep verifying bytes: the guarantee given up is for settled readers only.
  await expect(f.manager.inventory(f.profileDir, { fresh: true })).rejects.toBeDefined()
  // Once a verifying read has failed, the earlier complete one is no longer served.
  await expect(f.manager.inventory(f.profileDir, { settled: true })).rejects.toBeDefined()
})

it('stops serving the settled read after an ordinary read fails verification', async () => {
  const f = await currentFixture()
  const first = await f.manager.inventory(f.profileDir)
  writeFileSync(join(f.directory, 'index.mjs'), 'changed bytes')
  expect(await f.manager.inventory(f.profileDir, { settled: true })).toBe(first)
  await expect(f.manager.inventory(f.profileDir)).rejects.toBeDefined()
  await expect(f.manager.inventory(f.profileDir, { settled: true })).rejects.toBeDefined()
})

it('registers the first settled read and refreshes the settled one on every ordinary or fresh read', async () => {
  const f = await currentFixture()
  const first = await f.manager.inventory(f.profileDir, { settled: true })
  expect(await f.manager.inventory(f.profileDir, { settled: true })).toBe(first)
  const ordinary = await f.manager.inventory(f.profileDir)
  expect(ordinary).not.toBe(first)
  expect(await f.manager.inventory(f.profileDir, { settled: true })).toBe(ordinary)
  const fresh = await f.manager.inventory(f.profileDir, { fresh: true })
  expect(await f.manager.inventory(f.profileDir, { settled: true })).toBe(fresh)
  // `fresh` wins over `settled`: a publication read is never answered from memory.
  expect(await f.manager.inventory(f.profileDir, { fresh: true, settled: true })).not.toBe(fresh)
})

it('drops the settled read on a package write, a changed policy file, and a write that overlapped the read', async () => {
  const f = await currentFixture()
  const same = async () => {
    const settled = await f.manager.inventory(f.profileDir, { settled: true })
    // Equivalence: whatever a settled read returns is what a verifying read returns now.
    expect(settled).toEqual(await f.manager.inventory(f.profileDir, { fresh: true }))
    return settled
  }
  expect((await same()).packages[0]?.enabled).toBe(true)
  await f.manager.enable(f.profileDir, f.id, false)
  expect((await same()).packages[0]?.enabled).toBe(false)
  await f.manager.enable(f.profileDir, f.id, true)
  expect((await same()).packages[0]?.enabled).toBe(true)
  // Another process rewriting a policy file changes the boundary, not this process's epoch.
  await f.manager.inventory(f.profileDir, { settled: true })
  writeFileSync(join(f.profileDir, 'plugin-capabilities.json'), JSON.stringify({ deny: ['ui'] }))
  expect((await same()).packages[0]?.blockers).toContainEqual({
    code: 'policy',
    references: ['capability-blocked', 'ui'],
  })
  writeFileSync(join(f.profileDir, 'plugin-capabilities.json'), '{}')
  expect((await same()).packages[0]?.blockers).toEqual([])
  // A write that starts while a read is running, without touching the boundary files: the read's
  // result must not become the settled one while that write is still waiting for the lock.
  const overlapped = f.manager.inventory(f.profileDir)
  const recovery = f.manager.recover(f.profileDir)
  const read = await overlapped
  expect(await f.manager.inventory(f.profileDir, { settled: true })).not.toBe(read)
  await recovery
})

it('keeps the settled read across pin bookkeeping, which changes neither the lock nor the trees', async () => {
  const f = await currentFixture()
  const first = await f.manager.inventory(f.profileDir)
  await f.manager.collectRuntimeSnapshots(f.profileDir)
  await f.manager.listRuntimePins(f.profileDir)
  expect(await f.manager.inventory(f.profileDir, { settled: true })).toBe(first)
})

it('detects sharedTools drift between lock entry and installed manifest', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-inventory-shared-tools-'))
  roots.push(root)
  const profileDir = join(root, 'profiles', 'local-dev')
  mkdirSync(profileDir, { recursive: true })
  const id = '@acme/shared-drift'
  const directory = packageDir(root, 'local-dev', id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({
      name: id,
      version: '1.0.0',
      license: 'MIT',
      exports: './index.mjs',
      agnes: {
        plugins: [
          {
            id: 'ext:acme/shared-drift',
            export: 'main',
            apiRange: '^5.0.0',
            runtime: 'in-process',
            inject: ['tools'],
            capabilities: { tools: { prefix: 'drift_', names: ['drift_read', 'drift_write'] } },
          },
        ],
        bundles: { base: { profile: { toolPolicy: { readOnly: true } } } },
        sharedTools: ['drift_read'],
      },
    }),
  )
  writeFileSync(join(directory, 'index.mjs'), 'export const main = () => {}\n')
  const tree = hashDirectory(directory, { exclude: [] })
  const source = { type: 'file' as const, ref: 'file:./shared-drift' }
  const checked = await inspectStaged({
    dir: directory,
    source,
    ceiling: ['tools'],
    fetched: { dir: directory, version: '1.0.0', integrity: tree, license: 'MIT', dependencies: {} },
  })
  expect(checked.preview.sharedTools).toEqual(['drift_read'])

  const lock = emptyLock('local-dev', '0.1.0')
  lock.policySnapshot.capabilityCeiling = ['tools']
  lock.resolvedProfileHash = `sha256-${'0'.repeat(64)}`
  lock.seams = Object.fromEntries(
    ['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals'].map((name) => [
      name,
      { provider: 'local' },
    ]),
  )
  const entry: LockEntry = {
    version: '1.0.0',
    source,
    integrity: tree,
    treeIntegrity: tree,
    license: 'MIT',
    trust: 'trusted',
    state: { installed: '2026-01-01T00:00:00Z', trusted: '2026-01-01T00:00:00Z', enabled: true },
    dependencies: {},
    previous: null,
    contributions: checked.preview.contributions,
    sharedTools: ['drift_read'],
    ...(checked.preview.declaredCapabilities
      ? { declaredCapabilities: checked.preview.declaredCapabilities }
      : {}),
  }
  entry.trustDecision = {
    integrity: tree,
    capabilityHash: capabilityHash(entry),
    decidedAt: '2026-01-01T00:00:00Z',
  }
  lock.packages[id] = entry
  writeLock(profileDir, lock)

  const ok = readInventory(lock, { dataDir: root, profileDir })
  expect(ok.packages[0]?.entry.sharedTools).toEqual(['drift_read'])

  const driftedDifferent = structuredClone(lock)
  driftedDifferent.packages[id]!.sharedTools = ['drift_write']
  expect(() => readInventory(driftedDifferent, { dataDir: root, profileDir })).toThrow('metadata differs')

  const driftedMissing = structuredClone(lock)
  delete driftedMissing.packages[id]!.sharedTools
  expect(() => readInventory(driftedMissing, { dataDir: root, profileDir })).toThrow('metadata differs')
})
