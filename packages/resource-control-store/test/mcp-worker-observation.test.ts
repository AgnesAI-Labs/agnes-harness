import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { jcs, type McpServerDefinitionInput, type McpStatus } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import type { McpLifecycleAdapter } from '../src/adapters.js'
import { McpResourceStore } from '../src/mcp.js'
import { RESOURCE_ALL_PERMISSIONS, type ResourceAuthority } from '../src/permissions.js'

const staging = vi.hoisted(() => ({ afterSync: undefined as (() => Promise<void>) | undefined }))
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args)
      const afterSync = staging.afterSync
      if (args[1] === 'wx' && afterSync) {
        staging.afterSync = undefined
        const sync = handle.sync.bind(handle)
        vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
          await sync()
          await afterSync()
        })
      }
      return handle
    },
  }
})

it('refuses ambiguous legacy observations after a same-revision disable and enable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agnes-mcp-worker-reuse-'))
  const profile = 'local-dev'
  const store = new McpResourceStore(directory, { allowedProfiles: [profile] })
  store.setDeferredDrive(true)
  const serverId = 'example'
  const definition = {
    serverId,
    displayName: 'Example',
    transport: { kind: 'http' as const, url: 'https://mcp.example.test/api' },
    secretBinding: { kind: 'none' as const },
  }
  try {
    await store.seedLegacyPreset(profile, [definition])
    const [entry] = await store.workerManaged(profile)
    if (!entry) throw new Error('MCP server was not seeded')
    const status: McpStatus = {
      serverId,
      connectionState: 'ready',
      observedRevision: entry.revision,
      catalogRevision: 'a'.repeat(64),
      toolCount: 1,
      observedAt: new Date().toISOString(),
    }
    const originalBoot = store.workerObservations.boot(profile)
    await store.observeWorker(profile, [status], () => true, undefined, originalBoot)
    expect(await store.observedStatus(profile, serverId)).toEqual(status)
    const authority: ResourceAuthority = {
      audience: 'admin',
      principalId: 'owner',
      clientId: 'client',
      permissions: RESOURCE_ALL_PERMISSIONS,
    }
    const disable = (await store.call(
      '_agnes/v1/mcp.servers.disable',
      { profile, serverId, commandId: 'disable' },
      authority,
    )) as { operationId: string }
    const enable = (await store.call(
      '_agnes/v1/mcp.servers.enable',
      { profile, serverId, commandId: 'enable' },
      authority,
    )) as { operationId: string }
    const pendingBoot = store.workerObservations.boot(profile)
    const replacement = { ...status, catalogRevision: 'b'.repeat(64) }
    await store.observeWorker(profile, [replacement], () => true, undefined, originalBoot)
    expect(await store.observedStatus(profile, serverId)).toEqual(status)
    await store.observeWorker(
      profile,
      [
        {
          ...status,
          connectionState: 'unavailable',
          observedRevision: null,
          catalogRevision: null,
          toolCount: 0,
        },
      ],
      () => true,
    )
    expect(await store.observedStatus(profile, serverId)).toEqual(status)
    // Both receipts settle without a Worker in this store-only fixture. A replacement
    // legacy link launched after that cut can supply its own phase-one observation.
    await store.driveOperation(profile, disable.operationId)
    await store.driveOperation(profile, enable.operationId)
    await store.observeWorker(profile, [replacement], () => true, undefined, pendingBoot)
    expect(await store.observedStatus(profile, serverId)).toEqual(status)
    await store.observeWorker(
      profile,
      [replacement],
      () => true,
      undefined,
      store.workerObservations.boot(profile),
    )
    expect(await store.observedStatus(profile, serverId)).toEqual(replacement)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('discards a staged observation when its link retires before journal replacement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agnes-mcp-worker-observation-'))
  const profile = 'local-dev'
  const store = new McpResourceStore(directory, { allowedProfiles: [profile] })
  const definition = {
    serverId: 'example',
    displayName: 'Example',
    transport: { kind: 'http' as const, url: 'https://mcp.example.test/api' },
    secretBinding: { kind: 'none' as const },
  }
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let staged = () => {}
  const synced = new Promise<void>((resolve) => {
    staged = resolve
  })
  let writing: Promise<void> | undefined
  try {
    await store.seedLegacyPreset(profile, [definition])
    const [managed] = await store.workerManaged(profile)
    if (!managed) throw new Error('MCP server was not seeded')
    const observed = () => store.observedStatus(profile, definition.serverId)
    const before = await observed()
    const status: McpStatus = {
      serverId: definition.serverId,
      connectionState: 'ready',
      observedRevision: managed.revision,
      catalogRevision: 'a'.repeat(64),
      toolCount: 1,
      observedAt: new Date().toISOString(),
    }
    staging.afterSync = () => {
      staged()
      return released
    }
    let generation = 1
    writing = store.observeWorker(profile, [status], () => generation === 1)
    await synced
    generation = 2
    release()
    await writing
    expect(await observed()).toEqual(before)
    expect(await readdir(directory)).toEqual([`${profile}.mcp.json`])

    const nextStatus = { ...status, catalogRevision: 'b'.repeat(64) }
    const invitation = 'b'.repeat(32)
    const source = {
      invitation,
      bootIsCurrent: store.workerObservations.boot(profile),
      observation: { id: invitation, revision: managed.revision, sequence: 1 },
    }
    await store.observeWorker(profile, [nextStatus], () => generation === 2, source)
    expect(await observed()).toEqual(nextStatus)

    // The source of a committed observation may reuse its own frame object.
    source.observation.sequence = 3
    const later = { ...status, catalogRevision: 'c'.repeat(64) }
    await store.observeWorker(profile, [later], () => generation === 2, {
      ...source,
      observation: { ...source.observation, sequence: 2 },
    })
    expect(await observed()).toEqual(later)
  } finally {
    staging.afterSync = undefined
    release()
    await writing?.catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
})

