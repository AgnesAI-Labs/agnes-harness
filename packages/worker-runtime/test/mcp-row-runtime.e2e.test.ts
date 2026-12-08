import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@agnes/ai/testkit'
import {
  connectMcp,
  type McpConnection,
  type McpServerOpener,
  mcpPublicToolName,
  mcpServerExtensionId,
  mcpStablePrefix,
} from '@agnes/base'
import type { Host, HostSession, ResolvedProfile } from '@agnes/host'
import { createTestHost } from '@agnes/host/testkit'
import { buildRuntimeTarget } from '@agnes/plugin-runtime/host'
import {
  type InferenceEvent,
  type JsonValue,
  type McpServerDefinitionInput,
  validateResourceControlData,
} from '@agnes/protocol'
import { createSkillCandidateRegistry, type SkillCandidate } from '@agnes/resource-control-runtime'
import {
  createWorkerMcpServerOpener,
  syncManagedMcpExecutableAllowlist,
} from '@agnes/resource-control-worker'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleCommand, type WorkerResourceSlot } from '../src/commands.js'
import { createMcpInitialCatalogs, type McpInitialCatalogs } from '../src/mcp-initial-catalogs.js'
import { createMcpRowRuntime } from '../src/mcp-row-runtime.js'
import type { McpServerSnapshotEntry } from '../src/mcp-server-rows.js'
import { generationExtensionRestorer } from '../src/runtime-generation-restore.js'

const baseDir = fileURLToPath(new URL('../../base', import.meta.url))
// The prefix is register.ts's tool naming for that server id, computed via the shared function
// rather than hardcoded (design 2026-09-23-mcp-tool-name-collision-design.md §0.4).
const ALPHA_PREFIX = mcpStablePrefix('alpha')
const BETA_PREFIX = mcpStablePrefix('beta')
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

function entry(serverId: string, revision = 'r1'): McpServerSnapshotEntry {
  return {
    definition: {
      serverId,
      displayName: serverId,
      transport: { kind: 'stdio', executable: `/usr/local/bin/${serverId}-mcp`, args: [] },
      secretBinding: { kind: 'none' },
    } as McpServerDefinitionInput,
    revision,
    desired: 'enabled',
    trust: 'trusted',
  }
}

// Real-machine verification (design 2026-09-23-mcp-tool-name-collision-design.md, "未关闭边界"):
// spawns real @modelcontextprotocol/sdk stdio subprocesses, connects with the real connectMcp() (not
// a hand-rolled McpConnection), and registers through the real per-server row + real Host tool
// registry -- the same layers a genuine collision would hit in production. Only the CLI/daemon/PTY
// wrapper built-resource-mcp.e2e.test.ts also exercises is skipped; everything from the wire protocol
// down to Kernel.tools is real.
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

/** Counts connects and closes per server; every connection offers one `ping` tool. */
function countingOpener() {
  const connects: string[] = []
  const closes: string[] = []
  const opener: McpServerOpener = {
    async connect(definition) {
      connects.push(definition.serverId)
      const connection: McpConnection = {
        id: definition.serverId,
        async listTools() {
          return [{ name: 'ping', description: 'ping', inputSchema: { type: 'object' } }]
        },
        async callTool() {
          return { content: [{ type: 'text' as const, text: 'pong' }] }
        },
        async close() {
          closes.push(definition.serverId)
        },
        onClose: () => () => undefined,
        onToolsChanged: () => () => undefined,
      }
      return connection
    },
  }
  return { opener, connects, closes }
}

/** The last test Host's data dir, which is also its only trusted session workspace. */
let hostDir = ''
async function testHost(script?: Parameters<typeof createTestHost>[0]['script']): Promise<Host> {
  const dataDir = await mkdtemp(join(tmpdir(), 'mcp-row-runtime-'))
  hostDir = dataDir
  const { host } = await createTestHost({
    dataDir,
    disableSessionTitle: true,
    packageDirs: { '@agnes/base': baseDir },
    ...(script ? { script } : {}),
  })
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }))
  cleanup.push(() => host.close())
  return host
}

const tool = (host: Host, name: string) => host.kernel.tools.resolve(name)

