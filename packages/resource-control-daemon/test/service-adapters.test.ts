import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpStatus, ResourceControlMethodName } from '@agnes/protocol'
import {
  createResourceControlStore,
  type McpLifecycleAdapter,
  RESOURCE_ALL_PERMISSIONS,
  type ResourceControlStore,
  type SkillCatalogAdapter,
} from '@agnes/resource-control-store'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResourceAdapterOptions } from '../src/service-adapters.js'
import { installResourceServiceAdapters, SKILL_VIEW_READS } from '../src/service-adapters.js'

type FakePool = ResourceAdapterOptions['pool']

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const REVISION = 'f'.repeat(64)

function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((finish) => {
    resolve = finish
  })
  return { promise, resolve }
}

it.each([
  'cancel before dispatch',
  'cancel while replacement boots',
  'cancel during dispatch',
  'command rejected',
  'no previous report',
  'reply lost after install',
  'worker replaced',
  'slow confirmation',
  'trust revoked',
  'wrong installation',
] as const)('publishes only the current MCP directory after %s', async (mode) => {
  const { home } = snapshotFile()
  const name = 'local-dev'
  const serverId = 'srv'
  const store = createResourceControlStore({ directory: home, scope: { allowedProfiles: [name] } })
  const authority = {
    audience: 'admin' as const,
    principalId: 'owner',
    clientId: 'client',
    permissions: RESOURCE_ALL_PERMISSIONS,
  }
  await store.seedLegacyPreset(name, [
    {
      serverId,
      displayName: 'Server',
      transport: { kind: 'http', url: 'https://mcp.example.test/api' },
      secretBinding: { kind: 'none' },
    },
  ])
  const [row] = await store.mcp.workerManaged(name)
  if (!row) throw new Error('MCP server was not seeded')
  const { revision } = row
  const invitation = '0'.repeat(32)
  const worker = { invitation, bootIsCurrent: store.mcp.workerObservations.boot(name) }
  const unavailable = fakeMcpStatus(serverId, 'unavailable')
  const ready = { ...fakeMcpStatus(serverId), observedRevision: revision, catalogRevision: REVISION }
  const page = { serverId, catalogRevision: REVISION, items: [] }
  const reconnectEntered = deferred()
  const reconnectReleased = deferred()
  const confirmationEntered = deferred()
  const confirmationReleased = deferred()
  const replacementId = '1'.repeat(32)
  let installed = invitation
  const command = vi.fn(async (method: string, { mcpObservation }: { mcpObservation?: { id: string } }) => {
    if (method === 'resourceMcpTools') return page
    if (method === 'resourceMcpApply') {
      confirmationEntered.resolve()
      if (mode === 'slow confirmation' || mode === 'trust revoked') await confirmationReleased.promise
      const id = mode === 'wrong installation' ? '2'.repeat(32) : installed
      return { status: unavailable, observation: { id, revision, sequence: 2 } }
    }
    expect(method).toBe('resourceMcpReconnect')
    if (mode === 'worker replaced') replace()
    if ((mode === 'reply lost after install' || mode === 'slow confirmation') && mcpObservation)
      installed = mcpObservation.id
    reconnectEntered.resolve()
    if (mode === 'cancel during dispatch') {
      await reconnectReleased.promise
      return { status: unavailable, observation: { id: installed, revision, sequence: 2 } }
    }
    throw new Error('synthetic reconnect reply failure')
  })
  const link = { hello: Promise.resolve({}), alive: true, close() {}, mcpObservation: worker, command }
  let active = link
  const replace = () => {
    installed = replacementId
    active = {
      ...link,
      mcpObservation: { invitation: replacementId, bootIsCurrent: store.mcp.workerObservations.boot(name) },
    }
  }
  installResourceServiceAdapters({
    store,
    profile: { name, hash: REVISION },
    pool: {
      acquire: vi.fn(),
      acquireSharedWorker: async () => active,
      isCurrentSharedWorker: (candidate) => candidate === active,
    },
    refreshPackageSkills: async () => {},
  })
  const observe = (value: McpStatus, id: string, sequence: number, origin = active) =>
    store.mcp.observeWorker(name, [value], () => origin === active && origin.alive, {
      ...origin.mcpObservation,
      observation: { id, revision, sequence },
    })
  const params = { profile: name, serverId }
  const tools = () => store.mcp.call('_agnes/v1/mcp.servers.tools.list', params, authority)
  if (mode !== 'no previous report') await observe(unavailable, invitation, 1)
  const { operationId } = (await store.mcp.call(
    '_agnes/v1/mcp.servers.reconnect',
    { ...params, commandId: 'reconnect' },
    authority,
  )) as { operationId: string }
  const cancel = () =>
    store.mcp.call(
      '_agnes/v1/resources.operation.cancel',
      {
        profile: name,
        operationId,
        commandId: 'cancel',
      },
      authority,
    )
  if (mode === 'cancel while replacement boots') {
    replace()
    await observe(ready, installed, 1)
    await expect(tools()).rejects.toMatchObject({ data: { code: 'MCP_CATALOG_UNAVAILABLE' } })
  }
  const cancelledBeforeDispatch =
    mode === 'cancel before dispatch' || mode === 'cancel while replacement boots'
  if (cancelledBeforeDispatch) await cancel()
  const driving = store.mcp.driveOperation(name, operationId)
  try {
    if (mode === 'cancel during dispatch') {
      await reconnectEntered.promise
      await cancel()
      reconnectReleased.resolve()
    }
    if (mode === 'slow confirmation') {
      await confirmationEntered.promise
      await observe(ready, installed, 3)
      await expect(tools()).rejects.toMatchObject({ data: { code: 'MCP_CATALOG_UNAVAILABLE' } })
    }
    if (mode === 'trust revoked') {
      await confirmationEntered.promise
      await store.mcp.call(
        '_agnes/v1/mcp.servers.trust.set',
        {
          ...params,
          trust: 'rejected',
          commandId: 'revoke',
        },
        authority,
      )
    }
  } finally {
    reconnectReleased.resolve()
    confirmationReleased.resolve()
    await driving
  }
  expect(
    await store.mcp.call('_agnes/v1/resources.operation.get', { profile: name, operationId }, authority),
  ).toMatchObject({ state: mode.startsWith('cancel') ? 'cancelled' : 'failed' })
  const methods = command.mock.calls.map(([method]) => method)
  expect(methods).toEqual(cancelledBeforeDispatch ? [] : ['resourceMcpReconnect', 'resourceMcpApply'])
  if (mode === 'slow confirmation') {
    await expect(tools()).resolves.toEqual(page)
    return
  }
  await expect(tools()).rejects.toMatchObject({ data: { code: 'MCP_CATALOG_UNAVAILABLE' } })
  if (installed !== invitation) {
    await observe(ready, invitation, 10, link)
    await expect(tools()).rejects.toMatchObject({ data: { code: 'MCP_CATALOG_UNAVAILABLE' } })
  }
  if (mode !== 'cancel while replacement boots') {
    await observe(ready, installed, 1)
    await expect(tools()).rejects.toMatchObject({ data: { code: 'MCP_CATALOG_UNAVAILABLE' } })
  }
  await observe(ready, installed, 3)
  if (mode === 'trust revoked' || mode === 'wrong installation')
    await expect(tools()).rejects.toMatchObject({ data: { code: 'MCP_CATALOG_UNAVAILABLE' } })
  else await expect(tools()).resolves.toEqual(page)
})