it.each(['startup', 'update', 'update with a slow rollback', 'update with failed rollback publication'])(
  'fences the staged %s reply when the shared generation exits',
  async (kind) => {
    const directory = await mkdtemp(join(tmpdir(), 'agnes-mcp-command-fence-'))
    const profile = 'local-dev'
    const serverId = 'example'
    const definition = {
      serverId,
      displayName: 'Example',
      transport: { kind: 'http' as const, url: 'https://mcp.example.test/api' },
      secretBinding: { kind: 'none' as const },
    }
    const authority: ResourceAuthority = {
      audience: 'admin',
      principalId: 'owner',
      clientId: 'client',
      permissions: RESOURCE_ALL_PERMISSIONS,
    }
    const store = new McpResourceStore(directory, { allowedProfiles: [profile] })
    store.setDeferredDrive(true)
    const status: McpStatus = {
      serverId,
      connectionState: 'ready',
      observedRevision: createHash('sha256').update(jcs(definition)).digest('hex'),
      catalogRevision: 'a'.repeat(64),
      toolCount: 1,
      observedAt: '2026-01-01T00:00:00.000Z',
    }
    let generation = 1
    const worker = { invitation: '1'.repeat(32), bootIsCurrent: store.workerObservations.boot(profile) }
    let restoredTicket: { id: string; revision: string } | undefined
    const adapter: McpLifecycleAdapter = {
      reconcile: async ({ definition: input, signal }) => {
        const started = generation
        const ticket = store.workerObservations.command(signal, () => generation === started, worker)
        if (ticket) store.workerObservations.reply(signal, { ...ticket, sequence: started })
        if (started === 1)
          staging.afterSync = async () => {
            generation = 2
          }
        if (kind === 'update with a slow rollback' && started === 2 && ticket) {
          restoredTicket = ticket
          return {
            status: {
              ...status,
              connectionState: 'connecting',
              catalogRevision: null,
              observedRevision: null,
              toolCount: 0,
            },
            error: { code: 'MCP_CANDIDATE_UNAVAILABLE', message: 'Still connecting' },
          }
        }
        return {
          status: {
            ...status,
            observedRevision: createHash('sha256').update(jcs(input)).digest('hex'),
            catalogRevision: (started === 1 ? 'b' : 'c').repeat(64),
          },
        }
      },
      reconnect: async () => ({ status }),
      test: async () => ({ toolCount: 1, catalogRevision: 'a'.repeat(64) }),
      tools: async () => ({ serverId, catalogRevision: 'a'.repeat(64), items: [] }),
    }
    try {
      store.setAdapter(adapter)
      await store.seedLegacyPreset(profile, [definition])
      await store.observeWorker(profile, [status])
      if (kind === 'startup') {
        await store.recover()
        expect(await store.observedStatus(profile, serverId)).toMatchObject({
          connectionState: 'unavailable',
          lastSafeError: { code: 'MCP_RESTART_REQUIRED' },
        })
        await store.recover()
        expect(await store.observedStatus(profile, serverId)).toEqual({
          ...status,
          catalogRevision: 'c'.repeat(64),
        })
      } else {
        const { operationId } = (await store.call(
          '_agnes/v1/mcp.servers.update',
          {
            profile,
            serverId,
            definition: { ...definition, displayName: 'Replacement' },
            commandId: 'update',
          },
          authority,
        )) as { operationId: string }
        const operation = (source: McpResourceStore) =>
          source.call('_agnes/v1/resources.operation.get', { profile, operationId }, authority)
        if (kind === 'update with failed rollback publication') {
          const fault = new Error('rollback snapshot could not be written')
          const interruptedDirectory = await mkdtemp(join(directory, 'interrupted-'))
          const journal = `${profile}.mcp.json`
          await expect(
            store.driveOperation(profile, operationId, async () => {
              // Copy the committed rollback before the publisher completes or records a terminal receipt.
              await copyFile(join(directory, journal), join(interruptedDirectory, journal))
              throw fault
            }),
          ).rejects.toBe(fault)
          expect(await store.workerManaged(profile)).toMatchObject([{ definition }])
          expect(await store.observedStatus(profile, serverId)).toMatchObject({
            connectionState: 'unavailable',
            catalogRevision: null,
            toolCount: 0,
          })
          await expect(
            store.call('_agnes/v1/mcp.servers.tools.list', { profile, serverId }, authority),
          ).rejects.toMatchObject({ data: { code: 'MCP_CATALOG_UNAVAILABLE' } })
          const afterPublication = await operation(store)
          const reopen = (path: string) =>
            new McpResourceStore(
              path,
              { allowedProfiles: [profile] },
              {
                ...adapter,
                reconcile: async ({ definition: restored }) => {
                  expect(restored).toEqual(definition)
                  return { status }
                },
              },
            )
          const interrupted = reopen(interruptedDirectory)
          expect(await operation(interrupted)).toMatchObject({ state: 'running' })
          await interrupted.recover()
          const restarted = reopen(directory)
          await restarted.recover()
          const failed = {
            state: 'failed',
            progress: 100,
            lastSafeError: { code: 'MCP_RECONCILE_FAILED', message: 'MCP lifecycle adapter failed safely' },
          }
          expect({
            afterPublication,
            afterRecovery: await operation(restarted),
            afterInterruption: await operation(interrupted),
          }).toMatchObject({
            afterPublication: failed,
            afterRecovery: failed,
            afterInterruption: failed,
          })
          for (const recovered of [restarted, interrupted]) {
            expect(await recovered.workerManaged(profile)).toMatchObject([{ definition }])
            expect(await recovered.observedStatus(profile, serverId)).toEqual(status)
          }
          return
        }
        const publishing = recoveryLatch<void>()
        const published = recoveryLatch<void>()
        const driving = store.driveOperation(profile, operationId, () => {
          publishing.open()
          return published.wait
        })
        try {
          await Promise.race([
            publishing.wait,
            driving.then(() => {
              throw new Error('MCP update finished before publishing the rollback')
            }),
          ])
          expect(await operation(store)).toMatchObject({ state: 'running' })
          expect(await store.observedStatus(profile, serverId)).toMatchObject({
            connectionState: 'unavailable',
            catalogRevision: null,
          })
        } finally {
          published.open()
          await driving
        }
        expect(await operation(store)).toMatchObject({ state: 'failed' })
        if (kind === 'update with a slow rollback') {
          expect(await store.observedStatus(profile, serverId)).toMatchObject({
            connectionState: 'connecting',
          })
          if (!restoredTicket) throw new Error('missing restored MCP ticket')
          await store.observeWorker(
            profile,
            [{ ...status, catalogRevision: 'c'.repeat(64) }],
            () => generation === 2,
            {
              ...worker,
              observation: { ...restoredTicket, sequence: 3 },
            },
          )
        }
        expect(await store.observedStatus(profile, serverId)).toEqual({
          ...status,
          catalogRevision: 'c'.repeat(64),
        })
        expect(await store.workerManaged(profile)).toMatchObject([{ definition }])
      }
      expect(generation).toBe(2)
      expect(await readdir(directory)).toEqual([`${profile}.mcp.json`])
    } finally {
      staging.afterSync = undefined
      await rm(directory, { recursive: true, force: true })
    }
  },
)

