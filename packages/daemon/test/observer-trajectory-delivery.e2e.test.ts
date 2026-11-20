import { readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ConnectionOptions } from 'node:tls'
import type { ObserverAdminSnapshot } from '@agnes/protocol/gen/app-server'
import { expect, it, vi } from 'vitest'
import { home, startObserverDeliveryReceiver } from './fixtures/observer-delivery-home.js'

const routing = vi.hoisted(() => ({ port: 0, ca: '', dials: [] as ConnectionOptions[] }))
vi.mock('node:dns/promises', () => ({
  Resolver: class {
    async resolve4() {
      return ['93.184.216.34']
    }
    async resolve6() {
      return []
    }
    cancel() {}
  },
}))
vi.mock('node:tls', async (original) => {
  const tls = await original<typeof import('node:tls')>()
  return {
    ...tls,
    connect(options: ConnectionOptions) {
      routing.dials.push(options)
      // Owned test routing only: retain the production numeric pin, original SAN, CA and HTTP work.
      const socket = tls.connect({ ...options, host: '127.0.0.1', port: routing.port, ca: routing.ca })
      Object.defineProperty(socket, 'remoteAddress', { get: () => '93.184.216.34' })
      return socket
    },
  }
})

const context = { conn: { credential: { kind: 'local' }, principalId: 'local-owner' } }
const actor = { id: 'owner', org: 'test', role: 'owner', deptPath: [], attrs: {} }
const row = (type: string, data: unknown) => ({
  type,
  data,
  actor,
  origin: 'system',
  trust: 'trusted',
  lane: 'main',
})
const text = (value: string) => [{ type: 'text', text: value }]
/** One complete synthetic logical turn with its own billed inference. */
const turn = (number: number, label: string) => [
  row('turn/start', { turn: number, trigger: 'prompt' }),
  row('user/message', { content: text(`${label}-PROMPT`) }),
  row('effect/intent', { effectId: `effect-${number}`, kind: 'inference', replay: 'safe' }),
  row('assistant/message', { content: text(`${label}-ANSWER`), stopReason: 'end_turn' }),
  cost(`effect-${number}`),
  row('effect/settled', { effectId: `effect-${number}`, outcome: 'ok' }),
  row('turn/end', { reason: 'completed', lastAssistantSeq: null }),
]
const cost = (effectId: string) =>
  row('cost/ledger', {
    purpose: 'inference',
    effectId,
    model: 'synthetic',
    creditSource: 'gateway',
    tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    billing: { usdMicros: 1, source: 'gateway', subscription: false },
  })
const receiver = async (directory: string, mode = 'ack') => {
  routing.ca = readFileSync(
    new URL('../../../tools/test-fixtures/tls/telemetry-receiver-cert.pem', import.meta.url),
    'utf8',
  )
  const server = await startObserverDeliveryReceiver(directory, mode)
  routing.port = server.port
  return server
}
type Request = { channel?: string; header: string; body: string; status?: number; lost?: boolean }
const trajectoryRequests = (server: { requests: unknown[] }) =>
  (server.requests as Request[]).filter((request) => request.channel === 'trajectory')
const manifest = (request: Request) =>
  JSON.parse(Buffer.from(request.header, 'base64url').toString('utf8')) as Record<string, unknown>
const lines = (requests: Request[]) =>
  Buffer.concat(requests.map((request) => Buffer.from(request.body, 'base64url')))
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map(
      (line) => JSON.parse(line) as { kind: string; seq: number; reason?: string; event?: { type: string } },
    )
const facts = async (app: Awaited<ReturnType<typeof home>>, type: string) =>
  (await app.remote.scan({ type, limit: 64 })).filter(
    (fact) => (fact.data as { channel?: string }).channel === 'trajectory',
  )
const payloads = (root: string) => {
  try {
    return readdirSync(join(root, 'home', 'observability', 'trajectory', 'payload')).filter((name) =>
      name.startsWith('payload-'),
    )
  } catch {
    return []
  }
}

