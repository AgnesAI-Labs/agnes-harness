import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpServerDefinitionInput, McpStatus } from '@agnes/protocol'
import { createResourceControlStore, RESOURCE_ALL_PERMISSIONS } from '@agnes/resource-control-store'
import { afterEach, expect, it, vi } from 'vitest'
import { installResourceServiceAdapters } from '../src/service-adapters.js'

const name = 'local-dev'
const profile = { name, hash: 'f'.repeat(64) }
const invitation = 'a'.repeat(32)
const authority = {
  audience: 'admin' as const,
  principalId: 'owner',
  clientId: 'local',
  permissions: RESOURCE_ALL_PERMISSIONS,
}
const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

function deferred() {
  let finish = () => {}
  const promise = new Promise<void>((resolve) => {
    finish = resolve
  })
  return { promise, finish }
}

async function fixture(includeLocal = false, signedOut = false) {
  const directory = await mkdtemp(join(tmpdir(), 'agh-mcp-handoff-'))
  directories.push(directory)
  const options = { directory, scope: { allowedProfiles: [name] } }
  let store = createResourceControlStore(options)
  await store.seedLegacyPreset(
    name,
    [...(includeLocal ? ['local-bin'] : []), 'slow', 'offline'].map((serverId): McpServerDefinitionInput => {
      const common = { serverId, displayName: serverId }
      return serverId === 'local-bin'
        ? {
            ...common,
            transport: { kind: 'stdio', executable: 'fixture-mcp', args: [] },
            secretBinding: { kind: 'none' },
          }
        : {
            ...common,
            transport: { kind: 'http', url: `https://${serverId}.example.test/mcp` },
            secretBinding: { kind: serverId === 'slow' && signedOut ? 'oauth' : 'none' },
          }
    }),
  )
  if (signedOut) {
    const receipt = (await store.mcp.call(
      '_agnes/v1/mcp.servers.oauth.signOut',
      { profile: name, serverId: 'slow', commandId: 'sign-out' },
      authority,
    )) as { operationId: string }
    // The sign-out intent is durable even when the departed worker could not acknowledge it.
    await store.mcp.driveOperation(name, receipt.operationId)
    store = createResourceControlStore(options)
  }
  const managed = await store.mcp.workerManaged(name)
  const rows = managed
    .filter(({ definition }) => definition.transport.kind !== 'stdio')
    .map(({ definition, revision }, index) => ({
      serverId: definition.serverId,
      revision,
      installation: index + 1,
      remainingMs: index === 0 ? 9_000 : null,
    }))
  const registration = {
    snapshotRevision: createHash('sha256')
      .update(await readFile(store.snapshotPath(name)))
      .digest('hex'),
    rows,
  }
  const observation = { invitation, bootIsCurrent: store.mcp.workerObservations.boot(name) }
  const hello = {
    workerKey: '@shared',
    workerKind: 'session',
    workerGeneration: 1,
    profileHash: profile.hash,
    resources: { snapshotRevision: registration.snapshotRevision, skills: [], mcp: [] },
    mcpObservation: invitation,
    mcpBootConfirm: true,
    mcpBootRegistration: registration,
  }
  const command =
    vi.fn<(method: string, params: unknown, options: { signal?: AbortSignal }) => Promise<unknown>>()
  const exits: Array<() => void> = []
  const link = {
    alive: true,
    hello: Promise.resolve(hello),
    mcpObservation: observation as typeof observation | undefined,
    command,
    close() {
      link.alive = false
      for (const exit of exits) exit()
    },
    onExit(exit: () => void) {
      exits.push(exit)
    },
  }
  const acquireSharedWorker = vi.fn(async () => link)
  const adapter = installResourceServiceAdapters({
    store,
    profile,
    pool: {
      acquire: vi.fn(),
      acquireSharedWorker,
      isCurrentSharedWorker: (candidate) => candidate === link && link.alive,
    },
    refreshPackageSkills: async () => undefined,
  })
  const revisionOf = (serverId: string) => {
    const row = managed.find(({ definition }) => definition.serverId === serverId)
    if (!row) throw new Error(`missing fixture server ${serverId}`)
    return row.revision
  }
  const state = (serverId: string, connectionState: McpStatus['connectionState']): McpStatus => ({
    serverId,
    connectionState,
    observedRevision: connectionState === 'ready' ? revisionOf(serverId) : null,
    catalogRevision: connectionState === 'ready' ? 'b'.repeat(64) : null,
    toolCount: connectionState === 'ready' ? 1 : 0,
    observedAt: '2026-12-23T00:00:00.000Z',
  })
  const report = (serverId: string, connectionState: McpStatus['connectionState'], sequence: number) => {
    const revision = revisionOf(serverId)
    adapter.observeMcpStatus({
      sessionKey: '@shared',
      serverId,
      status: state(serverId, connectionState),
      isCurrent: () => link.alive,
      source: { ...observation, observation: { id: invitation, revision, sequence } },
    })
  }
  const status = (serverId: string) => store.mcp.observedStatus(name, serverId)
  const start = () => adapter.startMcpBootRecovery(async () => link)
  const confirm = () => {
    report('slow', 'connecting', 3)
    report('offline', 'unavailable', 4)
    return { rows: rows.map((row, index) => ({ ...row, sequence: index + 3 })) }
  }
  const alter = (method: 'disable' | 'reconnect') =>
    store.mcp.call(
      `_agnes/v1/mcp.servers.${method}`,
      { profile: name, serverId: 'slow', commandId: method },
      authority,
    )
  return {
    adapter,
    acquireSharedWorker,
    directory,
    store,
    link,
    command,
    registration,
    hello,
    state,
    revisionOf,
    start,
    report,
    status,
    confirm,
    alter,
  }
}

