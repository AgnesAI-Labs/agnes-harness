import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeProvider, openSession, textTurn } from '@agnes/core/testkit'
import {
  additiveUiBindingDigest,
  createPackageUiStorage,
  type Host,
  type HostSession,
  withLock,
} from '@agnes/host'
import {
  capabilityHash,
  emptyLock,
  type LockEntry,
  readPackageUiEpoch,
  writeLock,
} from '@agnes/package-manager'
import { expect, it } from 'vitest'
import { handleCommand } from '../src/commands.js'

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

it('atomically deduplicates bound inputs on the original lane across worker restart', async () => {
  const first = await openSession({ provider: fakeProvider([textTurn('Accepted')]) })
  let session = first.session
  const host = { profile: { hash: 'profile' }, sessionGeneration: () => 'gen-one' } as unknown as Host
  const frame = {
    kind: 'command' as const,
    requestId: 'delivery',
    method: 'deliverSystemInput' as const,
    params: {
      commandId: 'wake:stable',
      laneId: 'main',
      generationId: 'gen-one',
      targetActorId: session.d.actor.id,
      targetActorOrg: session.d.actor.org,
      actor: { id: 'plugin/report', org: 'local', role: 'extension', deptPath: [], attrs: {} },
      system: {
        source: 'plugin/report',
        type: 'report.done',
        data: { result: 'done' },
        summary: 'Synthetic report finished',
      },
    },
  }
  const deliver = (params = frame.params) =>
    handleCommand(session as HostSession, { ...frame, params }, { host, aborts: new Map() })
  try {
    const sequences = await Promise.all([deliver(), deliver()])
    expect(sequences[0]).toBe(sequences[1])
    expect(session.latest('inbox')).toMatchObject({
      items: [{ commandId: 'wake:stable', origin: 'system', trust: 'untrusted' }],
    })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    await session.close()
    const second = await openSession({
      provider: fakeProvider([]),
      storage: first.storage,
      key: session.key,
      writerRunId: 'wake-restart',
    })
    session = second.session
    expect(await deliver()).toBe(sequences[0])
    await expect(deliver({ ...frame.params, laneId: 'missing-lane' })).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED' },
    })
    await expect(deliver({ ...frame.params, generationId: 'other-generation' })).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED' },
    })
    await expect(deliver({ ...frame.params, targetActorOrg: 'another-org' })).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED' },
    })
    const inputs = await session.scan({ type: 'user/message', limit: 100 })
    expect(
      inputs.filter(
        (event) => (event.data as { system?: { source: string } }).system?.source === 'plugin/report',
      ),
    ).toHaveLength(1)
    expect(inputs[0]).toMatchObject({ origin: 'system', trust: 'untrusted', lane: 'main' })
  } finally {
    await session.close()
  }
})