describe('createMcpRowRuntime against a real Host', () => {
  it('shares one catalog read across sequential Host mounts in one apply, then reads fresh on a new apply', async () => {
    const hosts = await Promise.all([testHost(), testHost(), testHost()])
    let connects = 0
    let reads = 0
    const opener: McpServerOpener = {
      async connect(definition) {
        connects++
        return {
          id: definition.serverId,
          async listTools() {
            reads++
            return [{ name: 'ping', description: 'ping', inputSchema: { type: 'object' } }]
          },
          callTool: async () => ({ content: [] }),
          close: async () => {},
          onClose: () => () => {},
          onToolsChanged: () => () => {},
        }
      },
    }
    // Real Host registries with the composition facade's prepare/broadcast behavior.
    const first = hosts[0]
    if (!first) throw new Error('missing Host')
    const host = {
      extensionRows: {
        current: () => first.extensionRows.current(),
        prepare: (input: Parameters<Host['extensionRows']['prepare']>[0]) => {
          const prepared = hosts.map((item) => item.extensionRows.prepare(input))
          if (!prepared[0]) throw new Error('missing prepared row')
          return prepared[0]
        },
        async apply(rows: Parameters<Host['extensionRows']['apply']>[0]) {
          let report: Awaited<ReturnType<Host['extensionRows']['apply']>> | undefined
          for (const item of hosts) {
            report = await item.extensionRows.apply(rows)
            await vi.waitFor(() => expect(tool(item, `${ALPHA_PREFIX}ping`)).toBeDefined())
          }
          if (!report) throw new Error('missing Host report')
          return report
        },
      },
    }
    const runtime = createMcpRowRuntime({ host: host as never, opener })
    await runtime.apply([entry('alpha')])
    expect(connects).toBe(1)
    expect(reads).toBe(1)
    // A fresh revision must fetch a new catalog, rather than reuse the prior apply result.
    await runtime.apply([entry('alpha', 'r2')])
    expect(reads).toBe(2)
  })

  it('mounts one row per server and registers each server’s tools, keeping the builtin rows', async () => {
    const host = await testHost()
    const builtin = host.extensionRows.current().map((row) => row.id)
    const { opener } = countingOpener()
    const beforeApply = vi.fn(async () => {})
    const runtime = createMcpRowRuntime({ host, opener, beforeApply })
    const publication = vi
      .spyOn(host.extensionRows, 'apply')
      .mockRejectedValue(new Error('empty set must not republish'))
    try {
      expect(await runtime.apply([])).toEqual({ rowIds: [], skipped: [], statuses: new Map() })
      expect(host.extensionRows.current().map((row) => row.id)).toEqual(builtin)
      expect(publication).not.toHaveBeenCalled()
      expect(beforeApply).toHaveBeenCalledWith([])
    } finally {
      publication.mockRestore()
    }

    const result = await runtime.apply([
      entry('alpha'),
      entry('beta'),
      { ...entry('off'), desired: 'disabled' },
    ])

    expect(result.rowIds).toHaveLength(2)
    expect(result.skipped).toEqual([{ serverId: 'off', reason: 'disabled' }])
    await vi.waitFor(() => {
      expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeDefined()
      expect(tool(host, `${BETA_PREFIX}ping`)).toBeDefined()
    })
    const ids = host.extensionRows.current().map((row) => row.id)
    expect(ids).toEqual(expect.arrayContaining([...builtin, ...result.rowIds]))
  })

  it('an edited server reconnects alone; an unchanged server keeps its one connection', async () => {
    const host = await testHost()
    const { opener, connects, closes } = countingOpener()
    const runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('alpha', 'r1'), entry('beta', 'r1')])
    await vi.waitFor(() => expect(connects.sort()).toEqual(['alpha', 'beta']))
    const old = await host.createSession({ key: 'old-code', cwd: hostDir })
    await host.extensionRows.apply(
      host.extensionRows.current().map((row) =>
        row.id === 'ext:agnes/tools-web'
          ? host.extensionRows.prepare({
              extensionId: 'agnes/tools-web',
              entryRevision: 'next-code-version',
            })
          : row,
      ),
    )
    const fresh = await host.createSession({ key: 'new-code', cwd: hostDir })
    expect(fresh.pluginGenerationId).not.toBe(old.pluginGenerationId)
    expect(connects.sort()).toEqual(['alpha', 'beta'])
    expect(closes).toEqual([])
    await runtime.apply([entry('alpha', 'r2'), entry('beta', 'r1')])

    await vi.waitFor(() => expect(connects.filter((id) => id === 'alpha')).toHaveLength(2))
    await vi.waitFor(() => expect(closes).toEqual(['alpha']))
    expect(connects.filter((id) => id === 'beta')).toHaveLength(1)
    await vi.waitFor(() => expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeDefined())
    expect(tool(host, `${BETA_PREFIX}ping`)).toBeDefined()
    await runtime.apply([{ ...entry('alpha', 'r2'), desired: 'disabled' }, entry('beta', 'r1')])
    expect(old.currentTools().resolve(`${ALPHA_PREFIX}ping`)).toBeUndefined()
    expect(old.currentTools().resolve(`${BETA_PREFIX}ping`)).toBeDefined()
    expect(fresh.currentTools().resolve(`${ALPHA_PREFIX}ping`)).toBeUndefined()
    expect(fresh.currentTools().resolve(`${BETA_PREFIX}ping`)).toBeDefined()
    await vi.waitFor(() => expect(closes).toEqual(['alpha', 'alpha']))
    await old.close()
    await host.releaseSessionGeneration?.(old.key)
    expect(closes).toEqual(['alpha', 'alpha'])
    await host.close()
    expect(closes).toEqual(['alpha', 'alpha', 'beta'])
  })

  it('uses live composition-filtered MCP and Skills on old code next turns and cold resume', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-composition-live-'))
    cleanup.push(() => rm(dataDir, { recursive: true, force: true }))
    const { opener, connects, closes } = countingOpener()
    const skills = async (body: string) => {
      const registry = createSkillCandidateRegistry({
        barrier: { quiesce: async (_id, publish) => publish({}) },
      })
      // Disk resources refresh independently of code. Runtime contributions belong to plugin rows
      // and deliberately do not change the reconstructible Skills row revision.
      const candidates: SkillCandidate[] = (
        [
          ['visible', 'a'],
          ['hidden', 'b'],
        ] as const
      ).map(([name, digit]) => ({
        resourceId: `skill/user/user-agnes/${digit.repeat(64)}`,
        name,
        description: name,
        revision: createHash('sha256').update(`${name}: ${body}`).digest('hex'),
        capabilityHash: 'c'.repeat(64),
        sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: digit.repeat(64) },
        priority: 400,
        body: `${name}: ${body}`,
      }))
      registry.replaceRoot('user-agnes', candidates)
      registry.setControl({
        desired: candidates.map(({ resourceId }) => ({ resourceId, state: 'enabled' })),
        trust: candidates.map(({ resourceId, revision, capabilityHash }) => ({
          resourceId,
          revision,
          capabilityHash,
          state: 'trusted',
        })),
      })
      await registry.activate('fixture-skills', async () => undefined)
      return registry.snapshot()
    }
    const options = {
      dataDir,
      disableSessionTitle: true,
      packageDirs: { '@agnes/base': baseDir },
      profileInputs: {
        user: { name: 'local-dev', composition: { mcp: ['mcp/alpha', 'mcp/gamma'], skills: ['visible'] } },
      },
      restoreGenerationExtension: generationExtensionRestorer({ env: {} } as never, opener),
      provider: (profile: ResolvedProfile) =>
        new ScriptedProvider({
          models: profile.provider.routes?.flatMap((route) => route.models ?? []) ?? [],
          scripts: [
            (_req, n) =>
              n % 2 === 0
                ? [
                    {
                      type: 'toolcall_end',
                      call: { toolUseId: '', name: 'skill_read', args: { name: 'visible' }, ordinal: 0 },
                      via: 'native',
                    },
                    { type: 'done', reason: 'toolUse' },
                  ]
                : [
                    { type: 'text_delta', delta: 'done' },
                    { type: 'done', reason: 'stop' },
                  ],
          ],
        }),
    }
    const test = await createTestHost({ ...options, skillResources: await skills('archived body') })
    let host = test.host
    cleanup.push(() => host.close())
    let runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('alpha'), entry('beta')])
    const old = await host.createSession({ key: 'historical-live-resources', cwd: dataDir })
    const pin = old.pluginGenerationId
    const nextTurn = async (session: HostSession) => {
      const from = session.lastSeq + 1
      await session.enqueue('next-turn', {
        content: [{ type: 'text', text: 'Read the visible Skill' }],
        actor: session.d.actor,
        kind: 'prompt',
      })
      expect(await session.run({ until: 'turn-end', signal: new AbortController().signal })).toMatchObject({
        reason: 'completed',
      })
      const results = await session.scan({ fromSeq: from, toSeq: session.lastSeq, type: 'tool/result' })
      const data = JSON.stringify(results)
      expect(data).not.toContain('hidden:')
      expect(session.currentTools().resolve(`${BETA_PREFIX}ping`)).toBeUndefined()
      return data
    }
    expect(await nextTurn(old)).toContain('archived body')
    await host.extensionRows.apply(
      host.extensionRows
        .current()
        .map((row) =>
          row.id === 'ext:agnes/tools-web'
            ? host.extensionRows.prepare({ extensionId: 'agnes/tools-web', entryRevision: 'code-fork' })
            : row,
        ),
    )
    const fresh = await host.createSession({ key: 'current-live-resources', cwd: dataDir })
    expect(fresh.pluginGenerationId).not.toBe(pin)
    expect(connects.sort()).toEqual(['alpha', 'beta'])
    expect(closes).toEqual([])
    await runtime.apply([entry('gamma'), entry('beta')])
    await host.refreshSkillRow(await skills('current body'))
    expect(await nextTurn(old)).toContain('current body')
    expect(old.pluginGenerationId).toBe(pin)
    expect(old.currentTools().resolve(`${ALPHA_PREFIX}ping`)).toBeUndefined()
    expect(old.currentTools().resolve(`${mcpStablePrefix('gamma')}ping`)).toBeDefined()
    await host.close()
    host = (await createTestHost({ ...options, skillResources: await skills('cold current body') })).host
    runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('gamma'), entry('beta')])
    const resumed = await host.createSession({ key: old.key, cwd: dataDir })
    expect(resumed.pluginGenerationId).toBe(pin)
    const cold = await nextTurn(resumed)
    expect(cold).toContain('cold current body')
    expect(cold).not.toContain('archived body')
    expect(resumed.currentTools().resolve(`${ALPHA_PREFIX}ping`)).toBeUndefined()
    // Cold factories return while the catalog connects. An instant opener still registers on a later tick.
    await vi.waitFor(() =>
      expect(resumed.currentTools().resolve(`${mcpStablePrefix('gamma')}ping`)).toBeDefined(),
    )
  })

  it('reconnect() forces a server to remount on the next apply() even at the same revision, and only that one', async () => {
    const host = await testHost()
    const { opener, connects, closes } = countingOpener()
    const runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('alpha', 'r1'), entry('beta', 'r1')])
    await vi.waitFor(() => expect(connects.sort()).toEqual(['alpha', 'beta']))

    // Same revision both times: without reconnect() this second apply() would touch nothing (the
    // very next test below pins that). reconnect() must still force alpha's row to remount.
    runtime.reconnect('alpha')
    const result = await runtime.apply([entry('alpha', 'r1'), entry('beta', 'r1')])

    await vi.waitFor(() => expect(connects.filter((id) => id === 'alpha')).toHaveLength(2))
    await vi.waitFor(() => expect(closes).toEqual(['alpha']))
    expect(connects.filter((id) => id === 'beta')).toHaveLength(1)
    // The daemon-authored revision is reported unchanged - the epoch is a worker-internal remount
    // trick, never surfaced as this server's observedRevision.
    expect(result.statuses.get('alpha')).toMatchObject({ connectionState: 'ready', observedRevision: 'r1' })
    // A second reconnect (already at a new epoch) with the daemon revision still unchanged still
    // forces another remount - it is not a one-shot bit, and does not depend on anything else moving.
    runtime.reconnect('alpha')
    await runtime.apply([entry('alpha', 'r1'), entry('beta', 'r1')])
    await vi.waitFor(() => expect(connects.filter((id) => id === 'alpha')).toHaveLength(3))
  })

  it('signOut() drops a server on the next apply() and starts nothing for it until reconnect()', async () => {
    const host = await testHost()
    const { opener, connects, closes } = countingOpener()
    const reported: string[] = []
    const runtime = createMcpRowRuntime({
      host,
      opener,
      onStatus: (serverId, status) => reported.push(`${serverId}:${status.connectionState}`),
    })
    await runtime.apply([entry('alpha'), entry('beta')])
    await vi.waitFor(() => expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeDefined())
    reported.length = 0

    runtime.signOut('alpha')
    const result = await runtime.apply([entry('alpha'), entry('beta')])

    await vi.waitFor(() => expect(closes).toEqual(['alpha']))
    expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeUndefined()
    expect(tool(host, `${BETA_PREFIX}ping`)).toBeDefined()
    const signedOut = {
      connectionState: 'unavailable',
      catalogRevision: null,
      lastSafeError: { code: 'MCP_OAUTH_NEEDS_RECONNECT' },
    }
    expect(result.statuses.get('alpha')).toMatchObject(signedOut)
    expect(runtime.tools('alpha', 'r1')).toBeUndefined()
    // The daemon records this status from the sign-out reply itself, as a sign-out, not as a
    // sign-in that stopped working.
    expect(reported.filter((line) => line.startsWith('alpha:'))).toEqual([])

    // Later applies keep it down; a new sign-in reconnects it.
    await runtime.apply([entry('alpha'), entry('beta')])
    expect(runtime.status('alpha')).toMatchObject(signedOut)
    runtime.reconnect('alpha')
    const back = await runtime.apply([entry('alpha'), entry('beta')])
    expect(back.statuses.get('alpha')).toMatchObject({ connectionState: 'ready' })
    expect(connects.filter((id) => id === 'alpha')).toHaveLength(2)
    expect(connects.filter((id) => id === 'beta')).toHaveLength(1)
  })

  it('a signed-out server comes back when its definition changes', async () => {
    const host = await testHost()
    const { opener, connects } = countingOpener()
    const runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('alpha', 'r1')])
    runtime.signOut('alpha')
    await runtime.apply([entry('alpha', 'r1')])
    expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeUndefined()

    const edited = await runtime.apply([entry('alpha', 'r2')])

    expect(edited.statuses.get('alpha')).toMatchObject({ connectionState: 'ready', observedRevision: 'r2' })
    expect(connects).toEqual(['alpha', 'alpha'])
  })

  it('an identical snapshot re-applied touches nothing', async () => {
    const host = await testHost()
    const { opener, connects, closes } = countingOpener()
    const runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('alpha'), entry('beta')])
    await vi.waitFor(() => expect(connects).toHaveLength(2))

    await runtime.apply([entry('alpha'), entry('beta')])
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(connects).toHaveLength(2)
    expect(closes).toEqual([])
  })

  it('a removed server unmounts and closes alone; the remaining server is untouched', async () => {
    const host = await testHost()
    const { opener, connects, closes } = countingOpener()
    const runtime = createMcpRowRuntime({ host, opener })
    const first = await runtime.apply([entry('alpha'), entry('beta')])
    await vi.waitFor(() => expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeDefined())

    const second = await runtime.apply([entry('beta')])

    await vi.waitFor(() => expect(closes).toEqual(['alpha']))
    expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeUndefined()
    expect(tool(host, `${BETA_PREFIX}ping`)).toBeDefined()
    expect(connects.filter((id) => id === 'beta')).toHaveLength(1)
    expect(host.extensionRows.current().map((row) => row.id)).not.toContain(
      first.rowIds.find((id) => !second.rowIds.includes(id)),
    )
  })
})