it('takes over a complete confirmed batch even after a live observation retired a legacy request', async () => {
  const f = await fixture()
  f.command.mockImplementation(async (method, params) => {
    expect(method).toBe('resourceMcpConfirmBoot')
    expect(params).toEqual({ mcpObservation: invitation, mcpBootRegistration: f.registration })
    f.report('slow', 'connecting', 1)
    f.report('offline', 'unavailable', 2)
    await vi.waitFor(async () => expect(await f.status('slow')).toEqual(f.state('slow', 'connecting')))
    const reply = f.confirm()
    f.report('slow', 'ready', 5)
    f.report('slow', 'connecting', 3)
    return reply
  })
  await f.start()
  expect(f.acquireSharedWorker).not.toHaveBeenCalled()
  expect(await f.status('slow')).toEqual(f.state('slow', 'ready'))
  expect(await f.status('offline')).toEqual(f.state('offline', 'unavailable'))
  f.report('slow', 'unavailable', 6)
  await vi.waitFor(async () => expect(await f.status('slow')).toEqual(f.state('slow', 'unavailable')))
  f.report('slow', 'ready', 5)
  await f.adapter.drainMcpBootRecovery()
  expect(await f.status('slow')).toEqual(f.state('slow', 'unavailable'))
  await f.adapter.stopMcpBootRecovery()
  f.report('slow', 'ready', 7)
  await f.adapter.drainMcpBootRecovery()
  expect(await f.status('slow')).toEqual(f.state('slow', 'unavailable'))
})