/** Owner flow: explicit setup, channel 3 enabled to the approved fixture route, then one session grant. */
async function owner(app: Awaited<ReturnType<typeof home>>) {
  const ports = app.runtime.policy.admin(async () => ({ readOnly: false }))
  const initial = await ports.observer.get({}, context)
  if (initial.state !== 'unknown' || !initial.precondition) throw Error('missing setup')
  let policy: ObserverAdminSnapshot = await ports.observer.enrollPolicy(
    { mode: 'newNamespace', precondition: initial.precondition, abandonPreviousObserverPermissions: true },
    context,
  )
  if (policy.state !== 'ready') throw Error('missing policy')
  // The approved route is offered before any selection: the owner picks it explicitly.
  expect(policy.channels.trajectory).toMatchObject({
    enabled: false,
    destinationId: 'fixture',
    state: 'denied',
  })
  policy = await ports.observer.configure(
    {
      expectedPolicyNamespaceId: policy.policyNamespaceId,
      expectedPolicyRevision: policy.revision,
      channel: 'trajectory',
      enabled: true,
      destinationId: 'fixture',
    },
    context,
  )
  if (policy.state !== 'ready') throw Error('missing route')
  const cas = { expectedPolicyNamespaceId: policy.policyNamespaceId, expectedPolicyRevision: policy.revision }
  return {
    ports,
    activate: () =>
      ports.observer.activate(
        { ...cas, sessionId: 's', channel: 'trajectory', destinationId: 'fixture' },
        context,
      ),
    revoke: () =>
      ports.observer.revoke(
        { ...cas, sessionId: 's', channel: 'trajectory', destinationId: 'fixture' },
        context,
      ),
  }
}

it('shares only logical turns started after the grant, with history omitted and no old content', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-trajectory-cut-')))
  let app: Awaited<ReturnType<typeof home>> | undefined,
    server: Awaited<ReturnType<typeof receiver>> | undefined
  try {
    server = await receiver(join(root, 'receiver'))
    app = await home(
      root,
      () => undefined,
      () => true,
      true,
      { channels: ['usage', 'trajectory'] },
    )
    const { activate } = await owner(app)
    // An old logical turn is in progress (parked for approval) when the owner grants this session.
    await app.append([
      row('turn/start', { turn: 1, trigger: 'prompt' }),
      row('user/message', { content: text('OLD-PROMPT') }),
      row('effect/intent', { effectId: 'effect-old', kind: 'inference', replay: 'safe' }),
      row('turn/end', { reason: 'parked', lastAssistantSeq: null }),
    ])
    const granted = await activate()
    expect(granted).toMatchObject({ channels: { trajectory: { enabled: true, state: 'active' } } })
    const grant = app.runtime.policy.authority.current('s', 'trajectory')!
    expect(grant).toMatchObject({ channel: 'trajectory', destinationId: 'fixture' })
    // The old turn resumes and finishes after the grant: it stays history, settlement included.
    await app.append([
      row('turn/start', { turn: 2, trigger: 'approval-resume', continues: { turn: 1, step: 1 } }),
      row('assistant/message', { content: text('OLD-ANSWER'), stopReason: 'end_turn' }),
      cost('effect-old'),
      row('effect/settled', { effectId: 'effect-old', outcome: 'ok' }),
      row('turn/end', { reason: 'completed', lastAssistantSeq: null }),
    ])
    await app.append(turn(3, 'NEW'))
    await app.runtime.reconcile()
    await app.runtime.delivery.trajectory.drain('s')
    const first = trajectoryRequests(server)
    expect(first.length).toBeGreaterThan(0)
    expect(first.at(-1)?.status).toBe(200)
    const sent = lines(first)
    const start = (await app.remote.scan({ type: 'turn/start', limit: 64 })).find(
      (fact) => (fact.data as { turn: number }).turn === 3,
    )!
    // First coverage begins at the first newly started logical turn, never at the grant cut.
    expect(manifest(first[0]!)).toMatchObject({
      channel: 'trajectory',
      fromSeq: start.seq,
      epoch: grant.epoch,
    })
    expect(sent[0]).toMatchObject({ kind: 'event', seq: start.seq, event: { type: 'turn/start' } })
    // Exactly the new turn's rows; nothing of the old turn, its resume or its settlement.
    expect(sent.map((line) => [line.seq - start.seq, line.kind, line.event?.type])).toEqual([
      [0, 'event', 'turn/start'],
      [1, 'event', 'user/message'],
      [2, 'event', 'effect/intent'],
      [3, 'event', 'assistant/message'],
      [4, 'event', 'cost/ledger'],
      [5, 'event', 'effect/settled'],
      [6, 'event', 'turn/end'],
    ])
    expect(JSON.stringify(sent)).not.toContain('OLD-')
    expect(await facts(app, 'x/observer/prepared')).toHaveLength(1)
    expect(await facts(app, 'x/observer/receipt')).toMatchObject([
      { data: { acceptedThrough: sent.at(-1)!.seq, durable: true } },
    ])
    expect(payloads(root)).toEqual([])

    // A late settlement of the old turn inside a new eligible turn is a bare history marker.
    await app.append([
      row('turn/start', { turn: 4, trigger: 'prompt' }),
      row('user/message', { content: text('LATER-PROMPT') }),
      cost('effect-old'),
      row('turn/end', { reason: 'completed', lastAssistantSeq: null }),
    ])
    await app.runtime.reconcile()
    await app.runtime.delivery.trajectory.drain('s')
    const second = lines(trajectoryRequests(server).slice(first.length))
    expect(second[0]?.seq).toBe(sent.at(-1)!.seq + 1)
    const late = (await app.remote.scan({ type: 'cost/ledger', limit: 64 })).filter(
      (fact) => (fact.data as { effectId: string }).effectId === 'effect-old',
    )[1]!
    expect(second.find((line) => line.seq === late.seq)).toEqual({
      version: 1,
      kind: 'omission',
      seq: late.seq,
      reason: 'history',
    })
    // Controls between the batches are omitted too; the new turn's own rows are events.
    expect(second.filter((line) => line.kind === 'event').map((line) => line.event?.type)).toEqual([
      'turn/start',
      'user/message',
      'turn/end',
    ])
    expect(second.filter((line) => line.kind === 'omission' && line.reason !== 'history')).toEqual([])
    expect(JSON.stringify(second)).not.toContain('OLD-')
    expect(await facts(app, 'x/observer/receipt')).toHaveLength(2)
  } finally {
    await app?.close()
    await server?.stop()
    await rm(root, { recursive: true, force: true })
  }
}, 90_000)

