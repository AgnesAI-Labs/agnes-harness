import { existsSync, readFileSync } from 'node:fs'
import { copyFile, mkdtemp, realpath, rename, rm, truncate, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause, setImmediate as yieldControl } from 'node:timers/promises'
import type { ConnectionOptions } from 'node:tls'
import { createObservabilityIdentity } from '@agnes/observability'
import { validateIngestManifest } from '@agnes/observability/observer'
import type { ObserverGrant } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { childHome, startCollector, step } from './fixtures/observer-child-home.js'
import { home, startObserverDeliveryReceiver } from './fixtures/observer-delivery-home.js'

const routing = vi.hoisted(() => ({
  port: 0,
  ca: '',
  dials: [] as ConnectionOptions[],
  onSecure: undefined as (() => void) | undefined,
}))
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
      socket.once('secureConnect', () => routing.onSecure?.())
      Object.defineProperty(socket, 'remoteAddress', { get: () => '93.184.216.34' })
      return socket
    },
  }
})
const receiver = async (directory: string, mode = 'ack') => {
  const server = await startObserverDeliveryReceiver(directory, mode)
  routing.port = server.port
  return server
}
it('recovers original canonical selection over real TLS after response loss and receiver/Worker restart, with 64 records and an 8 KiB Bearer', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-real-delivery-')))
  routing.ca = readFileSync(
    new URL('../../../tools/test-fixtures/tls/telemetry-receiver-cert.pem', import.meta.url),
    'utf8',
  )
  routing.dials = []
  let grant: ObserverGrant | undefined,
    permitted = false,
    server: Awaited<ReturnType<typeof receiver>> | undefined,
    app: Awaited<ReturnType<typeof home>> | undefined
  try {
    server = await receiver(join(root, 'receiver'), 'drop')
    app = await home(
      root,
      () => grant,
      () => permitted,
    )
    await app.command('installRules', { rulesVersion: 'v1' })
    await app.command('reconcileLocal', {})
    grant = (await app.command('activate', {
      channel: 'usage',
      destinationId: 'fixture',
      expectedPolicyRevision: 0,
    })) as ObserverGrant
    await app.turns(64)
    await app.runtime.reconcile()
    await app.runtime.delivery.drain('s')
    permitted = true
    expect(await app.remote.scan({ type: 'x/observer/prepared', limit: 64 })).toHaveLength(0)
    const draining = app.runtime.delivery.drain('s')
    const first = await Promise.race([
      server.next(),
      draining.then(() => {
        throw Error(`delivery stopped: ${app!.runtime.delivery.status('s')}`)
      }),
    ])
    app.runtime.delivery.fence('s')
    await draining
    expect(first.lost).toBe(true)
    expect(first.authorizationLength).toBe(8192 + 'Bearer '.length)
    expect(validateIngestManifest(Buffer.from(first.header, 'base64url'))).toMatchObject({
      channel: 'usage',
      records: expect.any(Array),
    })
    expect(
      (validateIngestManifest(Buffer.from(first.header, 'base64url')) as { records: unknown[] }).records,
    ).toHaveLength(64)
    expect(await app.remote.scan({ type: 'x/observer/receipt', limit: 64 })).toHaveLength(0)
    await app.close()
    app = undefined
    await server.stop()
    server = await receiver(join(root, 'receiver'))
    permitted = false
    app = await home(
      root,
      () => grant,
      () => permitted,
    )
    await app.turns(1, 65)
    await app.runtime.reconcile()
    await app.runtime.delivery.drain('s')
    permitted = true
    await app.runtime.delivery.drain('s')
    expect(server.requests).toHaveLength(2)
    expect(server.requests[0]!.header).toBe(first.header)
    expect(server.requests[0]!.body).toBe(first.body)
    expect(await app.remote.scan({ type: 'x/observer/receipt', limit: 64 })).toHaveLength(2)
    expect(app.runtime.delivery.status('s')).toBe('idle')
    expect(
      routing.dials.every(
        (dial) =>
          dial.host === '93.184.216.34' &&
          dial.servername === 'receiver.example' &&
          dial.rejectUnauthorized === true,
      ),
    ).toBe(true)
    await app.runtime.delivery.drain('s')
    expect(server.requests).toHaveLength(2)
  } finally {
    await app?.close()
    await server?.stop()
    await rm(root, { recursive: true, force: true })
  }
}, 90_000)