it.each([
  'ordinary recovery',
  'old worker',
  'old capability',
  'unpublished mount',
  'partial publication',
  'reused link',
])('keeps the original synchronous restore for %s', async (mode) => {
  const f = await fixture()
  const { mcpBootConfirm, mcpBootRegistration, mcpObservation, ...old } = f.hello
  if (mode === 'old worker') {
    f.link.hello = Promise.resolve(old as typeof f.hello)
    f.link.mcpObservation = undefined
  }
  if (mode === 'old capability')
    f.link.hello = Promise.resolve({ ...old, mcpObservation, mcpBootRegistration } as typeof f.hello)
  if (mode === 'unpublished mount')
    f.link.hello = Promise.resolve({ ...old, mcpObservation } as typeof f.hello)
  if (mode === 'partial publication')
    f.link.hello = Promise.resolve({
      ...f.hello,
      mcpBootRegistration: { ...mcpBootRegistration, rows: mcpBootRegistration.rows.slice(0, 1) },
    })
  const entered = deferred()
  const directoryReady = deferred()
  f.command.mockImplementation(async (method, params) => {
    expect(method).toBe('resourceMcpApply')
    const { serverId } = params as { serverId: string }
    if (serverId === 'slow') {
      entered.finish()
      await directoryReady.promise
    }
    const status = f.state(serverId, serverId === 'slow' ? 'ready' : 'unavailable')
    const revision = f.revisionOf(serverId)
    return mode === 'old worker' ? status : { status, observation: { id: invitation, revision, sequence: 1 } }
  })
  const started =
    mode === 'ordinary recovery'
      ? f.store.recover()
      : mode === 'reused link'
        ? f.adapter.startMcpBootRecovery(async () => undefined)
        : f.adapter.startMcpBootRecovery(async () => {
            if (mode === 'partial publication') {
              f.report('slow', 'connecting', 1)
              await vi.waitFor(async () =>
                expect(await f.status('slow')).toEqual(f.state('slow', 'connecting')),
              )
            }
            return f.link
          })
  const usable = vi.fn()
  void started.then(usable, () => undefined)
  try {
    await entered.promise
    expect(usable).not.toHaveBeenCalled()
    expect(f.command.mock.calls.map(([, params]) => params)).toEqual([
      { serverId: 'slow', ...(mode === 'old worker' ? {} : { mcpObservation: null }) },
    ])
  } finally {
    directoryReady.finish()
    await started
  }
  expect(usable).toHaveBeenCalled()
  expect(await f.status('slow')).toEqual(f.state('slow', 'ready'))
  expect(await f.status('offline')).toEqual(f.state('offline', 'unavailable'))
})

it.each([true, false])(
  'gives the private handoff first use of a mixed snapshot (supported=%s)',
  async (supported) => {
    const f = await fixture(true)
    if (!supported) {
      const { mcpBootRegistration: _registration, mcpBootConfirm: _confirm, ...hello } = f.hello
      f.link.hello = Promise.resolve(hello as typeof f.hello)
    }
    f.command.mockImplementation(async (method, params) => {
      if (method === 'resourceMcpConfirmBoot') return f.confirm()
      const { serverId } = params as { serverId: string }
      return { status: f.state(serverId, 'unavailable'), observation: null }
    })
    await f.adapter.startMcpBootRecovery(async () => {
      expect(f.acquireSharedWorker).not.toHaveBeenCalled()
      return f.link
    })
    if (supported) {
      expect(f.command.mock.calls.map(([method]) => method)).toEqual(['resourceMcpConfirmBoot'])
      expect(await f.status('slow')).toEqual(f.state('slow', 'connecting'))
      f.report('local-bin', 'ready', 5)
      await vi.waitFor(async () => expect(await f.status('local-bin')).toEqual(f.state('local-bin', 'ready')))
    } else {
      expect(f.command.mock.calls[0]?.[1]).toEqual({ serverId: 'local-bin', mcpObservation: null })
      expect(await f.status('local-bin')).toEqual(f.state('local-bin', 'unavailable'))
    }
  },
)

it.each(['unavailable', 'ready'] as const)(
  'requires a catalog-free boot witness for a signed-out row (reported=%s)',
  async (state) => {
    const f = await fixture(false, true)
    f.command.mockImplementation(async () => {
      f.report('slow', state, 3)
      f.report('offline', 'unavailable', 4)
      return { rows: f.registration.rows.map((row, index) => ({ ...row, sequence: index + 3 })) }
    })
    if (state === 'ready') await expect(f.start()).rejects.toThrow('MCP boot observations did not confirm')
    else await f.start()
    expect(f.acquireSharedWorker).not.toHaveBeenCalled()
    expect(await f.status('slow')).toMatchObject({
      connectionState: 'unavailable',
      catalogRevision: null,
      lastSafeError: { code: 'MCP_OAUTH_NEEDS_RECONNECT' },
    })
  },
)