it.each(['t429', 't503', 'tdrop'] as const)(
  'retries the same retained frame after %s and commits exactly one receipt',
  async (mode) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), `observer-trajectory-${mode}-`)))
    let app: Awaited<ReturnType<typeof home>> | undefined,
      server: Awaited<ReturnType<typeof receiver>> | undefined
    try {
      server = await receiver(join(root, 'receiver'), mode)
      app = await home(
        root,
        () => undefined,
        () => true,
        true,
        { channels: ['usage', 'trajectory'] },
      )
      const { activate } = await owner(app)
      await app.append([row('user/message', { content: text('BEFORE') })])
      await activate()
      await app.append(turn(2, 'RETRY'))
      await app.runtime.reconcile()
      await app.runtime.delivery.trajectory.drain('s')
      const requests = trajectoryRequests(server)
      expect(requests.length).toBe(2)
      expect(requests[1]).toMatchObject({ header: requests[0]!.header, body: requests[0]!.body, status: 200 })
      if (mode === 'tdrop') expect(requests[0]).toMatchObject({ status: 200, lost: true })
      else expect(requests[0]!.status).toBe(mode === 't429' ? 429 : 503)
      expect(await facts(app, 'x/observer/prepared')).toHaveLength(1)
      expect(await facts(app, 'x/observer/receipt')).toHaveLength(1)
      expect(payloads(root)).toEqual([])
    } finally {
      await app?.close()
      await server?.stop()
      await rm(root, { recursive: true, force: true })
    }
  },
  90_000,
)

it('blocks on 409 without a receipt, and revoke purges the unsent retained bytes', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-trajectory-revoke-')))
  let app: Awaited<ReturnType<typeof home>> | undefined,
    server: Awaited<ReturnType<typeof receiver>> | undefined
  try {
    server = await receiver(join(root, 'receiver'), 'tconflict')
    app = await home(
      root,
      () => undefined,
      () => true,
      true,
      { channels: ['usage', 'trajectory'] },
    )
    const { ports, activate, revoke } = await owner(app)
    await app.append([row('user/message', { content: text('BEFORE') })])
    await activate()
    await app.append(turn(2, 'CONFLICT'))
    await app.runtime.reconcile()
    await app.runtime.delivery.trajectory.drain('s')
    expect(trajectoryRequests(server).map((request) => request.status)).toEqual([409])
    expect(await facts(app, 'x/observer/prepared')).toHaveLength(1)
    expect(await facts(app, 'x/observer/receipt')).toEqual([])
    const blocked = await ports.observer.get({ sessionId: 's' }, context)
    expect(blocked).toMatchObject({ channels: { trajectory: { state: 'blocked', reason: 'blocked' } } })
    expect(payloads(root)).toHaveLength(1)

    const revoked = await revoke()
    expect(revoked).toMatchObject({ channels: { trajectory: { canRevoke: false } } })
    expect(await facts(app, 'x/observer/revoke')).toHaveLength(1)
    expect(app.runtime.policy.authority.current('s', 'trajectory')).toBeUndefined()
    expect(payloads(root)).toEqual([])
    await app.append(turn(3, 'AFTER-REVOKE'))
    await app.runtime.reconcile()
    await app.runtime.delivery.trajectory.drain('s')
    expect(trajectoryRequests(server)).toHaveLength(1)
  } finally {
    await app?.close()
    await server?.stop()
    await rm(root, { recursive: true, force: true })
  }
}, 90_000)

