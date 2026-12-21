import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PluginStream } from '@agnes/extension-api'
import {
  type AdditiveUiGrant,
  additiveUiBindingDigest,
  createPackageUiStorage,
  pluginRowSource,
} from '@agnes/host'
import {
  capabilityHash,
  emptyLock,
  hashDirectory,
  type LockEntry,
  readPackageUiEpoch,
  writeLock,
} from '@agnes/package-manager'
import {
  buildRuntimeTarget,
  createPluginRow,
  type RuntimeConvergenceReport,
} from '@agnes/plugin-runtime/host'
import { createPluginStreamBroker, type StreamPrincipal } from '@agnes/plugin-streams'
import type { ClientModuleRosterRow, PluginStreamGrant, StreamDeclaration } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { createProfileAdditiveStreamAuthority } from '../src/profile-stream-authority.js'

const profile = 'local-dev'
const packageId = '@sample/panel'
const dependency = 'ext:sample/dependency'
const stream: StreamDeclaration = {
  name: 'panel.events',
  scope: 'profile',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  directions: ['outbound'],
  lane: 'events',
  maxFrameBytes: 4096,
  maxBufferedBytes: 32768,
  maxBytesPerSecond: 122880,
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function fixture(root: string, lifetime: AbortSignal, count = 1, tick?: () => number) {
  const sourceDirectory = join(root, 'installed')
  await mkdir(sourceDirectory)
  const moduleFile = join(sourceDirectory, 'panel.mjs')
  await writeFile(moduleFile, 'export function apply() {}\n')
  const integrity = hashDirectory(sourceDirectory, { exclude: [] })
  const approvedAt = '2026-12-08T00:00:00.000Z'
  const entry: LockEntry = {
    source: { type: 'file', ref: 'file:./panel.tgz' },
    version: '1.0.0',
    integrity,
    treeIntegrity: integrity,
    trust: 'trusted',
    license: 'MIT',
    state: { installed: approvedAt, trusted: approvedAt, enabled: true },
    previous: null,
    dependencies: {},
  }
  const bindings = Array.from({ length: count }, (_, index) => {
    const id = index === 0 ? packageId : `${packageId}-${index}`
    const owner = `ext:sample/row-${index}`
    const backendRows = [owner, ...(index === 0 ? [dependency] : [])]
    const moduleName = pluginRowSource(owner)
    const grant: AdditiveUiGrant = {
      approvalId: `810f4709-2883-4b78-8180-${index.toString(16).padStart(12, '0')}`,
      packageId: id,
      moduleClientId: 'panel',
      rowId: `web:${id}:panel`,
      approvedAt,
      version: entry.version,
      source: entry.source,
      integrity,
      treeIntegrity: integrity,
      capabilityHash: capabilityHash(entry),
      declarationDigest: 'a'.repeat(64),
      closureDigest: 'b'.repeat(64),
      pages: ['panel'],
    }
    const bindingDigest = additiveUiBindingDigest(profile, grant)
    const row: ClientModuleRosterRow = {
      rowId: grant.rowId,
      packageId: id,
      moduleName,
      enabled: true,
      phase: 'ready',
      revision: integrity,
      contentDigest: `sha256-${'c'.repeat(64)}`,
      binding: {
        owner: grant.rowId,
        lifetime: 'profile',
        profileId: profile,
        packageId: id,
        integrity,
        availability: 'active',
        activationId: 'active',
      },
      documentAdmission: { kind: 'approved-additive', bindingDigest, approvedAt },
      extIds: [moduleName],
      streams: [stream.name],
    }
    return { grant, bindingDigest, backendRows, row }
  })
  writeLock(root, {
    ...emptyLock(profile, '0.1.0'),
    resolvedProfileHash: `sha256-${'0'.repeat(64)}`,
    seams: Object.fromEntries(
      ['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals'].map((name) => [
        name,
        { provider: 'local' },
      ]),
    ),
    policySnapshot: { capabilityCeiling: ['ui'], workspacePackages: 'require-project-trust' },
    packages: Object.fromEntries(bindings.map(({ grant }) => [grant.packageId, entry])),
  })
  await createPackageUiStorage(root).write({
    version: 1,
    grants: bindings.map(({ grant }) => ({
      epoch: readPackageUiEpoch(root, grant.packageId, entry, true),
      grant,
      reviewId: 'review',
      actor: 'owner',
    })),
    operations: [],
    revocations: [],
    decisions: bindings.map(({ grant }) => ({ packageId: grant.packageId, id: grant.approvalId })),
  })
  const target = buildRuntimeTarget({
    rows: bindings.flatMap(({ backendRows, grant }) =>
      backendRows.map((id) =>
        createPluginRow({
          id,
          plugin: `${grant.packageId}@${integrity}/main`,
          exportName: 'main',
          entryRevision: integrity,
          snapshotDigest: integrity,
          extrasRevision: 'none',
          mountRevision: 'fixture',
          runtime: 'in-process',
        }),
      ),
    ),
    resources: { mcp: [], skills: {} },
    resourceRevision: 'd'.repeat(64),
    compositeRevision: 'e'.repeat(64),
  })
  const running: RuntimeConvergenceReport = {
    hash: target.tree.hash,
    ok: true,
    rows: target.tree.rows.map(({ id }) => ({ id, state: 'active' })),
  }
  let report = running
  const authority = createProfileAdditiveStreamAuthority(
    {
      profile,
      profileDirectory: root,
      runtimeTargetSnapshot: () => target,
      ordinaryConvergence: () => report,
    },
    lifetime,
    tick,
  )
  const binding = (index: number) => {
    const item = bindings[index]
    if (!item) throw new Error('missing fixture binding')
    const { row, backendRows, bindingDigest } = item
    return {
      bindingDigest,
      projection: {
        row,
        backendRows,
        sourceDirectory,
        treeIntegrity: integrity,
        target: target.resource.target,
        name: stream.name,
      },
    }
  }
  return {
    authority,
    binding,
    moduleFile,
    converge(active: boolean) {
      report = active ? running : { ...running, rows: running.rows.filter(({ id }) => id !== dependency) }
    },
  }
}

it('retires the same approved stream on current backend loss, roster invalidation and source changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-stream-authority-'))
  const lifetime = new AbortController()
  try {
    const { authority, binding, converge, moduleFile } = await fixture(root, lifetime.signal)
    const { projection, bindingDigest } = binding(0)
    const publish = () => authority.publish(projection, () => new Set(), authority.generation())
    const open = async () => {
      await publish()
      const lease = authority.get(bindingDigest)
      if (!lease) throw new Error('fixture did not receive a stream lease')
      lease.assertCurrent()
      return lease
    }
    const first = await open()
    converge(false)
    expect(() => first.assertCurrent()).toThrow('additive-ui-stream-refused')
    expect(first.signal.aborted).toBe(true)
    await expect(publish()).rejects.toThrow('additive-ui-stream-refused')
    converge(true)
    const second = await open()
    authority.invalidate('@sample/unrelated')
    second.assertCurrent()
    authority.invalidate(packageId)
    expect(second.signal.aborted).toBe(true)
    expect(() => second.assertCurrent()).toThrow()
    const third = await open()
    const abort = once(third.signal, 'abort')
    await writeFile(moduleFile, 'export function apply() { return 42 }\n')
    await abort
    expect(authority.get(bindingDigest)).toBeUndefined()
    await expect(publish()).rejects.toThrow()
  } finally {
    lifetime.abort()
    await rm(root, { recursive: true, force: true })
  }
})

