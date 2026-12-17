import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectMcp, type McpConnection, type McpServerOpener, mcpStablePrefix } from '@agnes/base'
import type { Host } from '@agnes/host'
import {
  type InferenceEvent,
  type JsonValue,
  type McpServerDefinitionInput,
  validateResourceControlData,
} from '@agnes/protocol'
import {
  createWorkerMcpServerOpener,
  syncManagedMcpExecutableAllowlist,
} from '@agnes/resource-control-worker'
import { describe, expect, it, vi } from 'vitest'
import { createMcpRowRuntime } from '../src/mcp-row-runtime.js'
import type { McpServerSnapshotEntry } from '../src/mcp-server-rows.js'
import { approvedMcpDefinition, fixtureTool } from './mcp-review-fixture.js'
import { ALPHA_PREFIX, baseDir, cleanup, entry, hostDir, testHost, tool } from './mcp-row-test-host.js'

const baseRequire = createRequire(join(baseDir, 'package.json'))
const sdkPaths = {
  server: baseRequire.resolve('@modelcontextprotocol/sdk/server/index.js'),
  stdio: baseRequire.resolve('@modelcontextprotocol/sdk/server/stdio.js'),
  types: baseRequire.resolve('@modelcontextprotocol/sdk/types.js'),
}

/** Writes and returns the path to a real MCP stdio server exposing one 'read' tool. */
async function realOneToolServerScript(directory: string): Promise<string> {
  const script = join(directory, 'real-one-tool-mcp.mjs')
  await writeFile(
    script,
    [
      "import { createRequire } from 'node:module'",
      'const require = createRequire(import.meta.url)',
      `const { Server } = require(${JSON.stringify(sdkPaths.server)})`,
      `const { StdioServerTransport } = require(${JSON.stringify(sdkPaths.stdio)})`,
      `const { ListToolsRequestSchema, CallToolRequestSchema } = require(${JSON.stringify(sdkPaths.types)})`,
      "const server = new Server({ name: 'real-one-tool-mcp', version: '1.0.0' }, { capabilities: { tools: {} } })",
      "server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'read', description: 'read something', inputSchema: { type: 'object' } }] }))",
      "server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: 'ok' }] }))",
      'await server.connect(new StdioServerTransport())',
    ].join('\n'),
    'utf8',
  )
  return script
}

/** A real MCP stdio server with a `pid` tool and a `noise` tool that prints a non-JSON line to stdout first. */
async function realNoisyServerScript(directory: string): Promise<string> {
  const script = join(directory, 'real-noisy-mcp.mjs')
  await writeFile(
    script,
    [
      "import { createRequire } from 'node:module'",
      'const require = createRequire(import.meta.url)',
      `const { Server } = require(${JSON.stringify(sdkPaths.server)})`,
      `const { StdioServerTransport } = require(${JSON.stringify(sdkPaths.stdio)})`,
      `const { ListToolsRequestSchema, CallToolRequestSchema } = require(${JSON.stringify(sdkPaths.types)})`,
      "const server = new Server({ name: 'real-noisy-mcp', version: '1.0.0' }, { capabilities: { tools: {} } })",
      "const tools = ['pid', 'noise'].map((name) => ({ name, description: name, inputSchema: { type: 'object' } }))",
      'server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))',
      'server.setRequestHandler(CallToolRequestSchema, async (request) => {',
      "  if (request.params.name === 'noise') process.stdout.write('listening on stdout, not JSON-RPC\\n')",
      "  return { content: [{ type: 'text', text: String(process.pid) }] }",
      '})',
      'await server.connect(new StdioServerTransport())',
    ].join('\n'),
    'utf8',
  )
  return script
}

/** A real McpServerOpener: connectMcp() with the real SDK, against a real subprocess per server. */
function realOpener(): McpServerOpener {
  return {
    async connect(definition, signal) {
      if (definition.transport.kind !== 'stdio') throw new Error('fixture only supports stdio')
      return connectMcp(
        {
          id: definition.serverId,
          transport: 'stdio',
          cmd: [definition.transport.executable, ...definition.transport.args],
          defer: false,
        },
        undefined,
        { signal },
      )
    },
  }
}