it('publishes only confirmed same-revision MCP lifetimes through the shared adapter', async () => {
  const { home } = snapshotFile()
  const name = 'local-dev'
  const profile = { name, hash: REVISION }
  const store = createResourceControlStore({ directory: home, scope: { allowedProfiles: [name] } })
  const serverId = 'srv'
  const definition = {
    serverId,
    displayName: 'Server',
    transport: { kind: 'http' as const, url: 'https://mcp.example.test/api' },
    secretBinding: { kind: 'oauth' as const },
  }
  await store.seedLegacyPreset(name, [definition])
  const [managed] = await store.mcp.workerManaged(name)
  if (!managed) throw new Error('MCP server was not seeded')
  const { revision } = managed
  const invitation = '0'.repeat(32)
  const bootIsCurrent = store.mcp.workerObservations.boot(name)
  const authority = {
    audience: 'admin' as const,
    principalId: 'owner',
    clientId: 'client',
    permissions: RESOURCE_ALL_PERMISSIONS,
  }
  const ready = (catalog: string): McpStatus => ({
    ...fakeMcpStatus(serverId),
    observedRevision: revision,
    catalogRevision: catalog.repeat(64),
    toolCount: 1,
  })
  const lost: McpStatus = {
    ...fakeMcpStatus(serverId, 'unavailable'),
    lastSafeError: { code: 'MCP_OAUTH_NEEDS_RECONNECT', message: 'Login required' },
  }
  const generation = { invitation, bootIsCurrent }
  const observe = (status: McpStatus, id: string, sequence: number) =>
    store.mcp.observeWorker(name, [status], () => link.alive, {
      ...generation,
      observation: { id, revision, sequence },
    })
  type Ticket = { id: string; revision: string }
  let installed: Ticket = { id: invitation, revision }
  let currentStatus = ready('a')
  let refuse = false
  let duringCommand: ((ticket: Ticket) => Promise<void>) | undefined
  const link = {
    hello: Promise.resolve({}),
    alive: true,
    close() {},
    mcpObservation: generation,
    async command(method: string, { mcpObservation }: { mcpObservation: Ticket }) {
      expect(mcpObservation.revision).toBe(revision)
      await duringCommand?.(mcpObservation)
      if (!refuse) {
        installed = mcpObservation
        currentStatus = method === 'resourceMcpSignOut' ? lost : ready('b')
      }
      return { status: currentStatus, observation: { ...installed, sequence: refuse ? 8 : 2 } }
    },
  }
  let activeLink: typeof link | undefined = link
  installResourceServiceAdapters({
    store,
    pool: {
      acquire: vi.fn(),
      acquireSharedWorker: async () => activeLink ?? link,
      isCurrentSharedWorker: (candidate: unknown) => candidate === activeLink,
    },
    profile,
    refreshPackageSkills: async () => {},
  })
  const operation = async (method: ResourceControlMethodName, commandId: string) =>
    (
      (await store.mcp.call(method, { profile: name, serverId, commandId }, authority)) as {
        operationId: string
      }
    ).operationId
  const status = () => store.mcp.observedStatus(name, serverId)
  const receipt = (operationId: string) =>
    store.mcp.call('_agnes/v1/resources.operation.get', { profile: name, operationId }, authority)
  const authorization = () =>
    store.mcp.call('_agnes/v1/mcp.servers.oauth.status', { profile: name, serverId }, authority)
  await observe(ready('a'), invitation, 1)
  expect(await authorization()).toMatchObject({ authorizationStatus: 'authorized' })

  const logout = await operation('_agnes/v1/mcp.servers.oauth.signOut', 'logout')
  await observe(ready('d'), invitation, 20)
  expect(await authorization()).toMatchObject({ authorizationStatus: 'pending' })
  await store.mcp.driveOperation(name, logout)
  await observe(ready('d'), installed.id, 3)
  expect(await status()).toEqual(lost)

  const login = await operation('_agnes/v1/mcp.servers.reconnect', 'login')
  duringCommand = async (candidate) => {
    await observe(lost, invitation, 21)
    expect(await status()).toEqual(lost)
    await observe(ready('c'), candidate.id, 3)
    expect(await status()).toEqual(lost)
  }
  await store.mcp.driveOperation(name, login)
  const signedIn = installed.id
  expect(await status()).toEqual(ready('c'))
  expect(await authorization()).toMatchObject({ authorizationStatus: 'authorized' })
  expect(await operation('_agnes/v1/mcp.servers.reconnect', 'login')).toBe(login)
  await observe(lost, invitation, 22)
  await observe(ready('e'), signedIn, 4)
  expect(await status()).toEqual(ready('e'))

  refuse = true
  currentStatus = ready('e')
  duringCommand = undefined
  const refused = await operation('_agnes/v1/mcp.servers.reconnect', 'refused')
  await store.mcp.driveOperation(name, refused)
  expect(await receipt(refused)).toMatchObject({ state: 'failed' })
  expect(await status()).toEqual(ready('e'))
  expect(await authorization()).toMatchObject({ authorizationStatus: 'authorized' })
  await observe(ready('f'), signedIn, 9)
  expect(await status()).toEqual(ready('f'))

  const departing = await operation('_agnes/v1/mcp.servers.reconnect', 'departing')
  refuse = false
  duringCommand = async () => {
    activeLink = undefined
  }
  await store.mcp.driveOperation(name, departing)
  expect(link.alive).toBe(true)
  expect(await status()).toEqual(ready('f'))
  expect(await receipt(departing)).toMatchObject({ state: 'failed' })

  const beforeDispatch = await operation('_agnes/v1/mcp.servers.reconnect', 'before-dispatch')
  const dispatchedToRetiredLink = vi.fn(async () => {})
  duringCommand = dispatchedToRetiredLink
  await store.mcp.driveOperation(name, beforeDispatch)
  expect(dispatchedToRetiredLink).not.toHaveBeenCalled()
  expect(await receipt(beforeDispatch)).toMatchObject({ state: 'failed' })

  activeLink = {
    ...link,
    mcpObservation: {
      invitation: '1'.repeat(32),
      bootIsCurrent: store.mcp.workerObservations.boot(name),
    },
  }
  const replacement = await operation('_agnes/v1/mcp.servers.reconnect', 'replacement')
  duringCommand = undefined
  await store.mcp.driveOperation(name, replacement)
  expect(await receipt(replacement)).toMatchObject({ state: 'succeeded' })
  expect(await status()).toEqual(ready('b'))

  let entered = () => {}
  let continueReply = () => {}
  const dispatched = new Promise<void>((resolve) => {
    entered = resolve
  })
  const wait = new Promise<void>((resolve) => {
    continueReply = resolve
  })
  refuse = false
  duringCommand = async () => {
    entered()
    await wait
  }
  const older = await operation('_agnes/v1/mcp.servers.reconnect', 'older')
  const returning = store.mcp.driveOperation(name, older)
  try {
    await dispatched
    const newer = await operation('_agnes/v1/mcp.servers.oauth.signOut', 'newer')
    duringCommand = undefined
    await store.mcp.driveOperation(name, newer)
    continueReply()
    await returning
    expect(await status()).toEqual(lost)
    expect(await authorization()).toMatchObject({ authorizationStatus: 'pending' })
  } finally {
    continueReply()
    await returning
  }
})

