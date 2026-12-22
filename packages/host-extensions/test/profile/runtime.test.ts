/// <reference lib="es2024.promise" />
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { MemoryStorage } from '@agnes/core'
import { fakeSeams } from '@agnes/core/testkit'
import {
  defaultToolPolicy,
  type PersistenceMetadataNamespace,
  type PersistenceMetadataPort,
  type ServiceContext,
  type ServiceDef,
} from '@agnes/extension-api'
import { sqlitePersistenceProvider } from '@agnes/host-infrastructure/adapters/storage-provider'
import {
  type Actor,
  type DecisionSnapshot,
  type JsonValue,
  jcs,
  type ProfileServiceReceipt,
  rpcError,
  type ServiceEffectPolicy,
  sha256Hex,
} from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { ServiceRegistry } from '../../src/ext-host/services.js'
import { ProfileActivations } from '../../src/profile/activation.js'
import { ProfileManagedResources } from '../../src/profile/managed.js'
import { registerManagedServices } from '../../src/profile/managed-services.js'
import { ownedStore } from '../../src/profile/owned-store.js'
import { createProfileServiceRuntime } from '../../src/profile/runtime.js'
import { ProfileWakeBindings } from '../../src/profile/wakes.js'

const owner = 'plugin/0123456789abcdef'
const providerVersions = ['1.0.0', '0.1.0-alpha.0', '1.2.3+build.4'] as const
const actor: Actor = { id: 'operator', org: 'local', role: 'user', deptPath: [], attrs: {} }
const logger = { debug() {}, info() {}, warn() {}, error() {} }
const primaryBinding = { rowId: 'web:reports', bindingDigest: 'a'.repeat(64) }
const policy: ServiceEffectPolicy = {
  isDestructive: true,
  isOpenWorld: true,
  requiresApproval: 'always',
  replay: 'never',
  approvalScopes: [],
}
const schema = {
  type: 'object',
  properties: { value: { type: 'number' } },
  required: ['value'],
  additionalProperties: false,
} as const
function metadata(): PersistenceMetadataPort {
  const spaces = new Map<string, Map<string, unknown>>()
  return {
    namespace(owner, name): PersistenceMetadataNamespace {
      const key = `${owner}\0${name}`
      const map = spaces.get(key) ?? new Map<string, unknown>()
      spaces.set(key, map)
      return {
        get: (key) => structuredClone(map.get(key)),
        set: (key, value) => {
          map.set(key, structuredClone(value))
        },
        delete: (key) => {
          map.delete(key)
        },
        entries: () => [...map].map(([key, value]) => ({ key, value: structuredClone(value) })),
        transaction: (work) => {
          const before = structuredClone(map)
          try {
            return work()
          } catch (error) {
            map.clear()
            for (const [k, v] of before) map.set(k, v)
            throw error
          }
        },
      }
    },
  }
}
function fixture(version = '1.0.0') {
  const storage = new MemoryStorage(),
    meta = metadata(),
    registry = new ServiceRegistry()
  const activations = new ProfileActivations(meta.namespace('@host', 'activation'))
  activations.publish([{ owner, revision: 'snapshot-one' }])
  const wakes = new ProfileWakeBindings(meta.namespace('@host', 'wakes'), activations)
  let now = 1000,
    resolvedActor = actor,
    enabled = true
  let beforePrincipalAuthorization: (() => Promise<void>) | undefined
  const handler = vi.fn(async (input: JsonValue, ctx: ServiceContext) => {
    ctx.store?.set('last', input)
    return input
  })
  const add = (name: string, overrides: Partial<ServiceDef> = {}, rowOwner = owner) =>
    registry.registerRow(
      {
        name,
        scope: 'profile',
        kind: 'effect',
        effectPolicy: policy,
        inputSchema: schema,
        outputSchema: schema,
        timeoutMs: 30000,
        maxResultBytes: 65536,
        handler,
        ...overrides,
      } as ServiceDef,
      {
        owner: rowOwner,
        packageId: rowOwner === owner ? '@acme/reports' : '@acme/notifications',
        integrity: 'snapshot-one',
        version,
        declaredCapabilities: { store: true, wake: true },
        signal: new AbortController().signal,
        assertAlive: () => {
          if (!enabled) throw new Error('disabled')
        },
        assertRunning() {},
        consume() {},
      },
    )
  add('reports.publish')
  add('reports.read', {
    kind: 'query',
    handler: async (input, ctx) => {
      expect(ctx.session).toBeUndefined()
      expect(ctx.childJobs).toBeUndefined()
      expect(ctx.sandbox).toBeUndefined()
      expect(ctx.scope).toMatchObject({ kind: 'profile', profileId: 'default' })
      expect(() => ctx.fs.write('file', new Uint8Array())).toThrow()
      expect(() => ctx.store?.set('escape', true)).toThrow()
      return input
    },
  })
  const audit = vi.fn()
  const changes = vi.fn()
  const make = (journalKey?: string, managed?: ProfileManagedResources) =>
    createProfileServiceRuntime({
      ...(journalKey ? { journalKey } : {}),
      ...(managed ? { managed } : {}),
      profileId: 'default',
      decisionsChanged: changes,
      registry,
      activations,
      storage,
      metadata: meta,
      wakes,
      log: logger,
      seams: fakeSeams({
        principals: {
          resolve: async (credential) => ({
            ...resolvedActor,
            id: credential === 'other' ? 'other' : resolvedActor.id,
            role: credential === 'agent' ? 'agent' : resolvedActor.role,
          }),
          authorize: async () => {
            await beforePrincipalAuthorization?.()
            return { effect: 'allow', decisionId: 'permit', reason: 'fixture' }
          },
        },
      }),
      authority: {
        resolve: async (credential) => {
          if (
            credential !== 'granted' &&
            credential !== 'beta' &&
            credential !== 'other-source' &&
            credential !== 'web'
          )
            throw new Error('No source authority')
          return {
            source:
              credential === 'beta'
                ? 'notice-panel'
                : credential === 'other-source'
                  ? 'another-panel'
                  : credential === 'web'
                    ? 'client-web'
                    : 'report-panel',
            subjectCredential: 'human',
            grants: [
              'reports.publish',
              'reports.read',
              'reports.stop',
              'notice.publish',
              'wake.enqueue',
              'server.reconcile',
              'bot.configure',
              'bot.configuration',
            ].map((name) => ({
              extension: credential === 'beta' ? 'plugin/fedcba9876543210' : owner,
              name,
              range: '*',
            })),
          }
        },
      },
      clock: () => now,
      signal: new AbortController().signal,
      networkAllow: [],
      audit,
    })
  const call = { extension: owner, service: 'reports.publish', operationId: 'one', input: { value: 1 } }
  return {
    storage,
    meta,
    registry,
    activations,
    wakes,
    handler,
    add,
    make,
    call,
    audit,
    changes,
    setActor: (value: Actor) => {
      resolvedActor = value
    },
    pausePrincipalAuthorization(work?: () => Promise<void>) {
      beforePrincipalAuthorization = work
    },
    time: (value: number) => {
      now = value
    },
    disable: () => {
      enabled = false
      activations.publish([])
    },
  }
}
async function approve(
  runtime: ReturnType<typeof createProfileServiceRuntime>,
  option = 'allowed-once',
): Promise<DecisionSnapshot> {
  const snapshot = (await runtime.listDecisions('human'))[0]!
  await runtime.answerDecision(
    {
      handle: snapshot.handle,
      revision: snapshot.revision,
      commandId: `answer:${snapshot.handle.id}`,
      response: { option, value: null },
    },
    'human',
  )
  return snapshot
}