it.each(['commit-first', 'revoke-first'])(
  'linearizes the first Core input against revocation: %s',
  async (order) => {
    const directory = await mkdtemp(join(tmpdir(), 'agh-handoff-'))
    const profile = 'local-dev'
    const packageId = '@sample/handoff'
    const integrity = `sha256-${'a'.repeat(64)}`
    const at = '2026-12-10T00:00:00.000Z'
    const extension = 'sample/handoff'
    const rowId = `web:${packageId}:panel`
    const backend = 'ext:sample/handoff'
    const commandId = 'wake:handoff'
    const lockEntry: LockEntry = {
      source: { type: 'file', ref: 'file:./handoff.tgz' },
      version: '1.0.0',
      integrity,
      treeIntegrity: integrity,
      trust: 'trusted',
      license: 'MIT',
      state: { installed: at, trusted: at, enabled: true },
      previous: null,
      dependencies: {},
    }
    const grant = {
      approvalId: '810f4709-2883-4b78-8180-000000000001',
      packageId,
      moduleClientId: 'panel',
      rowId,
      approvedAt: at,
      version: lockEntry.version,
      source: lockEntry.source,
      integrity,
      treeIntegrity: integrity,
      capabilityHash: capabilityHash(lockEntry),
      declarationDigest: 'b'.repeat(64),
      closureDigest: 'c'.repeat(64),
      pages: ['panel'],
    }
    const proof = {
      profile,
      packageId,
      rowId,
      integrity,
      extension,
      service: 'handoff.start',
      backendRows: [backend],
      bindingDigest: additiveUiBindingDigest(profile, grant),
    }
    const host = {
      profile: { name: profile, hash: 'profile-hash' },
      ordinaryConvergence: () => ({ ok: true, rows: [{ id: backend, state: 'active' }] }),
    } as unknown as Host
    const entered = deferred()
    const allowCommit = deferred()
    let firstReserved = true
    const { session } = await openSession({
      provider: fakeProvider([]),
      inputAdmission: async (id, first) => {
        if (!first) {
          if (firstReserved) throw new Error('first input reserved')
          return
        }
        expect(id).toBe(commandId)
        entered.resolve()
        await allowCommit.promise
      },
    })
    const wake = {
      laneId: session.lane,
      generationId: host.profile.hash,
      targetActorId: session.d.actor.id,
      targetActorOrg: session.d.actor.org,
      actor: { id: extension, org: 'local', role: 'extension', deptPath: [], attrs: {} },
    }
    const deliver = (params: Record<string, unknown>) =>
      handleCommand(
        session as HostSession,
        {
          kind: 'command',
          requestId: 'handoff-delivery',
          method: 'deliverSystemInput',
          params: { ...wake, ...params },
        },
        { host, aborts: new Map() },
      )
    const marked = () =>
      deliver({
        commandId,
        handoff: { directory, proof },
        system: { source: extension, type: 'handoff.start', summary: 'Accepted task', data: null },
      })
    const normal = () =>
      session.enqueue('next-turn', {
        actor: session.d.actor,
        commandId,
        content: [{ type: 'text', text: 'Ordinary prompt' }],
      })
    try {
      writeLock(directory, {
        ...emptyLock(profile, '0.1.0'),
        resolvedProfileHash: `sha256-${'0'.repeat(64)}`,
        seams: Object.fromEntries(
          ['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals'].map(
            (name) => [name, { provider: 'local' }],
          ),
        ),
        policySnapshot: { capabilityCeiling: ['ui'], workspacePackages: 'require-project-trust' },
        packages: { [packageId]: lockEntry },
      })
      const store = createPackageUiStorage(directory)
      await store.write({
        version: 1,
        grants: [
          {
            epoch: readPackageUiEpoch(directory, packageId, lockEntry, true),
            grant,
            reviewId: 'review',
            actor: 'owner',
          },
        ],
        decisions: [{ packageId, id: grant.approvalId }],
        operations: [],
        revocations: [],
      })
      const revoke = () =>
        store.write({ version: 1, grants: [], operations: [], revocations: [], decisions: [] })
      await expect(normal()).rejects.toThrow('first input reserved')
      if (order === 'revoke-first') {
        const raced = await withLock(directory, async () => {
          const delivery = marked().then(
            (result) => ({ result }),
            (error: unknown) => ({ error }),
          )
          await revoke()
          return { delivery }
        })
        expect(await raced.delivery).toMatchObject({
          error: { data: { reason: 'HANDOFF_AUTHORIZATION_UNAVAILABLE' } },
        })
        expect(await session.inspectFirstInput()).toBeUndefined()
        firstReserved = false
        await normal()
        expect(await session.inspectFirstInput()).not.toHaveProperty('commandId')
      } else {
        const delivery = marked()
        // If admission fails before reaching Core, surface the real error instead of waiting on the gate.
        await Promise.race([entered.promise, delivery])
        const revoking = withLock(directory, () => {
          expect(session.latest('inbox')).toMatchObject({ items: [{ commandId }] })
          return revoke()
        })
        allowCommit.resolve()
        const seq = await delivery
        await revoking
        expect(await session.inspectFirstInput()).toMatchObject({ seq, commandId })
        firstReserved = false
        await deliver({
          commandId: 'wake:status',
          system: { source: extension, type: 'handoff.status', summary: 'Task status changed', data: null },
        })
        expect(session.latest('inbox')).toMatchObject({
          items: [
            { commandId, origin: 'system', trust: 'untrusted' },
            { commandId: 'wake:status', origin: 'system', trust: 'untrusted' },
          ],
        })
      }
    } finally {
      allowCommit.resolve()
      await session.close()
      await rm(directory, { recursive: true, force: true })
    }
  },
)