it('reclaims idle bindings at the cap without interrupting live streams or pending opens', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-stream-authority-'))
  const lifetime = new AbortController()
  let clock = 1000
  const authorized = deferred()
  const continueOpen = deferred()
  const cancelOpen = new AbortController()
  try {
    const { authority, binding } = await fixture(root, lifetime.signal, 68, () => clock)
    const pendingDigest = binding(1).bindingDigest
    const offers = new Map<number, string>()
    const relays = new WeakMap<StreamPrincipal, string>()
    const broker = createPluginStreamBroker({
      now: () => clock,
      monotonicNow: () => clock,
      async resolveRegistration(principal, request) {
        const proof = relays.get(principal)
        if (!proof) throw new Error('expected a reserved relay offer')
        authority.beginRelay(proof, request)
      },
      async authorize(_principal, request) {
        const digest = request.client?.bindingDigest
        const lease = digest === undefined ? undefined : authority.get(digest)
        if (!lease) throw new Error('additive-ui-stream-refused')
        if (digest === pendingDigest) {
          authorized.resolve()
          await continueOpen.promise
        }
        lease.assertCurrent()
        return lease
      },
    })
    const publish = async (index: number) => {
      offers.set(
        index,
        await authority.publish(binding(index).projection, broker.activeBindings, authority.generation()),
      )
    }
    const registered = new Set<number>()
    let liveStream: PluginStream | undefined
    const principal = (index: number): StreamPrincipal => ({
      actor: { id: `user-${index}`, org: 'synthetic', role: 'user', deptPath: [], attrs: {} },
      subject: `user-${index}`,
      connectionId: 'web',
      profileId: profile,
      source: 'web',
      signal: new AbortController().signal,
    })
    const start = (index: number, signal?: AbortSignal) => {
      const {
        projection: { row },
        bindingDigest,
      } = binding(index)
      if (!registered.has(index)) {
        broker.register({
          owner: row.moduleName,
          declaration: stream,
          activationId: 'active',
          profileId: profile,
          signal: new AbortController().signal,
          validateInput: () => true,
          handler(_input, { stream }) {
            if (index === 0) liveStream = stream
            stream.send({ connected: true })
          },
        })
        registered.add(index)
      }
      const sender = principal(index)
      const proof = offers.get(index)
      if (!proof) throw new Error('expected a relay offer before open')
      offers.delete(index)
      relays.set(sender, proof)
      return broker.open(
        sender,
        {
          owner: row.moduleName,
          name: stream.name,
          scope: { kind: 'profile', profileId: profile },
          input: {},
          client: {
            rowId: row.rowId,
            revision: row.revision,
            contentDigest: row.contentDigest,
            bindingDigest,
          },
        },
        signal,
      )
    }
    const connect = (index: number, ticket: PluginStreamGrant, fail = false) => {
      const messages: (string | Uint8Array)[] = []
      const closed: number[] = []
      const connection = broker.connect(principal(index), {
        bufferedAmount: 0,
        send(message, done) {
          messages.push(message)
          done(fail ? new Error('transport closed before ready') : undefined)
        },
        close(code) {
          closed.push(code)
        },
      })
      connection.receive(new TextEncoder().encode(JSON.stringify({ ticket: ticket.ticket })), false)
      return { connection, messages, closed }
    }

    try {
      await publish(0)
      const live = connect(0, await start(0))
      expect(live.messages[1]).toContain('"connected":true')
      await publish(1)
      const pending = start(1, cancelOpen.signal)
      const refused = expect(pending).rejects.toThrow()
      await authorized.promise
      for (let index = 2; index < 64; index++) {
        await publish(index)
        connect(index, await start(index)).connection.disconnect()
        await publish(index)
        await start(index)
      }
      await expect(publish(64)).rejects.toThrow('additive-ui-stream-refused')

      cancelOpen.abort()
      await publish(64)
      continueOpen.resolve()
      await refused

      // The relay has not consumed the offer, so the cache cannot reclaim it yet.
      await expect(publish(65)).rejects.toThrow('additive-ui-stream-refused')
      clock += 5000
      await publish(65)
      const failed = connect(65, await start(65), true)
      expect(failed.closed).toEqual([1011])
      await publish(66)
      const finished = connect(66, await start(66))
      expect(finished.messages[1]).toContain('"connected":true')
      finished.connection.disconnect()
      await publish(67)
      const finalTicket = await start(67)
      await expect(publish(1)).rejects.toThrow('additive-ui-stream-refused')

      clock += 10000
      await publish(1)
      expect(connect(67, finalTicket).closed).toEqual([1008])
      expect(live.closed).toEqual([])
      expect(liveStream?.send({ stillLive: true })).toBe('accepted')

      // A cached slot offered to the relay is not reclaimed ahead of other idle slots.
      await publish(2)
      await publish(64)
      expect(connect(2, await start(2)).messages[1]).toContain('"connected":true')
    } finally {
      continueOpen.resolve()
      broker.close()
    }
  } finally {
    lifetime.abort()
    await rm(root, { recursive: true, force: true })
  }
})

it('refuses publication from an invalidated generation and after endpoint shutdown', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-stream-authority-'))
  const lifetime = new AbortController()
  try {
    const { authority, binding } = await fixture(root, lifetime.signal)
    const { projection, bindingDigest } = binding(0)
    const unused = () => new Set<string>()
    const generation = authority.generation()
    await expect(
      authority.publish({ ...projection, treeIntegrity: 'invalid-tree' }, unused, generation),
    ).rejects.toThrow('additive-ui-stream-refused')
    expect(authority.get(bindingDigest)).toBeUndefined()
    await authority.publish(projection, unused, generation)
    authority.invalidate()
    await expect(authority.publish(projection, unused, generation)).rejects.toThrow(
      'additive-ui-stream-refused',
    )
    expect(authority.get(bindingDigest)).toBeUndefined()
    const pending = authority.publish(projection, unused, authority.generation())
    lifetime.abort()
    await expect(pending).rejects.toThrow()
    expect(authority.get(bindingDigest)).toBeUndefined()
  } finally {
    lifetime.abort()
    await rm(root, { recursive: true, force: true })
  }
})