describe('current profile authority', () => {
  it.each(providerVersions)('serves %s queries with identity and mutation fences', async (version) => {
    const f = fixture(version),
      runtime = f.make()
    try {
      expect(
        await runtime.call({ extension: owner, service: 'reports.read', input: { value: 3 } }, 'granted'),
      ).toEqual({ output: { value: 3 } })
      for (const key of ['actor', 'role', 'profileId', 'approved', 'approval', 'owner', 'sessionId'])
        await expect(runtime.call({ ...f.call, [key]: true }, 'granted')).rejects.toMatchObject({
          data: { code: 'INVALID_PARAMS' },
        })
      await expect(
        runtime.call({ ...f.call, sessionReads: ['owned-session'] }, 'granted'),
      ).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
      await expect(runtime.call(f.call, 'forged')).rejects.toThrow()
      expect(f.handler).not.toHaveBeenCalled()
    } finally {
      await runtime.close()
    }
  })
  it.each(['query', 'receipt'] as const)(
    'rechecks additive authority for a scoped %s after ordinary authorization',
    async (kind) => {
      const f = fixture()
      const runtime = f.make()
      try {
        const initial =
          kind === 'receipt'
            ? await runtime.call(f.call, 'granted', undefined, { ...primaryBinding, guard() {} })
            : undefined
        const { input, ...operation } = f.call
        const receipt = { ...operation, includeApprovalStatus: true } as const
        const entered = Promise.withResolvers<void>()
        const proceed = Promise.withResolvers<void>()
        let current = true
        const additive = {
          ...primaryBinding,
          guard() {
            if (!current) throw rpcError('CAPABILITY_DENIED')
          },
        }
        f.pausePrincipalAuthorization(async () => {
          entered.resolve()
          await proceed.promise
        })
        const params = { extension: owner, service: 'reports.read', input }
        const result =
          kind === 'query'
            ? runtime.call(params, 'granted', undefined, additive)
            : runtime.readOperation(receipt, 'granted', additive)
        const denied = expect(result).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
        await entered.promise
        current = false
        proceed.resolve()
        await denied
        f.pausePrincipalAuthorization()
        if (kind === 'query')
          await expect(runtime.call(params, 'granted')).resolves.toEqual({ output: input })
        else {
          current = true
          await expect(runtime.readOperation(receipt, 'granted', additive)).resolves.toEqual({
            ...initial,
            approvalStatus: 'pending',
          })
        }
      } finally {
        await runtime.close()
      }
    },
  )
  it('reuses durable AR1 approvals, consumes once with dispatch intent, and replays receipts after restart', async () => {
    const f = fixture()
    let runtime = f.make()
    try {
      const pending = (await runtime.call(f.call, 'granted')) as ProfileServiceReceipt
      expect(pending).toMatchObject({
        state: 'approval-required',
        decision: { sessionId: null, profileId: 'default' },
      })
      const { extension, service, operationId } = f.call
      const read = { extension, service, operationId, includeApprovalStatus: true } as const
      await expect(runtime.readOperation(read, 'granted')).resolves.toEqual({
        ...pending,
        approvalStatus: 'pending',
      })
      await expect(runtime.readOperation({ extension, service, operationId }, 'granted')).resolves.toEqual(
        pending,
      )
      expect(f.changes.mock.calls).toEqual([
        [{ profile: 'default', principal: { id: actor.id, org: actor.org } }],
      ])
      f.changes.mockClear()
      expect(await runtime.call(f.call, 'granted')).toEqual(pending)
      expect(f.changes).not.toHaveBeenCalled()
      const listed = await runtime.listDecisionState('human')
      expect(listed.principal).toEqual({ id: actor.id, org: actor.org })
      const snapshot = listed.decisions[0]!
      expect(snapshot.request.spec.subject).toMatchObject({
        input: { value: 1 },
        preparedInput: { value: 1 },
        resourceRevision: null,
      })
      await expect(
        runtime.answerDecision(
          {
            handle: snapshot.handle,
            revision: snapshot.revision,
            commandId: 'spoof',
            response: { option: 'allowed-once', value: null },
          },
          'other',
        ),
      ).rejects.toThrow()
      expect(f.changes).not.toHaveBeenCalled()
      await runtime.close()
      runtime = f.make()
      expect((await runtime.listDecisions('human'))[0]?.handle).toEqual(snapshot.handle)
      f.changes.mockClear()
      await approve(runtime)
      expect(f.changes.mock.calls).toEqual([
        [{ profile: 'default', principal: { id: actor.id, org: actor.org } }],
      ])
      await expect(runtime.readOperation(read, 'granted')).resolves.toEqual({
        ...pending,
        approvalStatus: 'allowed',
      })
      const anotherOrigin = { ...primaryBinding, guard() {} }
      await expect(runtime.readOperation(read, 'granted', anotherOrigin)).rejects.toMatchObject({
        data: { code: 'CAPABILITY_DENIED' },
      })
      await expect(runtime.call(f.call, 'granted', undefined, anotherOrigin)).rejects.toMatchObject({
        data: { code: 'CAPABILITY_DENIED' },
      })
      expect(await runtime.call(f.call, 'granted')).toMatchObject({
        state: 'completed',
        output: { value: 1 },
      })
      expect(f.handler.mock.calls[0]?.[1].admission?.approval?.answeredBy.id).toBe(actor.id)
      await runtime.close()
      runtime = f.make()
      const opening = Promise.withResolvers<void>()
      const opened = Promise.withResolvers<void>()
      const open = f.storage.open.bind(f.storage)
      vi.spyOn(f.storage, 'open').mockImplementationOnce(async (...args) => {
        opening.resolve()
        await opened.promise
        return open(...args)
      })
      let current = true
      const scoped = runtime.call(f.call, 'granted', undefined, {
        ...primaryBinding,
        guard() {
          if (!current) throw rpcError('CAPABILITY_DENIED')
        },
      })
      const denied = expect(scoped).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
      await opening.promise
      current = false
      opened.resolve()
      await denied
      expect(await runtime.call(f.call, 'granted')).toMatchObject({ state: 'completed' })
      expect(f.handler).toHaveBeenCalledTimes(1)
      const rows = await f.storage.scan('@profile/default', { limit: 100 })
      const consumed = rows.findIndex(
        (row) => row.type === 'decision/state' && (row.data as DecisionSnapshot).consumption !== null,
      )
      expect(consumed).toBeGreaterThan(0)
      expect(rows[consumed + 1]?.data).toMatchObject({ receipt: { state: 'running' } })
      expect(rows.some((row) => row.type === 'session/start')).toBe(false)
    } finally {
      await runtime.close()
    }
  })
  it('recovers a lost additive approval receipt and never resumes or reads it across row, grant, or principal', async () => {
    const f = fixture()
    let runtime = f.make()
    const { extension, service, operationId } = f.call
    const legacyRead = { extension, service, operationId }
    const read = { ...legacyRead, includeApprovalStatus: true } as const
    const additive = { ...primaryBinding, guard() {} }
    const deny = { data: { code: 'CAPABILITY_DENIED' } }
    try {
      const notRecorded = { operationId, state: 'refused', code: 'OPERATION_NOT_RECORDED' }
      await expect(runtime.readOperation(read, 'web', additive)).resolves.toEqual(notRecorded)
      await expect(runtime.readOperation(read, 'web')).rejects.toMatchObject(deny)
      await expect(runtime.readOperation(legacyRead, 'web', additive)).rejects.toMatchObject(deny)
      await expect(
        runtime.readOperation(read, 'web', {
          ...additive,
          guard() {
            throw rpcError('CAPABILITY_DENIED')
          },
        }),
      ).rejects.toMatchObject(deny)
      expect(await runtime.listDecisions('human')).toEqual([])
      await Promise.all([
        runtime.call(f.call, 'granted', undefined, additive),
        runtime.call(f.call, 'granted', undefined, additive),
      ])
      await runtime.close()
      runtime = f.make()
      const waiting = await runtime.readOperation(read, 'granted', additive)
      expect(waiting).toMatchObject({ approvalStatus: 'pending', state: 'approval-required' })
      expect(await runtime.listDecisions('human')).toHaveLength(1)
      await expect(runtime.readOperation(legacyRead, 'granted', additive)).resolves.not.toHaveProperty(
        'approvalStatus',
      )
      await expect(runtime.readOperation(read, 'other-source', additive)).rejects.toMatchObject(deny)
      const snapshot = await approve(runtime)
      expect(waiting.decision).toEqual(snapshot.handle)
      await expect(runtime.readOperation(read, 'granted', additive)).resolves.toMatchObject({
        state: 'approval-required',
        approvalStatus: 'allowed',
      })
      for (const origin of [
        undefined,
        { ...additive, rowId: 'web:another-panel' },
        { ...additive, bindingDigest: 'b'.repeat(64) },
      ]) {
        await expect(runtime.readOperation(read, 'granted', origin)).rejects.toMatchObject(deny)
        await expect(runtime.call(f.call, 'granted', undefined, origin)).rejects.toMatchObject(deny)
      }
      const forged = { ...read, decision: snapshot.handle }
      await expect(runtime.readOperation(forged, 'granted', additive)).rejects.toMatchObject({
        data: { code: 'INVALID_PARAMS' },
      })
      await expect(
        runtime.readOperation({ ...read, service: 'reports.read' }, 'granted', additive),
      ).rejects.toMatchObject(deny)
      for (const other of [
        { ...actor, id: 'other' },
        { ...actor, org: 'different-org' },
      ]) {
        f.setActor(other)
        await expect(runtime.readOperation(read, 'granted', additive)).rejects.toMatchObject(deny)
      }
      f.setActor(actor)
      expect(f.handler).not.toHaveBeenCalled()
      const completed = await Promise.all([
        runtime.call(f.call, 'granted', undefined, additive),
        runtime.call(f.call, 'granted', undefined, additive),
      ])
      expect(completed).toEqual([
        { state: 'completed', operationId, output: f.call.input },
        { state: 'completed', operationId, output: f.call.input },
      ])
      await runtime.close()
      runtime = f.make()
      await expect(runtime.readOperation(read, 'granted', additive)).resolves.toEqual(completed[0])
      await expect(runtime.readOperation(read, 'granted')).rejects.toMatchObject(deny)
      expect(f.handler).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.close()
    }
  })
  it.each([
    ['rejected', 'rejected'],
    ['expired after an answer', 'expired'],
    ['expired without an answer', 'expired'],
    ['withdrawn', 'withdrawn'],
  ] as const)(
    'projects native approval state when %s without dispatching',
    async (scenario, approvalStatus) => {
      const f = fixture()
      const runtime = f.make()
      const { extension, service, operationId } = f.call
      const read = { extension, service, operationId, includeApprovalStatus: true } as const
      try {
        const pending = await runtime.call(f.call, 'granted')
        if (scenario === 'rejected') await approve(runtime, 'rejected')
        if (scenario === 'expired after an answer') await approve(runtime)
        if (approvalStatus === 'expired') f.time(1000 + 86400000)
        if (scenario === 'withdrawn') {
          const { journal, actor } = await runtime.hostDecisions('human')
          await journal.decisions(actor).stop()
        }
        f.changes.mockClear()
        await expect(runtime.readOperation(read, 'granted')).resolves.toEqual({ ...pending, approvalStatus })
        expect(f.changes).not.toHaveBeenCalled()
        await expect(runtime.call(f.call, 'granted')).resolves.toEqual({
          operationId,
          state: 'refused',
          code: 'APPROVAL_REFUSED',
        })
        await expect(runtime.readOperation(read, 'granted')).resolves.toEqual({
          operationId,
          state: 'refused',
          code: 'APPROVAL_REFUSED',
        })
        expect(f.handler).not.toHaveBeenCalled()
      } finally {
        await runtime.close()
      }
    },
  )
  it('keeps report and notification fixtures in separate owners and approval subjects', async () => {
    const f = fixture(),
      beta = 'plugin/fedcba9876543210'
    f.add('notice.publish', {}, beta)
    f.activations.publish([
      { owner, revision: 'snapshot-one' },
      { owner: beta, revision: 'snapshot-one' },
    ])
    const runtime = f.make(),
      notification = { ...f.call, extension: beta, service: 'notice.publish', input: { value: 2 } }
    try {
      const report = (await runtime.call(f.call, 'granted')) as ProfileServiceReceipt
      const notice = (await runtime.call(notification, 'beta')) as ProfileServiceReceipt
      expect(report.decision?.id).not.toBe(notice.decision?.id)
      const pending = await runtime.listDecisions('human')
      expect(pending.map((value) => value.request.sourcePackage).sort()).toEqual([
        '@acme/notifications',
        '@acme/reports',
      ])
      await approve(runtime)
      expect(await runtime.call(notification, 'beta')).toMatchObject({ state: 'approval-required' })
      await expect(runtime.call(notification, 'granted')).rejects.toMatchObject({
        data: { code: 'CAPABILITY_DENIED' },
      })
      expect(await runtime.call(f.call, 'granted')).toMatchObject({ state: 'completed' })
      await approve(runtime)
      expect(await runtime.call(notification, 'beta')).toMatchObject({ state: 'completed' })
      expect(f.meta.namespace(owner, 'profile:default').get('last')).toEqual({ value: 1 })
      expect(f.meta.namespace(beta, 'profile:default').get('last')).toEqual({ value: 2 })
    } finally {
      await runtime.close()
    }
  })
  it('expires persisted profile approvals at the deadline without polling and cleans up on close', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const f = fixture()
    let runtime = f.make()
    try {
      await runtime.call(f.call, 'granted')
      await runtime.close()
      f.changes.mockClear()
      runtime = f.make()
      await runtime.listDecisions('human')
      expect(f.changes).not.toHaveBeenCalled()
      f.time(86401001)
      await vi.advanceTimersByTimeAsync(86400000)
      expect(f.changes.mock.calls).toEqual([
        [{ profile: 'default', principal: { id: actor.id, org: actor.org } }],
      ])
      expect(await runtime.listDecisions('human')).toEqual([])
      await runtime.call({ ...f.call, operationId: 'after-expiry' }, 'granted')
      await runtime.close()
      f.changes.mockClear()
      f.time(172802000)
      await vi.advanceTimersByTimeAsync(86400000)
      expect(f.changes).not.toHaveBeenCalled()
    } finally {
      await runtime.close()
      vi.useRealTimers()
    }
  })
  it('shares one profile writer while retained code containers close', async () => {
    const f = fixture(),
      first = f.make('shared-profile-fixture'),
      second = f.make('shared-profile-fixture')
    try {
      const pending = await first.call(f.call, 'granted')
      expect(f.changes.mock.calls).toEqual([
        [{ profile: 'default', principal: { id: actor.id, org: actor.org } }],
      ])
      expect((await second.listDecisions('human'))[0]?.handle).toEqual(
        'decision' in pending ? pending.decision : undefined,
      )
      await first.close()
      f.changes.mockClear()
      await approve(second)
      expect(f.changes.mock.calls).toEqual([
        [{ profile: 'default', principal: { id: actor.id, org: actor.org } }],
      ])
      expect(await second.call(f.call, 'granted')).toMatchObject({ state: 'completed' })
    } finally {
      await first.close()
      await second.close()
    }
  })
  it.each(['rejected', 'expired', 'changed-input', 'disabled'] as const)(
    'never dispatches a %s approval',
    async (reason) => {
      const f = fixture(),
        runtime = f.make()
      try {
        await runtime.call(f.call, 'granted')
        if (reason === 'expired') f.time(86401001)
        else if (reason === 'disabled') {
          f.activations.publish([])
          f.activations.publish([{ owner, revision: 'snapshot-one' }])
        } else await approve(runtime, reason === 'rejected' ? 'rejected' : 'allowed-once')
        if (reason === 'changed-input')
          await expect(runtime.call({ ...f.call, input: { value: 2 } }, 'granted')).rejects.toMatchObject({
            data: { code: 'ID_CONFLICT' },
          })
        else expect(await runtime.call(f.call, 'granted')).toMatchObject({ state: 'refused' })
        if (reason === 'disabled') await runtime.listDecisions('human')
        if (reason === 'expired' || reason === 'disabled') {
          expect(f.changes.mock.calls.length).toBeGreaterThan(1)
          for (const [detail] of f.changes.mock.calls)
            expect(detail).toEqual({ profile: 'default', principal: { id: actor.id, org: actor.org } })
        }
        expect(f.handler).not.toHaveBeenCalled()
      } finally {
        await runtime.close()
      }
    },
  )
  it('retains unknown dispatch outcomes after a missing receipt without repeating the effect', async () => {
    const f = fixture()
    let runtime = f.make()
    try {
      await runtime.call(f.call, 'granted')
      await approve(runtime)
      const original = f.storage.commit.bind(f.storage)
      const failure = vi.spyOn(f.storage, 'commit').mockImplementation(async (key, tx) => {
        if (
          tx.events.some(
            (event) =>
              event.type === 'x/host/profile-operation' &&
              (event.data as { receipt?: { state?: string } }).receipt?.state === 'completed',
          )
        )
          throw new Error('simulated crash before receipt')
        return original(key, tx)
      })
      expect(await runtime.call(f.call, 'granted')).toMatchObject({ state: 'unknown' })
      failure.mockRestore()
      await runtime.close()
      runtime = f.make()
      expect(await runtime.call(f.call, 'granted')).toMatchObject({ state: 'unknown' })
      expect(f.handler).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.close()
    }
  })
  it('binds preparation revisions and rejects cancellation before dispatch', async () => {
    const f = fixture()
    let revision = 'one'
    f.add('notice.publish', {
      prepare: async (input, ctx) => {
        expect(() => ctx.store?.set('prepare-write', true)).toThrow()
        return { input, presentation: { target: 'report' }, resourceRevision: revision }
      },
    })
    const runtime = f.make(),
      params = { ...f.call, service: 'notice.publish' }
    try {
      await runtime.call(params, 'granted')
      await approve(runtime)
      revision = 'two'
      await expect(runtime.call(params, 'granted')).rejects.toMatchObject({ data: { code: 'ID_CONFLICT' } })
      await expect(runtime.call(f.call, 'granted', AbortSignal.abort())).rejects.toThrow()
      expect(f.handler).not.toHaveBeenCalled()
    } finally {
      await runtime.close()
    }
  })
  it('keeps reviewed urgent effects independent of a long normal dispatch and deduplicates concurrent operations', async () => {
    const f = fixture()
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    f.add('notice.publish', {
      handler: async (input) => {
        entered()
        await gate
        return input
      },
    })
    f.add('reports.stop', {
      priority: 'urgent',
      effectPolicy: { ...policy, isDestructive: false, requiresApproval: 'never' },
    })
    const runtime = f.make(),
      params = { ...f.call, service: 'notice.publish' }
    try {
      await runtime.call(params, 'granted')
      await approve(runtime)
      const normal = runtime.call(params, 'granted')
      await started
      expect(
        await runtime.call({ ...f.call, service: 'reports.stop', operationId: 'stop' }, 'granted'),
      ).toMatchObject({ state: 'completed' })
      release()
      await normal
      const duplicate = await Promise.all([runtime.call(params, 'granted'), runtime.call(params, 'granted')])
      expect(duplicate.every((row) => 'state' in row && row.state === 'completed')).toBe(true)
    } finally {
      release()
      await runtime.close()
    }
  })
  it.each(['new', 'replayed'] as const)(
    'denies a queued %s profile effect after additive withdrawal',
    async (kind) => {
      const f = fixture()
      const entered = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const resolving = Promise.withResolvers<void>()
      f.add('reports.stop', {
        effectPolicy: { ...policy, isDestructive: false, requiresApproval: 'never' },
        controlLeaseMs: 30000,
        async handler(input) {
          if (input && typeof input === 'object' && 'value' in input && input.value === 1) {
            entered.resolve()
            await finish.promise
          }
          return input
        },
      })
      const runtime = f.make()
      const first = { ...f.call, service: 'reports.stop' }
      const second = { ...first, operationId: 'two', input: { value: 2 } }
      let current = true
      const additive = {
        ...primaryBinding,
        guard() {
          if (!current) throw rpcError('CAPABILITY_DENIED')
        },
      }
      try {
        const previous =
          kind === 'replayed' ? await runtime.call(second, 'granted', undefined, additive) : undefined
        if (kind === 'replayed')
          expect(previous).toMatchObject({
            state: 'completed',
            controlGrant: { grantId: expect.any(String) },
          })
        const running = runtime.call(first, 'granted', undefined, additive)
        await entered.promise
        f.pausePrincipalAuthorization(async () => {
          resolving.resolve()
        })
        const denied = expect(runtime.call(second, 'granted', undefined, additive)).rejects.toMatchObject({
          data: { code: 'CAPABILITY_DENIED' },
        })
        await resolving.promise
        await nextTurn()
        current = false
        finish.resolve()
        await expect(running).resolves.toMatchObject({ state: 'completed', output: first.input })
        await denied
        if (previous)
          await expect(runtime.call(second, 'granted')).rejects.toMatchObject({
            data: { code: 'CAPABILITY_DENIED' },
          })
        else
          await expect(runtime.call(second, 'granted')).resolves.toMatchObject({
            state: 'completed',
            output: second.input,
          })
      } finally {
        finish.resolve()
        await runtime.close()
      }
    },
  )
  it('bounds control leases to the admitted actor, subject and activation', async () => {
    const f = fixture()
    f.add('notice.publish', { controlLeaseMs: 1000 })
    const runtime = f.make(),
      params = { ...f.call, service: 'notice.publish' }
    try {
      await runtime.call(params, 'granted')
      await expect(
        runtime.authorizeControl(
          { extension: owner, service: params.service, operationId: 'one' },
          'granted',
        ),
      ).rejects.toThrow()
      await approve(runtime)
      const receipt = (await runtime.call(params, 'granted')) as ProfileServiceReceipt
      expect(receipt.controlGrant).toMatchObject({ expiresAt: 2000 })
      expect(
        await runtime.authorizeControl(
          { extension: owner, service: params.service, operationId: 'one' },
          'granted',
        ),
      ).toMatchObject({ grantId: receipt.controlGrant?.grantId, actor: { id: actor.id } })
      f.setActor({ ...actor, attrs: { department: 'changed' } })
      await expect(
        runtime.authorizeControl(
          { extension: owner, service: params.service, operationId: 'one' },
          'granted',
        ),
      ).rejects.toThrow()
      f.setActor(actor)
      f.time(2000)
      await expect(
        runtime.authorizeControl(
          { extension: owner, service: params.service, operationId: 'one' },
          'granted',
        ),
      ).rejects.toThrow()
    } finally {
      await runtime.close()
    }
  })
  it('authorizes profile control only from the additive instance that dispatched it', async () => {
    const f = fixture()
    const service = 'notice.publish'
    f.add(service, { controlLeaseMs: 1000 })
    const runtime = f.make()
    const input = { ...f.call, service }
    const { extension, operationId } = input
    const operation = { extension, service, operationId }
    let revoked = false
    const additive = {
      ...primaryBinding,
      guard() {
        if (revoked) throw rpcError('CAPABILITY_DENIED')
      },
    }
    try {
      await runtime.call(input, 'granted', undefined, additive)
      await approve(runtime)
      const receipt = await runtime.call(input, 'granted', undefined, additive)
      if (!('state' in receipt) || !receipt.controlGrant) throw new Error('Control effect produced no grant')
      await expect(runtime.authorizeControl(operation, 'granted', additive)).resolves.toMatchObject({
        grantId: receipt.controlGrant.grantId,
      })
      await expect(runtime.authorizeControl(operation, 'granted')).rejects.toMatchObject({
        data: { code: 'CAPABILITY_DENIED' },
      })
      await expect(
        runtime.authorizeControl(operation, 'granted', {
          ...additive,
          bindingDigest: 'b'.repeat(64),
        }),
      ).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
      revoked = true
      await expect(runtime.authorizeControl(operation, 'granted', additive)).rejects.toMatchObject({
        data: { code: 'CAPABILITY_DENIED' },
      })
    } finally {
      await runtime.close()
    }
  })
  it.each(providerVersions.slice(0, 2))('fences %s owner state and bound wakes', async (version) => {
    const f = fixture(version),
      runtime = f.make()
    const first = ownedStore(f.meta.namespace(owner, 'state'), () => undefined, true)
    const second = ownedStore(f.meta.namespace('plugin/fedcba9876543210', 'state'), () => undefined, true)
    try {
      first.transaction(() => {
        first.set('accepted', true)
        first.set('outbox', { terminal: 'done' })
      })
      let active = true
      const admission = {
        verify: async () => {},
        assertActive() {
          if (!active) throw new Error('authority revoked')
        },
      }
      expect(() =>
        first.transaction(() => {
          first.set('accepted', false)
          active = false
        }, admission),
      ).toThrow('authority revoked')
      expect(first.get('accepted')).toBe(true)
      expect(() =>
        first.transaction(() => {
          first.set('accepted', false)
          try {
            first.transaction(() => first.set('escaped-admission', true), admission)
          } catch {
            /* A refused nested admission must also roll back the outer write. */
          }
        }),
      ).toThrow()
      expect(first.get('accepted')).toBe(true)
      expect(first.get('escaped-admission')).toBeUndefined()
      active = true
      expect(() =>
        first.transaction(() => {
          first.transaction(() => first.set('accepted', false), admission)
          // A later, still-valid capability must not replace the earlier one at root commit.
          first.transaction(() => first.set('escaped-second', true), {
            verify: async () => {},
            assertActive() {},
          })
          active = false
        }),
      ).toThrow('authority revoked')
      expect(first.get('accepted')).toBe(true)
      expect(first.get('escaped-second')).toBeUndefined()
      active = true
      first.transaction(() => first.transaction(() => first.set('accepted', true), admission))
      active = false
      first.transaction(() => first.set('accepted', true))
      expect(first.get('accepted')).toBe(true)
      expect(second.get('accepted')).toBeUndefined()
      expect(first.scan({ prefix: '', limit: 1 })).toMatchObject({
        rows: [{ key: 'accepted', value: true }],
        nextCursor: 'accepted',
      })
      expect(first.scan({ prefix: '', limit: 1, cursor: 'accepted' }).rows).toEqual([
        { key: 'outbox', value: { terminal: 'done' } },
      ])
      expect(() =>
        first.transaction(() => {
          first.set('accepted', false)
          throw new Error('rollback')
        }),
      ).toThrow()
      expect(first.get('accepted')).toBe(true)
      expect(() =>
        first.transaction(() => {
          try {
            first.transaction(() => {
              first.set('accepted', false)
              throw new Error('nested rollback')
            })
          } catch {
            /* An inner failure cannot be caught to commit a partial outer transaction. */
          }
        }),
      ).toThrow()
      expect(first.get('accepted')).toBe(true)
      expect(() =>
        first.transaction(async () => {
          first.set('accepted', false)
          await Promise.resolve()
          first.set('escaped', true)
        }),
      ).toThrow()
      await Promise.resolve()
      await Promise.resolve()
      expect(first.get('accepted')).toBe(true)
      expect(first.get('escaped')).toBeUndefined()
      const target = f.wakes.bind({
        producerOwner: owner,
        producerVersion: version,
        producerIntegrity: 'snapshot-one',
        profileId: 'default',
        sessionId: 'original',
        laneId: 'branch',
        generationId: 'gen',
        actorId: actor.id,
      })
      expect((await runtime.resolveWake(target.bindingId, 'granted')).binding).toMatchObject({
        sessionId: 'original',
        laneId: 'branch',
      })
      await expect(runtime.resolveWake(target.bindingId, 'forged')).rejects.toThrow()
      f.disable()
      expect((await runtime.resolveWake(target.bindingId, 'granted')).active).toBe(false)
      expect(() => f.wakes.require(target.bindingId)).toThrow()
    } finally {
      await runtime.close()
    }
  })
})