it('reports a superseded running update as succeeded on recovery', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agnes-mcp-superseded-update-'))
  const profile = 'local-dev'
  const serverId = 'example'
  const definition = {
    serverId,
    displayName: 'Example',
    transport: { kind: 'http' as const, url: 'https://mcp.example.test/api' },
    secretBinding: { kind: 'none' as const },
  }
  const newest = { ...definition, displayName: 'Newest' }
  const authority: ResourceAuthority = {
    audience: 'admin',
    principalId: 'owner',
    clientId: 'client',
    permissions: RESOURCE_ALL_PERMISSIONS,
  }
  const waiting = recoveryLatch<void>()
  const release = recoveryLatch<void>()
  const status: McpStatus = {
    serverId,
    connectionState: 'disabled',
    observedRevision: null,
    catalogRevision: null,
    toolCount: 0,
    observedAt: '2026-01-01T00:00:00.000Z',
  }
  const scope = { allowedProfiles: [profile] }
  const adapter: McpLifecycleAdapter = {
    reconcile: async () => {
      waiting.open()
      await release.wait
      return { status }
    },
    reconnect: async () => ({ status }),
    test: async () => ({ toolCount: 0, catalogRevision: 'a'.repeat(64) }),
    tools: async () => ({ serverId, catalogRevision: 'a'.repeat(64), items: [] }),
  }
  const store = new McpResourceStore(directory, scope, adapter)
  store.setDeferredDrive(true)
  const update = (definition: McpServerDefinitionInput, commandId: string) =>
    store.call(
      '_agnes/v1/mcp.servers.update',
      { profile, serverId, definition, commandId },
      authority,
    ) as Promise<{ operationId: string }>
  let driving: Promise<void> | undefined
  try {
    await store.seedLegacyPreset(profile, [definition])
    const first = await update({ ...definition, displayName: 'Earlier' }, 'earlier')
    driving = store.driveOperation(profile, first.operationId)
    await Promise.race([
      waiting.wait,
      driving.then(() => {
        throw new Error('MCP update finished before reconcile')
      }),
    ])
    const next = await update(newest, 'newest')
    const reopened = new McpResourceStore(directory, scope, {
      ...adapter,
      reconcile: async ({ definition: applied }) => {
        expect(applied).toEqual(newest)
        return { status }
      },
    })
    await reopened.recover()
    release.open()
    await driving
    for (const { operationId } of [first, next]) {
      expect(
        await reopened.call('_agnes/v1/resources.operation.get', { profile, operationId }, authority),
      ).toMatchObject({ state: 'succeeded' })
    }
    expect(await reopened.workerManaged(profile)).toMatchObject([{ definition: newest }])
    expect(await update(newest, 'newest')).toEqual(next)
  } finally {
    release.open()
    await driving
    await rm(directory, { recursive: true, force: true })
  }
})

