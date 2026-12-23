import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { jcs, type McpStatus } from '@agnes/protocol'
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

it.each(['startup', 'update'])(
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
    const adapter: McpLifecycleAdapter = {
      reconcile: async ({ definition: input, signal }) => {
        const started = generation
        store.workerObservations.command(signal, () => generation === started)
        if (started === 1)
          staging.afterSync = async () => {
            generation = 2
          }
        return {
          status: {
            ...status,
            observedRevision: createHash('sha256').update(jcs(input)).digest('hex'),
            catalogRevision: 'b'.repeat(64),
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
          catalogRevision: 'b'.repeat(64),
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
        await store.driveOperation(profile, operationId)
        expect(
          await store.call('_agnes/v1/resources.operation.get', { profile, operationId }, authority),
        ).toMatchObject({ state: 'failed' })
        expect(await store.observedStatus(profile, serverId)).toEqual(status)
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