describe('managed configuration compare-and-set', () => {
  const entry = (id: string) => ({ id })
  const configSchema: ServiceDef['inputSchema'] = {
    type: 'object',
    additionalProperties: false,
    required: ['instances'],
    properties: {
      instances: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
      },
    },
  }
  async function configured(
    withPrepare = false,
    stores?: { managed: PersistenceMetadataPort; writer: PersistenceMetadataPort },
  ) {
    const f = fixture()
    const store = ownedStore((stores?.managed ?? f.meta).namespace(owner, 'managed:bot'), () => {}, true)
    // Another writer of the same configuration: the same store, or a second database connection.
    const writer = stores ? ownedStore(stores.writer.namespace(owner, 'managed:bot'), () => {}, true) : store
    const started: JsonValue[] = []
    const managed = new ProfileManagedResources(
      `managed-configure-${randomUUID()}`,
      () => {
        throw new Error('unused')
      },
      () => true,
    )
    const handle = managed.register({
      owner,
      packageId: '@acme/bot',
      integrity: 'snapshot-one',
      revision: 'generation-one',
      store,
      assert() {},
      descriptor: {
        id: 'bot',
        scope: 'profile',
        artifact: { kind: 'in-process' },
        apiVersion: '1.0.0',
        healthPath: '/health',
        listeners: [],
        requires: [],
        startupTimeoutMs: 1000,
        shutdownTimeoutMs: 1000,
      },
      definition: {
        id: 'bot',
        configSchema,
        defaultConfig: { instances: [entry('kept')] },
        async start(init) {
          // The resource only ever sees the stored configuration, never the caller's expectation.
          started.push(init.config)
          init.onShutdown(async () => ({ state: 'settled' }))
          init.ready()
          return null
        },
      },
    })
    registerManagedServices(
      'bot',
      {
        // A plugin preparation can never be attached to the Host's configure; if one were, it must not be skipped.
        register: (def) =>
          f.add(
            def.name,
            withPrepare ? { ...def, prepare: async (input) => ({ input, presentation: {} }) } : def,
          ),
      },
      handle,
      () => managed.settle(),
      configSchema,
    )
    const runtime = f.make(undefined, managed)
    await managed.publish()
    await handle.get()
    const read = async () =>
      (
        (await runtime.call({ extension: owner, service: 'bot.configuration', input: {} }, 'granted')) as {
          output: JsonValue
        }
      ).output
    const params = async (operationId = 'create') => ({
      extension: owner,
      service: 'bot.configure',
      operationId,
      input: { instances: [entry('kept'), entry('dedicated')] },
      // The wire contract: SHA-256 over the RFC 8785 form of the configuration query's output.
      expectedConfigurationRevision: sha256Hex(jcs(await read())),
    })
    return {
      f,
      runtime,
      started,
      ready: () => handle.get(),
      read,
      params,
      concurrent: () => writer.set('managed-config:bot', { instances: [entry('kept'), entry('other')] }),
      close: async () => {
        await runtime.close()
        await managed.close().catch(() => undefined)
      },
    }
  }

  it('writes only the reviewed revision, binds it into the approval and replays the receipt', async () => {
    const c = await configured()
    try {
      const params = await c.params()
      expect(await c.runtime.call(params, 'granted')).toMatchObject({ state: 'approval-required' })
      expect((await c.runtime.listDecisions('human'))[0]?.request.spec.subject).toMatchObject({
        input: params.input,
        resourceRevision: params.expectedConfigurationRevision,
      })
      await approve(c.runtime)
      expect(await c.runtime.call(params, 'granted')).toMatchObject({
        state: 'completed',
        operationId: 'create',
      })
      // Nothing beyond the configuration is persisted or handed to the resource.
      await c.ready()
      expect(await c.read()).toEqual(params.input)
      expect(c.started).toEqual([{ instances: [entry('kept')] }, params.input])
      expect(await c.runtime.call(params, 'granted')).toMatchObject({ state: 'completed' })
      expect(c.started).toHaveLength(2)
      await expect(
        c.runtime.call({ ...params, expectedConfigurationRevision: 'f'.repeat(64) }, 'granted'),
      ).rejects.toMatchObject({ data: { code: 'ID_CONFLICT' } })
      // Existing callers that do not state a revision keep whole-configuration replacement.
      const { expectedConfigurationRevision: _omitted, ...legacy } = await c.params('legacy')
      c.concurrent()
      expect(await c.runtime.call(legacy, 'granted')).toMatchObject({ state: 'approval-required' })
      await approve(c.runtime)
      expect(await c.runtime.call(legacy, 'granted')).toMatchObject({ state: 'completed' })
      // Only a Host-managed configuration effect accepts the precondition.
      await expect(
        c.runtime.call({ ...c.f.call, expectedConfigurationRevision: 'a'.repeat(64) }, 'granted'),
      ).rejects.toMatchObject({ data: { code: 'INVALID_PARAMS' } })
    } finally {
      await c.close()
    }
  })

  const withdrawals = async (c: Awaited<ReturnType<typeof configured>>) =>
    (await c.f.storage.scan('@profile/default', { limit: 500 }))
      .filter((row) => row.type === 'decision/state')
      .map((row) => row.data as DecisionSnapshot)
      .filter(
        (value) =>
          (value.result && 'code' in value.result && value.result.code === 'configuration-changed') ||
          value.invalidation?.code === 'configuration-changed',
      )
  it.each([
    'before-preparation',
    'while-waiting',
    'read-while-waiting',
    'after-approval',
    'after-dispatch',
  ] as const)(
    'refuses a configuration changed %s without writing or publishing and settles its decision',
    async (moment) => {
      const c = await configured()
      try {
        const params = await c.params()
        const { extension, service, operationId } = params
        if (moment === 'before-preparation') c.concurrent()
        let receipt = await c.runtime.call(params, 'granted')
        if (moment === 'before-preparation') expect(await c.runtime.listDecisions('human')).toEqual([])
        else {
          expect(receipt).toMatchObject({ state: 'approval-required' })
          c.f.changes.mockClear()
          if (moment === 'while-waiting' || moment === 'read-while-waiting') {
            c.concurrent()
            // The caller's own read settles it as well as the approvals list does.
            if (moment === 'read-while-waiting') {
              expect(await c.runtime.readOperation({ extension, service, operationId }, 'granted')).toEqual({
                state: 'refused',
                operationId: 'create',
                code: 'REVISION_CONFLICT',
              })
              expect(await withdrawals(c)).toHaveLength(1)
            }
            // The pending decision is withdrawn and announced instead of staying listed or answerable.
            expect(await c.runtime.listDecisions('human')).toEqual([])
            expect(c.f.changes).toHaveBeenCalled()
            expect(await withdrawals(c)).toMatchObject([{ result: { reason: 'unavailable' } }])
            receipt = await c.runtime.readOperation({ extension, service, operationId }, 'granted')
          } else {
            await approve(c.runtime)
            if (moment === 'after-approval') c.concurrent()
            else {
              const commit = c.f.storage.commit.bind(c.f.storage)
              vi.spyOn(c.f.storage, 'commit').mockImplementation(async (key, tx) => {
                const result = await commit(key, tx)
                // Another writer lands after native dispatch intent, before the resource writes.
                if (
                  tx.events.some(
                    (event) =>
                      event.type === 'x/host/profile-operation' &&
                      (event.data as { receipt?: { state?: string } }).receipt?.state === 'running',
                  )
                )
                  c.concurrent()
                return result
              })
            }
            receipt = await c.runtime.call(params, 'granted')
            if (moment === 'after-approval')
              expect(await withdrawals(c)).toMatchObject([
                { invalidation: { code: 'configuration-changed' } },
              ])
          }
        }
        expect(receipt).toEqual({ state: 'refused', operationId: 'create', code: 'REVISION_CONFLICT' })
        expect(await c.read()).toEqual({ instances: [entry('kept'), entry('other')] })
        await c.ready()
        expect(c.started).toHaveLength(1)
        expect(await c.runtime.call(params, 'granted')).toEqual(receipt)
        expect(await c.runtime.readOperation({ extension, service, operationId }, 'granted')).toEqual(receipt)
        expect(await c.runtime.listDecisions('human')).toEqual([])
      } finally {
        await c.close()
      }
    },
  )
  it('compares inside a real SQLite write transaction against a write from another connection', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agnes-managed-cas-'))
    const [first, second] = await Promise.all([
      sqlitePersistenceProvider.open({ dataDir }),
      sqlitePersistenceProvider.open({ dataDir }),
    ])
    const c = await configured(false, { managed: first.metadata!, writer: second.metadata! })
    try {
      const params = await c.params()
      expect(await c.runtime.call(params, 'granted')).toMatchObject({ state: 'approval-required' })
      await approve(c.runtime)
      const commit = c.f.storage.commit.bind(c.f.storage)
      vi.spyOn(c.f.storage, 'commit').mockImplementation(async (key, tx) => {
        const result = await commit(key, tx)
        if (
          tx.events.some(
            (event) =>
              event.type === 'x/host/profile-operation' &&
              (event.data as { receipt?: { state?: string } }).receipt?.state === 'running',
          )
        )
          c.concurrent()
        return result
      })
      expect(await c.runtime.call(params, 'granted')).toEqual({
        state: 'refused',
        operationId: 'create',
        code: 'REVISION_CONFLICT',
      })
      expect(await c.read()).toEqual({ instances: [entry('kept'), entry('other')] })
      await c.ready()
      expect(c.started).toHaveLength(1)
    } finally {
      await c.close()
      await Promise.all([first.close(), second.close()])
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
  it('bounds a Host-prepared value like any other preparation, before journaling anything', async () => {
    const c = await configured()
    try {
      const params = await c.params()
      // 140 KB of input fits the request but not the 128 KiB prepared-value bound.
      const oversized = { ...params, input: { instances: [entry('x'.repeat(140_000))] } }
      for (const stale of [false, true]) {
        if (stale) c.concurrent()
        await expect(c.runtime.call(oversized, 'granted')).rejects.toMatchObject({
          data: { code: 'INVALID_PARAMS' },
        })
        const { extension, service, operationId } = oversized
        await expect(
          c.runtime.readOperation({ extension, service, operationId }, 'granted'),
        ).rejects.toThrow()
      }
      expect(await c.read()).toEqual({ instances: [entry('kept'), entry('other')] })
      expect(await c.runtime.listDecisions('human')).toEqual([])
    } finally {
      await c.close()
    }
  })
  it('reports a policy refusal before a stale revision and never skips a plugin preparation', async () => {
    const c = await configured()
    try {
      const params = await c.params()
      c.concurrent()
      const decide = vi
        .spyOn(defaultToolPolicy, 'decide')
        .mockResolvedValueOnce({ effect: 'deny', reason: 'fixture' } as never)
      await expect(c.runtime.call(params, 'granted')).rejects.toMatchObject({
        data: { code: 'CAPABILITY_DENIED' },
      })
      decide.mockRestore()
      const { extension, service, operationId } = params
      await expect(c.runtime.readOperation({ extension, service, operationId }, 'granted')).rejects.toThrow()
    } finally {
      await c.close()
    }
    const prepared = await configured(true)
    try {
      await expect(prepared.runtime.call(await prepared.params(), 'granted')).rejects.toMatchObject({
        data: { code: 'INTERNAL_ERROR' },
      })
    } finally {
      await prepared.close()
    }
  })
})

it.each([
  'approved',
  'upgraded',
  'upgraded-running',
  'upgraded-owner',
  'upgraded-dead',
  'upgraded-live',
  'stale-predecessor',
  'publishing',
  'rejected',
  'stale-marker',
  'stale-generation',
  'dead',
  'alive',
  'became-live',
  'live-at-dispatch',
  'probe-unavailable',
  'unauthorized',
] as const)('reconciles a managed singleton through native decisions: %s', async (scenario) => {
  const f = fixture(scenario === 'approved' ? '0.1.0-alpha.0' : '0.1.0')
  let releaseStartup!: () => void, enteredProbe!: () => void
  const startupGate = new Promise<void>((resolve) => {
    releaseStartup = resolve
  })
  const startupProbe = new Promise<void>((resolve) => {
    enteredProbe = resolve
  })
  const store = ownedStore(f.meta.namespace(owner, 'managed:server'), () => {}, true)
  store.set('managed-shutdown:server', true)
  // Boolean-only records deliberately have no identity.
  if (
    [
      'dead',
      'alive',
      'became-live',
      'live-at-dispatch',
      'probe-unavailable',
      'publishing',
      'upgraded-dead',
      'upgraded-live',
    ].includes(scenario)
  )
    store.set('managed-process:server', { pid: 42, startId: 'old' })
  store.set('operation:motion', { state: 'unknown' })
  let identity: 'dead' | 'alive' | 'unknown' =
    scenario === 'alive' || scenario === 'upgraded-live'
      ? 'alive'
      : scenario === 'upgraded-dead'
        ? 'dead'
        : 'unknown'
  let current = true
  const managed = new ProfileManagedResources(
    `native-reconcile-${scenario}`,
    () => {
      throw new Error('unused')
    },
    () => current,
    async (pid) => {
      if (pid === process.pid) return { state: 'alive', startId: 'self' }
      if (scenario === 'publishing') {
        enteredProbe()
        await startupGate
      }
      if (scenario === 'probe-unavailable') throw new Error('unavailable')
      return identity === 'alive'
        ? { state: 'alive', startId: 'old' }
        : identity === 'dead'
          ? { state: 'dead' }
          : { state: 'unknown', reason: 'unavailable' }
    },
  )
  const configSchema = { type: 'object', properties: {}, additionalProperties: false } as const
  const registration = {
    owner,
    packageId: '@acme/server',
    integrity: 'snapshot-one',
    revision: 'generation-one',
    store,
    assert() {},
    descriptor: {
      id: 'server',
      scope: 'profile',
      artifact: { kind: 'in-process' },
      apiVersion: '1.0.0',
      healthPath: '/health',
      listeners: [],
      requires: [],
      startupTimeoutMs: 1000,
      shutdownTimeoutMs: 1000,
    },
    definition: {
      id: 'server',
      configSchema,
      defaultConfig: {},
      async start(init) {
        init.onShutdown(async () => ({ state: 'settled' }))
        init.ready()
        return 'recovered'
      },
    },
  } satisfies Parameters<ProfileManagedResources['register']>[0]
  const handle = managed.register(registration)
  const previous = scenario.startsWith('upgraded')
    ? new ProfileManagedResources(
        `native-reconcile-${scenario}`,
        () => {
          throw new Error('unused')
        },
        undefined,
        async () => ({ state: 'unknown', reason: 'previous build cannot probe' }),
      )
    : undefined
  if (previous) {
    if (scenario === 'upgraded-running') store.set('managed-shutdown:server', false)
    const oldOwner = scenario === 'upgraded-owner' ? 'plugin/predecessor' : owner
    const oldStore =
      scenario === 'upgraded-owner'
        ? ownedStore(f.meta.namespace(oldOwner, 'managed:server'), () => {}, true)
        : store
    if (scenario === 'upgraded-owner') {
      store.delete('managed-shutdown:server')
      oldStore.set('managed-shutdown:server', true)
      oldStore.set('managed-process:server', { pid: 42, startId: 'old' })
    }
    const old = previous.register({
      ...registration,
      owner: oldOwner,
      store: oldStore,
      integrity: 'previous-snapshot',
      revision: 'previous-generation',
      ...(scenario === 'upgraded-running'
        ? {
            definition: {
              ...registration.definition,
              async start(init) {
                init.onShutdown(async () => {
                  store.delete('managed-process:server')
                  return { state: 'unknown' }
                })
                init.ready()
                return 'previous'
              },
            },
          }
        : {}),
    })
    await previous.publish()
    if (scenario === 'upgraded-running') expect(await old.get()).toBe('previous')
    else await expect(old.get()).rejects.toThrow()
    expect(previous.statuses('@acme/server')).toMatchObject([
      scenario === 'upgraded-running'
        ? { state: 'ready' }
        : { state: 'failed', code: 'shutdown-unconfirmed' },
    ])
  }
  registerManagedServices(
    'server',
    {
      register(def) {
        return f.add(def.name, def)
      },
    },
    handle,
    () => managed.settle(),
    configSchema,
  )
  const runtime = f.make(undefined, managed)
  const params = { extension: owner, service: 'server.reconcile', input: {}, operationId: 'reconcile-one' }
  if (scenario === 'live-at-dispatch') {
    const commit = f.storage.commit.bind(f.storage)
    vi.spyOn(f.storage, 'commit').mockImplementation(async (key, tx) => {
      const result = await commit(key, tx)
      // The OS becomes certain only after native dispatch intent has committed.
      if (
        tx.events.some(
          (event) =>
            event.type === 'x/host/profile-operation' &&
            (event.data as { receipt?: { state?: string } }).receipt?.state === 'running',
        )
      )
        identity = 'alive'
      return result
    })
  }

  try {
    const publication = managed.publish()
    let duringPublication: ReturnType<typeof runtime.call> | undefined
    if (scenario === 'publishing') {
      await startupProbe
      let settled = false
      duringPublication = runtime.call(params, 'granted')
      void duringPublication.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      await nextTurn()
      expect(settled).toBe(false)
      releaseStartup()
    }
    await publication
    if (scenario === 'upgraded-dead') {
      expect(await handle.get()).toBe('recovered')
      expect(await runtime.listDecisions('human')).toEqual([])
      expect(store.get('operation:motion')).toEqual({ state: 'unknown' })
      return
    }
    await expect(handle.get()).rejects.toThrow()
    if (scenario === 'dead') identity = 'dead'
    if (scenario === 'alive' || scenario === 'upgraded-live' || scenario === 'unauthorized') {
      await expect(runtime.call(params, scenario === 'unauthorized' ? 'forged' : 'granted')).rejects.toThrow()
      expect(await runtime.listDecisions('human')).toEqual([])
    } else {
      const first = await (duringPublication ?? runtime.call(params, 'granted'))
      if (scenario === 'dead') {
        expect(first).toMatchObject({ state: 'completed' })
        expect(await runtime.listDecisions('human')).toEqual([])
      } else {
        expect(first).toMatchObject({ state: 'approval-required' })
        const snapshot = (await runtime.listDecisions('human'))[0]
        if (!snapshot) throw new Error('native decision missing')
        expect(snapshot.request.spec.subject).toMatchObject({
          presentation: {
            resource: 'server',
            ownerPackage: '@acme/server',
            generation: 'generation-one',
            identityState: 'unknown',
          },
          resourceRevision: expect.any(String),
        })
        if (scenario.startsWith('upgraded'))
          expect(snapshot.request.spec.subject).toMatchObject({
            presentation: {
              predecessor: {
                owner: scenario === 'upgraded-owner' ? 'plugin/predecessor' : owner,
                activation: 'previous-generation',
                integrity: 'previous-snapshot',
              },
            },
          })
        await approve(runtime, scenario === 'rejected' ? 'rejected' : 'allowed-once')
        if (scenario === 'stale-predecessor')
          store.set('managed-predecessor:server', { owner, activation: 'another', integrity: 'changed' })
        if (scenario === 'stale-marker') store.set('managed-marker-revision:server', 'changed')
        if (scenario === 'stale-generation') current = false
        if (scenario === 'became-live') identity = 'alive'
        if (['stale-marker', 'stale-predecessor', 'stale-generation', 'became-live'].includes(scenario))
          await expect(runtime.call(params, 'granted')).rejects.toThrow()
        else
          expect(await runtime.call(params, 'granted')).toMatchObject({
            state:
              scenario === 'rejected' ? 'refused' : scenario === 'live-at-dispatch' ? 'unknown' : 'completed',
          })
      }
    }
    const recovered = [
      'approved',
      'upgraded',
      'upgraded-running',
      'upgraded-owner',
      'dead',
      'probe-unavailable',
      'publishing',
    ].includes(scenario)
    if (recovered) {
      expect(await handle.get()).toBe('recovered')
      expect(await runtime.call(params, 'granted')).toMatchObject({ state: 'completed' })
    } else {
      expect(managed.statuses('@acme/server')).toMatchObject([
        { state: 'failed', code: 'shutdown-unconfirmed' },
      ])
      expect(store.get('managed-shutdown:server')).toBe(true)
    }
    expect(store.get('operation:motion')).toEqual({ state: 'unknown' })
  } finally {
    releaseStartup()
    await runtime.close()
    await managed.close().catch(() => undefined)
    await previous?.close().catch(() => undefined)
  }
})