it('keeps partial successors original, refuses late TLS revocation, and accepts only after receipt witness recovery', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-receipt-fence-')))
  routing.ca = readFileSync(
    new URL('../../../tools/test-fixtures/tls/telemetry-receiver-cert.pem', import.meta.url),
    'utf8',
  )
  let grant: ObserverGrant | undefined,
    permitted = false,
    server: Awaited<ReturnType<typeof receiver>> | undefined,
    app: Awaited<ReturnType<typeof home>> | undefined
  const signal = new AbortController().signal
  try {
    server = await receiver(join(root, 'receiver'), 'partial')
    app = await home(
      root,
      () => grant,
      () => permitted,
    )
    await app.command('installRules', { rulesVersion: 'v1' })
    await app.command('reconcileLocal', {})
    grant = (await app.command('activate', {
      channel: 'usage',
      destinationId: 'fixture',
      expectedPolicyRevision: 0,
    })) as ObserverGrant
    await app.turns(2)
    await app.runtime.reconcile()
    await app.runtime.delivery.drain('s')
    permitted = true
    await app.runtime.delivery.drain('s')
    expect(server.requests).toHaveLength(2)
    const manifests = server.requests.map((request) =>
      validateIngestManifest(Buffer.from(request.header, 'base64url')),
    )
    expect(manifests[0]?.firstPreparedAt).toBe(manifests[1]?.firstPreparedAt)
    expect(manifests[0]?.channel === 'usage' && manifests[0].records).toHaveLength(2)
    expect(manifests[1]?.channel === 'usage' && manifests[1].records).toHaveLength(1)
    const original = (await app.remote.scan({ type: 'x/observer/prepared', order: 'asc', limit: 1 }))[0]!.data
    await expect(app.command('prepare', original)).rejects.toBeDefined()
    const originalReceipt = (await app.remote.scan({ type: 'x/observer/receipt', order: 'asc', limit: 1 }))[0]
      ?.data
    await expect(app.command('acknowledge', originalReceipt)).rejects.toBeDefined()
    permitted = false
    await app.turns(1, 3)
    await app.runtime.reconcile()
    await app.runtime.delivery.drain('s')
    permitted = true
    routing.onSecure = () => {
      permitted = false
    }
    await app.runtime.delivery.drain('s')
    expect(server.requests).toHaveLength(2)
    expect(app.runtime.delivery.status('s')).toBe('observerRequestFenced')
    routing.onSecure = undefined
    permitted = true
    await writeFile(join(root, 'fail-receipt'), 'synthetic')
    await app.runtime.delivery.drain('s')
    expect(server.requests).toHaveLength(3)
    expect(app.runtime.delivery.status('s')).toBe('usageDeliveryUnavailable')
    const resources = await app.runtime.usage.delivery.ready('s', grant, signal)
    expect(await resources.store.pending(grant, 64)).toHaveLength(1)
    expect(await app.remote.scan({ type: 'x/observer/receipt', limit: 64 })).toHaveLength(3)
    await rm(join(root, 'fail-receipt'))
    await app.command('installRules', { rulesVersion: 'v1' })
    await app.runtime.delivery.drain('s')
    expect(await resources.store.pending(grant, 64)).toHaveLength(0)
    expect(server.requests).toHaveLength(3)
    expect(app.runtime.delivery.status('s')).toBe('idle')
  } finally {
    routing.onSecure = undefined
    await app?.close()
    await server?.stop()
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)

it('keeps delivery close pending on the original real Host writer drain while the conversation Worker remains live', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-writer-drain-')))
  routing.ca = readFileSync(
    new URL('../../../tools/test-fixtures/tls/telemetry-receiver-cert.pem', import.meta.url),
    'utf8',
  )
  let grant: ObserverGrant | undefined,
    permitted = false,
    server: Awaited<ReturnType<typeof receiver>> | undefined,
    app: Awaited<ReturnType<typeof home>> | undefined
  try {
    server = await receiver(join(root, 'receiver'))
    app = await home(
      root,
      () => grant,
      () => permitted,
    )
    await app.command('installRules', { rulesVersion: 'v1' })
    await app.command('reconcileLocal', {})
    grant = (await app.command('activate', {
      channel: 'usage',
      destinationId: 'fixture',
      expectedPolicyRevision: 0,
    })) as ObserverGrant
    await app.turns(1)
    await app.runtime.reconcile()
    await app.runtime.delivery.drain('s')
    await writeFile(join(root, 'hold-prepared'), 'synthetic')
    permitted = true
    const draining = app.runtime.delivery.drain('s')
    const deadline = Date.now() + 10_000
    while (!existsSync(join(root, 'writer-entered'))) {
      if (Date.now() > deadline) throw Error(`writer did not enter: ${app.runtime.delivery.status('s')}`)
      await pause(10)
    }
    let closed = false
    const closing = app.runtime.delivery.close().then(() => {
      closed = true
    })
    await yieldControl()
    const owner = app.pool.businessWorker()
    expect(owner?.link.alive).toBe(true)
    await owner?.link.command('ping', {})
    expect(closed).toBe(false)
    expect(server.requests).toHaveLength(0)
    await rm(join(root, 'hold-prepared'))
    await closing
    await draining
    expect(closed).toBe(true)
    expect(app.pool.businessWorker()?.generation).toBe(owner?.generation)
    expect(server.requests).toHaveLength(0)
  } finally {
    await rm(join(root, 'hold-prepared'), { force: true })
    await app?.close()
    await server?.stop()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('composes default policy, actual source maximum, channel floors and priority fence ACK with the real issuer and receiver', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-default-delivery-')))
  routing.ca = readFileSync(
    new URL('../../../tools/test-fixtures/tls/telemetry-receiver-cert.pem', import.meta.url),
    'utf8',
  )
  let server: Awaited<ReturnType<typeof receiver>> | undefined,
    app: Awaited<ReturnType<typeof home>> | undefined
  let stage = 'opening'
  let releaseBudget!: () => void, releaseTransport!: () => void
  try {
    server = await receiver(join(root, 'receiver'))
    app = await home(
      root,
      () => undefined,
      () => true,
      true,
    )
    const signal = new AbortController().signal,
      context = { conn: { credential: { kind: 'local' }, principalId: 'local-owner' } }
    let readOnly = false
    const ports = app.runtime.policy.admin(async () => ({ readOnly }))
    let snapshot = await ports.observer.get({ sessionId: 's' }, context)
    expect(snapshot).toMatchObject({ state: 'unknown', canNewNamespace: true, canFirstSetup: false })
    if (snapshot.state !== 'unknown' || !snapshot.precondition)
      throw Error('missing explicit replacement challenge')
    stage = 'namespace enrollment'
    snapshot = await ports.observer.enrollPolicy(
      { mode: 'newNamespace', precondition: snapshot.precondition, abandonPreviousObserverPermissions: true },
      context,
    )
    if (snapshot.state !== 'ready') throw Error('default setup not ready')
    expect(snapshot.revision).toBe(1)
    expect(Object.values(snapshot.channels).every((channel) => channel.enabled === false)).toBe(true)
    stage = 'usage configuration'
    snapshot = await ports.observer.configure(
      {
        expectedPolicyNamespaceId: snapshot.policyNamespaceId,
        expectedPolicyRevision: snapshot.revision,
        channel: 'usage',
        enabled: true,
        destinationId: 'fixture',
      },
      context,
    )
    if (snapshot.state !== 'ready') throw Error('default configure not ready')
    stage = 'usage activation'
    const activationWorker = app.pool.businessWorker()!,
      originalCommand = activationWorker.link.command.bind(activationWorker.link)
    let hostIncarnation: string | undefined
    activationWorker.link.command = (method, params, options) =>
      originalCommand(method, params, options).then((reply) => {
        if (method === 'observer.policy')
          hostIncarnation = (reply as { hostIncarnation: string }).hostIncarnation
        return reply
      })
    await writeFile(join(root, 'hold-owner-authorization'), 'synthetic')
    const activating = ports.observer.activate(
      {
        expectedPolicyNamespaceId: snapshot.policyNamespaceId,
        expectedPolicyRevision: snapshot.revision,
        sessionId: 's',
        channel: 'usage',
        destinationId: 'fixture',
      },
      context,
    )
    const deadline = Date.now() + 10_000
    while (!existsSync(join(root, 'owner-authorization-entered'))) {
      if (Date.now() > deadline) throw Error('owner authorization did not enter')
      await pause(10)
    }
    const originalContext = JSON.parse(readFileSync(join(root, 'owner-authorization-entered'), 'utf8')) as {
      operation: string
      runId: string
      inputDigest: string
    }
    const commandContext = { ...originalContext, hostIncarnation }
    for (const foreign of [
      { id: 's', command: { ...commandContext, runId: 'observer:foreign' } },
      { id: 's', command: { ...commandContext, operation: 'enrollContinuation' } },
      { id: 's', command: { ...commandContext, inputDigest: 'f'.repeat(64) } },
      { id: 'foreign', command: commandContext },
      { id: 's', command: { ...commandContext, hostIncarnation: 'f'.repeat(64) } },
    ])
      await expect(
        app.runtime.request(
          foreign.id,
          {
            operation: 'authorize',
            input: { credential: context.conn.credential, command: foreign.command },
          },
          signal,
          activationWorker,
        ),
      ).rejects.toThrow()
    await rm(join(root, 'hold-owner-authorization'))
    snapshot = await activating
    activationWorker.link.command = originalCommand
    await expect(
      app.runtime.request(
        's',
        { operation: 'authorize', input: { credential: context.conn.credential, command: commandContext } },
        signal,
        activationWorker,
      ),
    ).rejects.toThrow('observerSourceReentryDenied')
    await expect(
      app.runtime.request(
        's',
        { operation: 'authorize', input: { credential: context.conn.credential, command: commandContext } },
        signal,
        { ...activationWorker, generation: activationWorker.generation + 1 },
      ),
    ).rejects.toThrow('observerOwnerChanged')
    expect(snapshot).toMatchObject({
      state: 'ready',
      channels: { usage: { state: 'active', canRevoke: true } },
    })
    const grant = app.runtime.policy.authority.current('s', 'usage')!
    expect(grant.policyRevision).toBe(2)
    const retained = JSON.stringify(grant)
    stage = 'legacy draft'
    await ports.observability({ settings: { enabled: false, endpoint: 'https://otlp.example' } }, context)
    expect(JSON.stringify(app.runtime.policy.authority.current('s', 'usage'))).toBe(retained)
    snapshot = await ports.observer.get({ sessionId: 's' }, context)
    expect(snapshot).toMatchObject({ state: 'ready', revision: 3, channels: { usage: { state: 'active' } } })
    stage = 'source projection'
    await app.turns(1)
    await app.runtime.reconcile()
    await app.runtime.delivery.drain('s')
    expect(server.requests).toHaveLength(1)
    expect(await app.remote.scan({ type: 'x/observer/receipt', limit: 64 })).toHaveLength(1)
    let transportEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      transportEntered = resolve
    })
    stage = 'request admission'
    const transport = app.runtime.gate.admit('s', grant, signal, async (_signal, beforeSend) => {
      transportEntered()
      await new Promise<void>((resolve) => {
        releaseTransport = resolve
      })
      return beforeSend()
    })
    await entered
    let budgetEntered!: () => void
    const occupying = new Promise<void>((resolve) => {
      budgetEntered = resolve
    })
    const held = app.runtime.withSourceBudget('s', signal, async () => {
      budgetEntered()
      await new Promise<void>((resolve) => {
        releaseBudget = resolve
      })
    })
    await occupying
    const worker = app.pool.businessWorker()!,
      original = worker.link.command.bind(worker.link)
    let acknowledged!: (reply: unknown) => void
    const ack = new Promise<unknown>((resolve) => {
      acknowledged = resolve
    })
    worker.link.command = (method, params, options) =>
      original(method, params, options).then((reply) => {
        if (method === 'observer.policy') acknowledged(reply)
        return reply
      })
    if (snapshot.state !== 'ready') throw Error('missing current CAS')
    let completed = false
    stage = 'revocation'
    const revoking = ports.observer
      .revoke(
        {
          expectedPolicyNamespaceId: snapshot.policyNamespaceId,
          expectedPolicyRevision: snapshot.revision,
          sessionId: 's',
          channel: 'usage',
          destinationId: 'fixture',
        },
        context,
      )
      .then((value) => {
        completed = true
        return value
      })
    expect(await ack).toMatchObject({
      workerGeneration: worker.generation,
      ownerGeneration: app.ownerGeneration,
      hostIncarnation: expect.any(String),
    })
    expect(completed).toBe(false)
    expect(app.runtime.policy.authority.current('s', 'usage')).toBeUndefined()
    releaseTransport()
    expect(await transport).toBe(false)
    releaseBudget()
    await held
    snapshot = await revoking
    worker.link.command = original
    expect(snapshot).toMatchObject({ state: 'ready', channels: { usage: { canRevoke: false } } })
    if (snapshot.state !== 'ready') throw Error('missing ready policy')
    stage = 'explicit continuation'
    snapshot = await ports.observer.enrollContinuation(
      {
        expectedPolicyNamespaceId: snapshot.policyNamespaceId,
        expectedPolicyRevision: snapshot.revision,
        sessionId: 's',
        reason: 'restore',
      },
      context,
    )
    expect(snapshot).toMatchObject({
      state: 'ready',
      channels: { usage: { state: 'local', canActivate: true, canRevoke: false } },
    })
    if (snapshot.state !== 'ready') throw Error('continuation not ready')
    const oldNamespace = snapshot.policyNamespaceId
    stage = 'namespace replacement'
    const fresh = await ports.observer.get({}, context)
    if (fresh.state !== 'ready') throw Error('missing new challenge')
    stage = 'namespace enrollment'
    snapshot = await ports.observer.enrollPolicy(
      { mode: 'newNamespace', precondition: fresh.precondition, abandonPreviousObserverPermissions: true },
      context,
    )
    expect(snapshot).toMatchObject({ state: 'ready', revision: 4 })
    if (snapshot.state !== 'ready') throw Error('replacement not ready')
    expect(snapshot.policyNamespaceId).not.toBe(oldNamespace)
    expect(app.runtime.policy.authority.current('s', 'usage')).toBeUndefined()
    readOnly = true
    await expect(
      ports.observer.configure(
        {
          expectedPolicyNamespaceId: snapshot.policyNamespaceId,
          expectedPolicyRevision: snapshot.revision,
          channel: 'usage',
          enabled: false,
        },
        context,
      ),
    ).rejects.toThrow('E_ADMIN_READ_ONLY')
    expect((await ports.observer.get({ sessionId: 's' }, context)).readOnly).toBe(true)
    readOnly = false
    stage = 'continuation original owner race'
    const originalWorker = app.pool.businessWorker()!,
      originalSessionCommand = originalWorker.link.commandForSession.bind(originalWorker.link)
    originalWorker.link.commandForSession = (id, method, params, options) =>
      originalSessionCommand(id, method, params, options).then(async (result) => {
        if (method === 'observer.command' && params.operation === 'enrollContinuation') {
          app!.pool.retireWorker('synthetic-continuation-owner-replacement')
          await app!.pool.acquireSharedWorker()
        }
        return result
      })
    await expect(
      ports.observer.enrollContinuation(
        {
          expectedPolicyNamespaceId: snapshot.policyNamespaceId,
          expectedPolicyRevision: snapshot.revision,
          sessionId: 's',
          reason: 'restore',
        },
        context,
      ),
    ).rejects.toThrow('observerOwnerChanged')
    expect((await ports.observer.get({ sessionId: 's' }, context)).state).toBe('unknown')
    expect(app.runtime.policy.authority.current('s', 'usage')).toBeUndefined()
  } catch (error) {
    throw Error(`Default owner failure during ${stage}`, { cause: error })
  } finally {
    releaseTransport?.()
    releaseBudget?.()
    await rm(join(root, 'hold-owner-authorization'), { force: true })
    await app?.close()
    await server?.stop()
    await rm(root, { recursive: true, force: true })
  }
}, 90_000)