it('resumes the original prepared batch after a daemon restart through the outside checkpoint', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-trajectory-restart-')))
  let app: Awaited<ReturnType<typeof home>> | undefined,
    server: Awaited<ReturnType<typeof receiver>> | undefined
  try {
    // No receiver listens yet: the batch is staged and prepared, then every send fails and retries.
    routing.port = 1
    app = await home(
      root,
      () => undefined,
      () => true,
      true,
      { channels: ['usage', 'trajectory'] },
    )
    const { activate } = await owner(app)
    await app.append([row('user/message', { content: text('BEFORE') })])
    await activate()
    const grant = app.runtime.policy.authority.current('s', 'trajectory')!
    await app.append(turn(2, 'RESTART'))
    await app.runtime.reconcile()
    // The sender settles with its batch staged and prepared, unacknowledged and retained.
    await app.runtime.delivery.trajectory.drain('s')
    const [prepared] = await facts(app, 'x/observer/prepared')
    expect(prepared).toBeDefined()
    expect(await facts(app, 'x/observer/receipt')).toEqual([])
    expect(payloads(root)).toHaveLength(1)
    await app.close()
    app = undefined

    server = await receiver(join(root, 'receiver'))
    app = await home(
      root,
      () => undefined,
      () => true,
      true,
      { channels: ['usage', 'trajectory'] },
    )
    await app.runtime.reconcile()
    expect(app.runtime.policy.authority.current('s', 'trajectory')).toEqual(grant)
    await app.runtime.delivery.trajectory.drain('s')
    const requests = trajectoryRequests(server)
    expect(requests.at(-1)?.status).toBe(200)
    // The same original selection, time and batch identity: no second preparation.
    expect(manifest(requests[0]!)).toEqual(prepared!.data)
    expect(await facts(app, 'x/observer/prepared')).toEqual([prepared])
    expect(await facts(app, 'x/observer/receipt')).toMatchObject([
      { data: { batchId: (prepared!.data as { batchId: string }).batchId } },
    ])
    expect(payloads(root)).toEqual([])
  } finally {
    await app?.close()
    await server?.stop()
    await rm(root, { recursive: true, force: true })
  }
}, 120_000)