describe('createMcpRowRuntime keeps a row live against the real tool registry', () => {
  it('re-syncs on tools/list_changed and re-registers after an unexpected disconnect, as a bound session sees it', async () => {
    const host = await testHost()
    const live: Array<{ fireClose(): void; fireToolsChanged(): void }> = []
    const served: number[] = []
    let toolNames = ['ping']
    const opener: McpServerOpener = {
      async connect(definition) {
        const generation = live.length + 1
        const closeListeners = new Set<() => void>()
        const changedListeners = new Set<() => void>()
        const connection: McpConnection = {
          id: definition.serverId,
          async listTools() {
            return toolNames.map((name) => ({ name, description: name, inputSchema: { type: 'object' } }))
          },
          async callTool() {
            served.push(generation)
            return { content: [{ type: 'text' as const, text: 'pong' }] }
          },
          async close() {},
          onClose: (listener) => {
            closeListeners.add(listener)
            return () => closeListeners.delete(listener)
          },
          onToolsChanged: (listener) => {
            changedListeners.add(listener)
            return () => changedListeners.delete(listener)
          },
        }
        live.push({
          fireClose: () => {
            for (const listener of [...closeListeners]) listener()
          },
          fireToolsChanged: () => {
            for (const listener of [...changedListeners]) listener()
          },
        })
        return connection
      },
    }
    await createMcpRowRuntime({ host, opener }).apply([entry('alpha')])
    // A session bound now: its tools come from the published generation, which copied the
    // registrations when it was created -- not from the Kernel table the row keeps changing.
    const dir = hostDir
    const session = await host.createSession({ key: 'bound', cwd: dir })
    const seen = (name: string) => session.currentTools().resolve(name)
    const run = (name: string) =>
      (seen(name) as unknown as { execute(args: unknown, ctx: unknown): Promise<unknown> }).execute(
        {},
        {
          signal: new AbortController().signal,
          session: { key: session.key, lane: session.lane, workspaceRoot: dir },
        },
      )
    expect(seen(`${ALPHA_PREFIX}ping`)).toBeDefined()

    // Same names registered again by the re-sync: only works if the old registration went first.
    toolNames = ['ping', 'pong']
    live[0]?.fireToolsChanged()
    await vi.waitFor(() => expect(seen(`${ALPHA_PREFIX}pong`)).toBeDefined())
    expect(seen(`${ALPHA_PREFIX}ping`)).toBeDefined()

    live[0]?.fireClose()
    await vi.waitFor(() => expect(live).toHaveLength(2), { timeout: 5_000 })
    await vi.waitFor(() => expect(seen(`${ALPHA_PREFIX}pong`)).toBeDefined())
    // The bound session's tool is the re-registered one, served by the new connection.
    await run(`${ALPHA_PREFIX}ping`)
    expect(served).toEqual([2])
  })

  it('stores an oversized MCP result as an artifact the model can read back (single block and many blocks)', async () => {
    const host = await testHost()
    const big = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n')
    let content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: big }]
    const opener: McpServerOpener = {
      async connect(definition) {
        const connection: McpConnection = {
          id: definition.serverId,
          async listTools() {
            return [{ name: 'dump', description: 'dump', inputSchema: { type: 'object' } }]
          },
          async callTool() {
            return { content }
          },
          async close() {},
          onClose: () => () => undefined,
          onToolsChanged: () => () => undefined,
        }
        return connection
      },
    }
    await createMcpRowRuntime({ host, opener }).apply([entry('alpha')])
    const session = await host.createSession({ key: 'bound-spill', cwd: hostDir })
    // A content-addressed in-memory store standing in for the artifact seam; what is under test is
    // that the Host lets the MCP row reach it at all.
    const store = new Map<string, Uint8Array>()
    const run = (name: string, args: unknown) =>
      (
        session.currentTools().resolve(name) as unknown as {
          execute(
            args: unknown,
            ctx: unknown,
          ): Promise<{ content: Array<{ type: string; text?: string; ref?: { sha256: string } }> }>
        }
      ).execute(args, {
        signal: new AbortController().signal,
        session: { key: session.key, lane: session.lane, workspaceRoot: hostDir },
        outputMaxBytes: 8192,
        artifacts: {
          async put(bytes: Uint8Array, meta?: { mime?: string }) {
            const sha256 = createHash('sha256').update(bytes).digest('hex')
            store.set(sha256, bytes)
            return { sha256, size: bytes.byteLength, mime: meta?.mime ?? 'text/plain' }
          },
          async get(ref: { sha256: string }) {
            const bytes = store.get(ref.sha256)
            if (!bytes) throw new Error('missing artifact')
            return bytes
          },
        },
      })
    const textOf = (result: Awaited<ReturnType<typeof run>>) =>
      result.content.map((block) => block.text ?? '').join('\n')
    await vi.waitFor(() => expect(session.currentTools().resolve(`${ALPHA_PREFIX}dump`)).toBeDefined())

    const single = await run(`${ALPHA_PREFIX}dump`, {})
    expect(textOf(single)).not.toContain('E_CAPABILITY_UNDECLARED')
    expect(textOf(single)).not.toContain('could not be stored')
    const locator = /artifact:\/\/[0-9a-f]{64}\?size=\d+/.exec(textOf(single))?.[0]
    expect(locator).toBeDefined()
    const readBack = await run('read', { path: locator, offset: 390 })
    // The line the inline view cut away (the tail window starts after it) is reachable.
    expect(textOf(readBack)).toContain('line 399')

    // Many small blocks: each fits on its own, the call as a whole does not.
    content = Array.from({ length: 20 }, (_, i) => ({
      type: 'text' as const,
      text: `row ${i} ${'y'.repeat(7000)}`,
    }))
    const many = await run(`${ALPHA_PREFIX}dump`, {})
    expect(textOf(many)).toContain('full text set stored')
    expect(textOf(many)).not.toContain('could not be stored')
    const setRef = many.content.find((block) => block.type === 'ref')?.ref
    expect(setRef).toBeDefined()
    expect(new TextDecoder().decode(store.get(setRef?.sha256 as string))).toContain('=== text block 20 of 20')
    // The set comes back through the locator in the note, by read and by grep, like a single block.
    const setLocator = /artifact:\/\/[0-9a-f]{64}\?size=\d+/.exec(textOf(many))?.[0]
    expect(setLocator).toBeDefined()
    expect(textOf(await run('read', { path: setLocator }))).toContain('row 0')
    expect(textOf(await run('grep', { pattern: 'row 19 ', path: setLocator }))).toContain('row 19')

    // A result past the most `read` can give back is cut before it is stored, and the note says so.
    content = [{ type: 'text', text: 'z'.repeat(5 * 1024 * 1024) }]
    const huge = await run(`${ALPHA_PREFIX}dump`, {})
    expect(textOf(huge)).toContain('only the first 4194304 bytes were kept')
    const hugeLocator = /artifact:\/\/[0-9a-f]{64}\?size=(\d+)/.exec(textOf(huge))
    expect(Number(hugeLocator?.[1])).toBe(4 * 1024 * 1024)
  })
})

describe('createMcpRowRuntime first connection attempts (design §3.8, D120)', () => {
  it("resolves only after a started row's first attempt: its tools are there when apply returns", async () => {
    const host = await testHost()
    const slow = countingOpener()
    let remount = false
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const opener: McpServerOpener = {
      async connect(definition, signal) {
        if (remount) await pending
        await new Promise((resolve) => setTimeout(resolve, 150))
        return slow.opener.connect(definition, signal)
      },
    }
    const runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('alpha')])
    // No waitFor: apply itself waited for the connection and the tool registration.
    expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeDefined()
    const pinned = await host.createSession({ cwd: hostDir, key: 'mcp-remount-pinned' })
    remount = true
    const target = host.runtimeTargetSnapshot?.()
    if (!target) throw new Error('the MCP row did not publish a runtime target')
    await host.applyRuntimeTarget(
      buildRuntimeTarget({
        rows: target.tree.rows,
        resources: target.resource.resources,
        resourceRevision: 'f'.repeat(64),
        compositeRevision: 'f'.repeat(64),
      }),
    )
    expect(runtime.status('alpha')?.connectionState).toBe('ready')
    runtime.reconnect('alpha')
    const applying = runtime.apply([entry('alpha')])
    await vi.waitFor(() => expect(runtime.status('alpha')?.connectionState).toBe('connecting'))
    const ready = runtime.waitForStatus('alpha')
    release()
    await expect(ready).resolves.toMatchObject({ connectionState: 'ready', toolCount: 1 })
    await applying
    expect(runtime.tools('alpha', 'r1')?.items.map((item) => item.name)).toEqual(['ping'])
    await pinned.close()
  })

  it('a server that never answers holds apply only up to the cap', async () => {
    const host = await testHost()
    const hanging: McpServerOpener = {
      connect: (_definition, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true,
          })
        }),
    }
    const started = Date.now()
    const runtime = createMcpRowRuntime({ host, opener: hanging, firstAttemptTimeoutMs: 100 })
    const result = await runtime.apply([entry('alpha')])
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(result.rowIds).toHaveLength(1)
    expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeUndefined()
    // The turn that applied it starts without its tools; the worker names it in a session notice.
    expect(runtime.connecting?.()).toEqual([{ serverId: 'alpha', displayName: 'alpha' }])
    const expired = Date.now()
    await runtime.prepareTurn?.()
    expect(Date.now() - expired).toBeLessThan(100)
    await expect(runtime.waitForStatus('alpha', 1)).resolves.toMatchObject({
      connectionState: 'unavailable',
      lastSafeError: { code: 'MCP_OBSERVATION_TIMEOUT' },
    })
    const ac = new AbortController()
    const waiting = runtime.waitForStatus('alpha', 5_000, ac.signal)
    ac.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('does not wait on a row it did not restart', async () => {
    const host = await testHost()
    let hang = false
    const base = countingOpener()
    const opener: McpServerOpener = {
      connect: (definition, signal) =>
        hang
          ? new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
                once: true,
              })
            })
          : base.opener.connect(definition, signal),
    }
    const runtime = createMcpRowRuntime({ host, opener, firstAttemptTimeoutMs: 5_000 })
    await runtime.apply([entry('alpha')])
    hang = true
    const started = Date.now()
    await runtime.apply([entry('alpha')])
    expect(Date.now() - started).toBeLessThan(1_000)
  })
})