it('passes only validated path-free observations from an actual worker scan', async () => {
  const { store, capturedAdapters } = fakeStoreWith()
  const observation = {
    configurationRevision: 'a'.repeat(64),
    complete: true,
    foundCount: 0,
    skippedCount: 0,
    unreadableDirectoryCount: 0,
    truncated: false,
    directories: [],
  }
  let scan: unknown = observation
  const link = {
    hello: Promise.resolve({}),
    alive: true,
    close() {},
    command: async () => ({ ...fakeSkillScanReply({}), skillScanObservation: scan }),
  }
  installResourceServiceAdapters({
    store,
    pool: { acquire: vi.fn(), acquireSharedWorker: async () => link } as unknown as FakePool,
    profile: { name: 'local-dev', hash: REVISION },
    workspaceRoot: '/workspace',
    refreshPackageSkills: async () => undefined,
  })
  const refresh = () =>
    capturedAdapters().skills.refresh({ profile: 'local-dev', signal: new AbortController().signal })
  expect(await refresh()).toMatchObject({ skillScanObservation: observation })
  scan = { ...observation, path: '/private/secret' }
  await expect(refresh()).rejects.toThrow('invalid private skill scan reply')
})

function fakeMcpStatus(serverId: string, connectionState: 'ready' | 'connecting' | 'unavailable' = 'ready') {
  return {
    serverId,
    connectionState,
    observedRevision: connectionState === 'ready' ? REVISION : null,
    catalogRevision: null,
    toolCount: 0,
    observedAt: new Date(0).toISOString(),
    ...(connectionState === 'unavailable'
      ? { lastSafeError: { code: 'MCP_UNTRUSTED_REVISION', message: 'trust is untrusted' } }
      : {}),
  }
}

function snapshotFile(): { home: string; snapshotPath: string } {
  const home = mkdtempSync(join(tmpdir(), 'agnes-resource-control-daemon-'))
  dirs.push(home)
  const snapshotPath = join(home, 'snapshot.json')
  writeFileSync(snapshotPath, '{"skills":[],"mcp":[]}', 'utf8')
  return { home, snapshotPath }
}

/** A minimal `ResourceControlStore` double: only what these adapters actually call. Every test that
 *  never exercises a Skill operation can pass an arbitrary path - `service()`'s snapshot read
 *  (MCP no longer uses it, only Skills still do) simply never runs for those. */