it.each([
  'one mismatched installation',
  'missing status frame',
  'unrelated snapshot',
  'wrong profile',
  'malformed reply',
  'same-version remount',
  'expiry without a pending attempt',
])('refuses a handoff with %s without dispatching an apply against the old proof', async (mode) => {
  const f = await fixture()
  if (mode === 'wrong profile') f.link.hello = Promise.resolve({ ...f.hello, profileHash: 'c'.repeat(64) })
  if (mode === 'expiry without a pending attempt')
    f.link.hello = Promise.resolve({
      ...f.hello,
      mcpBootRegistration: {
        ...f.registration,
        rows: f.registration.rows.map((row) => ({ ...row, remainingMs: null })),
      },
    })
  if (mode === 'unrelated snapshot') {
    const snapshotRevision = 'd'.repeat(64)
    f.link.hello = Promise.resolve({
      ...f.hello,
      resources: { ...f.hello.resources, snapshotRevision },
      mcpBootRegistration: { ...f.registration, snapshotRevision },
    })
  }
  f.command.mockImplementation(async () => {
    if (mode === 'expiry without a pending attempt')
      throw Object.assign(new Error('MCP boot attempt expired'), { code: 'E_MCP_BOOT_CONFIRM_EXPIRED' })
    if (mode === 'same-version remount')
      throw Object.assign(new Error('MCP boot confirmation refused'), { code: 'E_MCP_BOOT_CONFIRM_REFUSED' })
    if (mode === 'malformed reply') return { rows: [] }
    if (mode === 'missing status frame')
      return { rows: f.registration.rows.map((row, index) => ({ ...row, sequence: index + 3 })) }
    const reply = f.confirm()
    return mode === 'one mismatched installation'
      ? {
          rows: reply.rows.map((row, index) =>
            index === 1 ? { ...row, installation: row.installation + 1 } : row,
          ),
        }
      : reply
  })
  try {
    await expect(f.start()).rejects.toThrow(/MCP boot/)
    const invalidHello = mode === 'wrong profile' || mode === 'unrelated snapshot'
    expect(f.command.mock.calls.map(([method]) => method)).toEqual(
      invalidHello ? [] : ['resourceMcpConfirmBoot'],
    )
    expect(f.acquireSharedWorker).not.toHaveBeenCalled()
    if (mode === 'missing status frame' || mode === 'same-version remount')
      expect(await f.status('slow')).toMatchObject({ lastSafeError: { code: 'MCP_RESTART_REQUIRED' } })
    if (invalidHello || mode === 'one mismatched installation' || mode === 'malformed reply')
      expect(f.link.alive).toBe(false)
  } finally {
    vi.restoreAllMocks()
  }
})

it.each(['worker', 'daemon'])(
  'falls back once after the %s verifies expiry of the same installation',
  async (side) => {
    const f = await fixture()
    let clockOffsetMs = 0
    const now = performance.now.bind(performance)
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + clockOffsetMs)
    f.command.mockImplementation(async (method) => {
      if (method === 'resourceMcpApply')
        return {
          status: f.state('slow', 'ready'),
          observation: { id: invitation, revision: f.revisionOf('slow'), sequence: 5 },
        }
      expect(method).toBe('resourceMcpConfirmBoot')
      if (side === 'worker') {
        f.report('offline', 'unavailable', 4)
        await vi.waitFor(async () =>
          expect(await f.status('offline')).toEqual(f.state('offline', 'unavailable')),
        )
        throw Object.assign(new Error('MCP boot attempt expired'), { code: 'E_MCP_BOOT_CONFIRM_EXPIRED' })
      }
      const proof = f.confirm()
      clockOffsetMs = 10_000
      return proof
    })
    try {
      await f.start()
      expect(f.command.mock.calls.map(([method]) => method)).toEqual([
        'resourceMcpConfirmBoot',
        'resourceMcpApply',
      ])
      expect(await f.status('slow')).toEqual(f.state('slow', 'ready'))
      expect(await f.status('offline')).toEqual(f.state('offline', 'unavailable'))
    } finally {
      clock.mockRestore()
    }
  },
)

it('propagates journal corruption encountered after a complete worker reply', async () => {
  const f = await fixture()
  f.command.mockImplementation(async () => {
    const confirmation = f.confirm()
    await vi.waitFor(async () => expect(await f.status('offline')).toEqual(f.state('offline', 'unavailable')))
    await writeFile(join(f.directory, 'mcp', `${name}.mcp.json`), '{')
    return confirmation
  })
  await expect(f.start()).rejects.toMatchObject({ data: { code: 'MCP_JOURNAL_CORRUPT' } })
  expect(f.acquireSharedWorker).not.toHaveBeenCalled()
})