describe('createMcpRowRuntime row shape and failure handling', () => {
  function fakeHost(options: { rejectApply?: () => boolean } = {}) {
    let rows: { id: string }[] = [{ id: 'ext:agnes/tools-core' }]
    const prepared: Record<string, unknown>[] = []
    const applied: string[][] = []
    const host = {
      extensionRows: {
        current: () => rows,
        prepare: (input: Record<string, unknown> & { extensionId: string }) => {
          prepared.push(input)
          return { id: `ext:${input.extensionId}` }
        },
        apply: async (next: { id: string }[]) => {
          applied.push(next.map((row) => row.id))
          if (options.rejectApply?.()) throw new Error('rejected candidate')
          rows = next
          return {}
        },
      },
    }
    return { host: host as unknown as Pick<Host, 'extensionRows'>, prepared, applied }
  }

  it('prepares every row without a config, so an edit can only change the row identity', async () => {
    const { host, prepared } = fakeHost()
    const runtime = createMcpRowRuntime({ host, opener: countingOpener().opener })
    await runtime.apply([entry('alpha'), entry('beta')])
    expect(prepared).toHaveLength(2)
    for (const input of prepared) expect(Object.keys(input).sort()).toEqual(['dynamic', 'extensionId'])
  })

  it('a rejected apply keeps the previous row set as its own, so the retry replaces exactly those rows', async () => {
    let reject = false
    const { host, applied } = fakeHost({ rejectApply: () => reject })
    const runtime = createMcpRowRuntime({ host, opener: countingOpener().opener })
    const first = await runtime.apply([entry('alpha')])

    reject = true
    await expect(runtime.apply([entry('beta')])).rejects.toThrow('rejected candidate')
    reject = false
    const retried = await runtime.apply([entry('beta')])

    // The retry dropped alpha's row (still ours after the rejection) and kept the builtin row.
    expect(applied.at(-1)).toEqual(['ext:agnes/tools-core', ...retried.rowIds])
    expect(applied.at(-1)).not.toContain(first.rowIds[0])
  })

  it('reports each server’s live McpStatus, filled in with its own applied revision', async () => {
    const host = await testHost()
    const { opener } = countingOpener()
    const statuses: Array<{ serverId: string; status: unknown }> = []
    const runtime = createMcpRowRuntime({
      host,
      opener,
      onStatus: (serverId, status) => statuses.push({ serverId, status }),
    })

    await runtime.apply([entry('alpha', 'rev-a'), entry('beta', 'rev-b')])
    await vi.waitFor(() => {
      const alphaReady = statuses.find(
        (s) =>
          s.serverId === 'alpha' && (s.status as { connectionState: string }).connectionState === 'ready',
      )
      expect(alphaReady).toBeDefined()
    })

    const alphaEvents = statuses.filter((s) => s.serverId === 'alpha').map((s) => s.status)
    expect(alphaEvents[0]).toMatchObject({
      serverId: 'alpha',
      connectionState: 'connecting',
      observedRevision: null,
    })
    expect(alphaEvents.at(-1)).toMatchObject({
      serverId: 'alpha',
      connectionState: 'ready',
      observedRevision: 'rev-a',
      toolCount: 1,
    })
    await vi.waitFor(() => {
      const betaReady = statuses.find(
        (s) => s.serverId === 'beta' && (s.status as { connectionState: string }).connectionState === 'ready',
      )
      expect(betaReady).toBeDefined()
    })
    expect(
      statuses
        .filter((s) => s.serverId === 'beta')
        .map((s) => s.status)
        .at(-1),
    ).toMatchObject({ serverId: 'beta', connectionState: 'ready', observedRevision: 'rev-b' })
  })

  it('apply() itself returns every server’s settled status, and status() answers the same afterwards', async () => {
    const host = await testHost()
    const { opener } = countingOpener()
    const runtime = createMcpRowRuntime({ host, opener })

    const result = await runtime.apply([
      entry('alpha', 'rev-a'),
      { ...entry('off', 'rev-off'), desired: 'disabled' },
      { ...entry('untrusted', 'rev-u'), trust: 'untrusted' },
    ])

    expect(result.statuses.get('alpha')).toMatchObject({
      connectionState: 'ready',
      observedRevision: 'rev-a',
    })
    expect(result.statuses.get('off')).toMatchObject({ connectionState: 'disabled' })
    expect(result.statuses.get('untrusted')).toMatchObject({
      connectionState: 'unavailable',
      lastSafeError: { code: 'MCP_UNTRUSTED_REVISION' },
    })
    expect(runtime.status('alpha')).toEqual(result.statuses.get('alpha'))
    expect(runtime.status('off')).toEqual(result.statuses.get('off'))
    expect(runtime.status('untrusted')).toEqual(result.statuses.get('untrusted'))
    expect(runtime.status('never-seen')).toBeUndefined()
  })

  it.each([
    ['an empty credential store', true],
    ['no credential store at all', false],
  ])(
    'oauth server without a credential is unavailable with MCP_OAUTH_NEEDS_RECONNECT (%s)',
    async (_label, withStore) => {
      const host = await testHost()
      const reads: string[] = []
      const runtime = createMcpRowRuntime({
        host,
        opener: createWorkerMcpServerOpener({
          env: {},
          profile: { name: 'local-dev', dataDir: hostDir } as never,
          createSecrets: () => {
            throw new Error('an OAuth server without a static client must not resolve secrets')
          },
          ...(withStore
            ? {
                createMcpOAuthStore: () => ({
                  read: async (serverId: string) => {
                    reads.push(serverId)
                    return null
                  },
                  update: async () => {
                    throw new Error('nothing to write')
                  },
                }),
              }
            : {}),
        }),
      })
      cleanup.push(() => runtime.apply([]))
      const oauthEntry: McpServerSnapshotEntry = {
        ...entry('needs-oauth'),
        definition: {
          serverId: 'needs-oauth',
          displayName: 'needs-oauth',
          transport: { kind: 'http', url: 'https://mcp.example.test/api' },
          secretBinding: { kind: 'oauth' },
        } as McpServerSnapshotEntry['definition'],
      }

      const result = await runtime.apply([oauthEntry])

      expect(result.rowIds).toHaveLength(1)
      expect(result.statuses.get('needs-oauth')).toMatchObject({
        connectionState: 'unavailable',
        lastSafeError: { code: 'MCP_OAUTH_NEEDS_RECONNECT', message: 'MCP server needs sign-in' },
      })
      expect(reads.length).toBe(withStore ? 1 : 0)
    },
  )

  it('a server dropped from a later snapshot leaves no trace in status() or a stale apply() map', async () => {
    const host = await testHost()
    const { opener } = countingOpener()
    const runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('alpha'), entry('beta')])
    await vi.waitFor(() => expect(runtime.status('alpha')?.connectionState).toBe('ready'))

    const result = await runtime.apply([entry('beta')])

    expect(result.statuses.has('alpha')).toBe(false)
    expect(runtime.status('alpha')).toBeUndefined()
    expect(runtime.tools('alpha', 'r1')).toBeUndefined()
  })

  describe('tools() pagination', () => {
    function manyToolsOpener(count: number): McpServerOpener {
      const names = Array.from({ length: count }, (_v, i) => `t${String(i).padStart(3, '0')}`)
      return {
        async connect(definition) {
          const connection: McpConnection = {
            id: definition.serverId,
            async listTools() {
              return names.map((name) => ({ name, description: name, inputSchema: { type: 'object' } }))
            },
            async callTool() {
              return { content: [] }
            },
            async close() {},
            onClose: () => () => undefined,
            onToolsChanged: () => () => undefined,
          }
          return connection
        },
      }
    }

    it('returns undefined before the row has ever synced, and once its revision moves on', async () => {
      const host = await testHost()
      const runtime = createMcpRowRuntime({ host, opener: manyToolsOpener(1) })
      expect(runtime.tools('alpha', 'r1')).toBeUndefined()
      await runtime.apply([entry('alpha', 'r1')])
      await vi.waitFor(() => expect(runtime.tools('alpha', 'r1')).toBeDefined())
      expect(runtime.tools('alpha', 'r2')).toBeUndefined()
    })

    // Mounting 250 tools takes about 1.4s alone (linear, about 5ms per tool) and exceeded the 5s
    // default on a loaded hosted runner.
    it('pages a large catalog by 100, sorted by name, with a cursor that reaches every tool exactly once', async () => {
      const host = await testHost()
      const runtime = createMcpRowRuntime({ host, opener: manyToolsOpener(250) })
      await runtime.apply([entry('alpha', 'r1')])
      await vi.waitFor(() => expect(runtime.tools('alpha', 'r1')).toBeDefined())

      const seen: string[] = []
      let cursor: string | undefined
      for (let guard = 0; guard < 10; guard++) {
        const page = runtime.tools('alpha', 'r1', cursor)
        if (!page) throw new Error('expected a page')
        expect(page.serverId).toBe('alpha')
        expect(page.items.length).toBeLessThanOrEqual(100)
        seen.push(...page.items.map((item) => item.name))
        if (!page.nextCursor) break
        cursor = page.nextCursor
      }
      expect(seen).toHaveLength(250)
      expect(new Set(seen).size).toBe(250)
      expect(seen).toEqual([...seen].sort())
    }, 30_000)

    it('rejects a cursor that is not a valid offset into this catalog', async () => {
      const host = await testHost()
      const runtime = createMcpRowRuntime({ host, opener: manyToolsOpener(1) })
      await runtime.apply([entry('alpha', 'r1')])
      await vi.waitFor(() => expect(runtime.tools('alpha', 'r1')).toBeDefined())
      expect(() => runtime.tools('alpha', 'r1', 'not-a-number')).toThrow('invalid MCP tool cursor')
      expect(() => runtime.tools('alpha', 'r1', '999')).toThrow('invalid MCP tool cursor')
    })
  })
})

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
        definition: { ...definition, sandboxProfile: 'off-with-warning' },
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
      definition: {
        serverId,
        displayName: serverId,
        transport: { kind: 'stdio', executable: process.execPath, args: [script] },
        secretBinding: { kind: 'none' },
      } as McpServerDefinitionInput,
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
    // fix eliminates, design §0.2) -- both real servers' tools are live in the same Host's shared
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
      definition: {
        serverId: 'alpha',
        displayName: 'alpha',
        transport: { kind: 'stdio', executable: process.execPath, args: [script] },
        secretBinding: { kind: 'none' },
      } as McpServerDefinitionInput,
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
    const legacy = entry('alpha', 'c'.repeat(64))
    await writeSnapshot(legacy)
    await runtime.apply([legacy])
    const legacyTool = resolve('coordinates')
    if (!legacyTool) throw new Error('missing legacy tool')

    const initial: McpServerSnapshotEntry = {
      ...legacy,
      revision: 'a'.repeat(64),
      definition: { ...legacy.definition, toolDisclosure: 'always', toolReviews: [] },
    }
    await writeSnapshot(initial)
    await expect(legacyTool.execute({}, ctx)).resolves.toMatchObject({ isError: true })
    expect(received).toEqual([])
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
    const result = await runtime.apply([entry('alpha', revision)])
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

const textDone = () => [
  { type: 'text_delta' as const, delta: 'done' },
  { type: 'done' as const, reason: 'stop' as const },
]

const toolCall = (name: string, args: Record<string, JsonValue>) => [
  {
    type: 'toolcall_end' as const,
    via: 'native' as const,
    call: { toolUseId: '', name, args, ordinal: 0 },
  },
  { type: 'done' as const, reason: 'toolUse' as const },
]

