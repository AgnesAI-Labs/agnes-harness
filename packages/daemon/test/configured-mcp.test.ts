import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpStatus } from '@agnes/protocol'
import {
  createResourceControlService,
  McpResourceStore,
  RESOURCE_ALL_PERMISSIONS,
  type ResourceAuthority,
} from '@agnes/resource-control-store'
import { afterEach, expect, it } from 'vitest'
import { adminMcpReader, configuredMcpReader } from '../src/supervisor/configured-mcp.js'

const profile = 'local-dev'
const owner: ResourceAuthority = {
  audience: 'admin',
  principalId: 'owner',
  clientId: 'client',
  permissions: RESOURCE_ALL_PERMISSIONS,
}
let directory = ''
afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = ''
})

it('reads the configured MCP connections eligible for launch with its own read-only authority', async () => {
  directory = await mkdtemp(join(tmpdir(), 'agnes-configured-mcp-'))
  let hostAvailable = true
  const store = new McpResourceStore(directory, { allowedProfiles: [profile] }, {
    reconcile: async ({ serverId }: { serverId: string }) => {
      if (!hostAvailable) throw new Error('Host has not started')
      return {
        status: {
          serverId,
          connectionState: 'disabled' as const,
          observedRevision: null,
          catalogRevision: null,
          toolCount: 0,
          observedAt: new Date().toISOString(),
        },
      }
    },
    reconnect: async () => {
      throw new Error('not used')
    },
    test: async () => ({ toolCount: 0, catalogRevision: 'a'.repeat(64) }),
  } as never)
  store.setDeferredDrive(true)
  const control = createResourceControlService(store)
  const run = async (method: string, params: Record<string, unknown>, commandId: string) => {
    const receipt = (await control.call(
      method as never,
      { profile, ...params, clientId: 'client', commandId },
      owner,
    )) as { operationId: string }
    await store.driveOperation(profile, receipt.operationId)
  }
  const revision = async (serverId: string) =>
    ((await control.call('_agnes/v1/mcp.servers.get', { profile, serverId }, owner)) as { revision: string })
      .revision
  const observe = async (serverId: string, connectionState: McpStatus['connectionState'], code?: string) =>
    store.observeWorker(profile, [
      {
        serverId,
        connectionState,
        observedRevision: connectionState === 'ready' ? await revision(serverId) : null,
        catalogRevision: connectionState === 'ready' ? 'a'.repeat(64) : null,
        toolCount: 0,
        observedAt: new Date().toISOString(),
        ...(code === undefined ? {} : { lastSafeError: { code, message: code } }),
      },
    ])
  const read = configuredMcpReader(control)
  expect(await read(profile)).toEqual(new Set())
  const definition = {
    serverId: 'career-map',
    displayName: 'Career map',
    transport: { kind: 'http' as const, url: 'https://mcp.example.test/mcp' },
    secretBinding: { kind: 'none' as const },
  }
  await run('_agnes/v1/mcp.servers.create', { definition }, 'create')
  // A connection is configured but starts disabled: it does not count until it is enabled.
  expect(await read(profile)).toEqual(new Set())
  let commands = 0
  const set = async (method: string, extra: Record<string, unknown> = {}, serverId = definition.serverId) =>
    run(
      `_agnes/v1/mcp.servers.${method}`,
      { serverId, expectedRevision: await revision(serverId), ...extra },
      `${method.replace('.', '-')}-${++commands}`,
    )
  // Enabled but not trusted never connects: it does not count either.
  await set('enable')
  expect(await read(profile)).toEqual(new Set())
  await set('trust.set', { trust: 'trusted' })
  expect(await read(profile)).toEqual(new Set(['career-map']))
  await observe(definition.serverId, 'ready')
  hostAvailable = false
  await store.recover()
  expect(await read(profile)).toEqual(new Set(['career-map']))
  hostAvailable = true
  for (const [state, code, eligible] of [
    ['connecting', undefined, true],
    ['unavailable', undefined, true],
    ['unavailable', 'MCP_RESTART_REQUIRED', true],
    ['unavailable', 'MCP_OBSERVATION_TIMEOUT', true],
    ['unavailable', 'MCP_AUTH_REQUIRED', false],
    ['unavailable', 'MCP_AUTH_FAILED', false],
    ['unavailable', 'MCP_CONNECTION_LOST', false],
    ['unavailable', 'MCP_CONNECT_FAILED', false],
    ['unavailable', 'MCP_CONNECT_TIMEOUT', false],
    ['ready', undefined, true],
  ] as const) {
    await observe(definition.serverId, state, code)
    expect(await read(profile), code ?? state).toEqual(new Set(eligible ? ['career-map'] : []))
  }
  await set('disable')
  expect(await read(profile)).toEqual(new Set())
  await set('enable')
  expect(await read(profile)).toEqual(new Set(['career-map']))
  // Trust revoked while enabled.
  await set('trust.set', { trust: 'rejected' })
  expect(await read(profile)).toEqual(new Set())

  const oauth = { ...definition, serverId: 'docs', secretBinding: { kind: 'oauth' as const } }
  await run('_agnes/v1/mcp.servers.create', { definition: oauth }, 'create-oauth')
  await set('trust.set', { trust: 'trusted' }, oauth.serverId)
  await set('enable', {}, oauth.serverId)
  expect(await read(profile)).toEqual(new Set())
  await observe(oauth.serverId, 'ready')
  expect(await read(profile)).toEqual(new Set(['docs']))
  // Cancelling a new sign-in records an error without retiring the existing connection.
  await control.call(
    '_agnes/v1/mcp.servers.oauth.status.set',
    { profile, serverId: oauth.serverId, status: 'error' },
    owner,
  )
  expect(await read(profile)).toEqual(new Set(['docs']))
  await observe(oauth.serverId, 'unavailable', 'MCP_OAUTH_NEEDS_RECONNECT')
  expect(await read(profile)).toEqual(new Set())
  await observe(oauth.serverId, 'ready')
  expect(await read(profile)).toEqual(new Set(['docs']))
  // The journal records sign-out even if the Host has not retired its ready connection yet.
  await set('oauth.signOut', {}, oauth.serverId)
  expect(await read(profile)).toEqual(new Set())
})

it('reads the MCP list the admin-layer bundles write last, for this profile only', () => {
  const entry = (id: string, document: Record<string, unknown>) => ({
    id,
    sourcePackage: '@ops/deploy',
    document,
  })
  const bundleCatalog = {
    '@ops/deploy#base': entry('@ops/deploy#base', { profile: { mcp: ['old-crm'] } }),
    '@ops/deploy#site': entry('@ops/deploy#site', { extends: ['@ops/deploy#base'], profile: { mcp: [] } }),
    '@ops/deploy#tools': entry('@ops/deploy#tools', { profile: { tools: ['read'] } }),
  } as never
  const read = (adminBundles?: string[]) =>
    adminMcpReader({ name: profile, bundleCatalog, ...(adminBundles ? { adminBundles } : {}) })
  expect(read(['@ops/deploy#site'])(profile)).toEqual([])
  expect(read(['@ops/deploy#site'])('other')).toBeUndefined()
  expect(read(['@ops/deploy#base', '@ops/deploy#tools'])(profile)).toEqual(['old-crm'])
  expect(read(['@ops/deploy#tools'])(profile)).toBeUndefined()
  expect(read()(profile)).toBeUndefined()
  // A bundle that cannot be expanded leaves each package's own reading.
  expect(read(['@ops/deploy#missing'])(profile)).toBeUndefined()
})
