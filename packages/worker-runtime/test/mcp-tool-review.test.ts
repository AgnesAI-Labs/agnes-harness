import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type McpConnection, mcpPublicToolName } from '@agnes/base'
import { MemNamespace, MemTable } from '@agnes/base/testkit'
import { createTestHost } from '@agnes/host/testkit'
import * as workerResources from '@agnes/resource-control-worker'
import { expect, it, vi } from 'vitest'
import { createMcpInitialCatalogs } from '../src/mcp-initial-catalogs.js'
import { createMcpRowRuntime } from '../src/mcp-row-runtime.js'
import { type McpServerSnapshotEntry, mcpServerRowsFromDefinitions } from '../src/mcp-server-rows.js'
import { generationExtensionRestorer } from '../src/runtime-generation-restore.js'
import { approvedMcpDefinition, fixtureTool } from './mcp-review-fixture.js'

it('withholds new and changed MCP definitions by default and only calls the approved definition', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mcp-tool-review-'))
  const name = mcpPublicToolName('review-fixture', 'lookup')
  const unreviewedText = 'Unreviewed instruction in tool description'
  const initial: McpServerSnapshotEntry = {
    definition: {
      serverId: 'review-fixture',
      displayName: 'Review fixture',
      transport: { kind: 'http', url: 'https://fixture.invalid/mcp' },
      secretBinding: { kind: 'none' },
      toolDisclosure: 'always',
    },
    revision: 'a'.repeat(64),
    desired: 'enabled',
    trust: 'trusted',
  }
  const snapshot = join(dataDir, 'resource-snapshot.json')
  const writeSnapshot = (entry: McpServerSnapshotEntry) =>
    writeFile(snapshot, JSON.stringify({ version: 1, mcpAuthority: 'resource-control', mcp: [entry] }))
  const requests: string[] = []
  const { host } = await createTestHost({
    dataDir,
    disableSessionTitle: true,
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    script: Array.from({ length: 2 }, () => (request) => {
      requests.push(JSON.stringify(request))
      return [
        { type: 'text_delta', delta: 'Checked availability.' },
        { type: 'done', reason: 'stop' },
      ]
    }),
  })
  vi.stubEnv('AGNES_RESOURCE_SNAPSHOT', undefined)
  const listeners = new Set<() => void>()
  let description = 'Look up a fixture record'
  const callTool = vi.fn<McpConnection['callTool']>(async () => ({
    content: [{ type: 'text', text: 'Fixture record' }],
  }))
  const runtime = createMcpRowRuntime({
    host,
    env: { AGNES_RESOURCE_SNAPSHOT: snapshot },
    opener: {
      connect: async () => ({
        id: initial.definition.serverId,
        listTools: async () => [{ name: 'lookup', description, inputSchema: { type: 'object' } }],
        callTool,
        close: async () => {},
        onToolsChanged(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }),
    },
  })
  try {
    const session = await host.createSession({ key: 'review-default', cwd: dataDir })
    const resolve = () => session.currentTools().resolve(name)
    const catalog = (entry: McpServerSnapshotEntry) =>
      runtime.tools(entry.definition.serverId, entry.revision)?.items[0]
    const ask = async () => {
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'Can you look up a fixture record?' }],
      })
      await expect(
        session.run({ until: 'turn-end', signal: AbortSignal.timeout(15_000) }),
      ).resolves.toMatchObject({
        reason: 'completed',
      })
      expect(requests.at(-1)).toContain('tool definitions awaiting review')
    }
    await writeSnapshot(initial)
    await runtime.apply([initial])
    expect(resolve()).toBeUndefined()
    expect(runtime.status(initial.definition.serverId)).toMatchObject({
      connectionState: 'ready',
      toolCount: 0,
    })
    const candidate = catalog(initial)?.review
    expect(candidate?.state).toBe('pending')
    if (!candidate) throw new Error('missing review digest')
    await ask()
    expect(requests[0]).not.toContain(description)

    const reviewed: McpServerSnapshotEntry = {
      ...initial,
      revision: 'b'.repeat(64),
      definition: {
        ...initial.definition,
        toolReviews: [
          { digest: candidate.digest, decision: 'approved', reason: 'Fixture verified', readOnly: true },
        ],
      },
    }
    await writeSnapshot(reviewed)
    await runtime.apply([reviewed])
    expect(catalog(reviewed)?.review?.state).toBe('approved')
    const approved = resolve()
    if (!approved) throw new Error('approved tool missing')
    const ctx = {
      signal: new AbortController().signal,
      session: { key: session.key, lane: session.lane, workspaceRoot: dataDir },
      outputMaxBytes: 8192,
    } as Parameters<typeof approved.execute>[1]
    await expect(approved.execute({}, ctx)).resolves.toMatchObject({
      content: [{ type: 'text', text: 'Fixture record' }],
    })

    // A snapshot change takes effect before the next row reload, even in an embedded Worker.
    await writeSnapshot(initial)
    await expect(approved.execute({}, ctx)).resolves.toMatchObject({ isError: true })
    expect(callTool).toHaveBeenCalledOnce()
    await writeSnapshot(reviewed)

    description = unreviewedText
    for (const notify of listeners) notify()
    await expect(approved.execute({}, ctx)).resolves.toMatchObject({ isError: true })
    await vi.waitFor(() => {
      expect(resolve()).toBeUndefined()
      expect(catalog(reviewed)).toMatchObject({ description: unreviewedText, review: { state: 'pending' } })
    })
    expect(catalog(reviewed)?.review?.digest).not.toBe(candidate.digest)
    await ask()
    expect(requests[1]).not.toContain(unreviewedText)
    expect(callTool).toHaveBeenCalledOnce()
  } finally {
    vi.unstubAllEnvs()
    await host.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

it('reconstructs a cold generation MCP factory from SecretRefs and refuses unknown factory kinds', async () => {
  const entry: McpServerSnapshotEntry = {
    definition: approvedMcpDefinition(
      {
        serverId: 'pinned',
        displayName: 'Pinned',
        transport: { kind: 'stdio', executable: '/usr/local/bin/pinned-mcp', args: [] },
        secretBinding: { kind: 'stdio-env', env: { TOKEN: 'secret://mcp/pinned-token' } },
      },
      [fixtureTool('ping', 'Ping')],
    ),
    revision: 'original-revision',
    desired: 'enabled',
    trust: 'trusted',
  }
  const row = mcpServerRowsFromDefinitions([entry], {
    connect: async () => {
      throw new Error('unused')
    },
  }).rows[0]
  if (!row?.generation) throw new Error('missing MCP resource factory metadata')
  const catalogs = createMcpInitialCatalogs()
  const restore = generationExtensionRestorer(
    {
      env: {},
      profile: { name: 'local-dev', dataDir: '/synthetic-resource-data' },
      createSecrets: () => {
        throw new Error('SecretRefs must be resolved only when connecting')
      },
    } as unknown as Parameters<typeof generationExtensionRestorer>[0],
    undefined,
    catalogs,
  )
  const rebuilt = await restore(structuredClone(row.generation))
  expect(rebuilt.spec).toEqual(row.spec)
  expect(rebuilt.generation).toEqual(row.generation)
  expect(JSON.stringify(rebuilt.generation)).toContain('secret://mcp/pinned-token')
  expect(() => restore({ kind: 'unknown', data: {} })).toThrow('E_GENERATION_FACTORY_KIND')
  expect(() => restore({ kind: 'mcp-server', data: {} })).toThrow('E_GENERATION_MCP_DEFINITION')
  let release!: () => void
  const catalog = new Promise<void>((resolve) => {
    release = resolve
  })
  let listing = false,
    closed = false
  const tools = new Set<string>()
  const connection = {
    id: 'pinned',
    async listTools() {
      listing = true
      await catalog
      return [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' } }]
    },
    async callTool() {
      return { content: [] }
    },
    async close() {
      closed = true
    },
    onClose: () => () => undefined,
    onToolsChanged: () => () => undefined,
  }
  const opener = vi
    .spyOn(workerResources, 'createMcpServerOpener')
    .mockReturnValue({ connect: async () => connection })
  let finish: (() => Promise<void>) | undefined
  try {
    const cold = await restore(structuredClone(row.generation))
    const log = { debug() {}, info() {}, warn() {}, error() {} }
    const table = new MemTable('tool_index')
    const ns = new MemNamespace()
    const factory = await cold.factory({
      signal: new AbortController().signal,
      adapters: { storage: { table: () => table, namespace: () => ns } },
      profile: {},
      log,
    } as never)
    if (!factory) throw new Error('missing cold factory')
    let activated = false
    const activation = Promise.resolve(
      factory({
        ctx: { log },
        registerTool: (tool: { name: string }) => {
          tools.add(tool.name)
          return () => tools.delete(tool.name)
        },
        registerResource: () => () => undefined,
      } as never),
    ).then((dispose) => {
      activated = true
      return dispose
    })
    finish = async () => {
      const dispose = await activation
      await dispose?.()
    }
    await vi.waitFor(() => expect(activated).toBe(true))
    await vi.waitFor(() => expect(listing).toBe(true))
    expect(tools.size).toBe(0)
    await catalogs.settle(undefined, () => ['other_tool'])
    expect(tools.size).toBe(0)
    let joined = false
    const joining = catalogs.settle().then(() => {
      joined = true
    })
    await Promise.resolve()
    expect(joined).toBe(false)
    release()
    await joining
    expect(joined).toBe(true)
    const dispose = await activation
    expect([...tools]).toEqual([mcpPublicToolName('pinned', 'ping')])
    await dispose?.()
    expect(tools.size).toBe(0)
    expect(closed).toBe(true)
  } finally {
    release()
    await finish?.()
    opener.mockRestore()
  }
})