it('rebuilds the local view through the default owner without an external policy or outside witness', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-local-policy-')))
  let app: Awaited<ReturnType<typeof home>> | undefined
  try {
    app = await home(
      root,
      () => undefined,
      () => false,
      true,
    )
    const signal = new AbortController().signal,
      context = { conn: { credential: { kind: 'local' }, principalId: 'local-owner' } }
    let readOnly = false,
      authenticated = true
    const ports = app.runtime.policy.admin(async () => {
      if (!authenticated) throw Error('observerAuthorityDenied')
      return { readOnly }
    })
    await writeFile(join(root, 'source-witness-unavailable'), 'synthetic')
    await app.turns(1)
    await app.runtime.reconcile()
    const before = await app.remote.scan({ order: 'asc', limit: 64 })
    expect((await ports.observer.get({ sessionId: 's' }, context)).state).toBe('unknown')
    await expect(
      app.runtime.rebuildUsage(
        { sessionId: 's', expectedRevision: 0 },
        () => ports.rebuildLocal('s', context),
        signal,
      ),
    ).resolves.toMatchObject({ state: 'active', revision: 1 })
    const after = await app.remote.scan({ order: 'asc', limit: 64 })
    const controls = after.filter(
      (row) => row.seq > (before.at(-1)?.seq ?? 0) && row.type.startsWith('x/observer/'),
    )
    expect(controls.length).toBeGreaterThan(0)
    expect(
      controls.every((row) =>
        ['x/observer/rules', 'x/observer/identity', 'x/observer/rebuild-binding'].includes(row.type),
      ),
    ).toBe(true)
    expect(
      after.filter((row) => row.type === 'x/observer/grant' || row.type === 'x/observer/revoke'),
    ).toEqual([])
    expect((await app.runtime.usage.page({ sessionId: 's' })).records.length).toBeGreaterThan(0)
    const { readdir } = await import('node:fs/promises')
    const outside = await readdir(join(root, 'witness'))
    for (const file of outside.filter((name) => name.endsWith('.json'))) {
      const value = JSON.parse(readFileSync(join(root, 'witness', file), 'utf8')) as {
        sessionId?: string
        head?: unknown
      }
      expect(value.sessionId).toBeUndefined()
      expect(value.head).toBeUndefined()
    }
    readOnly = true
    await expect(
      app.runtime.rebuildUsage(
        { sessionId: 's', expectedRevision: 1 },
        () => ports.rebuildLocal('s', context),
        signal,
      ),
    ).rejects.toThrow('E_ADMIN_READ_ONLY')
    readOnly = false
    authenticated = false
    await expect(
      app.runtime.rebuildUsage(
        { sessionId: 's', expectedRevision: 1 },
        () => ports.rebuildLocal('s', context),
        signal,
      ),
    ).rejects.toThrow('observerAuthorityDenied')
    expect(await app.remote.scan({ order: 'asc', limit: 64 })).toEqual(after)
    expect(await readdir(join(root, 'witness'))).toEqual(outside)
  } finally {
    await app?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it.each(['ordinary', 'override1', 'overrideTrue', 'routeOrigin', 'authGeneration'] as const)(
  'restores only continuously authorized default-owner retries after %s restart',
  async (mode) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-default-restart-')))
    routing.ca = readFileSync(
      new URL('../../../tools/test-fixtures/tls/telemetry-receiver-cert.pem', import.meta.url),
      'utf8',
    )
    let app: Awaited<ReturnType<typeof home>> | undefined,
      server: Awaited<ReturnType<typeof receiver>> | undefined
    const context = { conn: { credential: { kind: 'local' }, principalId: 'local-owner' } }
    try {
      server = await receiver(join(root, 'receiver'), 'drop')
      app = await home(
        root,
        () => undefined,
        () => true,
        true,
      )
      const ports = app.runtime.policy.admin(async () => ({ readOnly: false }))
      const initial = await ports.observer.get({}, context)
      if (initial.state !== 'unknown' || !initial.precondition) throw Error('missing setup')
      let policy = await ports.observer.enrollPolicy(
        {
          mode: 'newNamespace',
          precondition: initial.precondition,
          abandonPreviousObserverPermissions: true,
        },
        context,
      )
      if (policy.state !== 'ready') throw Error('missing policy')
      policy = await ports.observer.configure(
        {
          expectedPolicyNamespaceId: policy.policyNamespaceId,
          expectedPolicyRevision: policy.revision,
          channel: 'usage',
          enabled: true,
          destinationId: 'fixture',
        },
        context,
      )
      if (policy.state !== 'ready') throw Error('missing route')
      await ports.observer.activate(
        {
          expectedPolicyNamespaceId: policy.policyNamespaceId,
          expectedPolicyRevision: policy.revision,
          sessionId: 's',
          channel: 'usage',
          destinationId: 'fixture',
        },
        context,
      )
      const grant = app.runtime.policy.authority.current('s', 'usage')!
      const originalOwner = app.ownerGeneration
      await app.turns(1)
      await app.runtime.reconcile()
      const sending = app.runtime.delivery.drain('s')
      const first = await Promise.race([
        server.next(),
        sending.then(() => {
          throw Error('original delivery did not start')
        }),
      ])
      app.runtime.delivery.fence('s')
      await sending
      expect(first.lost).toBe(true)
      const [prepared] = await app.remote.scan({ type: 'x/observer/prepared', limit: 64 })
      expect(await app.remote.scan({ type: 'x/observer/receipt', limit: 64 })).toEqual([])
      await app.close()
      app = undefined
      await server.stop()
      server = await receiver(join(root, 'receiver'))
      const previousOverride = process.env.AGH_TELEMETRY_DISABLED
      if (mode === 'override1' || mode === 'overrideTrue')
        process.env.AGH_TELEMETRY_DISABLED = mode === 'override1' ? '1' : 'true'
      const changedRoute =
        mode === 'routeOrigin'
          ? { origin: 'https://changed.example' }
          : mode === 'authGeneration'
            ? { generation: 'synthetic-fixture-v2' }
            : {}
      try {
        app = await home(
          root,
          () => undefined,
          () => true,
          true,
          changedRoute,
        )
      } finally {
        if (previousOverride === undefined) delete process.env.AGH_TELEMETRY_DISABLED
        else process.env.AGH_TELEMETRY_DISABLED = previousOverride
      }
      expect(app.ownerGeneration).not.toBe(originalOwner)
      await app.runtime.reconcile()
      if (mode !== 'ordinary') {
        expect(app.runtime.policy.authority.current('s', 'usage')).toBeUndefined()
        await app.runtime.delivery.drain('s')
        expect(server.requests).toEqual([])
        const reopened = app.runtime.policy.admin(async () => ({ readOnly: false }))
        const denied = await reopened.observer.get({}, context)
        expect(denied).toMatchObject({ state: 'ready', channels: { usage: { enabled: true } } })
        if (denied.state !== 'ready') throw Error('missing denied policy')
        if (mode.startsWith('override')) {
          expect(denied.revision).toBeGreaterThan(policy.revision)
          const persisted = JSON.parse(
            readFileSync(join(root, 'home/observability/policy/observer-policy.json'), 'utf8'),
          )
          expect(persisted.minimumGrantRevisionByChannel).toEqual({
            otlp: 1,
            usage: denied.revision,
            trajectory: denied.revision,
          })
          expect(persisted.channels.usage.enabled).toBe(true)
          expect(persisted.channels.otlp).toEqual({ enabled: false, routeGeneration: 1 })
          expect((await app.runtime.usage.page({ sessionId: 's' })).records.length).toBeGreaterThan(0)
          await app.close()
          app = await home(
            root,
            () => undefined,
            () => true,
            true,
          )
          await app.runtime.reconcile()
          expect(app.runtime.policy.authority.current('s', 'usage')).toBeUndefined()
          await app.runtime.delivery.drain('s')
          expect(server.requests).toEqual([])
        } else {
          const configured = await reopened.observer.configure(
            {
              expectedPolicyNamespaceId: denied.policyNamespaceId,
              expectedPolicyRevision: denied.revision,
              channel: 'usage',
              enabled: true,
              destinationId: 'fixture',
            },
            context,
          )
          if (configured.state !== 'ready') throw Error('missing configured policy')
          expect(configured.revision).toBeGreaterThan(denied.revision)
        }
        expect(await app.remote.scan({ type: 'x/observer/grant', limit: 64 })).toHaveLength(1)
        expect(await app.remote.scan({ type: 'x/observer/receipt', limit: 64 })).toEqual([])
        return
      }
      expect(app.runtime.policy.authority.current('s', 'usage')).toEqual(grant)
      await app.runtime.delivery.drain('s')
      expect(server.requests[0]).toMatchObject({ header: first.header, body: first.body })
      expect(await app.remote.scan({ type: 'x/observer/grant', limit: 64 })).toHaveLength(1)
      expect(await app.remote.scan({ type: 'x/observer/prepared', limit: 64 })).toEqual([prepared])
      expect(await app.remote.scan({ type: 'x/observer/receipt', limit: 64 })).toHaveLength(1)
    } finally {
      await app?.close()
      await server?.stop()
      await rm(root, { recursive: true, force: true })
    }
  },
  60_000,
)

it.each(['reply', 'capturedExit'] as const)(
  'retains the exact default-owner source command until original %s proof after outward reply loss',
  async (proof) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-owner-drain-')))
    let app: Awaited<ReturnType<typeof home>> | undefined
    let activating: Promise<unknown> | undefined, waiting: Promise<unknown> | undefined
    try {
      app = await home(
        root,
        () => undefined,
        () => true,
        true,
      )
      const context = { conn: { credential: { kind: 'local' }, principalId: 'local-owner' } }
      const ports = app.runtime.policy.admin(async () => ({ readOnly: false }))
      const initial = await ports.observer.get({}, context)
      if (initial.state !== 'unknown' || !initial.precondition) throw Error('missing setup')
      let selected = await ports.observer.enrollPolicy(
        {
          mode: 'newNamespace',
          precondition: initial.precondition,
          abandonPreviousObserverPermissions: true,
        },
        context,
      )
      if (selected.state !== 'ready') throw Error('missing policy')
      selected = await ports.observer.configure(
        {
          expectedPolicyNamespaceId: selected.policyNamespaceId,
          expectedPolicyRevision: selected.revision,
          channel: 'usage',
          destinationId: 'fixture',
          enabled: true,
        },
        context,
      )
      if (selected.state !== 'ready') throw Error('missing selection')
      const owner = app.pool.businessWorker()!,
        original = owner.link.commandForSession.bind(owner.link)
      let actualResult: Promise<unknown> | undefined
      owner.link.commandForSession = (id, method, input, options) => {
        if (method !== 'observer.command' || input.operation !== 'activate')
          return original(id, method, input, options)
        actualResult = original(
          id,
          method,
          input,
          proof === 'capturedExit'
            ? Object.fromEntries(Object.entries(options ?? {}).filter(([key]) => key !== 'onReply'))
            : options,
        )
        void actualResult.catch(() => undefined)
        return Promise.reject(Error('syntheticOutwardLostReply'))
      }
      await writeFile(join(root, 'hold-owner-authorization'), 'synthetic')
      let finished = false,
        admitted = false
      activating = ports.observer.activate(
        {
          expectedPolicyNamespaceId: selected.policyNamespaceId,
          expectedPolicyRevision: selected.revision,
          sessionId: 's',
          channel: 'usage',
          destinationId: 'fixture',
        },
        context,
      )
      void activating
        .finally(() => {
          finished = true
        })
        .catch(() => undefined)
      const deadline = Date.now() + 10_000
      while (!existsSync(join(root, 'owner-authorization-entered'))) {
        if (Date.now() > deadline) throw Error('original authorization not entered')
        await pause(10)
      }
      waiting = app.runtime.withSourceBudget('s', new AbortController().signal, async () => {
        admitted = true
      })
      await owner.link.command('ping', {})
      expect(finished).toBe(false)
      expect(admitted).toBe(false)
      expect(app.runtime.policy.authority.current('s', 'usage')).toBeUndefined()
      await rm(join(root, 'hold-owner-authorization'))
      await actualResult?.catch(() => undefined)
      if (proof === 'capturedExit') {
        await owner.link.command('ping', {})
        expect(finished).toBe(false)
        expect(admitted).toBe(false)
        app.pool.retireWorker('synthetic-owned-generation-exit')
      }
      await expect(activating).rejects.toThrow('syntheticOutwardLostReply')
      await waiting
      expect(admitted).toBe(true)
      if (proof === 'reply') {
        expect(app.pool.businessWorker()?.generation).toBe(owner.generation)
        expect(owner.link.alive).toBe(true)
      }
    } finally {
      await rm(join(root, 'hold-owner-authorization'), { force: true })
      if (proof === 'capturedExit') app?.pool.retireWorker('synthetic-test-cleanup')
      await Promise.allSettled([activating, waiting].filter(Boolean))
      await app?.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000,
)

it('keeps original matched-reply drain proof when caller cancellation arrives after the authenticated reply', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-reply-abort-')))
  let app: Awaited<ReturnType<typeof home>> | undefined
  try {
    app = await home(
      root,
      () => undefined,
      () => false,
    )
    const owner = app.pool.businessWorker()!,
      original = owner.link.commandForSession.bind(owner.link)
    const caller = new AbortController()
    owner.link.commandForSession = (id, method, input, options) =>
      original(id, method, input, options).then((reply) => {
        if (method === 'observer.command' && input.operation === 'installRules')
          caller.abort(Error('syntheticAfterKnownReply'))
        return reply
      })
    let drained: Promise<void> | undefined
    const operation = app.runtime.withSourceBudget('s', caller.signal, (abort) =>
      app!.remote.observerCommand(
        'installRules',
        { rulesVersion: 'v1' },
        { kind: 'local' },
        abort,
        (_runId, execution) => {
          drained = execution.drained
        },
      ),
    )
    await expect(operation).rejects.toThrow('syntheticAfterKnownReply')
    await expect(drained).resolves.toBeUndefined()
    expect(owner.link.alive).toBe(true)
    await owner.link.command('ping', {})
    expect(await app.remote.scan({ type: 'x/observer/rules', limit: 64 })).toHaveLength(1)
  } finally {
    await app?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

// Windows SQLite opens its database without delete sharing, so a live source cannot be renamed
// away and replaced there (the rename fails EBUSY); the replacement this proves needs POSIX.
it.skipIf(process.platform === 'win32').each(['inventory', 'retainedWriter'] as const)(
  'refuses the actual selected source replaced during %s admission',
  async (phase) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-source-replaced-')))
    let app: Awaited<ReturnType<typeof home>> | undefined
    try {
      app = await home(
        root,
        () => undefined,
        () => true,
        true,
      )
      const context = { conn: { credential: { kind: 'local' }, principalId: 'local-owner' } }
      const ports = app.runtime.policy.admin(async () => ({ readOnly: false }))
      await app.turns(1)
      const initial = await ports.observer.get({}, context)
      if (initial.state !== 'unknown' || !initial.precondition) throw Error('missing setup')
      const path = join(root, 'home/data/sessions.db')
      const replace = async () => {
        await rename(path, `${path}.retained`)
        await copyFile(`${path}.retained`, path)
      }
      if (phase === 'inventory') {
        const original = app.runtime.source.snapshot!.bind(app.runtime.source)
        let replaced = false
        app.runtime.source.snapshot = async (...args) => {
          const lease = await original(...args)
          return {
            ...lease,
            scan: async (...query) => {
              const result = await lease.scan(...query)
              if (!replaced) {
                replaced = true
                await replace()
              }
              return result
            },
          }
        }
        await expect(
          ports.observer.enrollPolicy(
            {
              mode: 'newNamespace',
              precondition: initial.precondition,
              abandonPreviousObserverPermissions: true,
            },
            context,
          ),
        ).rejects.toThrow()
        expect(replaced).toBe(true)
        expect((await ports.observer.get({}, context)).state).toBe('unknown')
      } else {
        let selected = await ports.observer.enrollPolicy(
          {
            mode: 'newNamespace',
            precondition: initial.precondition,
            abandonPreviousObserverPermissions: true,
          },
          context,
        )
        if (selected.state !== 'ready') throw Error('missing policy')
        selected = await ports.observer.configure(
          {
            expectedPolicyNamespaceId: selected.policyNamespaceId,
            expectedPolicyRevision: selected.revision,
            channel: 'usage',
            enabled: true,
            destinationId: 'fixture',
          },
          context,
        )
        if (selected.state !== 'ready') throw Error('missing selection')
        await ports.observer.activate(
          {
            expectedPolicyNamespaceId: selected.policyNamespaceId,
            expectedPolicyRevision: selected.revision,
            sessionId: 's',
            channel: 'usage',
            destinationId: 'fixture',
          },
          context,
        )
        expect(app.runtime.policy.authority.current('s', 'usage')).toBeDefined()
        await replace()
        expect(app.runtime.policy.authority.current('s', 'usage')).toBeUndefined()
        await expect(
          ports.observer.activate(
            {
              expectedPolicyNamespaceId: selected.policyNamespaceId,
              expectedPolicyRevision: selected.revision,
              sessionId: 's',
              channel: 'usage',
              destinationId: 'fixture',
            },
            context,
          ),
        ).rejects.toThrow()
        expect((await ports.observer.get({}, context)).state).toBe('unknown')
      }
      expect(app.runtime.policy.authority.current('s', 'usage')).toBeUndefined()
      // The retained writer remains a live original process; its existence does not admit the new path.
      await app.pool.businessWorker()!.link.command('ping', {})
    } finally {
      await app?.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000,
)

it.each(['readOnly', 'unknown', 'quota'] as const)(
  'keeps a failed startup override denied without claiming a durable transition (%s)',
  async (failure) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-override-denied-')))
    let app: Awaited<ReturnType<typeof home>> | undefined
    const prior = process.env.AGH_TELEMETRY_DISABLED
    try {
      app = await home(
        root,
        () => undefined,
        () => true,
        true,
      )
      const context = { conn: { credential: { kind: 'local' }, principalId: 'local-owner' } }
      const ports = app.runtime.policy.admin(async () => ({ readOnly: false }))
      const initial = await ports.observer.get({}, context)
      if (initial.state !== 'unknown' || !initial.precondition) throw Error('missing setup')
      let selected = await ports.observer.enrollPolicy(
        {
          mode: 'newNamespace',
          precondition: initial.precondition,
          abandonPreviousObserverPermissions: true,
        },
        context,
      )
      if (selected.state !== 'ready') throw Error('missing policy')
      selected = await ports.observer.configure(
        {
          expectedPolicyNamespaceId: selected.policyNamespaceId,
          expectedPolicyRevision: selected.revision,
          channel: 'usage',
          enabled: true,
          destinationId: 'fixture',
        },
        context,
      )
      if (selected.state !== 'ready') throw Error('missing selection')
      await ports.observer.activate(
        {
          expectedPolicyNamespaceId: selected.policyNamespaceId,
          expectedPolicyRevision: selected.revision,
          sessionId: 's',
          channel: 'usage',
          destinationId: 'fixture',
        },
        context,
      )
      await app.turns(1)
      await app.runtime.reconcile()
      await app.close()
      app = undefined
      const path = join(root, 'home/observability/policy/observer-policy.json')
      if (failure === 'unknown') await writeFile(path, '{"version":2}\n', { mode: 0o600 })
      if (failure === 'quota') {
        const occupied = join(root, 'home/observability/usage/records/synthetic-held')
        await writeFile(occupied, '', { mode: 0o600 })
        await truncate(occupied, 256 * 1024 * 1024)
      }
      const before = readFileSync(path, 'utf8')
      process.env.AGH_TELEMETRY_DISABLED = '1'
      try {
        app = await home(
          root,
          () => undefined,
          () => true,
          true,
          { readOnly: failure === 'readOnly' },
        )
      } finally {
        if (prior === undefined) delete process.env.AGH_TELEMETRY_DISABLED
        else process.env.AGH_TELEMETRY_DISABLED = prior
      }
      await app.runtime.reconcile().catch(() => undefined)
      expect(app.runtime.policy.authority.current('s', 'usage')).toBeUndefined()
      expect(
        await app.runtime.policy
          .admin(async () => ({ readOnly: failure === 'readOnly' }))
          .observer.get({}, context),
      ).toMatchObject({ state: 'unknown', telemetryDisabled: true })
      expect(readFileSync(path, 'utf8')).toBe(before)
      expect(await app.remote.scan({ type: 'x/observer/grant', limit: 64 })).toHaveLength(1)
      expect(await app.remote.scan({ type: 'x/observer/revoke', limit: 64 })).toEqual([])
    } finally {
      if (prior === undefined) delete process.env.AGH_TELEMETRY_DISABLED
      else process.env.AGH_TELEMETRY_DISABLED = prior
      await app?.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000,
)

it.each(['normal', 'managed reset', 'revoke reactivation', 'host-only failure'])(
  'exports normal default-owner OTLP through authenticated original scopes and indexed pages to the owned collector (%s)',
  async (mode) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-default-otlp-')))
    const received: unknown[] = []
    let first!: () => void
    let arrived = new Promise<void>((resolve) => {
      first = resolve
    })
    const collector = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      response.writeHead(200)
      response.end('{}')
      if (JSON.stringify(received).includes('agh.accounting.call')) first()
    })
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve))
    const address = collector.address()
    if (!address || typeof address === 'string') throw Error('missing owned collector')
    let app: Awaited<ReturnType<typeof home>> | undefined, bodyFailure: unknown, cleanupFailure: unknown
    const phase = async <T>(name: string, work: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          work,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  Error(
                    `default OTLP phase timed out: ${name}; received=${received.length}; status=${JSON.stringify(app?.runtime.otlpHealth())}`,
                  ),
                ),
              8000,
            )
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    try {
      app = await phase(
        'home',
        home(
          root,
          () => undefined,
          () => true,
          true,
          { otlp: true },
        ),
      )
      const context = { conn: { credential: { kind: 'local' }, principalId: 'local-owner' } }
      const ports = app.runtime.policy.admin(async () => ({ readOnly: false }))
      const initial = await ports.observer.get({}, context)
      if (initial.state !== 'unknown' || !initial.precondition) throw Error('missing setup')
      await phase(
        'enroll',
        ports.observer.enrollPolicy(
          {
            mode: 'newNamespace',
            precondition: initial.precondition,
            abandonPreviousObserverPermissions: true,
          },
          context,
        ),
      )
      const saved = await phase(
        'configure',
        ports.observability(
          { settings: { enabled: true, endpoint: `http://127.0.0.1:${address.port}`, batchSize: 1 } },
          context,
        ),
      )
      expect(saved.settings.enabled).toBe(true)
      // Operator export (channel 1) is on: the session created now is admitted.
      await phase('open', app.open())
      const policy = await ports.observer.get({ sessionId: 's' }, context)
      if (policy.state !== 'ready') throw Error('missing OTLP policy')
      await phase(
        'activate',
        ports.observer.activate(
          {
            expectedPolicyNamespaceId: policy.policyNamespaceId,
            expectedPolicyRevision: policy.revision,
            channel: 'otlp',
            sessionId: 's',
            destinationId: policy.channels.otlp.destinationId!,
          },
          context,
        ),
      )
      await phase('reconcile', app.runtime.reconcile())
      await phase('turn', app.turns(1))
      await phase('reconcile', app.runtime.reconcile())
      await phase('collector', arrived)
      expect(JSON.stringify(received)).toContain('agh.accounting.call')
      const originalGrant = app.runtime.policy.authority.current('s', 'otlp')
      expect(originalGrant?.channel).toBe('otlp')
      expect(app.runtime.otlpHealth().retainedNative).toBe(0)
      if (mode === 'revoke reactivation') {
        try {
          await expect.poll(() => app!.runtime.otlpHealth().scopes, { timeout: 5000, interval: 5 }).toBe(0)
        } catch (error) {
          throw Error(`original OTLP scope drain withheld: ${JSON.stringify(app.runtime.otlpHealth())}`, {
            cause: error,
          })
        }
        await phase(
          'revoke',
          ports.observer.revoke(
            {
              expectedPolicyNamespaceId: policy.policyNamespaceId,
              expectedPolicyRevision: policy.revision,
              channel: 'otlp',
              sessionId: 's',
              destinationId: policy.channels.otlp.destinationId!,
            },
            context,
          ),
        )
        expect(app.runtime.policy.authority.current('s', 'otlp')).toBeUndefined()
        const receivedBeforeDenied = received.length
        await phase('denied-turn', app.turns(1, 2))
        await phase('denied-reconcile', app.runtime.reconcile())
        expect(received).toHaveLength(receivedBeforeDenied)
        const current = await ports.observer.get({ sessionId: 's' }, context)
        if (current.state !== 'ready') throw Error('missing revoke selection')
        await phase(
          'reactivate',
          ports.observer.activate(
            {
              expectedPolicyNamespaceId: current.policyNamespaceId,
              expectedPolicyRevision: current.revision,
              channel: 'otlp',
              sessionId: 's',
              destinationId: current.channels.otlp.destinationId!,
            },
            context,
          ),
        )
        const fresh = app.runtime.policy.authority.current('s', 'otlp')!
        expect(fresh.epoch).toBeGreaterThan(originalGrant!.epoch)
        expect(fresh.grantCut).toBeGreaterThan(originalGrant!.grantCut)
        expect(await app.remote.scan({ type: 'x/observer/grant', limit: 64 })).toHaveLength(2)
        arrived = new Promise<void>((resolve) => {
          first = resolve
        })
        await phase('fresh-turn', app.turns(1, 3))
        await phase('fresh-reconcile', app.runtime.reconcile())
        await phase('fresh-collector', arrived)
        expect(app.runtime.policy.authority.current('s', 'otlp')).toEqual(fresh)
      }
      if (mode === 'host-only failure') {
        // N-2: a scope whose Host guard dies while the Daemon gets no fence must neither leak nor wedge.
        const runtime = app.runtime
        const settle = () =>
          expect
            .poll(() => runtime.otlpHealth().scopes, { timeout: 5000, interval: 5 })
            .toBe(0)
            .catch(() => undefined)
        await settle()
        const baseline = runtime.otlpHealth()
        expect(baseline).toMatchObject({ scopes: 0, jobs: 0 })
        const calls = () => (JSON.stringify(received).match(/agh\.accounting\.call/g) ?? []).length
        const before = calls()
        // The session closes and reopens on its Worker after its turn's scope installed and its first
        // page exported, as idle hibernation or a client reopen does mid-delivery: that scope's Host
        // guard dies with the old session object, and the Daemon gets no fence.
        const worker = app.pool.businessWorker()
        if (!worker) throw Error('missing captured Worker')
        const link = worker.link as {
          command(method: string, params: unknown, options?: unknown): Promise<unknown>
        }
        const command = link.command
        let delivers = 0,
          delivered = 0
        link.command = async (method, params, options) => {
          const value = params as { id?: unknown; operation?: unknown }
          if (method !== 'observer.backend' || value?.id !== 's' || value.operation !== 'deliver')
            return command.call(link, method, params, options)
          if (++delivers === 2) await app!.reopen()
          const result = await command.call(link, method, params, options)
          delivered++
          return result
        }
        try {
          await phase('turn', app.turns(1, 2))
          for (let tick = 0; tick < 3; tick++) await phase('dead-reconcile', runtime.reconcile())
        } finally {
          link.command = command
        }
        // Only the turn start was delivered; the dead scope's inference job was refused.
        expect({ delivers, delivered }).toEqual({ delivers: 2, delivered: 1 })
        await settle()
        // No job leaks per tick; the scope and every reservation return to the baseline, and the two
        // rows the dead scope never delivered (the inference and the turn end) are counted as dropped.
        expect(runtime.otlpHealth()).toMatchObject({
          scopes: 0,
          jobs: 0,
          stages: 0,
          retainedNative: 0,
          records: baseline.records,
          bytes: baseline.bytes,
        })
        // Each of the turn's three rows is either delivered or counted as dropped.
        expect(delivered + runtime.otlpHealth().dropped).toBe(3)
        expect(runtime.otlpHealth().dropped).toBe(2)
        expect(calls()).toBe(before)
        // A later turn installs a new scope on the reopened session and exports.
        await phase('later-turn', app.turns(1, 3))
        await phase('later-reconcile', runtime.reconcile())
        await expect.poll(calls, { timeout: 5000, interval: 5 }).toBeGreaterThan(before)
        await settle()
        expect(runtime.otlpHealth()).toMatchObject({
          scopes: 0,
          jobs: 0,
          records: baseline.records,
          dropped: 2,
        })
      }
      if (mode === 'managed reset') {
        await phase('restart', app.restartWorker())
        expect(app.runtime.policy.authority.current('s', 'otlp')).toBeUndefined()
        await phase('reset-reconcile', app.runtime.reconcile())
        expect(app.runtime.policy.authority.current('s', 'otlp')).toEqual(originalGrant)
        expect(await app.remote.scan({ type: 'x/observer/grant', limit: 64 })).toHaveLength(1)
        const before = (JSON.stringify(received).match(/agh\.accounting\.call/g) ?? []).length
        arrived = new Promise<void>((resolve) => {
          first = resolve
        })
        await phase('new-turn', app.turns(1, 2))
        await phase('new-reconcile', app.runtime.reconcile())
        await phase('new-collector', arrived)
        expect((JSON.stringify(received).match(/agh\.accounting\.call/g) ?? []).length).toBeGreaterThan(
          before,
        )
      }
    } catch (error) {
      bodyFailure = error
      console.info('OTLP first body failure', {
        mode,
        error: String(error),
        health: app?.runtime.otlpHealth(),
      })
      throw error
    } finally {
      console.info('OTLP body settled', {
        mode,
        success: bodyFailure === undefined,
        home: root,
        health: app?.runtime.otlpHealth(),
        originals: app?.originalStatus(),
      })
      try {
        await app?.close()
      } catch (error) {
        cleanupFailure = error
      } finally {
        try {
          await new Promise<void>((resolve, reject) =>
            collector.close((error) => (error ? reject(error) : resolve())),
          )
          console.info('OTLP collector original close complete', { mode })
        } catch (error) {
          cleanupFailure ??= error
        } finally {
          if (app?.cleanupStatus().originalExits === 'complete') {
            try {
              await rm(root, { recursive: true, force: true })
              console.info('OTLP owned home cleanup complete', { mode })
            } catch (error) {
              cleanupFailure ??= error
            }
          }
        }
      }
    }
    if (cleanupFailure !== undefined) throw cleanupFailure
  },
  30_000,
)