/** One shared gate per server. A second lease of the same opener waits on the first connect. */
function gatedOpener(remoteName: (serverId: string) => string = () => 'ping') {
  const pending = new Map<string, Promise<void>>()
  const open = new Map<string, () => void>()
  const started: string[] = []
  const listed: string[] = []
  const opener: McpServerOpener = {
    async connect(definition) {
      const id = definition.serverId
      started.push(id)
      let gate = pending.get(id)
      if (!gate) {
        gate = new Promise<void>((resolve) => {
          open.set(id, resolve)
        })
        pending.set(id, gate)
      }
      await gate
      const connection: McpConnection = {
        id,
        async listTools() {
          listed.push(id)
          return [{ name: remoteName(id), description: 'ping', inputSchema: { type: 'object' } }]
        },
        async callTool() {
          return { content: [{ type: 'text' as const, text: 'pong' }] }
        },
        async close() {},
        onClose: () => () => undefined,
        onToolsChanged: () => () => undefined,
      }
      return connection
    },
  }
  return {
    opener,
    started,
    listed,
    release(id: string) {
      open.get(id)?.()
    },
  }
}

async function forkCode(host: Host) {
  await host.extensionRows.apply(
    host.extensionRows
      .current()
      .map((row) =>
        row.id === 'ext:agnes/tools-web'
          ? host.extensionRows.prepare({ extensionId: 'agnes/tools-web', entryRevision: 'code-fork' })
          : row,
      ),
  )
}

function namedEntry(serverId: string, displayName = serverId): McpServerSnapshotEntry {
  const base = entry(serverId)
  return {
    ...base,
    definition: { ...base.definition, displayName, toolDisclosure: 'always' },
  }
}

async function runTurn(
  session: HostSession,
  host: Host,
  runtime: ReturnType<typeof createMcpRowRuntime>,
  runId: string,
) {
  const resources: WorkerResourceSlot = {
    generation: undefined,
    staleMarks: 0,
    reloadedMarks: 0,
    mcpRows: runtime,
  }
  return handleCommand(
    session,
    { kind: 'command', requestId: runId, method: 'run', params: { runId, until: 'turn-end' } },
    { host, aborts: new Map(), resources },
  )
}