function fakeStoreWith(
  options: {
    snapshotPath?: string
    observeWorker?: (profile: string, statuses: readonly unknown[], isCurrent: () => boolean) => void
    observedStatus?: (profile: string, serverId: string) => unknown
  } = {},
): {
  store: ResourceControlStore
  capturedAdapters(): { skills: SkillCatalogAdapter; mcp: McpLifecycleAdapter }
} {
  let captured: { skills: SkillCatalogAdapter; mcp: McpLifecycleAdapter } | undefined
  const store = {
    snapshotPath: () => options.snapshotPath ?? snapshotFile().snapshotPath,
    setAdapters: (adapters: { skills: SkillCatalogAdapter; mcp: McpLifecycleAdapter }) => {
      captured = adapters
    },
    mcp: {
      observeWorker: async (profile: string, statuses: readonly unknown[], isCurrent: () => boolean) => {
        options.observeWorker?.(profile, statuses, isCurrent)
      },
      observedStatus: async (profile: string, serverId: string) =>
        options.observedStatus?.(profile, serverId),
    },
  } as unknown as ResourceControlStore
  return {
    store,
    capturedAdapters: () => {
      if (!captured) throw new Error('setAdapters was never called')
      return captured
    },
  }
}

describe('installResourceServiceAdapters — MCP over the shared session worker', () => {
  it('MCP reconcile needs no workspace root at all, unlike a Skill operation', async () => {
    const { snapshotPath } = snapshotFile()
    const { store, capturedAdapters } = fakeStoreWith({ snapshotPath })
    const acquire = vi.fn()
    const acquireSharedWorker = vi.fn(async () => ({
      hello: Promise.resolve({}),
      command: async () => fakeMcpStatus('srv'),
      close: () => undefined,
      alive: true,
    }))
    installResourceServiceAdapters({
      store,
      pool: { acquire, acquireSharedWorker } as unknown as FakePool,
      profile: { name: 'local-dev', hash: 'c'.repeat(64) },
      // No workspaceRoot: a Skill operation (still workspace-bound) fails closed; MCP does not.
      refreshPackageSkills: async () => undefined,
    })
    const adapters = capturedAdapters()

    await expect(
      adapters.skills.refresh({ profile: 'local-dev', signal: new AbortController().signal }),
    ).rejects.toMatchObject({ code: 'E_WORKSPACE_REQUIRED' })
    expect(acquire).not.toHaveBeenCalled()

    const result = await adapters.mcp.reconcile({
      profile: 'local-dev',
      serverId: 'srv',
      definition: {} as Parameters<McpLifecycleAdapter['reconcile']>[0]['definition'],
      enabled: true,
      signal: new AbortController().signal,
    })
    expect(result).toEqual({ status: fakeMcpStatus('srv') })
    expect(acquireSharedWorker).toHaveBeenCalledOnce()
  })

  it('reconcile sends resourceMcpApply (never resourceMcpReconnect) and returns whatever status the worker settled on', async () => {
    const { store, capturedAdapters } = fakeStoreWith()
    const calls: Array<{ method: string; params: unknown }> = []
    const acquireSharedWorker = vi.fn(async () => ({
      hello: Promise.resolve({}),
      command: async (method: string, params: unknown) => {
        calls.push({ method, params })
        return fakeMcpStatus('srv')
      },
      close: () => undefined,
      alive: true,
    }))
    installResourceServiceAdapters({
      store,
      pool: { acquire: vi.fn(), acquireSharedWorker } as unknown as FakePool,
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      refreshPackageSkills: async () => undefined,
    })
    const adapters = capturedAdapters()

    await adapters.mcp.reconcile({
      profile: 'local-dev',
      serverId: 'srv',
      definition: {} as Parameters<McpLifecycleAdapter['reconcile']>[0]['definition'],
      enabled: true,
      signal: new AbortController().signal,
    })

    expect(calls).toEqual([{ method: 'resourceMcpApply', params: { serverId: 'srv' } }])
  })

  it('reconcile with enabled:true surfaces the worker’s own error when not ready, and none when enabled:false', async () => {
    const { store, capturedAdapters } = fakeStoreWith()
    const acquireSharedWorker = vi.fn(async () => ({
      hello: Promise.resolve({}),
      command: async () => fakeMcpStatus('srv', 'unavailable'),
      close: () => undefined,
      alive: true,
    }))
    installResourceServiceAdapters({
      store,
      pool: { acquire: vi.fn(), acquireSharedWorker } as unknown as FakePool,
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      refreshPackageSkills: async () => undefined,
    })
    const adapters = capturedAdapters()
    const definition = {} as Parameters<McpLifecycleAdapter['reconcile']>[0]['definition']

    const failed = await adapters.mcp.reconcile({
      profile: 'local-dev',
      serverId: 'srv',
      definition,
      enabled: true,
      signal: new AbortController().signal,
    })
    expect(failed.error).toEqual({ code: 'MCP_UNTRUSTED_REVISION', message: 'trust is untrusted' })

    const disabled = await adapters.mcp.reconcile({
      profile: 'local-dev',
      serverId: 'srv',
      definition,
      enabled: false,
      signal: new AbortController().signal,
    })
    expect(disabled.error).toBeUndefined()
  })

  it('reconcile falls back to a generic error when the worker reports no-longer-ready with no reason', async () => {
    const { store, capturedAdapters } = fakeStoreWith()
    const acquireSharedWorker = vi.fn(async () => ({
      hello: Promise.resolve({}),
      command: async () => fakeMcpStatus('srv', 'connecting'),
      close: () => undefined,
      alive: true,
    }))
    installResourceServiceAdapters({
      store,
      pool: { acquire: vi.fn(), acquireSharedWorker } as unknown as FakePool,
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      refreshPackageSkills: async () => undefined,
    })
    const adapters = capturedAdapters()

    const result = await adapters.mcp.reconcile({
      profile: 'local-dev',
      serverId: 'srv',
      definition: {} as Parameters<McpLifecycleAdapter['reconcile']>[0]['definition'],
      enabled: true,
      signal: new AbortController().signal,
    })
    expect(result.error).toEqual({
      code: 'MCP_CANDIDATE_UNAVAILABLE',
      message: 'candidate worker did not report a ready MCP connection',
    })
  })

  it('reconnect sends resourceMcpReconnect and always errors when the result is not ready, regardless of desired state', async () => {
    const { store, capturedAdapters } = fakeStoreWith()
    const calls: Array<{ method: string; params: unknown }> = []
    const acquireSharedWorker = vi.fn(async () => ({
      hello: Promise.resolve({}),
      command: async (method: string, params: unknown) => {
        calls.push({ method, params })
        return fakeMcpStatus('srv', 'unavailable')
      },
      close: () => undefined,
      alive: true,
    }))
    installResourceServiceAdapters({
      store,
      pool: { acquire: vi.fn(), acquireSharedWorker } as unknown as FakePool,
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      refreshPackageSkills: async () => undefined,
    })
    const adapters = capturedAdapters()

    const result = await adapters.mcp.reconnect({
      profile: 'local-dev',
      serverId: 'srv',
      definition: {} as Parameters<McpLifecycleAdapter['reconnect']>[0]['definition'],
      signal: new AbortController().signal,
    })

    expect(calls).toEqual([{ method: 'resourceMcpReconnect', params: { serverId: 'srv' } }])
    expect(result.error).toEqual({ code: 'MCP_UNTRUSTED_REVISION', message: 'trust is untrusted' })
  })

  it('signOut sends resourceMcpSignOut and returns the status the worker left, with no error', async () => {
    const { store, capturedAdapters } = fakeStoreWith()
    const calls: Array<{ method: string; params: unknown }> = []
    let reply = fakeMcpStatus('srv', 'unavailable')
    const acquireSharedWorker = vi.fn(async () => ({
      hello: Promise.resolve({}),
      command: async (method: string, params: unknown) => {
        calls.push({ method, params })
        return reply
      },
      close: () => undefined,
      alive: true,
    }))
    installResourceServiceAdapters({
      store,
      pool: { acquire: vi.fn(), acquireSharedWorker } as unknown as FakePool,
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      refreshPackageSkills: async () => undefined,
    })
    const signOut = capturedAdapters().mcp.signOut
    if (!signOut) throw new Error('the shared worker adapter has no signOut')

    const input = {
      profile: 'local-dev',
      serverId: 'srv',
      definition: {} as Parameters<McpLifecycleAdapter['reconnect']>[0]['definition'],
      signal: new AbortController().signal,
    }
    const result = await signOut(input)

    expect(calls).toEqual([{ method: 'resourceMcpSignOut', params: { serverId: 'srv' } }])
    expect(result).toEqual({ status: fakeMcpStatus('srv', 'unavailable') })
    reply = fakeMcpStatus('srv')
    await expect(signOut(input)).rejects.toThrow('MCP sign-out reply did not confirm a stopped connection')
  })

  it('tools reads the journal’s own observedRevision and pages the shared worker’s catalog for exactly that revision', async () => {
    const observedStatus = vi.fn(async () => fakeMcpStatus('srv', 'ready'))
    const { store, capturedAdapters } = fakeStoreWith({ observedStatus })
    const calls: Array<{ method: string; params: unknown }> = []
    const page = { serverId: 'srv', catalogRevision: 'c'.repeat(64), items: [] }
    let current = true
    let retireOnReply = false
    const acquireSharedWorker = vi.fn(async () => ({
      hello: Promise.resolve({}),
      command: async (method: string, params: unknown) => {
        calls.push({ method, params })
        if (retireOnReply) current = false
        return page
      },
      close: () => undefined,
      alive: true,
    }))
    installResourceServiceAdapters({
      store,
      pool: { acquire: vi.fn(), acquireSharedWorker, isCurrentSharedWorker: () => current },
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      refreshPackageSkills: async () => undefined,
    })
    const adapters = capturedAdapters()

    const input = {
      profile: 'local-dev',
      serverId: 'srv',
      cursor: '100',
      signal: new AbortController().signal,
    }
    const result = await adapters.mcp.tools(input)

    expect(observedStatus).toHaveBeenCalledWith('local-dev', 'srv')
    expect(calls).toEqual([
      { method: 'resourceMcpTools', params: { serverId: 'srv', expectedRevision: REVISION, cursor: '100' } },
    ])
    expect(result).toEqual(page)
    retireOnReply = true
    await expect(adapters.mcp.tools(input)).rejects.toThrow('shared session worker is unavailable')
  })

  it('tools refuses when the journal has no ready observation for this server, without ever asking the worker', async () => {
    for (const observedStatus of [
      async () => undefined,
      async () => fakeMcpStatus('srv', 'connecting'),
      async () => fakeMcpStatus('srv', 'unavailable'),
    ]) {
      const { store, capturedAdapters } = fakeStoreWith({ observedStatus })
      const acquireSharedWorker = vi.fn()
      installResourceServiceAdapters({
        store,
        pool: { acquire: vi.fn(), acquireSharedWorker } as unknown as FakePool,
        profile: { name: 'local-dev', hash: 'a'.repeat(64) },
        refreshPackageSkills: async () => undefined,
      })
      const adapters = capturedAdapters()

      await expect(
        adapters.mcp.tools({
          profile: 'local-dev',
          serverId: 'srv',
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow('resource MCP catalog has no ready active generation')
      expect(acquireSharedWorker).not.toHaveBeenCalled()
    }
  })

  it('accepts valid reports for the same server from the current shared worker', () => {
    const observed: unknown[] = []
    let checkBeforeCommit: (() => boolean) | undefined
    const { store } = fakeStoreWith({
      observeWorker: (_profile, statuses, isCurrent) => {
        observed.push(...statuses)
        checkBeforeCommit = isCurrent
      },
    })
    const { observeMcpStatus } = installResourceServiceAdapters({
      store,
      pool: { acquire: vi.fn(), acquireSharedWorker: vi.fn() } as unknown as FakePool,
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      refreshPackageSkills: async () => undefined,
    })

    let current = true
    const update = {
      sessionKey: '@shared',
      serverId: 'srv',
      status: fakeMcpStatus('srv'),
      isCurrent: () => current,
    }
    observeMcpStatus({ ...update, sessionKey: 'not-shared' })
    observeMcpStatus({ ...update, serverId: 'other' })
    observeMcpStatus({ ...update, isCurrent: () => false })
    observeMcpStatus({ ...update, status: { not: 'a valid McpStatus' } as never })
    observeMcpStatus({
      ...update,
      status: { ...update.status, workerGeneration: 1 } as never,
    })
    expect(observed).toEqual([])

    observeMcpStatus(update)
    expect(observed).toEqual([fakeMcpStatus('srv')])
    current = false
    expect(checkBeforeCommit?.()).toBe(false)
  })
})

/** A schema-valid `SkillDescriptor` fixture, overridable per test. */
function fakeSkillDescriptor(
  resourceId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: 'skill',
    resourceId,
    name: 'fixture',
    description: 'fixture skill',
    revision: 'e'.repeat(64),
    sourceIdentity: { scope: 'package', rootKey: 'package', sourceId: 'd'.repeat(64) },
    priority: 50,
    resolution: { winner: true, shadowed: [] },
    trust: 'trusted',
    desired: 'enabled',
    actual: 'ready',
    stale: false,
    ...overrides,
  }
}

function fakeSkillScanReply(input: {
  skills?: unknown[]
  candidates?: unknown[]
  failedRoots?: string[]
  skippedResourceIds?: string[]
  roots?: unknown[]
}) {
  return {
    skills: input.skills ?? [],
    candidates: input.candidates ?? [],
    failedRoots: input.failedRoots ?? [],
    skippedResourceIds: input.skippedResourceIds ?? [],
    roots: input.roots ?? [],
  }
}

describe('installResourceServiceAdapters — Skill scan/removal over the shared session worker', () => {
  it('reads the runtime view again when a publish changes the snapshot during the read', async () => {
    const { snapshotPath } = snapshotFile()
    const { store, capturedAdapters } = fakeStoreWith({ snapshotPath })
    const revisions: string[] = []
    let publishes = 1
    let written = 0
    const link = {
      alive: true,
      hello: Promise.resolve({}),
      close: () => undefined,
      command: async (_method: string, params: unknown) => {
        const { snapshotRevision } = params as { snapshotRevision: string }
        revisions.push(snapshotRevision)
        // An approved publish rewrites the durable snapshot while the worker answers.
        if (publishes > 0) {
          publishes--
          writeFileSync(snapshotPath, `{"skills":[],"mcp":[],"published":${++written}}`)
        }
        return { skills: [], snapshotRevision }
      },
    }
    installResourceServiceAdapters({
      store,
      pool: { acquire: vi.fn(), acquireSharedWorker: async () => link },
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      refreshPackageSkills: async () => undefined,
    })
    const view = capturedAdapters().skills.view
    if (!view) throw new Error('missing runtime view adapter')
    const input = { profile: 'local-dev', skills: [], signal: new AbortController().signal }
    expect(await view(input)).toEqual([])
    // The second read is bound to the snapshot the publish wrote, not the one the first read saw.
    expect(revisions).toHaveLength(2)
    expect(revisions[1]).not.toBe(revisions[0])

    // A snapshot that changes during every read is refused with a typed, retryable error.
    revisions.length = 0
    publishes = Number.POSITIVE_INFINITY
    await expect(view(input)).rejects.toMatchObject({
      code: -32004,
      message: 'GENERATION_STALE',
      data: { code: 'RESOURCE_SKILL_VIEW_CHANGING', retryable: true },
    })
    expect(revisions).toHaveLength(SKILL_VIEW_READS)
  })
  it('reads the runtime view again from the replacement worker and refuses one that keeps being replaced', async () => {
    const { snapshotPath } = snapshotFile()
    const { store, capturedAdapters } = fakeStoreWith({ snapshotPath })
    const worker = () => ({
      alive: true,
      hello: Promise.resolve({}),
      close: () => undefined,
      command: async (_method: string, params: unknown) => ({
        skills: [],
        snapshotRevision: (params as { snapshotRevision: string }).snapshotRevision,
      }),
    })
    let current = worker()
    let replacements = 1
    const commands: unknown[] = []
    installResourceServiceAdapters({
      store,
      pool: {
        acquire: vi.fn(),
        acquireSharedWorker: async () => current,
      },
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      refreshPackageSkills: async () => undefined,
    })
    const view = capturedAdapters().skills.view
    if (!view) throw new Error('missing runtime view adapter')
    const replaceDuringCommands = () => {
      const original = current.command
      current.command = async (method: string, params: unknown) => {
        commands.push(params)
        const reply = await original(method, params)
        // A plugin reload retires the shared worker while it answers.
        if (replacements > 0) {
          replacements--
          current = worker()
          replaceDuringCommands()
        }
        return reply
      }
    }
    replaceDuringCommands()
    const input = { profile: 'local-dev', skills: [], signal: new AbortController().signal }
    expect(await view(input)).toEqual([])
    expect(commands).toHaveLength(2)

    commands.length = 0
    replacements = Number.POSITIVE_INFINITY
    await expect(view(input)).rejects.toMatchObject({
      data: { code: 'RESOURCE_SKILL_VIEW_CHANGING', retryable: true },
    })
    expect(commands).toHaveLength(SKILL_VIEW_READS)
  })
  it.each(['snapshot', 'worker'] as const)(
    'reads the runtime view again when the read itself fails because the %s changed',
    async (changes) => {
      const { snapshotPath } = snapshotFile()
      const { store, capturedAdapters } = fakeStoreWith({ snapshotPath })
      let overtaken = 1
      let written = 0
      const commands: unknown[] = []
      const worker = () => {
        const link = {
          alive: true,
          hello: Promise.resolve({}),
          close: () => undefined,
          command: async (_method: string, params: unknown) => {
            commands.push(params)
            if (overtaken > 0) {
              overtaken--
              // The worker compares the revision with the file, so a publish that lands before the
              // command does makes it refuse. A retired worker rejects what it had not answered.
              if (changes === 'snapshot') {
                writeFileSync(snapshotPath, `{"skills":[],"mcp":[],"published":${++written}}`)
                throw new Error('resource snapshot changed before this Skill view completed')
              }
              link.alive = false
              current = worker()
              throw new Error('worker link closed')
            }
            return { skills: [], snapshotRevision: (params as { snapshotRevision: string }).snapshotRevision }
          },
        }
        return link
      }
      let current = worker()
      installResourceServiceAdapters({
        store,
        pool: { acquire: vi.fn(), acquireSharedWorker: async () => current },
        profile: { name: 'local-dev', hash: 'a'.repeat(64) },
        refreshPackageSkills: async () => undefined,
      })
      const view = capturedAdapters().skills.view
      if (!view) throw new Error('missing runtime view adapter')
      const input = { profile: 'local-dev', skills: [], signal: new AbortController().signal }
      expect(await view(input)).toEqual([])
      expect(commands).toHaveLength(2)

      commands.length = 0
      overtaken = Number.POSITIVE_INFINITY
      await expect(view(input)).rejects.toMatchObject({
        data: { code: 'RESOURCE_SKILL_VIEW_CHANGING', retryable: true },
      })
      expect(commands).toHaveLength(SKILL_VIEW_READS)
    },
  )
  it('reports a runtime view failure at once when neither the snapshot nor the worker changed', async () => {
    const { snapshotPath } = snapshotFile()
    const { store, capturedAdapters } = fakeStoreWith({ snapshotPath })
    const command = vi.fn(async () => {
      throw new Error('runtime Skill registry is unavailable')
    })
    const link = { alive: true, hello: Promise.resolve({}), close: () => undefined, command }
    installResourceServiceAdapters({
      store,
      pool: { acquire: vi.fn(), acquireSharedWorker: async () => link },
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      refreshPackageSkills: async () => undefined,
    })
    const view = capturedAdapters().skills.view
    if (!view) throw new Error('missing runtime view adapter')
    await expect(
      view({ profile: 'local-dev', skills: [], signal: new AbortController().signal }),
    ).rejects.toThrow('runtime Skill registry is unavailable')
    expect(command).toHaveBeenCalledTimes(1)
  })
  it('refresh sends resourceSkillScan with the resolved workspace root, rootKey and current snapshot revision', async () => {
    const { snapshotPath } = snapshotFile()
    const admittedSnapshot = '{"skills":[],"mcp":[{"serverId":"concurrently-created"}]}'
    const revisionHash = createHash('sha256').update(admittedSnapshot, 'utf8').digest('hex')
    const { store, capturedAdapters } = fakeStoreWith({ snapshotPath })
    const calls: Array<{ method: string; params: unknown }> = []
    const candidate = {
      descriptor: fakeSkillDescriptor('skill/package/fixture'),
      capabilityHash: 'a'.repeat(64),
    }
    const acquireSharedWorker = vi.fn(async () => {
      // MCP admission can publish newer decisions while the shared worker boots.
      writeFileSync(snapshotPath, admittedSnapshot, 'utf8')
      return {
        hello: Promise.resolve({}),
        command: async (method: string, params: unknown) => {
          calls.push({ method, params })
          return fakeSkillScanReply({ candidates: [candidate] })
        },
        close: () => undefined,
        alive: true,
      }
    })
    installResourceServiceAdapters({
      store,
      pool: { acquire: vi.fn(), acquireSharedWorker } as unknown as FakePool,
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      workspaceRoot: '/ws/default',
      refreshPackageSkills: async () => undefined,
    })
    const adapters = capturedAdapters()

    const result = await adapters.skills.refresh({
      profile: 'local-dev',
      rootKey: 'package',
      signal: new AbortController().signal,
    })

    expect(calls).toEqual([
      {
        method: 'resourceSkillScan',
        params: { workspaceRoot: '/ws/default', rootKey: 'package', snapshotRevision: revisionHash },
      },
    ])
    expect(result).toEqual({ candidates: [candidate], failedRoots: [] })
  })

  it('refresh omits rootKey from the command params when none is given', async () => {
    const { store, capturedAdapters } = fakeStoreWith()
    const calls: Array<{ method: string; params: unknown }> = []
    const acquireSharedWorker = vi.fn(async () => ({
      hello: Promise.resolve({}),
      command: async (method: string, params: unknown) => {
        calls.push({ method, params })
        return fakeSkillScanReply({})
      },
      close: () => undefined,
      alive: true,
    }))
    installResourceServiceAdapters({
      store,
      pool: { acquire: vi.fn(), acquireSharedWorker } as unknown as FakePool,
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      workspaceRoot: '/ws/default',
      refreshPackageSkills: async () => undefined,
    })
    const adapters = capturedAdapters()

    await adapters.skills.refresh({ profile: 'local-dev', signal: new AbortController().signal })

    const params = calls[0]?.params as Record<string, unknown> | undefined
    expect(params && 'rootKey' in params).toBe(false)
  })

  it('removeSkill resolves the workspace from the descriptor and sends resourceSkillRemove, without acquiring or closing a candidate worker', async () => {
    const { store, capturedAdapters } = fakeStoreWith()
    const calls: Array<{ method: string; params: unknown }> = []
    const close = vi.fn()
    const acquire = vi.fn()
    const acquireSharedWorker = vi.fn(async () => ({
      hello: Promise.resolve({}),
      command: async (method: string, params: unknown) => {
        calls.push({ method, params })
        return { ok: true }
      },
      close,
      alive: true,
    }))
    const resolveWorkspace = vi.fn(async (workspaceId?: string) => ({
      workspaceId: workspaceId ?? '',
      path: `/ws/${workspaceId}`,
    }))
    installResourceServiceAdapters({
      store,
      pool: { acquire, acquireSharedWorker } as unknown as FakePool,
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      resolveWorkspace,
      refreshPackageSkills: async () => undefined,
    })
    const adapters = capturedAdapters()
    const descriptor = fakeSkillDescriptor('skill/workspace/fixture', {
      sourceIdentity: { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: 'd'.repeat(64) },
      workspaceId: 'f'.repeat(64),
    })

    await adapters.skills.remove?.({
      profile: 'local-dev',
      descriptor: descriptor as never,
      signal: new AbortController().signal,
    })

    expect(resolveWorkspace).toHaveBeenCalledWith('f'.repeat(64))
    expect(calls).toEqual([
      {
        method: 'resourceSkillRemove',
        params: { workspaceRoot: `/ws/${'f'.repeat(64)}`, descriptor, validateOnly: false },
      },
    ])
    expect(acquire).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
  })

  it('reconcile scans once per distinct workspace referenced by the given resources, merging observations from every scan', async () => {
    const { store, capturedAdapters } = fakeStoreWith()
    const workspaceA = 'a'.repeat(64)
    const workspaceB = 'b'.repeat(64)
    const scannedRoots: string[] = []
    const acquireSharedWorker = vi.fn(async () => ({
      hello: Promise.resolve({}),
      command: async (_method: string, params: unknown) => {
        const workspaceRoot = (params as { workspaceRoot: string }).workspaceRoot
        scannedRoots.push(workspaceRoot)
        const skills =
          workspaceRoot === `/ws/${workspaceA}`
            ? [fakeSkillDescriptor('skill/workspace/one', { workspaceId: workspaceA })]
            : [fakeSkillDescriptor('skill/workspace/two', { workspaceId: workspaceB })]
        return fakeSkillScanReply({ skills })
      },
      close: () => undefined,
      alive: true,
    }))
    const resolveWorkspace = vi.fn(async (workspaceId?: string) => ({
      workspaceId: workspaceId ?? '',
      path: `/ws/${workspaceId}`,
    }))
    installResourceServiceAdapters({
      store,
      pool: { acquire: vi.fn(), acquireSharedWorker } as unknown as FakePool,
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      resolveWorkspace,
      refreshPackageSkills: async () => undefined,
    })
    const adapters = capturedAdapters()

    const resources = [
      {
        kind: 'skill',
        resourceId: 'skill/workspace/one',
        sourceIdentity: { rootKey: 'workspace-agnes' },
        workspaceId: workspaceA,
      },
      {
        kind: 'skill',
        resourceId: 'skill/workspace/two',
        sourceIdentity: { rootKey: 'workspace-agnes' },
        workspaceId: workspaceB,
      },
    ] as unknown as Parameters<SkillCatalogAdapter['reconcile']>[0]['resources']

    const observations = await adapters.skills.reconcile({
      profile: 'local-dev',
      resources,
      signal: new AbortController().signal,
    })

    expect(new Set(scannedRoots)).toEqual(new Set([`/ws/${workspaceA}`, `/ws/${workspaceB}`]))
    expect(observations.map((row) => row.resourceId).sort()).toEqual(
      ['skill/workspace/one', 'skill/workspace/two'].sort(),
    )
  })

  it('reconcile fails when a requested Skill was not observed by any scan', async () => {
    const { store, capturedAdapters } = fakeStoreWith()
    const acquireSharedWorker = vi.fn(async () => ({
      hello: Promise.resolve({}),
      command: async () => fakeSkillScanReply({}),
      close: () => undefined,
      alive: true,
    }))
    installResourceServiceAdapters({
      store,
      pool: { acquire: vi.fn(), acquireSharedWorker } as unknown as FakePool,
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      workspaceRoot: '/ws/default',
      refreshPackageSkills: async () => undefined,
    })
    const adapters = capturedAdapters()
    const resources = [
      { kind: 'skill', resourceId: 'skill/package/missing', sourceIdentity: { rootKey: 'package' } },
    ] as unknown as Parameters<SkillCatalogAdapter['reconcile']>[0]['resources']

    await expect(
      adapters.skills.reconcile({ profile: 'local-dev', resources, signal: new AbortController().signal }),
    ).rejects.toThrow('resource worker did not observe every requested skill')
  })

  it('refresh and reconcile propagate the worker rejecting a stale snapshot revision as a hard failure', async () => {
    const { store, capturedAdapters } = fakeStoreWith()
    const acquireSharedWorker = vi.fn(async () => ({
      hello: Promise.resolve({}),
      command: async () => {
        throw new Error('resource snapshot changed before this Skill scan completed')
      },
      close: () => undefined,
      alive: true,
    }))
    installResourceServiceAdapters({
      store,
      pool: { acquire: vi.fn(), acquireSharedWorker } as unknown as FakePool,
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      workspaceRoot: '/ws/default',
      refreshPackageSkills: async () => undefined,
    })
    const adapters = capturedAdapters()

    await expect(
      adapters.skills.refresh({ profile: 'local-dev', signal: new AbortController().signal }),
    ).rejects.toThrow('resource snapshot changed before this Skill scan completed')
  })

  it('refresh rejects a malformed scan reply instead of returning it', async () => {
    const { store, capturedAdapters } = fakeStoreWith()
    const acquireSharedWorker = vi.fn(async () => ({
      hello: Promise.resolve({}),
      command: async () => ({ skills: [], candidates: 'not-an-array', failedRoots: [] }),
      close: () => undefined,
      alive: true,
    }))
    installResourceServiceAdapters({
      store,
      pool: { acquire: vi.fn(), acquireSharedWorker } as unknown as FakePool,
      profile: { name: 'local-dev', hash: 'a'.repeat(64) },
      workspaceRoot: '/ws/default',
      refreshPackageSkills: async () => undefined,
    })
    const adapters = capturedAdapters()

    await expect(
      adapters.skills.refresh({ profile: 'local-dev', signal: new AbortController().signal }),
    ).rejects.toThrow('invalid private skill scan reply')
  })
})