const recoveryCases = [
  { boot: false, transport: 'stdio', outcome: 'ready' },
  { boot: false, transport: 'stdio', outcome: 'unavailable' },
  { boot: false, transport: 'http', outcome: 'ready' },
  { boot: false, transport: 'http', outcome: 'unavailable' },
  { boot: true, transport: 'stdio', outcome: 'ready' },
  { boot: true, transport: 'stdio', outcome: 'unavailable' },
  { boot: true, transport: 'http', outcome: 'ready' },
  { boot: true, transport: 'http', outcome: 'unavailable' },
] as const

function recoveryLatch<T>() {
  let open: (value: T) => void = () => {}
  const wait = new Promise<T>((resolve) => {
    open = resolve
  })
  return { open, wait }
}

async function pendingStartup(options: { boot: boolean; server: 'stdio' | 'http' | 'oauth' }) {
  const directory = await mkdtemp(join(tmpdir(), 'agnes-mcp-pending-recovery-'))
  const profile = 'local-dev'
  const serverId = 'example'
  const identity = { serverId, displayName: 'Example' }
  const definition: McpServerDefinitionInput =
    options.server === 'stdio'
      ? {
          ...identity,
          transport: { kind: 'stdio', executable: 'example-mcp', args: [] },
          secretBinding: { kind: 'none' },
        }
      : {
          ...identity,
          transport: { kind: 'http', url: 'https://mcp.example.test/api' },
          secretBinding: { kind: options.server === 'oauth' ? 'oauth' : 'none' },
        }
  const connecting: McpStatus = {
    serverId,
    connectionState: 'connecting',
    observedRevision: null,
    catalogRevision: null,
    toolCount: 0,
    observedAt: '2026-01-01T00:00:00.000Z',
  }
  const revision = createHash('sha256').update(jcs(definition)).digest('hex')
  const ready: McpStatus = {
    ...connecting,
    connectionState: 'ready',
    observedRevision: revision,
    catalogRevision: 'a'.repeat(64),
    toolCount: 1,
  }
  const store = new McpResourceStore(directory, { allowedProfiles: [profile] })
  store.setDeferredDrive(true)
  const started = recoveryLatch<AbortSignal>()
  const reply = recoveryLatch<Awaited<ReturnType<McpLifecycleAdapter['reconcile']>>>()
  const shutdown = new AbortController()
  const bootIsCurrent = store.workerObservations.boot(profile)
  const firstInvitation = 'a'.repeat(32)
  let currentInvitation = firstInvitation
  let sequence = 0
  const observe = (status: McpStatus) => {
    const invitation = currentInvitation
    return store.observeWorker(profile, [status], () => currentInvitation === invitation, {
      invitation,
      bootIsCurrent,
      observation: { id: invitation, revision, sequence: ++sequence },
    })
  }
  const reconcile = vi.fn<McpLifecycleAdapter['reconcile']>(({ signal }) => {
    store.workerObservations.command(signal, () => currentInvitation === firstInvitation)
    started.open(signal)
    return reply.wait
  })
  const confirm = vi.fn(async () => undefined)
  let recovering: Promise<void> | undefined
  const close = async () => {
    reply.open({ status: ready })
    await recovering?.catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
  try {
    store.setAdapter({
      reconcile,
      reconnect: async () => ({ status: ready }),
      test: async () => ({ toolCount: 1, catalogRevision: 'a'.repeat(64) }),
      tools: async () => ({ serverId, catalogRevision: 'a'.repeat(64), items: [] }),
    })
    await store.seedLegacyPreset(profile, [definition])
    const recovery = store.recover(
      undefined,
      options.boot
        ? {
            profile,
            signal: shutdown.signal,
            publishSnapshot: async () => ({
              revision: 'a'.repeat(64),
              currentRevision: () => 'a'.repeat(64),
              matchesMcp: () => true,
              isCurrent: () => true,
            }),
            confirm,
          }
        : undefined,
    )
    recovering = recovery
    const signal = await Promise.race([
      started.wait,
      recovery.then(() => {
        throw new Error('MCP startup finished before dispatching recovery')
      }),
    ])
    return {
      close,
      confirm,
      connecting,
      observe,
      observed: () => store.observedStatus(profile, serverId),
      ready,
      reconcile,
      recovery,
      replaceWorker: () => {
        currentInvitation = 'b'.repeat(32)
        sequence = 0
      },
      reply,
      shutdown,
      signal,
      store,
    }
  } catch (error) {
    await close()
    throw error
  }
}

it.each(recoveryCases)(
  'publishes a $transport $outcome startup reply after connecting (boot=$boot)',
  async ({ boot, transport, outcome }) => {
    const f = await pendingStartup({ boot, server: transport })
    const error = { code: 'MCP_CONNECT_FAILED', message: 'Synthetic connection failure' }
    const status: McpStatus =
      outcome === 'ready'
        ? f.ready
        : { ...f.connecting, connectionState: 'unavailable', lastSafeError: error }
    try {
      await f.observe(f.connecting)
      expect(await f.observed()).toEqual(f.connecting)
      const repeated = { ...f.connecting, observedAt: '2026-01-01T00:00:01.000Z' }
      await f.observe(repeated)
      expect(await f.observed()).toEqual(repeated)
      f.reply.open(outcome === 'ready' ? { status } : { status, error })
      await f.recovery
      expect(await f.observed()).toEqual(status)
      expect(f.signal.aborted).toBe(false)
      expect(f.reconcile).toHaveBeenCalledTimes(1)
      expect(f.confirm).toHaveBeenCalledTimes(boot && transport === 'http' ? 1 : 0)
    } finally {
      await f.close()
    }
  },
)

it.each([
  'terminal observation',
  'replacement Worker',
  'OAuth sign-in required',
  'OAuth connection error',
  'trust revocation',
  'shutdown',
] as const)('keeps the current row after %s when the startup reply arrives late', async (change) => {
  const oauth = change === 'OAuth sign-in required' || change === 'OAuth connection error'
  const f = await pendingStartup({
    boot: change === 'shutdown' || oauth,
    server: oauth ? 'oauth' : 'http',
  })
  try {
    await f.observe(f.connecting)
    const params = { profile: 'local-dev', serverId: f.ready.serverId }
    const authority: ResourceAuthority = {
      audience: 'admin',
      principalId: 'owner',
      clientId: 'client',
      permissions: RESOURCE_ALL_PERMISSIONS,
    }
    let current = f.connecting
    switch (change) {
      case 'terminal observation':
        current = { ...f.ready, catalogRevision: 'b'.repeat(64) }
        await f.observe(current)
        break
      case 'replacement Worker':
        f.replaceWorker()
        current = { ...f.connecting, observedAt: '2026-01-01T00:00:01.000Z' }
        await f.observe(current)
        break
      case 'OAuth sign-in required':
        current = {
          ...f.connecting,
          lastSafeError: { code: 'MCP_OAUTH_NEEDS_RECONNECT', message: 'MCP server needs sign-in' },
        }
        await f.observe(current)
        break
      case 'OAuth connection error':
        current = {
          ...f.connecting,
          lastSafeError: { code: 'MCP_CONNECT_FAILED', message: 'Synthetic connection failure' },
        }
        await f.observe(current)
        break
      case 'trust revocation':
        await f.store.call(
          '_agnes/v1/mcp.servers.trust.set',
          { ...params, trust: 'rejected', commandId: 'revoke' },
          authority,
        )
        await expect(f.store.call('_agnes/v1/mcp.servers.get', params, authority)).resolves.toMatchObject({
          trust: 'rejected',
        })
        break
      case 'shutdown':
        f.shutdown.abort()
        break
    }
    expect(await f.observed()).toEqual(current)
    f.reply.open({ status: f.ready })
    if (change === 'shutdown') await expect(f.recovery).rejects.toMatchObject({ name: 'AbortError' })
    else await f.recovery
    expect(await f.observed()).toEqual(current)
    expect(f.reconcile).toHaveBeenCalledTimes(1)
    if (change !== 'replacement Worker') expect(f.signal.aborted).toBe(true)
    if (oauth)
      await expect(
        f.store.call('_agnes/v1/mcp.servers.oauth.status', params, authority),
      ).resolves.toMatchObject({
        authorizationStatus: change === 'OAuth sign-in required' ? 'needs-reconnect' : 'pending',
      })
  } finally {
    await f.close()
  }
})