it('uses ordinary recovery when the worker registers a proven newer snapshot', async () => {
  const f = await fixture()
  f.command.mockImplementation(async (method, params) => {
    expect(method).toBe('resourceMcpApply')
    const { serverId } = params as { serverId: string }
    return {
      status: f.state(serverId, 'ready'),
      observation: { id: invitation, revision: f.revisionOf(serverId), sequence: 1 },
    }
  })
  await f.adapter.startMcpBootRecovery(async () => {
    await f.store.mcp.call(
      '_agnes/v1/mcp.servers.create',
      {
        profile: name,
        commandId: 'new-untrusted',
        definition: {
          serverId: 'new',
          displayName: 'New target',
          transport: { kind: 'http', url: 'https://new.example.test/mcp' },
          secretBinding: { kind: 'none' },
        },
      },
      authority,
    )
    await f.store.writeWorkerSnapshot(name)
    const snapshotRevision = createHash('sha256')
      .update(await readFile(f.store.snapshotPath(name)))
      .digest('hex')
    f.link.hello = Promise.resolve({
      ...f.hello,
      resources: { ...f.hello.resources, snapshotRevision },
      mcpBootRegistration: { ...f.registration, snapshotRevision },
    })
    return f.link
  })
  expect(f.command.mock.calls.map(([method]) => method)).toEqual(['resourceMcpApply', 'resourceMcpApply'])
  expect(await f.status('slow')).toEqual(f.state('slow', 'ready'))
  expect(await f.status('new')).toMatchObject({ toolCount: 0 })
})

it.each(['disable', 'unpublished disable', 'reconnect', 'disconnect', 'stop'] as const)(
  'fences late frames when %s wins during confirmation',
  async (mode) => {
    const f = await fixture()
    const entered = deferred()
    const continueReply = deferred()
    let signal: AbortSignal | undefined
    f.command.mockImplementation(async (_method, _params, options) => {
      signal = options.signal
      entered.finish()
      await continueReply.promise
      return f.confirm()
    })
    const started = f.start()
    const revoked = mode === 'disable' || mode === 'unpublished disable' || mode === 'reconnect'
    const settled = revoked ? expect(started).resolves.toBeUndefined() : expect(started).rejects.toThrow()
    try {
      await entered.promise
      if (mode === 'disable' || mode === 'reconnect') await f.alter(mode)
      if (mode === 'unpublished disable') await f.alter('disable')
      if (mode === 'disable') await f.store.writeWorkerSnapshot(name)
      if (mode === 'disconnect') f.link.close()
      if (mode === 'stop') f.adapter.stopMcpBootRecovery()
      expect(signal?.aborted).toBe(true)
      f.report('slow', 'ready', 6)
    } finally {
      continueReply.finish()
      await settled
      await f.adapter.drainMcpBootRecovery()
    }
    expect(await f.status('slow')).not.toEqual(f.state('slow', 'ready'))
    if (revoked && mode !== 'unpublished disable') {
      expect(f.command.mock.calls.slice(1).map(([, params]) => params)).toEqual([
        { serverId: 'offline', mcpObservation: null },
      ])
    } else expect(f.acquireSharedWorker).not.toHaveBeenCalled()
  },
)

it('recovers unchanged targets if a new durable target came in during IPC', async () => {
  const f = await fixture()
  f.command.mockImplementation(async (method) => {
    if (method === 'resourceMcpApply')
      return {
        status: f.state('slow', 'ready'),
        observation: { id: invitation, revision: f.revisionOf('slow'), sequence: 5 },
      }
    const params = { profile: name, serverId: 'new' }
    await f.store.mcp.call(
      '_agnes/v1/mcp.servers.create',
      {
        ...params,
        commandId: 'create',
        definition: {
          serverId: 'new',
          displayName: 'New target',
          transport: { kind: 'http', url: 'https://new.example.test/mcp' },
          secretBinding: { kind: 'none' },
        },
      },
      authority,
    )
    await f.store.mcp.call(
      '_agnes/v1/mcp.servers.trust.set',
      { ...params, commandId: 'trust', trust: 'trusted' },
      authority,
    )
    await f.store.mcp.call('_agnes/v1/mcp.servers.enable', { ...params, commandId: 'enable' }, authority)
    await f.store.writeWorkerSnapshot(name)
    return f.confirm()
  })
  await f.start()
  expect(f.command.mock.calls.slice(1).map(([, params]) => params)).toEqual([
    { serverId: 'slow', mcpObservation: null },
  ])
  expect(await f.status('new')).toMatchObject({ connectionState: 'unavailable' })
})