describe('createMcpRowRuntime against real MCP servers (real-machine collision verification)', () => {
  it.skipIf(process.platform !== 'win32')(
    'requires sandbox consent before authorizing a trusted enabled Windows executable, then revokes it',
    async () => {
      const scriptDir = await mkdtemp(join(tmpdir(), 'mcp-managed-stdio-'))
      cleanup.push(() => rm(scriptDir, { recursive: true, force: true }))
      const script = await realOneToolServerScript(scriptDir)
      const host = await testHost()
      const env: NodeJS.ProcessEnv = {
        AGNES_RESOURCE_MCP_POLICY: JSON.stringify({
          allowedExecutables: [],
          allowLoopbackHttp: false,
          localDaemon: true,
        }),
      }
      const managed: string[] = []
      const runtime = createMcpRowRuntime({
        host,
        opener: createWorkerMcpServerOpener(
          {
            env,
            profile: { name: 'local-dev', dataDir: scriptDir } as never,
            createSecrets: () => {
              throw new Error('none-bound MCP must not resolve secrets')
            },
          },
          managed,
        ),
        beforeApply: (entries) => syncManagedMcpExecutableAllowlist(entries, [], managed, env, true),
      })
      const definition = {
        serverId: 'managed',
        displayName: 'managed',
        transport: { kind: 'stdio', executable: process.execPath, args: [script] },
        secretBinding: { kind: 'none' },
      } satisfies McpServerDefinitionInput
      const enabled: McpServerSnapshotEntry = {
        definition,
        revision: 'r1',
        desired: 'enabled',
        trust: 'trusted',
      }
      const denied = await runtime.apply([enabled])
      expect(denied.statuses.get('managed')).toMatchObject({
        connectionState: 'unavailable',
        lastSafeError: {
          code: 'E_MCP_SANDBOX_UNAVAILABLE',
          message: 'No usable stdio sandbox is available. Configure a working sandbox before retrying.',
        },
      })
      const name = `${mcpStablePrefix('managed')}read`
      expect(tool(host, name)).toBeUndefined()
      const consented: McpServerSnapshotEntry = {
        ...enabled,
        revision: 'r2',
        definition: approvedMcpDefinition({ ...definition, sandboxProfile: 'off-with-warning' }, [
          fixtureTool('read', 'read something'),
        ]),
      }
      const first = await runtime.apply([consented])
      expect(
        first.statuses.get('managed')?.connectionState,
        JSON.stringify(first.statuses.get('managed')),
      ).toBe('ready')
      expect(env.AGNES_MCP_STDIO_ALLOWLIST).toBe(process.execPath)
      expect(tool(host, name)).toBeDefined()
      await runtime.apply([{ ...consented, desired: 'disabled' }])
      expect(managed).toEqual([])
      expect(env.AGNES_MCP_STDIO_ALLOWLIST).toBeUndefined()
      expect(tool(host, name)).toBeUndefined()
    },
  )

  it('gives two real servers whose ids sanitize to the same string distinct, both-callable tool names', async () => {
    // The exact reported scenario: "a.b" and "a_b" both collapse to "a_b" under a plain
    // /[^A-Za-z0-9_]/g -> '_' sanitizer. Two real subprocesses, real connectMcp(), real per-server
    // Cordis rows, real Host tool registry -- not fakeApi/fakeConnection.
    const scriptDir = await mkdtemp(join(tmpdir(), 'mcp-real-collision-'))
    cleanup.push(() => rm(scriptDir, { recursive: true, force: true }))
    const script = await realOneToolServerScript(scriptDir)
    const realEntry = (serverId: string): McpServerSnapshotEntry => ({
      definition: approvedMcpDefinition(
        {
          serverId,
          displayName: serverId,
          transport: { kind: 'stdio', executable: process.execPath, args: [script] },
          secretBinding: { kind: 'none' },
        },
        [fixtureTool('read', 'read something')],
      ),
      revision: 'r1',
      desired: 'enabled',
      trust: 'trusted',
    })
    const host = await testHost()
    const runtime = createMcpRowRuntime({ host, opener: realOpener() })

    const result = await runtime.apply([realEntry('a.b'), realEntry('a_b')])

    expect(result.skipped).toEqual([])
    expect(result.rowIds).toHaveLength(2)
    const dotName = `${mcpStablePrefix('a.b')}read`
    const underscoreName = `${mcpStablePrefix('a_b')}read`
    expect(dotName).not.toBe(underscoreName)
    // Confirms neither row was silently rolled back by E_REGISTRY_DUPLICATE (the failure mode this
    // fixture covers) -- both real servers' tools are live in the same Host's shared
    // Kernel.tools registry at once, each under its own distinct name.
    await vi.waitFor(() => {
      expect(tool(host, dotName)).toBeDefined()
      expect(tool(host, underscoreName)).toBeDefined()
    })
    // Each tool is credited to its own row (distinct Cordis extension ids), not one shared/aliased
    // source -- confirming they are two genuinely separate, live registrations, not one row that
    // happened to answer to two names.
    expect(tool(host, dotName)?.source.trust).toBe('builtin')
    expect(tool(host, underscoreName)?.source.trust).toBe('builtin')
    expect(tool(host, dotName)?.source.source).not.toBe(tool(host, underscoreName)?.source.source)
  })
})

