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
import type { NavigationCardPayload } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { handleCommand } from '../src/commands.js'
import { readNavigationCardsPage } from '../src/navigation-cards.js'
import { profileWakeProducer } from '../src/profile-wake-producer.js'
import type { SharedSessionChannel } from '../src/shared-session-channel.js'

function sampleNavigationCard(id = 'wake-card'): NavigationCardPayload {
  return {
    surface: {
      id,
      revision: 1,
      title: 'Task Ready',
      placement: { inline: true, workbench: false, preferred: 'inline' },
      components: [
        {
          id: 'detail',
          kind: 'detail-card',
          dataKey: 'summary',
          fields: [{ key: 'status', label: 'Status' }],
        },
      ],
      data: { summary: { status: 'Done' } },
      actions: [],
    },
    navigation: {
      label: 'Open Task',
      pageId: 'tasks.detail',
      selection: { taskId: id },
    },
  }
}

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

it('exposes supportsNavigationCard on profileWakeProducer and forwards or omits navigationCard cleanly', async () => {
  const requests: Array<{ method: string; params: unknown }> = []
  const channel = {
    run: <T>(_key: string, fn: () => Promise<T>) => fn(),
    request: async (method: string, params: unknown) => {
      requests.push({ method, params })
      return { wakeId: 'wake:1', state: 'queued' }
    },
  } as unknown as SharedSessionChannel
  const wakes = profileWakeProducer(channel)('plugin/tasks', 'sha256-test')
  expect(wakes.supportsNavigationCard).toBe(true)
  expect(wakes.supportsCustomNavigationCard).toBe(true)
  expect(Object.isFrozen(wakes)).toBe(true)
  const card = sampleNavigationCard('producer-card')
  await wakes.enqueue({
    target: { bindingId: 'b1' },
    idempotencyKey: 'k1',
    event: { name: 'tasks.done', summary: 'Done' },
    navigationCard: card,
  })
  await wakes.enqueue({
    target: { bindingId: 'b1' },
    idempotencyKey: 'k2',
    event: { name: 'tasks.progress', summary: 'Working' },
    navigationCard: undefined as unknown as NavigationCardPayload,
  })
  expect(requests).toEqual([
    {
      method: 'bound-wake',
      params: {
        owner: 'plugin/tasks',
        integrity: 'sha256-test',
        action: 'enqueue',
        input: {
          target: { bindingId: 'b1' },
          idempotencyKey: 'k1',
          event: { name: 'tasks.done', summary: 'Done' },
          navigationCard: card,
        },
      },
    },
    {
      method: 'bound-wake',
      params: {
        owner: 'plugin/tasks',
        integrity: 'sha256-test',
        action: 'enqueue',
        input: {
          target: { bindingId: 'b1' },
          idempotencyKey: 'k2',
          event: { name: 'tasks.progress', summary: 'Working' },
        },
      },
    },
  ])
  const second = requests[1]?.params as { input?: object } | undefined
  expect(second?.input).toBeDefined()
  expect(Object.hasOwn(second?.input ?? {}, 'navigationCard')).toBe(false)
})

it('plumbs trusted navigationCard through deliverSystemInput to completed turns and drops malformed cards', async () => {
  const { session } = await openSession({
    provider: fakeProvider([
      textTurn('First wake done'),
      textTurn('Second wake done'),
      textTurn('Third wake done'),
    ]),
  })
  const host = { profile: { hash: 'profile' }, sessionGeneration: () => 'gen-one' } as unknown as Host
  const card = sampleNavigationCard('bound-card')
  const customCard: NavigationCardPayload = {
    surface: {
      id: 'bound-custom-card',
      revision: 1,
      title: 'Custom Report',
      placement: { inline: true, workbench: false, preferred: 'inline' },
      components: [
        {
          id: 'custom',
          kind: '@acme/reports/status-card@1',
          dataKey: 'card',
          fallback: 'Ready',
          actionIds: [],
        },
      ],
      data: { card: { status: 'Ready' } },
      actions: [],
    },
    navigation: {
      label: 'Open Custom Report',
      pageId: 'reports.detail',
      selection: { reportId: 'bound-custom-card' },
    },
  }
  const deliver = (params: Record<string, unknown>) =>
    handleCommand(
      session as HostSession,
      { kind: 'command', requestId: 'req', method: 'deliverSystemInput', params },
      { host, aborts: new Map() },
    )
  try {
    const base = {
      laneId: 'main',
      generationId: 'gen-one',
      targetActorId: session.d.actor.id,
      targetActorOrg: session.d.actor.org,
      actor: { id: 'plugin/report', org: 'local', role: 'extension', deptPath: [], attrs: {} },
    }
    await deliver({
      ...base,
      commandId: 'wake:with-card',
      system: { source: 'plugin/report', type: 'report.done', data: null, summary: 'Report finished' },
      navigationCard: { packageId: '@acme/reports', card },
    })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    await deliver({
      ...base,
      commandId: 'wake:with-custom-card',
      system: { source: 'plugin/report', type: 'report.done', data: null, summary: 'Custom report finished' },
      navigationCard: { packageId: '@acme/reports', card: customCard },
    })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    await deliver({
      ...base,
      commandId: 'wake:bad-card',
      system: { source: 'plugin/report', type: 'report.done', data: null, summary: 'Malformed card wake' },
      navigationCard: {
        packageId: '@acme/reports',
        card: { ...card, surface: { ...card.surface, placement: { inline: true, workbench: true } } },
      },
    })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })

    const page = await readNavigationCardsPage(session as HostSession, { afterSeq: 0, limit: 10 })
    expect(page).toMatchObject({
      ok: true,
      page: {
        upto: session.lastSeq,
        items: [
          {
            packageId: '@acme/reports',
            source: { kind: 'wake', commandId: 'wake:with-card', messageId: expect.any(String) },
            surface: card.surface,
            navigation: card.navigation,
          },
          {
            packageId: '@acme/reports',
            source: { kind: 'wake', commandId: 'wake:with-custom-card', messageId: expect.any(String) },
            surface: customCard.surface,
            navigation: customCard.navigation,
          },
        ],
      },
    })
  } finally {
    await session.close()
  }
})

it('refuses handoff navigationCard with mismatched packageId fail-closed', async () => {
  const { session } = await openSession({ provider: fakeProvider([]) })
  const host = { profile: { name: 'local-dev', hash: 'profile-hash' } } as unknown as Host
  try {
    await expect(
      handleCommand(
        session as HostSession,
        {
          kind: 'command',
          requestId: 'spoof',
          method: 'deliverSystemInput',
          params: {
            commandId: 'wake:spoof',
            laneId: session.lane,
            generationId: 'profile-hash',
            targetActorId: session.d.actor.id,
            targetActorOrg: session.d.actor.org,
            actor: { id: 'sample/handoff', org: 'local', role: 'extension', deptPath: [], attrs: {} },
            handoff: {
              directory: '/tmp/unused',
              proof: {
                packageId: '@sample/handoff',
                extension: 'sample/handoff',
                integrity: `sha256-${'a'.repeat(64)}`,
                service: 'handoff.start',
              },
            },
            navigationCard: { packageId: '@evil/other', card: sampleNavigationCard('spoof-card') },
            system: { source: 'sample/handoff', type: 'handoff.start', summary: 'Start', data: null },
          },
        },
        { host, aborts: new Map() },
      ),
    ).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    expect(await session.inspectFirstInput()).toBeUndefined()
  } finally {
    await session.close()
  }
})