it('A2-A7/C4/C7/E1 grants live resident children their own OTLP export, labelled with the parent id, through the real Worker and HTTP collector', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-child-otlp-')))
  const collector = await startCollector()
  let scenario: Awaited<ReturnType<typeof childHome>> | undefined
  try {
    // 1. Three live resident children A, B, C from one parent turn, before the parent has any grant (M9).
    scenario = await childHome(root, collector.port, 3)
    const { app, ownership, keys } = scenario
    const [a, b, c] = keys as [string, string, string]
    const destinationKey = (await scenario.ready()).channels.otlp.destinationId!
    const identity = createObservabilityIdentity(join(root, 'home'))
    const hashed = (id: string) => identity(destinationKey, 'session', id)
    const exported = (id: string) => collector.spans().filter((span) => span.session === hashed(id))
    // 2. After that turn ends the owner grants the parent, then A and B (continuity first); C gets an
    // ordinary pending row first, so its activation is refused and the row stays as it was.
    await step('reconcile', app.runtime.reconcile())
    await scenario.activate('s')
    for (const id of [a, b]) {
      const before = await scenario.ready(id)
      expect(before).toMatchObject({
        canEnrollContinuation: true,
        channels: {
          otlp: { state: 'blocked', reason: 'observerSourceUnsupported', canActivate: false },
          usage: { canActivate: false, canRevoke: false },
          trajectory: { canActivate: false, canRevoke: false },
        },
      })
      await scenario.enroll(id)
      expect(await scenario.ready(id)).toMatchObject({
        canEnrollContinuation: false,
        channels: { otlp: { state: 'local', canActivate: true, canRevoke: false } },
      })
      const active = await scenario.activate(id)
      expect(active).toMatchObject({ channels: { otlp: { state: 'active', canRevoke: true } } })
      // C7: its own grant row, in its own ledger, above the inherited parent prefix.
      const grants = (await step('rows', scenario.rows(id))).filter((row) => row.type === 'x/observer/grant')
      expect(grants).toHaveLength(1)
      expect(app.runtime.policy.authority.current(id, 'otlp')).toMatchObject({ channel: 'otlp' })
      expect(app.runtime.policy.authority.current(id, 'usage')).toBeUndefined()
    }
    expect(ownership.bindNew(c, 'local-owner')).toBe(true)
    await expect(scenario.enroll(c)).rejects.toThrow()
    await expect(scenario.activate(c)).rejects.toThrow()
    expect(ownership.reservationState(c)).toBe('pending')
    expect(app.runtime.policy.authority.current(c, 'otlp')).toBeUndefined()
    // Operator entries never become ordinary rows (A3).
    expect(ownership.activeSessionIds('local-owner')).toEqual(['s'])
    for (const id of [a, b]) expect(ownership.resolve(id)).toBeUndefined()
    // 3. The parent's next real turn starts a new turn in every child; it spawns no child.
    await step('message', scenario.message([a, b, c]))
    for (const id of [a, b, c]) await scenario.turnsEnded(id, 2)
    for (let n = 0; n < 40 && !(exported(a).length && exported(b).length); n++) {
      await step('reconcile', app.runtime.reconcile())
      await pause(50)
    }
    // C4: only A's and B's turn after their own grant; their first turns and all of C stay local.
    for (const id of [a, b]) {
      expect(exported(id).filter((span) => span.name === 'turn')).toHaveLength(1)
    }
    expect(exported(c)).toEqual([])
    // Every record a child exports carries its parent's id as the fixed, hashed `session.parent_id`;
    // the parent's own records carry none.
    const groups = collector.resources()
    const parentId = groups.find((group) => group.session === hashed('s'))?.session
    expect(parentId).toBe(hashed('s'))
    for (const id of [a, b]) {
      const own = groups.filter((group) => group.session === hashed(id))
      expect(own.map((group) => group.kind)).toEqual(
        expect.arrayContaining(['resourceSpans', 'resourceLogs']),
      )
      expect(new Set(own.map((group) => group.parent))).toEqual(new Set([parentId]))
    }
    expect(groups.filter((group) => group.session === hashed('s') && group.parent)).toEqual([])
    expect(JSON.stringify(collector.received)).not.toContain(a)
    // Revoking A stops A only; B and the parent keep exporting.
    await scenario.revoke(a)
    expect(app.runtime.policy.authority.current(a, 'otlp')).toBeUndefined()
    expect(app.runtime.policy.authority.current(b, 'otlp')).toMatchObject({ channel: 'otlp' })
    expect(app.runtime.policy.authority.current('s', 'otlp')).toMatchObject({ channel: 'otlp' })
    const aBefore = exported(a).length
    await step('message', scenario.message([a, b]))
    for (const id of [a, b]) await scenario.turnsEnded(id, 3)
    for (let n = 0; n < 40 && exported(b).filter((span) => span.name === 'turn').length < 2; n++) {
      await step('reconcile', app.runtime.reconcile())
      await pause(50)
    }
    expect(exported(b).filter((span) => span.name === 'turn')).toHaveLength(2)
    expect(exported(a)).toHaveLength(aBefore)
    // Revoking the parent leaves B's own grant in place (C7).
    await scenario.revoke('s')
    expect(app.runtime.policy.authority.current('s', 'otlp')).toBeUndefined()
    expect(app.runtime.policy.authority.current(b, 'otlp')).toMatchObject({ channel: 'otlp' })
    await step('message', scenario.message([b]))
    await scenario.turnsEnded(b, 4)
    for (let n = 0; n < 40 && exported(b).filter((span) => span.name === 'turn').length < 3; n++) {
      await step('reconcile', app.runtime.reconcile())
      await pause(50)
    }
    expect(exported(b).filter((span) => span.name === 'turn')).toHaveLength(3)
    // C is usable throughout: the refused activation changed nothing in its conversation.
    expect(
      (await step('rows', scenario.rows(c))).filter((row) => row.type.startsWith('x/observer/grant')),
    ).toEqual([])
  } finally {
    console.info('child OTLP body settled', {
      health: scenario?.app.runtime.otlpHealth(),
      originals: scenario?.app.originalStatus(),
    })
    try {
      await scenario?.app.close()
      console.info('child OTLP cleanup', scenario?.app.cleanupStatus())
    } finally {
      await collector.close()
      if (scenario?.app.cleanupStatus().originalExits === 'complete')
        await rm(root, { recursive: true, force: true })
    }
  }
}, 120_000)