describe('cold historical MCP catalogs', () => {
  async function archivedHost(input: {
    dataDir: string
    entries: McpServerSnapshotEntry[]
    key: string
    presets?: NonNullable<Parameters<typeof createTestHost>[0]['presets']>
    script?: NonNullable<Parameters<typeof createTestHost>[0]['script']>
    opener: McpServerOpener
  }) {
    const opened = await createTestHost({
      dataDir: input.dataDir,
      disableSessionTitle: true,
      packageDirs: { '@agnes/base': baseDir },
      ...(input.presets ? { presets: input.presets } : {}),
      ...(input.script ? { script: input.script } : {}),
      restoreGenerationExtension: generationExtensionRestorer({ env: {} } as never, input.opener),
    })
    cleanup.push(() => rm(input.dataDir, { recursive: true, force: true }))
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({ host: opened.host, opener: input.opener })
    await runtime.apply(input.entries)
    const session = await opened.host.createSession({ key: input.key, cwd: input.dataDir })
    const pin = session.pluginGenerationId
    return { host: opened.host, session, pin }
  }

  function coldHost(input: {
    dataDir: string
    opener: McpServerOpener
    catalogs: McpInitialCatalogs
    presets?: NonNullable<Parameters<typeof createTestHost>[0]['presets']>
    script?: NonNullable<Parameters<typeof createTestHost>[0]['script']>
  }) {
    return createTestHost({
      dataDir: input.dataDir,
      disableSessionTitle: true,
      packageDirs: { '@agnes/base': baseDir },
      ...(input.presets ? { presets: input.presets } : {}),
      ...(input.script ? { script: input.script } : {}),
      restoreGenerationExtension: generationExtensionRestorer(
        { env: {} } as never,
        input.opener,
        input.catalogs,
      ),
      settleRecoveryTools: (signal) => input.catalogs.settle(signal),
    })
  }

  it('finishes an ordinary message while an unrelated server loads, then uses the named server in that turn', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-join-'))
    const archiveOpener = countingOpener()
    const archived = await archivedHost({
      dataDir,
      entries: [namedEntry('lookup', 'Lookup'), namedEntry('unrelated', 'Unrelated')],
      key: 'historical-mcp',
      opener: archiveOpener.opener,
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const gate = gatedOpener()
    const catalogs = createMcpInitialCatalogs()
    const ping = mcpPublicToolName('lookup', 'ping')
    let lookupAsked = false
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      script: [
        () => [
          { type: 'text_delta' as const, delta: 'hello' },
          { type: 'done' as const, reason: 'stop' as const },
        ],
        () => {
          lookupAsked = true
          gate.release('lookup')
          return toolCall('tool_search', { query: 'Lookup', source: 'Lookup' })
        },
        (request) => {
          if (!request.tools.some((tool) => tool.name === ping)) throw new Error(`missing ${ping}`)
          return toolCall(ping, {})
        },
        () => textDone(),
      ],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: gate.opener,
      initialCatalogs: catalogs,
    })
    const applying = runtime.apply([namedEntry('lookup', 'Lookup'), namedEntry('unrelated', 'Unrelated')])
    cleanup.push(() =>
      applying.then(
        () => undefined,
        () => undefined,
      ),
    )
    cleanup.push(async () => {
      gate.release('lookup')
      gate.release('unrelated')
    })
    await vi.waitFor(() => expect(gate.started).toEqual(expect.arrayContaining(['lookup', 'unrelated'])))
    const session = await opened.host.createSession({ key: 'historical-mcp', cwd: dataDir })
    expect(session.pluginGenerationId).toBe(archived.pin)

    const helloAt = performance.now()
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'hello' }],
      kind: 'prompt',
    })
    await expect(runTurn(session, opened.host, runtime, 'hello')).resolves.toMatchObject({
      reason: 'completed',
    })
    expect(performance.now() - helloAt).toBeLessThan(2_000)
    expect(gate.listed).toEqual([])
    expect(lookupAsked).toBe(false)

    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'use Lookup' }],
      kind: 'prompt',
    })
    await expect(runTurn(session, opened.host, runtime, 'lookup')).resolves.toMatchObject({
      reason: 'completed',
    })
    const results = JSON.stringify(await session.scan({ type: 'tool/result', toSeq: session.lastSeq }))
    expect(results).toContain('pong')
    expect(results).toContain(ping)
    const admitted = await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })
    expect(admitted.map((row) => (row.data as { serverId?: string }).serverId)).toContain('lookup')
    expect(gate.listed).toContain('lookup')
    expect(gate.listed).not.toContain('unrelated')
    await session.close()
  }, 30_000)

  it('puts an allow-listed tool in the first request by joining only that server', async () => {
    const ping = mcpPublicToolName('lookup', 'ping')
    const allowed = {
      name: 'standard',
      extends: 'base',
      disclosure: 'standard',
      model: { route: { primary: 'default' } },
      tools: { allow: [ping] },
    }
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-allow-'))
    const archiveOpener = countingOpener()
    const archived = await archivedHost({
      dataDir,
      entries: [namedEntry('lookup', 'Lookup'), namedEntry('unrelated', 'Unrelated')],
      key: 'allow-mcp',
      opener: archiveOpener.opener,
      presets: { standard: allowed },
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const gate = gatedOpener()
    const catalogs = createMcpInitialCatalogs()
    let calls = 0
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      presets: { standard: allowed },
      script: [
        (request) => {
          calls += 1
          if (!request.tools.some((tool) => tool.name === ping)) throw new Error(`missing ${ping}`)
          return toolCall(ping, {})
        },
        () => textDone(),
      ],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: gate.opener,
      initialCatalogs: catalogs,
    })
    const applying = runtime.apply([namedEntry('lookup', 'Lookup'), namedEntry('unrelated', 'Unrelated')])
    cleanup.push(() =>
      applying.then(
        () => undefined,
        () => undefined,
      ),
    )
    cleanup.push(async () => {
      gate.release('lookup')
      gate.release('unrelated')
    })
    await vi.waitFor(() => expect(gate.started).toContain('lookup'))
    const session = await opened.host.createSession({ key: 'allow-mcp', cwd: dataDir })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'ping' }],
      kind: 'prompt',
    })
    const pending = runTurn(session, opened.host, runtime, 'allow')
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(calls).toBe(0)
    const releasedAt = performance.now()
    gate.release('lookup')
    await expect(pending).resolves.toMatchObject({ reason: 'completed' })
    expect(performance.now() - releasedAt).toBeLessThan(3_000)
    const results = JSON.stringify(await session.scan({ type: 'tool/result', toSeq: session.lastSeq }))
    expect(results).toContain('pong')
    expect(gate.listed).toContain('lookup')
    expect(gate.listed).not.toContain('unrelated')
    await session.close()
  }, 30_000)

  it('calls the provider while a shorter overlapping server is still held', async () => {
    const ping = mcpPublicToolName('alpha__beta', 'ping')
    expect(mcpPublicToolName('alpha', 'beta__ping')).toBe(ping)
    const allowed = {
      name: 'standard',
      extends: 'base',
      disclosure: 'standard',
      model: { route: { primary: 'default' } },
      tools: { allow: [ping] },
    }
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-overlap-'))
    const archiveOpener = countingOpener()
    const archived = await archivedHost({
      dataDir,
      entries: [namedEntry('alpha__beta', 'Longer'), namedEntry('alpha', 'Alpha')],
      key: 'overlap-mcp',
      opener: archiveOpener.opener,
      presets: { standard: allowed },
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const gate = gatedOpener()
    const catalogs = createMcpInitialCatalogs()
    let calls = 0
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      presets: { standard: allowed },
      script: [
        (request) => {
          calls += 1
          if (!request.tools.some((tool) => tool.name === ping)) throw new Error(`missing ${ping}`)
          return toolCall(ping, {})
        },
        () => textDone(),
      ],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: gate.opener,
      initialCatalogs: catalogs,
    })
    const applying = runtime.apply([namedEntry('alpha__beta', 'Longer'), namedEntry('alpha', 'Alpha')])
    cleanup.push(() =>
      applying.then(
        () => undefined,
        () => undefined,
      ),
    )
    cleanup.push(async () => {
      gate.release('alpha__beta')
      gate.release('alpha')
    })
    await vi.waitFor(() => expect(gate.started).toEqual(expect.arrayContaining(['alpha', 'alpha__beta'])))
    const session = await opened.host.createSession({ key: 'overlap-mcp', cwd: dataDir })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'ping' }],
      kind: 'prompt',
    })
    const pending = runTurn(session, opened.host, runtime, 'overlap')
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(calls).toBe(0)
    gate.release('alpha__beta')
    await vi.waitFor(() => expect(calls).toBeGreaterThan(0))
    expect(gate.listed).toContain('alpha__beta')
    expect(gate.listed).not.toContain('alpha')
    await expect(pending).resolves.toMatchObject({ reason: 'completed' })
    const results = JSON.stringify(await session.scan({ type: 'tool/result', toSeq: session.lastSeq }))
    expect(results).toContain('pong')
    expect(gate.listed).not.toContain('alpha')
    await session.close()
  }, 30_000)

  it('still waits for alpha when alpha owns a remote tool named beta__ping', async () => {
    const ping = mcpPublicToolName('alpha', 'beta__ping')
    const allowed = {
      name: 'standard',
      extends: 'base',
      disclosure: 'standard',
      model: { route: { primary: 'default' } },
      tools: { allow: [ping] },
    }
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-remote-'))
    const archiveOpener = countingOpener()
    const archived = await archivedHost({
      dataDir,
      entries: [namedEntry('alpha', 'Alpha'), namedEntry('alpha__beta', 'Longer')],
      key: 'remote-mcp',
      opener: archiveOpener.opener,
      presets: { standard: allowed },
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const gate = gatedOpener((id) => (id === 'alpha' ? 'beta__ping' : 'other'))
    const catalogs = createMcpInitialCatalogs()
    let calls = 0
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      presets: { standard: allowed },
      script: [
        (request) => {
          calls += 1
          if (!request.tools.some((tool) => tool.name === ping)) throw new Error(`missing ${ping}`)
          return toolCall(ping, {})
        },
        () => textDone(),
      ],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: gate.opener,
      initialCatalogs: catalogs,
    })
    const applying = runtime.apply([namedEntry('alpha', 'Alpha'), namedEntry('alpha__beta', 'Longer')])
    cleanup.push(() =>
      applying.then(
        () => undefined,
        () => undefined,
      ),
    )
    cleanup.push(async () => {
      gate.release('alpha')
      gate.release('alpha__beta')
    })
    await vi.waitFor(() => expect(gate.started).toEqual(expect.arrayContaining(['alpha', 'alpha__beta'])))
    const session = await opened.host.createSession({ key: 'remote-mcp', cwd: dataDir })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'ping' }],
      kind: 'prompt',
    })
    const pending = runTurn(session, opened.host, runtime, 'remote')
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(calls).toBe(0)
    gate.release('alpha')
    await vi.waitFor(() => expect(calls).toBeGreaterThan(0))
    expect(gate.listed).toContain('alpha')
    expect(gate.listed).not.toContain('alpha__beta')
    await expect(pending).resolves.toMatchObject({ reason: 'completed' })
    const results = JSON.stringify(await session.scan({ type: 'tool/result', toSeq: session.lastSeq }))
    expect(results).toContain('pong')
    expect(gate.listed).not.toContain('alpha__beta')
    await session.close()
  }, 30_000)

  it.each([
    ['alpha__beta', 'alpha', false],
    ['alpha', 'alpha__beta', false],
    ['alpha__beta', 'alpha', true],
  ] as const)(
    'ends a named search while %s owns the tool and %s stays held (worker filter %s)',
    async (ownerId, selectedId, throughWorker) => {
      const shared = mcpPublicToolName('alpha__beta', 'ping')
      const allowed = {
        name: 'standard',
        extends: 'base',
        disclosure: 'standard',
        model: { route: { primary: 'default' } },
        tools: { allow: ['tool_search', shared] },
      }
      const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-named-owner-'))
      const entries = [namedEntry('alpha', 'Alpha'), namedEntry('alpha__beta', 'Longer')]
      const archived = await archivedHost({
        dataDir,
        entries,
        key: 'named-mcp',
        opener: countingOpener().opener,
        ...(!throughWorker ? { presets: { standard: allowed } } : {}),
      })
      await forkCode(archived.host)
      await archived.session.close()
      await archived.host.close()

      const gate = gatedOpener((id) => (id === 'alpha' ? 'beta__ping' : 'ping'))
      const catalogs = createMcpInitialCatalogs()
      let providerCalls = 0
      const opened = await coldHost({
        dataDir,
        opener: gate.opener,
        catalogs,
        ...(!throughWorker ? { presets: { standard: allowed } } : {}),
        script: [
          () => {
            providerCalls += 1
            return toolCall('tool_search', { source: selectedId, query: 'ping' })
          },
          () => {
            providerCalls += 1
            return textDone()
          },
        ],
      })
      cleanup.push(() => opened.host.close())
      const runtime = createMcpRowRuntime({
        host: opened.host,
        opener: gate.opener,
        initialCatalogs: catalogs,
      })
      const applying = runtime.apply(entries)
      cleanup.push(() =>
        applying.then(
          () => undefined,
          () => undefined,
        ),
      )
      cleanup.push(async () => {
        gate.release('alpha')
        gate.release('alpha__beta')
      })
      await vi.waitFor(() => expect(gate.started).toEqual(expect.arrayContaining(['alpha', 'alpha__beta'])))
      const session = await opened.host.createSession({ key: 'named-mcp', cwd: dataDir })
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'search for ping' }],
        kind: 'prompt',
      })
      const pending = throughWorker
        ? runTurn(session, opened.host, runtime, 'filter-during-search')
        : session.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) })
      await vi.waitFor(() => expect(providerCalls).toBe(1))
      await new Promise((resolve) => setTimeout(resolve, 150))
      gate.release(ownerId)
      await vi.waitFor(() => {
        expect(session.currentTools().resolve(shared)?.source.source).toBe(mcpServerExtensionId(ownerId))
      })
      const marked = performance.now()
      if (throughWorker) await session.setToolFilter({ allow: ['tool_search', shared] })
      await vi.waitFor(() => expect(providerCalls).toBe(2), { timeout: 2_000 })
      expect(performance.now() - marked).toBeLessThan(2_000)
      expect(gate.listed).not.toContain(selectedId)
      expect(await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })).toEqual([])
      await expect(pending).resolves.toMatchObject({ reason: 'completed' })
      await session.close()
    },
    30_000,
  )

  it('keeps a named search waiting while its owning server is still connecting', async () => {
    const shared = mcpPublicToolName('alpha', 'beta__ping')
    const allowed = {
      name: 'standard',
      extends: 'base',
      disclosure: 'standard',
      model: { route: { primary: 'default' } },
      tools: { allow: ['tool_search', shared] },
    }
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-named-owner-'))
    const entries = [namedEntry('alpha', 'Alpha'), namedEntry('alpha__beta', 'Longer')]
    const archived = await archivedHost({
      dataDir,
      entries,
      key: 'named-owner-mcp',
      opener: countingOpener().opener,
      presets: { standard: allowed },
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const gate = gatedOpener((id) => (id === 'alpha' ? 'beta__ping' : 'ping'))
    const catalogs = createMcpInitialCatalogs()
    let providerCalls = 0
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      presets: { standard: allowed },
      script: [
        () => {
          providerCalls += 1
          return toolCall('tool_search', { source: 'alpha', query: 'ping' })
        },
        () => {
          providerCalls += 1
          return textDone()
        },
      ],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: gate.opener,
      initialCatalogs: catalogs,
    })
    const applying = runtime.apply(entries)
    cleanup.push(() =>
      applying.then(
        () => undefined,
        () => undefined,
      ),
    )
    cleanup.push(async () => {
      gate.release('alpha')
      gate.release('alpha__beta')
    })
    await vi.waitFor(() => expect(gate.started).toEqual(expect.arrayContaining(['alpha', 'alpha__beta'])))
    const session = await opened.host.createSession({ key: 'named-owner-mcp', cwd: dataDir })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'search for ping' }],
      kind: 'prompt',
    })
    const pending = session.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) })
    await vi.waitFor(() => expect(providerCalls).toBe(1))
    const early = await Promise.race([
      pending.then(() => 'done' as const),
      new Promise<'held'>((resolve) => setTimeout(() => resolve('held'), 300)),
    ])
    expect(early).toBe('held')
    expect(gate.listed).not.toContain('alpha')
    expect(gate.listed).not.toContain('alpha__beta')
    gate.release('alpha')
    await vi.waitFor(() => expect(providerCalls).toBe(2))
    expect(gate.listed).toContain('alpha')
    expect(gate.listed).not.toContain('alpha__beta')
    await expect(pending).resolves.toMatchObject({ reason: 'completed' })
    const admitted = await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })
    expect(admitted.every((row) => (row.data as { serverId?: string }).serverId !== 'alpha__beta')).toBe(true)
    await session.close()
  }, 30_000)

  it.each(['alpha__beta', 'Alpha Beta'])(
    'joins alpha__beta from the first-turn query %s without a source argument',
    async (query) => {
      const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-query-name-'))
      const entries = [namedEntry('alpha', 'Alpha'), namedEntry('alpha__beta', 'Alpha Beta')]
      const archived = await archivedHost({
        dataDir,
        entries,
        key: 'query-name-mcp',
        opener: countingOpener().opener,
      })
      await forkCode(archived.host)
      await archived.session.close()
      await archived.host.close()

      const gate = gatedOpener()
      const catalogs = createMcpInitialCatalogs()
      let providerCalls = 0
      const opened = await coldHost({
        dataDir,
        opener: gate.opener,
        catalogs,
        script: [
          () => {
            providerCalls += 1
            return toolCall('tool_search', { query })
          },
          () => {
            providerCalls += 1
            return textDone()
          },
        ],
      })
      cleanup.push(() => opened.host.close())
      const runtime = createMcpRowRuntime({
        host: opened.host,
        opener: gate.opener,
        initialCatalogs: catalogs,
      })
      const applying = runtime.apply(entries)
      cleanup.push(() =>
        applying.then(
          () => undefined,
          () => undefined,
        ),
      )
      cleanup.push(async () => {
        gate.release('alpha')
        gate.release('alpha__beta')
      })
      await vi.waitFor(() => expect(gate.started).toEqual(expect.arrayContaining(['alpha', 'alpha__beta'])))
      gate.release('alpha')
      await vi.waitFor(() => expect(gate.listed).toContain('alpha'))
      const session = await opened.host.createSession({ key: 'query-name-mcp', cwd: dataDir })
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'search' }],
        kind: 'prompt',
      })
      const pending = session.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) })
      await vi.waitFor(() => expect(providerCalls).toBe(1))
      const early = await Promise.race([
        pending.then(() => 'done' as const),
        new Promise<'held'>((resolve) => setTimeout(() => resolve('held'), 300)),
      ])
      expect(early).toBe('held')
      expect(gate.listed).not.toContain('alpha__beta')
      gate.release('alpha__beta')
      await vi.waitFor(() => expect(providerCalls).toBe(2))
      expect(gate.listed).toContain('alpha__beta')
      await expect(pending).resolves.toMatchObject({ reason: 'completed' })
      const admitted = await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })
      expect(admitted.map((row) => (row.data as { serverId?: string }).serverId)).toContain('alpha__beta')
      await session.close()
    },
    30_000,
  )

  it.each(['alpha__beta', 'Desk Plus'] as const)(
    'finishes a query for failed %s without joining the shorter live server',
    async (query) => {
      const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-failed-exact-'))
      const entries = [namedEntry('alpha', 'Desk'), namedEntry('alpha__beta', 'Desk Plus')]
      const archived = await archivedHost({
        dataDir,
        entries,
        key: 'failed-exact-mcp',
        opener: countingOpener().opener,
      })
      await forkCode(archived.host)
      await archived.session.close()
      await archived.host.close()

      const gate = gatedOpener()
      const opener: McpServerOpener = {
        async connect(definition, signal) {
          if (definition.serverId === 'alpha__beta') throw new Error('synthetic failed exact source')
          return gate.opener.connect(definition, signal)
        },
      }
      const catalogs = createMcpInitialCatalogs()
      let providerCalls = 0
      const opened = await coldHost({
        dataDir,
        opener,
        catalogs,
        script: [
          () => {
            providerCalls += 1
            return toolCall('tool_search', { query })
          },
          () => {
            providerCalls += 1
            return textDone()
          },
        ],
      })
      cleanup.push(() => opened.host.close())
      const runtime = createMcpRowRuntime({
        host: opened.host,
        opener,
        initialCatalogs: catalogs,
      })
      const applying = runtime.apply(entries)
      cleanup.push(() =>
        applying.then(
          () => undefined,
          () => undefined,
        ),
      )
      cleanup.push(async () => {
        gate.release('alpha')
      })
      await vi.waitFor(() => {
        expect(gate.started).toContain('alpha')
        expect(runtime.status('alpha__beta')?.connectionState).toBe('unavailable')
      })
      const session = await opened.host.createSession({ key: 'failed-exact-mcp', cwd: dataDir })
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'search' }],
        kind: 'prompt',
      })
      const pending = session.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) })
      const early = await Promise.race([
        pending.then(() => 'done' as const),
        new Promise<'held'>((resolve) => setTimeout(() => resolve('held'), 300)),
      ])
      expect(early).toBe('done')
      expect(providerCalls).toBe(2)
      expect(gate.listed).not.toContain('alpha')
      await expect(pending).resolves.toMatchObject({ reason: 'completed' })
      const admitted = await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })
      expect(admitted).toEqual([])
      await session.close()
    },
    30_000,
  )

  it.each(['filtered-search', 'catalog-search'] as const)(
    'keeps a server that connects during the turn out of the reopened request when search is %s',
    async (mode) => {
      const name = mcpPublicToolName('alpha', 'ping')
      const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-filtered-baseline-'))
      const entries = [namedEntry('alpha', 'Alpha')]
      const archived = await archivedHost({
        dataDir,
        entries,
        key: 'filtered-baseline',
        opener: countingOpener().opener,
      })
      await forkCode(archived.host)
      await archived.session.close()
      await archived.host.close()

      const gate = gatedOpener()
      const catalogs = createMcpInitialCatalogs()
      const requests: string[][] = []
      const opened = await coldHost({
        dataDir,
        opener: gate.opener,
        catalogs,
        script: [
          (request) => {
            requests.push(request.tools.map((tool) => tool.name))
            return toolCall('read', { path: 'missing.txt' })
          },
        ],
      })
      cleanup.push(() => opened.host.close())
      const runtime = createMcpRowRuntime({
        host: opened.host,
        opener: gate.opener,
        initialCatalogs: catalogs,
      })
      const applying = runtime.apply(entries)
      cleanup.push(() =>
        applying.then(
          () => undefined,
          () => undefined,
        ),
      )
      cleanup.push(async () => {
        gate.release('alpha')
      })
      await vi.waitFor(() => expect(gate.started).toContain('alpha'))
      const session = await opened.host.createSession({ key: 'filtered-baseline', cwd: dataDir })
      if (mode === 'filtered-search') await session.setToolFilter({ deny: ['tool_search'] })
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'start' }],
        kind: 'prompt',
      })
      expect(await session.acceptInput()).toBe(true)
      await session.runInference()
      expect(session.op()?.phase.kind).toBe('tools')
      expect(requests[0]?.includes(name)).toBe(false)
      expect(requests[0]?.includes('tool_search')).toBe(mode === 'catalog-search')
      const baselines = await session.scan({ type: 'x/core/mcp-catalog-baseline', toSeq: session.lastSeq })
      expect(baselines).toHaveLength(1)
      expect(baselines[0]?.data).toMatchObject({ tools: [] })
      gate.release('alpha')
      await vi.waitFor(() => expect(session.currentTools().resolve(name)).toBeDefined())
      expect(session.turn?.snapshot.byName.has(name)).toBe(false)
      await session.close()
      await opened.host.close()

      const finalOpener = countingOpener().opener
      const finalCatalogs = createMcpInitialCatalogs()
      const restored = await coldHost({
        dataDir,
        opener: finalOpener,
        catalogs: finalCatalogs,
        script: [
          (request) => {
            requests.push(request.tools.map((tool) => tool.name))
            return textDone()
          },
        ],
      })
      cleanup.push(() => restored.host.close())
      const finalRuntime = createMcpRowRuntime({
        host: restored.host,
        opener: finalOpener,
        initialCatalogs: finalCatalogs,
      })
      await finalRuntime.apply(entries)
      const reopened = await restored.host.createSession({ key: 'filtered-baseline', cwd: dataDir })
      expect(reopened.currentTools().resolve(name)).toBeDefined()
      expect(reopened.turn?.snapshot.byName.has(name)).toBe(false)
      await expect(
        reopened.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) }),
      ).resolves.toMatchObject({
        reason: 'completed',
      })
      expect(requests[1]?.includes(name)).toBe(false)
      expect(requests[1]?.includes('tool_search')).toBe(mode === 'catalog-search')
      await reopened.close()
    },
    30_000,
  )

  it.each(['reopen', 'uninterrupted'] as const)(
    'holds the first filtered catalog when it becomes ready before the request (%s)',
    async (continuity) => {
      const name = mcpPublicToolName('alpha', 'ping')
      const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-filtered-settle-'))
      const entries = [namedEntry('alpha', 'Alpha')]
      const archived = await archivedHost({
        dataDir,
        entries,
        key: 'filtered-settle',
        opener: countingOpener().opener,
      })
      await forkCode(archived.host)
      await archived.session.close()
      await archived.host.close()

      const gate = gatedOpener()
      const catalogs = createMcpInitialCatalogs()
      const requests: string[][] = []
      const rendered: string[] = []
      const capture = (request: { system: string; tools: { name: string }[] }) => {
        requests.push(request.tools.map((tool) => tool.name))
        rendered.push(`${request.system}\n${JSON.stringify(request)}`)
      }
      const opened = await coldHost({
        dataDir,
        opener: gate.opener,
        catalogs,
        script: [
          (request) => {
            capture(request)
            return toolCall('read', { path: 'missing.txt' })
          },
          (request) => {
            capture(request)
            return textDone()
          },
        ],
      })
      cleanup.push(() => opened.host.close())
      const runtime = createMcpRowRuntime({
        host: opened.host,
        opener: gate.opener,
        initialCatalogs: catalogs,
      })
      const applying = runtime.apply(entries)
      cleanup.push(() =>
        applying.then(
          () => undefined,
          () => undefined,
        ),
      )
      cleanup.push(async () => {
        gate.release('alpha')
      })
      await vi.waitFor(() => expect(gate.started).toContain('alpha'))
      const session = await opened.host.createSession({ key: 'filtered-settle', cwd: dataDir })
      await session.setToolFilter({ deny: ['tool_search'] })
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'start' }],
        kind: 'prompt',
      })
      const settle = async () => {
        expect(session.turn?.snapshot.byName.has(name)).toBe(false)
        gate.release('alpha')
        await vi.waitFor(() => expect(session.currentTools().resolve(name)).toBeDefined())
        await vi.waitFor(() => expect(runtime.status('alpha')?.connectionState).toBe('ready'))
        expect(session.turn?.snapshot.byName.has(name)).toBe(false)
      }
      if (continuity === 'uninterrupted') {
        const accept = session.acceptInput.bind(session)
        const spy = vi.spyOn(session, 'acceptInput').mockImplementation(async () => {
          const got = await accept()
          if (got) await settle()
          return got
        })
        try {
          await expect(runTurn(session, opened.host, runtime, 'filtered-settle')).resolves.toMatchObject({
            reason: 'completed',
          })
        } finally {
          spy.mockRestore()
        }
        const baselines = await session.scan({
          type: 'x/core/mcp-catalog-baseline',
          toSeq: session.lastSeq,
        })
        expect(baselines).toHaveLength(1)
        expect(baselines[0]?.data).toMatchObject({ tools: [] })
        expect(requests[0]?.includes(name)).toBe(false)
        expect(requests[1]?.includes(name)).toBe(false)
        expect(requests[0]?.includes('tool_search')).toBe(false)
        expect(requests[1]?.includes('tool_search')).toBe(false)
        expect(rendered[0]).not.toContain('MCP servers still connecting')
        const admitted = await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })
        expect(admitted).toEqual([])
        await session.close()
        return
      }

      expect(await session.acceptInput()).toBe(true)
      await settle()
      await session.runInference()
      expect(session.op()?.phase.kind).toBe('tools')
      expect(requests[0]?.includes(name)).toBe(false)
      expect(requests[0]?.includes('tool_search')).toBe(false)
      expect(rendered[0]).not.toContain('MCP servers still connecting')
      const baselines = await session.scan({ type: 'x/core/mcp-catalog-baseline', toSeq: session.lastSeq })
      expect(baselines).toHaveLength(1)
      expect(baselines[0]?.data).toMatchObject({ tools: [] })
      expect(session.turn?.snapshot.byName.has(name)).toBe(false)
      await session.close()
      await opened.host.close()

      const finalOpener = countingOpener().opener
      const finalCatalogs = createMcpInitialCatalogs()
      const restored = await coldHost({
        dataDir,
        opener: finalOpener,
        catalogs: finalCatalogs,
        script: [
          (request) => {
            capture(request)
            return textDone()
          },
        ],
      })
      cleanup.push(() => restored.host.close())
      const finalRuntime = createMcpRowRuntime({
        host: restored.host,
        opener: finalOpener,
        initialCatalogs: finalCatalogs,
      })
      await finalRuntime.apply(entries)
      const reopened = await restored.host.createSession({ key: 'filtered-settle', cwd: dataDir })
      expect(reopened.currentTools().resolve(name)).toBeDefined()
      expect(reopened.turn?.snapshot.byName.has(name)).toBe(false)
      await expect(
        reopened.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) }),
      ).resolves.toMatchObject({ reason: 'completed' })
      expect(requests[1]?.includes(name)).toBe(false)
      expect(requests[1]?.includes('tool_search')).toBe(false)
      const admitted = await reopened.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: reopened.lastSeq })
      expect(admitted).toEqual([])
      await reopened.close()
    },
    30_000,
  )

  it('keeps an empty baseline when a code generation replaces the kernel before the catalog connects', async () => {
    const name = mcpPublicToolName('alpha', 'ping')
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-generation-'))
    const entries = [namedEntry('alpha', 'Alpha')]
    const archived = await archivedHost({
      dataDir,
      entries,
      key: 'generation-catalog',
      opener: countingOpener().opener,
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const gate = gatedOpener()
    const catalogs = createMcpInitialCatalogs()
    const requests: string[][] = []
    const rendered: string[] = []
    const capture = (request: { system: string; tools: { name: string }[] }) => {
      requests.push(request.tools.map((tool) => tool.name))
      rendered.push(request.system)
    }
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      script: [
        (request) => {
          capture(request)
          return toolCall('read', { path: 'missing.txt' })
        },
        (request) => {
          capture(request)
          return textDone()
        },
      ],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: gate.opener,
      initialCatalogs: catalogs,
    })
    const applying = runtime.apply(entries)
    cleanup.push(() =>
      applying.then(
        () => undefined,
        () => undefined,
      ),
    )
    cleanup.push(async () => {
      gate.release('alpha')
    })
    await vi.waitFor(() => expect(gate.started).toContain('alpha'))
    const previous = await opened.host.createSession({ key: 'generation-catalog', cwd: dataDir })
    const previousKernel = opened.host.kernel.o
    await forkCode(opened.host)
    expect(opened.host.kernel.o).not.toBe(previousKernel)
    expect(
      opened.host.extensionRows.current().some((row) => row.id.includes(mcpServerExtensionId('alpha'))),
    ).toBe(true)
    const session = await opened.host.createSession({ key: 'after-fork', cwd: dataDir })
    await session.setToolFilter({ deny: ['tool_search'] })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'start' }],
      kind: 'prompt',
    })
    expect(await session.acceptInput()).toBe(true)
    expect(session.turn?.snapshot.byName.has(name)).toBe(false)
    gate.release('alpha')
    await vi.waitFor(() => expect(session.currentTools().resolve(name)).toBeDefined())
    await vi.waitFor(() => expect(runtime.status('alpha')?.connectionState).toBe('ready'))
    expect(session.turn?.snapshot.byName.has(name)).toBe(false)
    await session.runInference()
    expect(requests[0]?.includes(name)).toBe(false)
    expect(requests[0]?.includes('tool_search')).toBe(false)
    expect(rendered[0]).not.toContain('MCP servers still connecting')
    const baselines = await session.scan({ type: 'x/core/mcp-catalog-baseline', toSeq: session.lastSeq })
    expect(baselines).toHaveLength(1)
    expect(baselines[0]?.data).toMatchObject({ tools: [] })
    await previous.close()
    await session.close()
    await opened.host.close()

    const finalOpener = countingOpener().opener
    const finalCatalogs = createMcpInitialCatalogs()
    const restored = await coldHost({
      dataDir,
      opener: finalOpener,
      catalogs: finalCatalogs,
      script: [
        (request) => {
          capture(request)
          return textDone()
        },
      ],
    })
    cleanup.push(() => restored.host.close())
    const finalRuntime = createMcpRowRuntime({
      host: restored.host,
      opener: finalOpener,
      initialCatalogs: finalCatalogs,
    })
    await finalRuntime.apply(entries)
    const reopened = await restored.host.createSession({ key: 'after-fork', cwd: dataDir })
    expect(reopened.currentTools().resolve(name)).toBeDefined()
    expect(reopened.turn?.snapshot.byName.has(name)).toBe(false)
    await expect(
      reopened.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) }),
    ).resolves.toMatchObject({
      reason: 'completed',
    })
    expect(requests[1]?.includes(name)).toBe(false)
    expect(requests[1]?.includes('tool_search')).toBe(false)
    const admitted = await reopened.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: reopened.lastSeq })
    expect(admitted).toEqual([])
    await reopened.close()
  }, 30_000)

  it('persists an empty baseline for a local child that uses the fallback registry', async () => {
    const name = mcpPublicToolName('alpha', 'ping')
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-child-'))
    const entries = [namedEntry('alpha', 'Alpha')]
    const archived = await archivedHost({
      dataDir,
      entries,
      key: 'child-catalog',
      opener: countingOpener().opener,
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const gate = gatedOpener()
    const catalogs = createMcpInitialCatalogs()
    const requests: string[][] = []
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      script: [
        (request) => {
          requests.push(request.tools.map((tool) => tool.name))
          return toolCall('read', { path: 'missing.txt' })
        },
        (request) => {
          requests.push(request.tools.map((tool) => tool.name))
          return textDone()
        },
      ],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: gate.opener,
      initialCatalogs: catalogs,
    })
    const applying = runtime.apply(entries)
    cleanup.push(() =>
      applying.then(
        () => undefined,
        () => undefined,
      ),
    )
    cleanup.push(async () => {
      gate.release('alpha')
    })
    await vi.waitFor(() => expect(gate.started).toContain('alpha'))
    const parent = await opened.host.createSession({ key: 'child-catalog', cwd: dataDir })
    await parent.setToolFilter({ deny: ['tool_search'] })
    const handle = await parent.d.children.create({
      parent: parent.key,
      cwd: dataDir,
      input: 'probe child',
    })
    const child = opened.host.kernel.get(handle.key)
    if (!child) throw new Error('child session missing')
    expect(child.d.currentRuntime?.current(child.key)).toBeUndefined()
    expect(child.d.currentRuntime?.mcpCatalogCanPublish?.(child.key)).toBe(true)
    expect(await child.acceptInput()).toBe(true)
    expect(child.turn?.snapshot.byName.has(name)).toBe(false)
    gate.release('alpha')
    await vi.waitFor(() => expect(runtime.status('alpha')?.connectionState).toBe('ready'))
    expect(parent.currentTools().resolve(name)).toBeDefined()
    expect(child.currentTools().resolve(name)).toBeDefined()
    expect(child.turn?.snapshot.byName.has(name)).toBe(false)
    await child.runInference()
    expect(requests[0]?.includes(name)).toBe(false)
    expect(requests[0]?.includes('tool_search')).toBe(false)
    const baselines = await child.scan({ type: 'x/core/mcp-catalog-baseline', toSeq: child.lastSeq })
    expect(baselines).toHaveLength(1)
    expect(baselines[0]?.data).toMatchObject({ tools: [] })
    await child.resume()
    expect(child.turn?.snapshot.byName.has(name)).toBe(false)
    await expect(child.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) })).resolves.toMatchObject(
      {
        reason: 'completed',
      },
    )
    expect(requests[1]?.includes(name)).toBe(false)
    expect(requests[1]?.includes('tool_search')).toBe(false)
    const admitted = await child.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: child.lastSeq })
    expect(admitted).toEqual([])
    await child.close()
    await parent.close()
  }, 30_000)

  it('waits for the restored catalog before replaying an unfinished tool call', async () => {
    const ping = mcpPublicToolName('alpha', 'ping')
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-recover-'))
    const archiveOpener = countingOpener()
    const archived = await archivedHost({
      dataDir,
      entries: [namedEntry('alpha')],
      key: 'recover-mcp',
      opener: archiveOpener.opener,
      script: [() => toolCall(ping, {})],
    })
    await vi.waitFor(() => expect(tool(archived.host, ping)).toBeDefined())
    await archived.session.enqueue('next-turn', {
      actor: archived.session.d.actor,
      content: [{ type: 'text', text: 'ping' }],
      kind: 'prompt',
    })
    expect(await archived.session.acceptInput()).toBe(true)
    await archived.session.runInference()
    expect(archived.session.op()?.phase.kind).toBe('tools')
    await forkCode(archived.host)
    await archived.session.d.log.close()
    await archived.host.close()

    const gate = gatedOpener()
    const catalogs = createMcpInitialCatalogs()
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      script: [() => textDone()],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: gate.opener,
      initialCatalogs: catalogs,
    })
    const applying = runtime.apply([namedEntry('alpha')])
    cleanup.push(() =>
      applying.then(
        () => undefined,
        () => undefined,
      ),
    )
    cleanup.push(async () => {
      gate.release('alpha')
    })
    await vi.waitFor(() => expect(gate.started).toContain('alpha'))
    const opening = opened.host.createSession({ key: 'recover-mcp', cwd: dataDir })
    const early = await Promise.race([
      opening.then(() => 'opened' as const),
      new Promise<'held'>((resolve) => setTimeout(() => resolve('held'), 1_000)),
    ])
    expect(early).toBe('held')
    expect(gate.started).toContain('alpha')
    gate.release('alpha')
    const session = await opening
    await session.run({ until: 'turn-end', signal: AbortSignal.timeout(15_000) })
    const results = JSON.stringify(await session.scan({ type: 'tool/result', toSeq: session.lastSeq }))
    expect(results).toContain('pong')
    await session.close()
  }, 30_000)

  it('does not hang an ordinary message when a restored server fails to connect', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-fail-'))
    const failing: McpServerOpener = {
      async connect() {
        throw new Error('private-connect-failure')
      },
    }
    const archived = await archivedHost({
      dataDir,
      entries: [namedEntry('broken', 'Broken')],
      key: 'broken-mcp',
      opener: failing,
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const catalogs = createMcpInitialCatalogs()
    const opened = await coldHost({
      dataDir,
      opener: failing,
      catalogs,
      script: [
        () => [
          { type: 'text_delta' as const, delta: 'hello' },
          { type: 'done' as const, reason: 'stop' as const },
        ],
      ],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: failing,
      initialCatalogs: catalogs,
      firstAttemptTimeoutMs: 200,
    })
    await runtime.apply([namedEntry('broken', 'Broken')])
    const session = await opened.host.createSession({ key: 'broken-mcp', cwd: dataDir })
    const helloAt = performance.now()
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'hello' }],
      kind: 'prompt',
    })
    await expect(runTurn(session, opened.host, runtime, 'broken-hello')).resolves.toMatchObject({
      reason: 'completed',
    })
    expect(performance.now() - helloAt).toBeLessThan(2_000)
    await session.close()
  }, 30_000)
})