it('turning channel 3 off revokes and purges staged bytes and pins, and re-enabling sends no backfill', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-trajectory-disable-')))
  let app: Awaited<ReturnType<typeof home>> | undefined,
    server: Awaited<ReturnType<typeof receiver>> | undefined
  const pins = () => {
    const db = new DatabaseSync(join(root, 'home', 'data', 'sessions.db'), { readOnly: true })
    try {
      return (
        db
          .prepare("SELECT count(*) AS n FROM observer_pins_v1 WHERE reason_id LIKE 'trajectory:%'")
          .get() as {
          n: number
        }
      ).n
    } finally {
      db.close()
    }
  }
  try {
    // No receiver yet: the batch is staged, prepared and pinned, then sending blocks.
    routing.port = 1
    app = await home(
      root,
      () => undefined,
      () => true,
      true,
      { channels: ['usage', 'trajectory'] },
    )
    const { ports, activate } = await owner(app)
    await app.append([row('user/message', { content: text('BEFORE') })])
    const granted = await activate()
    if (granted.state !== 'ready') throw Error('missing policy')
    const first = app.runtime.policy.authority.current('s', 'trajectory')!
    await app.append(turn(2, 'STAGED'))
    await app.runtime.reconcile()
    await app.runtime.delivery.trajectory.drain('s')
    expect(await facts(app, 'x/observer/prepared')).toHaveLength(1)
    expect(payloads(root)).toHaveLength(1)
    expect(pins()).toBe(1)

    const cas = {
      expectedPolicyNamespaceId: granted.policyNamespaceId,
      expectedPolicyRevision: granted.revision,
    }
    const off = await ports.observer.configure(
      { ...cas, channel: 'trajectory', enabled: false, destinationId: 'fixture' },
      context,
    )
    if (off.state !== 'ready') throw Error('missing policy')
    expect(off.channels.trajectory).toMatchObject({ enabled: false, state: 'denied' })
    // Revoke-equivalent: a ledger revoke of the grant, no unsent bytes and no pins remain.
    expect(await facts(app, 'x/observer/revoke')).toMatchObject([
      { data: { streamId: first.streamId, epoch: first.epoch + 1, destinationId: 'fixture' } },
    ])
    expect(payloads(root)).toEqual([])
    expect(pins()).toBe(0)
    expect(app.runtime.policy.authority.current('s', 'trajectory')).toBeUndefined()

    // Re-enabling admits only turns started after a fresh grant: the staged turn is never sent.
    server = await receiver(join(root, 'receiver'))
    const on = await ports.observer.configure(
      {
        expectedPolicyNamespaceId: off.policyNamespaceId,
        expectedPolicyRevision: off.revision,
        channel: 'trajectory',
        enabled: true,
        destinationId: 'fixture',
      },
      context,
    )
    if (on.state !== 'ready') throw Error('missing policy')
    await app.append(turn(3, 'BETWEEN'))
    await app.runtime.reconcile()
    await app.runtime.delivery.trajectory.drain('s')
    expect(trajectoryRequests(server)).toEqual([])
    await ports.observer.activate(
      {
        expectedPolicyNamespaceId: on.policyNamespaceId,
        expectedPolicyRevision: on.revision,
        sessionId: 's',
        channel: 'trajectory',
        destinationId: 'fixture',
      },
      context,
    )
    const second = app.runtime.policy.authority.current('s', 'trajectory')!
    expect(second.epoch).toBeGreaterThan(first.epoch + 1)
    await app.append(turn(4, 'AFTER'))
    await app.runtime.reconcile()
    await app.runtime.delivery.trajectory.drain('s')
    const requests = trajectoryRequests(server)
    expect(requests.at(-1)?.status).toBe(200)
    const start = (await app.remote.scan({ type: 'turn/start', limit: 64 })).find(
      (fact) => (fact.data as { turn: number }).turn === 4,
    )!
    expect(manifest(requests[0]!)).toMatchObject({ fromSeq: start.seq, epoch: second.epoch })
    expect(lines(requests).every((line) => line.seq >= start.seq)).toBe(true)
    expect(payloads(root)).toEqual([])
    expect(pins()).toBe(0)
  } finally {
    await app?.close()
    await server?.stop()
    await rm(root, { recursive: true, force: true })
  }
}, 120_000)

it('stays closed in production: no receiver means no destination, no grant and no spool', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-trajectory-closed-')))
  let app: Awaited<ReturnType<typeof home>> | undefined
  try {
    app = await home(
      root,
      () => undefined,
      () => true,
      true,
      { channels: false },
    )
    const ports = app.runtime.policy.admin(async () => ({ readOnly: false }))
    const initial = await ports.observer.get({}, context)
    if (initial.state !== 'unknown' || !initial.precondition) throw Error('missing setup')
    const policy = await ports.observer.enrollPolicy(
      { mode: 'newNamespace', precondition: initial.precondition, abandonPreviousObserverPermissions: true },
      context,
    )
    if (policy.state !== 'ready') throw Error('missing policy')
    expect(policy.channels.trajectory).toEqual({
      enabled: false,
      state: 'denied',
      canActivate: false,
      canRevoke: false,
      canConfigure: true,
    })
    const cas = {
      expectedPolicyNamespaceId: policy.policyNamespaceId,
      expectedPolicyRevision: policy.revision,
    }
    await expect(
      ports.observer.configure(
        { ...cas, channel: 'trajectory', enabled: true, destinationId: 'fixture' },
        context,
      ),
    ).rejects.toThrow('receiverUnverified')
    await expect(
      ports.observer.configure({ ...cas, channel: 'trajectory', enabled: true }, context),
    ).rejects.toThrow('observerDestinationRequired')
    await expect(
      ports.observer.activate(
        { ...cas, sessionId: 's', channel: 'trajectory', destinationId: 'fixture' },
        context,
      ),
    ).rejects.toThrow()
    const after = await ports.observer.get({}, context)
    expect(after).toMatchObject({ state: 'ready', revision: policy.revision })
    expect(app.runtime.activation()).toEqual({ mode: 'off', timer: false })
    expect(payloads(root)).toEqual([])
    expect(readdirSync(join(root, 'home', 'observability'))).not.toContain('trajectory')
  } finally {
    await app?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)
