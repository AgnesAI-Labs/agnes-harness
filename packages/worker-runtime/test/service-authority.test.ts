import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestHost } from '@agnes/host/testkit'
import type { ObserverProjectionRules } from '@agnes/protocol'
import { validateEvent } from '@agnes/protocol'
import { afterEach, expect, it } from 'vitest'
import { createWorkerServiceAuthority } from '../src/service-authority.js'

it('accepts only bounded supervisor-verified session read scopes and preserves legacy envelopes', async () => {
  const authority = createWorkerServiceAuthority()
  const envelope = {
    kind: 'surface-service',
    source: 'client-web',
    subjectCredential: { kind: 'local' },
    grants: [{ extension: 'plugin/0123456789abcdef', name: 'reports.read', range: '*' }],
  }
  expect(await authority.resolve(envelope)).not.toHaveProperty('sessionReads')
  const verified = await authority.resolve({ ...envelope, sessionReads: ['owned-session'] })
  expect(verified.sessionReads).toEqual(['owned-session'])
  expect(Object.isFrozen(verified.sessionReads)).toBe(true)
  for (const sessionReads of [
    'owned-session',
    [''],
    ['x'.repeat(513)],
    Array.from({ length: 17 }, (_, n) => String(n)),
    ['duplicate', 'duplicate'],
  ])
    await expect(authority.resolve({ ...envelope, sessionReads })).rejects.toThrow(
      'invalid service authority',
    )
  await expect(authority.resolve({ ...envelope, actor: { role: 'admin' } })).rejects.toThrow(
    'invalid service authority',
  )
})

it('admits selected jobs and plan service owners with one narrow local control grant', async () => {
  const authority = createWorkerServiceAuthority()
  for (const [source, name] of [
    ['session-workbench', 'jobs.read'],
    ['session-workbench', 'jobs.control'],
    ['plan-admin', 'plan.command'],
  ] as const) {
    const grant = { extension: 'community/selected', name, range: '*' }
    const envelope = {
      kind: 'surface-service',
      source,
      subjectCredential: { kind: 'local' },
      grants: [grant],
    }
    await expect(authority.resolve(envelope)).resolves.toMatchObject({ source, grants: [grant] })
    for (const grants of [
      [],
      [grant, grant],
      [{ ...grant, name: 'unrelated.effect' }],
      [{ ...grant, range: '^1.0' }],
      [{ ...grant, extension: '../bad' }],
    ])
      await expect(authority.resolve({ ...envelope, grants })).rejects.toThrow('invalid service authority')
    await expect(
      authority.resolve({ ...envelope, subjectCredential: { kind: 'local', extra: true } }),
    ).rejects.toThrow('invalid service authority')
  }
})

it('refuses every reserved Observer event through the ordinary append command', async () => {
  const { handleCommand } = await import('../src/commands.js')
  const session = { key: 's', append: async () => ({ seqs: [1] }) }
  const samples = JSON.parse(
    readFileSync(new URL('../../protocol/test/observer-samples.json', import.meta.url), 'utf8'),
  )
  const definitions = {
    identity: 'ObserverIdentity',
    rules: 'ObserverRulesEvent',
    'rules-boundary': 'ObserverRulesBoundary',
    'rebuild-binding': 'ObserverRebuildBinding',
    grant: 'ObserverGrant',
    revoke: 'ObserverRevoke',
    prepared: 'ObserverPrepared',
    receipt: 'ObserverReceipt',
  }
  for (const [name, definition] of Object.entries(definitions)) {
    const row = { type: `x/observer/${name}`, data: samples[definition].valid }
    expect(
      validateEvent({
        ...row,
        v: 1,
        seq: 1,
        id: '00000000000000000000000000',
        ts: '2026-11-13T00:00:00.000Z',
        actor: { id: 'owner', org: 'synthetic', role: 'owner', deptPath: [], attrs: {} },
        origin: 'system',
        trust: 'trusted',
        lane: 'main',
        ignorable: true,
      }).ok,
    ).toBe(true)
    await expect(
      handleCommand(
        session as never,
        {
          kind: 'command',
          requestId: 'test',
          method: 'append',
          params: { tx: [row] },
        },
        { host: {} as never, aborts: new Map() },
      ),
    ).rejects.toThrow('OBSERVER_APPEND_FORBIDDEN')
  }
})