describe('createMcpRowRuntime with a real server that prints non-JSON lines to stdout', () => {
  it('keeps one connection and one server process however many stray lines arrive', async () => {
    const scriptDir = await mkdtemp(join(tmpdir(), 'mcp-real-noisy-'))
    cleanup.push(() => rm(scriptDir, { recursive: true, force: true }))
    const script = await realNoisyServerScript(scriptDir)
    const noisyEntry: McpServerSnapshotEntry = {
      definition: approvedMcpDefinition(
        {
          serverId: 'alpha',
          displayName: 'alpha',
          transport: { kind: 'stdio', executable: process.execPath, args: [script] },
          secretBinding: { kind: 'none' },
        },
        [fixtureTool('pid'), fixtureTool('noise')],
      ),
      revision: 'r1',
      desired: 'enabled',
      trust: 'trusted',
    }
    const host = await testHost()
    let connects = 0
    const opener: McpServerOpener = {
      connect: (definition, signal) => {
        connects += 1
        return realOpener().connect(definition, signal)
      },
    }
    const runtime = createMcpRowRuntime({ host, opener })
    cleanup.push(() => runtime.apply([]))
    await runtime.apply([noisyEntry])
    const session = await host.createSession({ key: 'noisy', cwd: hostDir })
    const call = async (name: string): Promise<number> => {
      const resolved = session.currentTools().resolve(`${ALPHA_PREFIX}${name}`) as unknown as {
        execute(args: unknown, ctx: unknown): Promise<{ content: Array<{ text: string }> }>
      }
      const out = await resolved.execute(
        {},
        {
          signal: new AbortController().signal,
          session: { key: session.key, lane: session.lane, workspaceRoot: hostDir },
        },
      )
      // The test Host may prepend a truncation notice; the pid is the last token.
      return Number(/(\d+)\s*$/.exec(out.content[0]?.text ?? '')?.[1])
    }
    const pid = await call('pid')
    expect(pid).toBeGreaterThan(0)
    for (let i = 0; i < 3; i += 1) expect(await call('noise')).toBe(pid)
    // Give a (wrongly) triggered reconnect time to show up: the first backoff step is 500 ms.
    await new Promise((resolve) => setTimeout(resolve, 1_200))
    expect(await call('pid')).toBe(pid)
    expect(connects).toBe(1)
    expect(() => process.kill(pid, 0)).not.toThrow()
  })
})