it.each(['scope-first', 'origin-first'] as const)(
  '4c.7 F1-F6 a parent granted before it spawns exports its whole spawning turn, and its next turn after repair, through the real Worker and HTTP collector (%s)',
  async (order) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-spawn-otlp-')))
    const collector = await startCollector()
    let scenario: Awaited<ReturnType<typeof childHome>> | undefined
    try {
      // The 4a M9 precondition is lifted: the owner grants the parent before the turn that spawns.
      scenario = await childHome(root, collector.port, 1, { grantParent: order })
      const { app, keys } = scenario
      // origin-first: the turn's first scope admission saw the unwitnessed origin and refused (F5); the
      // scope installed on a later tick after the witness, and the checks below find nothing skipped.
      if (order === 'origin-first') expect(scenario.scopeAdmissions[0]).toMatchObject({ supported: false })
      else expect(scenario.scopeAdmissions).toEqual([])
      const [a] = keys as [string]
      const destinationKey = (await scenario.ready()).channels.otlp.destinationId
      if (!destinationKey) throw Error('missing OTLP destination')
      const identity = createObservabilityIdentity(join(root, 'home'))
      const hashed = (id: string) => identity(destinationKey, 'session', id)
      const exported = (id: string) =>
        new Set(collector.logs().flatMap((log) => (log.session === hashed(id) ? [log.seq] : [])))
      const turns = (id: string) =>
        collector.spans().filter((span) => span.session === hashed(id) && span.name === 'turn').length
      const drain = async (done: () => boolean) => {
        for (let n = 0; n < 80 && !done(); n++) {
          await step('reconcile', app.runtime.reconcile())
          await pause(50)
        }
      }
      const rows = await step('rows', scenario.rows('s'))
      const origin = rows.find((row) => row.type === 'x/observer/child-origin')
      if (!origin) throw Error('missing the spawning turn origin')
      const start = rows.filter((row) => row.type === 'turn/start' && row.seq < origin.seq).at(-1)
      const end = rows.find((row) => row.type === 'turn/end' && row.seq > origin.seq)
      if (!start || !end) throw Error('missing the spawning turn')
      // A turn's own records, before and after its origin (the origin row itself is private).
      const ownRows = (all: typeof rows, from: number, to: number) =>
        all.filter(
          (row) =>
            row.seq >= from &&
            row.seq <= to &&
            [
              'turn/start',
              'step/start',
              'assistant/message',
              'tool/call',
              'tool/result',
              'step/end',
              'turn/end',
            ].includes(row.type),
        )
      const own = ownRows(rows, start.seq, end.seq)
      expect(own.some((row) => row.seq < origin.seq)).toBe(true)
      expect(own.filter((row) => row.seq > origin.seq).map((row) => row.type)).toEqual(
        expect.arrayContaining(['tool/result', 'turn/end']),
      )
      await drain(() => exported('s').has(end.seq))
      expect(own.filter((row) => !exported('s').has(row.seq))).toEqual([])
      expect(exported('s').has(origin.seq)).toBe(false)
      expect(turns('s')).toBe(1)
      // Both tools of the turn (tool_describe, then subagent_spawn) close their spans.
      expect(
        collector.spans().filter((span) => span.session === hashed('s') && span.name === 'tool'),
      ).toHaveLength(2)
      // The original work drained: no progress job or scope leaked into the shared Daemon budget.
      await drain(() => app.runtime.otlpHealth().scopes === 0)
      expect(app.runtime.otlpHealth()).toMatchObject({ scopes: 0, jobs: 0, stages: 0 })
      // The child keeps its own independent grant path (A7), and the parent's next turn, which runs
      // after its origin was repaired, exports as usual; the child's records name the parent (E1).
      await scenario.enroll(a)
      await scenario.activate(a)
      await step('message', scenario.message([a]))
      await scenario.turnsEnded(a, 2)
      await drain(() => turns('s') >= 2 && turns(a) >= 1)
      expect(turns('s')).toBe(2)
      // The next turn's start row waited for its scope; nothing of that turn was skipped.
      const later = await step('rows', scenario.rows('s'))
      const nextStart = later.find((row) => row.type === 'turn/start' && row.seq > end.seq)
      const nextEnd = nextStart && later.find((row) => row.type === 'turn/end' && row.seq > nextStart.seq)
      if (!nextStart || !nextEnd) throw Error('missing the next parent turn')
      expect(ownRows(later, nextStart.seq, nextEnd.seq).filter((row) => !exported('s').has(row.seq))).toEqual(
        [],
      )
      expect(turns(a)).toBe(1)
      const groups = collector.resources().filter((group) => group.session === hashed(a))
      expect(new Set(groups.map((group) => group.parent))).toEqual(new Set([hashed('s')]))
      await drain(() => app.runtime.otlpHealth().scopes === 0)
      expect(app.runtime.otlpHealth()).toMatchObject({ scopes: 0, jobs: 0, stages: 0 })
    } finally {
      console.info('spawning parent OTLP body settled', {
        health: scenario?.app.runtime.otlpHealth(),
        originals: scenario?.app.originalStatus(),
      })
      try {
        await scenario?.app.close()
        console.info('spawning parent OTLP cleanup', scenario?.app.cleanupStatus())
      } finally {
        await collector.close()
        if (scenario?.app.cleanupStatus().originalExits === 'complete')
          await rm(root, { recursive: true, force: true })
      }
    }
  },
  180_000,
)