const actor = { id: 'owner', org: 'synthetic', role: 'owner', deptPath: [], attrs: {} }
const rules: ObserverProjectionRules = {
  rulesVersion: 'v1',
  schemaVersion: 1,
  canonicalizationVersion: 'jcs-utf8-lf-v1',
  accountingVersion: 'v1',
  classificationVersion: 'v1',
  timingVersion: 'v1',
  redactionVersion: 'v1',
  toolCategories: [],
}
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
it('routes supervisor commands through the assembled Host and Worker to the real session writer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'observer-wiring-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  let stream: string | undefined
  const { host } = await createTestHost({
    dataDir: join(root, 'data'),
    workspaceRoot: root,
    disableSessionTitle: true,
    observer: {
      privateRoot: join(root, 'witness'),
      authorize: async (_id, credential) => {
        if ((credential as { kind?: string })?.kind !== 'synthetic-backend') throw new Error('owner required')
        return { actor, policy: { revision: 0, telemetryDisabled: false, destinations: [] } }
      },
      rules: (version) => (version === 'v1' ? rules : undefined),
      continuity: {
        inspect: async () =>
          stream ? { state: 'continuous', continuityId: 'synthetic' } : { state: 'continuationRequired' },
        enroll: async (_id, value) => {
          stream = value
        },
        witness: async () => undefined,
      },
      integrityAt: async () => 'a'.repeat(64),
      fenceRequests: () => undefined,
    },
  })
  cleanups.push(() => host.close())
  const session = await host.createSession({ key: 's', cwd: root, skipBackgroundWriters: true })
  const { handleCommand } = await import('../src/commands.js')
  const command = (operation: string, input: unknown, credential = { kind: 'synthetic-backend' }) =>
    handleCommand(
      session,
      {
        kind: 'command',
        requestId: 'test',
        method: 'observer.command',
        params: { operation, input, credential, runId: 'observer:test' },
      },
      { host, aborts: new Map() },
    )
  await expect(command('installRules', { rulesVersion: 'v1' }, { kind: 'forged' })).rejects.toThrow(
    'owner required',
  )
  await expect(command('installRules', { rulesVersion: 'v1' })).resolves.toMatchObject({
    rulesDigest: expect.any(String),
  })
  expect(await session.scan({ type: 'x/observer/identity', limit: 1 })).toHaveLength(1)
  expect(await session.scan({ type: 'x/observer/grant', limit: 1 })).toEqual([])
  const { workerObserverBackend } = await import('../src/observer-runtime.js')
  const backend = workerObserverBackend(() => host)
  const read = (operation: string, input: unknown = {}) =>
    backend.call({ runId: `read:${operation}`, id: 's', operation, input })
  const discovered = (await backend.call({
    runId: 'discovery',
    operation: 'list',
    input: { limit: 64 },
  })) as { items: { sessionId: string }[] }
  expect(discovered.items.map((row) => row.sessionId)).toContain('s')
  const privacy = (await read('privacy')) as { privateRoots: string[]; memory: boolean }
  expect(privacy.privateRoots).toContain(join(root, 'witness'))
  expect(privacy.memory).toBe(true)
  const lease = (await read('snapshot.open', { toSeq: session.lastSeq })) as { leaseId: string }
  const digest = await read('snapshot.integrity', { leaseId: lease.leaseId, seq: session.lastSeq })
  expect(digest).toMatch(/^[a-f0-9]{64}$/)
  const page = (await read('snapshot.scan', {
    leaseId: lease.leaseId,
    query: { fromSeq: 1, limit: 64, maxBytes: 1024 * 1024, maxEventBytes: 4 * 1024 * 1024 },
  })) as { events: { type: string }[] }
  expect(page.events.some((row) => row.type === 'x/observer/identity')).toBe(true)
  await read('snapshot.close', { leaseId: lease.leaseId })
  await expect(read('deliver', { events: page.events, privacy })).rejects.toThrow('observerGrantInactive')
  backend.close()

  await expect(
    command('activate', { channel: 'usage', destinationId: 'synthetic', expectedPolicyRevision: 0 }),
  ).rejects.toThrow('observerPolicyDisabled')
})

it.each(['1', 'true', 'invalid'])(
  'keeps the process-start %s telemetry override after the environment object changes',
  async (value) => {
    const root = await mkdtemp(join(tmpdir(), 'observer-override-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const env: NodeJS.ProcessEnv = { AGH_TELEMETRY_DISABLED: value }
    let stream: string | undefined
    const { host } = await createTestHost({
      dataDir: join(root, 'data'),
      workspaceRoot: root,
      env,
      disableSessionTitle: true,
      observer: {
        privateRoot: join(root, 'synthetic-witness'),
        authorize: async () => ({
          actor,
          policy: {
            revision: 1,
            telemetryDisabled: false,
            destinations: [{ channel: 'usage', destinationId: 'synthetic' }],
          },
        }),
        rules: () => rules,
        integrityAt: async () => 'a'.repeat(64),
        fenceRequests() {},
        continuity: {
          inspect: async () =>
            stream ? { state: 'continuous', continuityId: 'synthetic' } : { state: 'continuationRequired' },
          enroll: async (_id, id) => {
            stream = id
          },
          witness: async () => undefined,
        },
      },
    })
    cleanups.push(() => host.close())
    await host.createSession({ key: 's', cwd: root, skipBackgroundWriters: true })
    const command = host.observerCommand
    if (!command) throw new Error('observer command missing')
    const context = { credential: { kind: 'synthetic-backend' }, signal: new AbortController().signal }
    await command('s', 'installRules', { rulesVersion: 'v1' }, context)
    delete env.AGH_TELEMETRY_DISABLED
    await expect(
      command(
        's',
        'activate',
        { channel: 'usage', destinationId: 'synthetic', expectedPolicyRevision: 1 },
        context,
      ),
    ).rejects.toThrow('observerPolicyDisabled')
  },
)