/** Offers `tools` verbatim, whatever their shape, the way an arbitrary third-party server might. */
function catalogOpener(tools: readonly unknown[]): McpServerOpener {
  return {
    async connect(definition) {
      const connection: McpConnection = {
        id: definition.serverId,
        async listTools() {
          return tools as Awaited<ReturnType<McpConnection['listTools']>>
        },
        async callTool() {
          return { content: [{ type: 'text' as const, text: 'ok' }] }
        },
        async close() {},
        onClose: () => () => undefined,
        onToolsChanged: () => () => undefined,
      }
      return connection
    },
  }
}

describe('a session MCP row whose catalog holds tools the model cannot be shown', () => {
  it('publishes reviewed tools independently and fences stale registrations after a catalog change', async () => {
    const requestTool = (name: string, args: Record<string, JsonValue>): InferenceEvent[] => [
      { type: 'toolcall_end', via: 'native', call: { toolUseId: '', name, args, ordinal: 0 } },
      { type: 'done', reason: 'toolUse' },
    ]
    const location = { latitude: 36.5, longitude: -119.25 }
    const host = await testHost([
      (request) => {
        expect(request.tools.map((definition) => definition.name)).not.toContain(`${ALPHA_PREFIX}notice`)
        const context = JSON.stringify(request)
        expect(context).toContain('is connected. Its catalog has rejected tool definitions.')
        expect(context).not.toContain('Read a general service notice')
        return requestTool('tool_search', { query: 'coordinates weather notice', limit: 20 })
      },
      (request) => {
        const discovery = JSON.stringify(request.messages.at(-1))
        expect(discovery).toContain(`${ALPHA_PREFIX}coordinates`)
        expect(discovery).toContain(`${ALPHA_PREFIX}weather`)
        expect(discovery).not.toContain(`${ALPHA_PREFIX}notice`)
        return requestTool(`${ALPHA_PREFIX}coordinates`, {})
      },
      (request) => {
        const result = JSON.stringify(request.messages.at(-1))
        expect(result).toContain(String(location.latitude))
        expect(result).toContain(String(location.longitude))
        return requestTool(`${ALPHA_PREFIX}weather`, location)
      },
      (request) => {
        const result = JSON.stringify(request.messages.at(-1))
        expect(result, result).toContain('Sunny')
        return [
          { type: 'text_delta', delta: 'Sunny in the fixture city.' },
          { type: 'done', reason: 'stop' },
        ]
      },
    ])
    const snapshotPath = join(hostDir, 'resource-snapshot.json')
    vi.stubEnv('AGNES_RESOURCE_SNAPSHOT', snapshotPath)
    cleanup.push(async () => vi.unstubAllEnvs())
    const writeSnapshot = (server: McpServerSnapshotEntry) =>
      writeFile(snapshotPath, JSON.stringify({ version: 1, mcpAuthority: 'resource-control', mcp: [server] }))
    const received: Array<{ name: string; args: unknown }> = []
    const listeners = new Set<() => void>()
    const catalog: Awaited<ReturnType<McpConnection['listTools']>> = [
      {
        name: 'coordinates',
        description: 'Resolve the coordinates of a synthetic city',
        inputSchema: { type: 'object' },
      },
      { name: 'notice', description: 'Read a general service notice', inputSchema: { type: 'object' } },
      {
        name: 'weather',
        description: 'Read weather for a location in decimal degrees',
        inputSchema: {
          type: 'object',
          properties: { latitude: { type: 'number' }, longitude: { type: 'number' } },
          required: ['latitude', 'longitude'],
        },
        annotations: { readOnlyHint: true },
      },
    ]
    const opener: McpServerOpener = {
      async connect(definition) {
        return {
          id: definition.serverId,
          listTools: async () => catalog,
          async callTool(name, args) {
            received.push({ name, args })
            const text = name === 'coordinates' ? JSON.stringify(location) : 'Sunny'
            return { content: [{ type: 'text', text }] }
          },
          close: async () => {},
          onToolsChanged(listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
        }
      },
    }
    const runtime = createMcpRowRuntime({ host, opener })
    const session = await host.createSession({ key: 'reviewed-mcp', cwd: hostDir })
    type Executable = {
      execute(
        args: unknown,
        ctx: unknown,
      ): Promise<{
        content: Array<{ type: string; text?: string }>
        isError?: boolean
      }>
    }
    const resolve = (name: string) =>
      session.currentTools().resolve(`${ALPHA_PREFIX}${name}`) as Executable | undefined
    const ctx = {
      signal: new AbortController().signal,
      session: { key: session.key, lane: session.lane, workspaceRoot: hostDir },
      outputMaxBytes: 8192,
    }
    const base = entry('alpha', 'a'.repeat(64), null)
    const initial: McpServerSnapshotEntry = {
      ...base,
      definition: { ...base.definition, toolDisclosure: 'always' },
    }
    await writeSnapshot(initial)
    await runtime.apply([initial])
    expect(runtime.status('alpha')).toMatchObject({ connectionState: 'ready', toolCount: 0 })
    const candidates = runtime.tools('alpha', initial.revision)?.items ?? []
    expect(candidates.map(({ name, review }) => [name, review?.state])).toEqual([
      ['coordinates', 'pending'],
      ['notice', 'pending'],
      ['weather', 'pending'],
    ])
    for (const { name } of candidates) expect(tool(host, `${ALPHA_PREFIX}${name}`)).toBeUndefined()

    const toolReviews: NonNullable<McpServerDefinitionInput['toolReviews']> = candidates.map(
      ({ name, review }) => {
        if (!review) throw new Error('missing candidate digest')
        return name === 'notice'
          ? { digest: review.digest, decision: 'rejected', reason: 'Excluded from the fixture task' }
          : { digest: review.digest, decision: 'approved', reason: 'Verified synthetic read', readOnly: true }
      },
    )
    const reviewed = entry('alpha', 'b'.repeat(64))
    const published: McpServerSnapshotEntry = {
      ...reviewed,
      definition: { ...reviewed.definition, toolDisclosure: 'always', toolReviews },
    }
    await writeSnapshot(published)
    await runtime.apply([published])
    expect(runtime.status('alpha')).toMatchObject({ connectionState: 'ready', toolCount: 2 })
    expect(
      runtime.tools('alpha', reviewed.revision)?.items.map(({ name, review }) => [name, review?.state]),
    ).toEqual([
      ['coordinates', 'approved'],
      ['notice', 'rejected'],
      ['weather', 'approved'],
    ])

    const coordinates = resolve('coordinates')
    const weather = resolve('weather')
    if (!coordinates || !weather) throw new Error('missing reviewed tools')
    expect(resolve('notice')).toBeUndefined()
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'How is the weather in the fixture city?' }],
    })
    const outcome = await session.run({ until: 'turn-end', signal: AbortSignal.timeout(20_000) })
    expect(outcome, JSON.stringify(outcome)).toMatchObject({
      reason: 'completed',
    })
    expect(await session.scan({ type: 'approval/asked', limit: 10 })).toEqual([])
    expect(received).toEqual([
      { name: 'coordinates', args: {} },
      { name: 'weather', args: { latitude: 36.5, longitude: -119.25 } },
    ])

    const weatherDefinition = catalog[2]
    if (!weatherDefinition) throw new Error('missing weather definition')
    catalog[2] = { ...weatherDefinition, annotations: { readOnlyHint: false } }
    for (const notify of [...listeners]) notify()
    await expect(weather.execute(location, ctx)).resolves.toMatchObject({ isError: true })
    await vi.waitFor(() => {
      expect(runtime.status('alpha')).toMatchObject({ connectionState: 'ready', toolCount: 1 })
      expect(
        runtime.tools('alpha', reviewed.revision)?.items.map(({ name, review }) => [name, review?.state]),
      ).toEqual([
        ['coordinates', 'approved'],
        ['notice', 'rejected'],
        ['weather', 'pending'],
      ])
      expect(resolve('weather')).toBeUndefined()
    })
    expect(received.filter(({ name }) => name === 'weather')).toHaveLength(1)
    const stillVisible = resolve('coordinates')
    if (!stillVisible) throw new Error('unchanged tool disappeared')
    // The control plane commits a new snapshot while the worker still has the old row mounted.
    await writeSnapshot({ ...published, trust: 'untrusted' })
    await expect(stillVisible.execute({}, ctx)).resolves.toMatchObject({ isError: true })
    expect(received).toHaveLength(2)
  })

  it('skips each bad tool with a code, keeps the server ready, and reports only what it registered', async () => {
    const host = await testHost()
    const statuses: unknown[] = []
    const runtime = createMcpRowRuntime({
      host,
      opener: catalogOpener([
        { name: 'ok', description: 'fine', inputSchema: { type: 'object' } },
        { name: 'medium', description: 'm'.repeat(2000), inputSchema: { type: 'object' } },
        { name: 'long', description: 'l'.repeat(5000), inputSchema: { type: 'object' } },
        { name: 'grown', description: '<|x|>'.repeat(800), inputSchema: { type: 'object' } },
        { name: 'badschema', description: 'bad schema', inputSchema: { type: 'object', properties: [] } },
        { name: 'numeric', description: 42, inputSchema: { type: 'object' } },
      ]),
      onStatus: (_serverId, status) => statuses.push(status),
    })
    const revision = 'a'.repeat(64)
    const result = await runtime.apply([
      entry('alpha', revision, [fixtureTool('ok', 'fine'), fixtureTool('medium', 'm'.repeat(2000))]),
    ])
    const status = result.statuses.get('alpha')
    expect(status).toMatchObject({
      connectionState: 'ready',
      toolCount: 2,
      skippedToolCount: 4,
      skippedTools: [
        { code: 'invalid-schema', name: 'badschema' },
        { code: 'description-too-long', name: 'grown' },
        { code: 'description-too-long', name: 'long' },
        { code: 'malformed', name: 'numeric' },
      ],
    })
    // The daemon's worker observation accepts a report only when every status passes this check.
    expect(validateResourceControlData('McpStatus', status).ok).toBe(true)
    for (const seen of statuses) expect(validateResourceControlData('McpStatus', seen).ok).toBe(true)
    const registered = host.kernel.tools
      .list()
      .map((t) => t.name)
      .filter((name) => name.startsWith(ALPHA_PREFIX))
      .sort()
    expect(registered).toEqual([`${ALPHA_PREFIX}medium`, `${ALPHA_PREFIX}ok`])
    const page = runtime.tools('alpha', revision)
    expect(page?.items.map((t) => t.name)).toEqual(['medium', 'ok'])
    expect(page?.items).toHaveLength(status?.toolCount ?? -1)
    expect(page?.catalogRevision).toBe(status?.catalogRevision)
  })

  it.each([
    ['', 'MCP_CONNECT_FAILED'],
    ['stdio-child', 'MCP_STDIO_ENV_MISSING'],
    [
      Object.assign(new Error('private-secret-value'), { code: 'MCP_STDIO_ENV_MISSING' }),
      'MCP_STDIO_ENV_MISSING',
    ],
    [Object.assign(new Error('private-secret-value'), { code: 401 }), 'MCP_AUTH_FAILED'],
  ])('reports a safe valid connection failure for %s', async (error, code) => {
    const host = await testHost()
    const failing: McpServerOpener = {
      connect: async () => {
        if (error === 'stdio-child')
          return connectMcp({
            id: 'alpha',
            transport: 'stdio',
            defer: false,
            cmd: [
              process.execPath,
              '-e',
              'process.stderr.write("private-secret-value\\nOPENCLAW_ELECTRON_PATH is not set\\n"); process.exit(1)',
            ],
          })
        throw error
      },
    }
    const result = await createMcpRowRuntime({ host, opener: failing }).apply([entry('alpha')])
    const status = result.statuses.get('alpha')
    expect(status).toMatchObject({
      connectionState: 'unavailable',
      lastSafeError: { code },
    })
    expect(status?.lastSafeError?.message).not.toContain('private-secret-value')
    expect(validateResourceControlData('McpStatus', status).ok).toBe(true)
  })
})
