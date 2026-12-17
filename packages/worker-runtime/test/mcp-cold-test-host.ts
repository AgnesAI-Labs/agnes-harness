import { rm } from 'node:fs/promises'
import type { McpConnection, McpServerOpener } from '@agnes/base'
import type { Host, HostSession } from '@agnes/host'
import { createTestHost } from '@agnes/host/testkit'
import type { JsonValue } from '@agnes/protocol'
import { handleCommand, type WorkerResourceSlot } from '../src/commands.js'
import type { McpInitialCatalogs } from '../src/mcp-initial-catalogs.js'
import { createMcpRowRuntime } from '../src/mcp-row-runtime.js'
import type { McpServerSnapshotEntry } from '../src/mcp-server-rows.js'
import { generationExtensionRestorer } from '../src/runtime-generation-restore.js'
import { fixtureTool } from './mcp-review-fixture.js'
import { baseDir, cleanup, entry } from './mcp-row-test-host.js'

export const textDone = () => [
  { type: 'text_delta' as const, delta: 'done' },
  { type: 'done' as const, reason: 'stop' as const },
]

export const toolCall = (name: string, args: Record<string, JsonValue>) => [
  {
    type: 'toolcall_end' as const,
    via: 'native' as const,
    call: { toolUseId: '', name, args, ordinal: 0 },
  },
  { type: 'done' as const, reason: 'toolUse' as const },
]

/** One shared gate per server. A second lease of the same opener waits on the first connect. */
export function gatedOpener(remoteName: (serverId: string) => string = () => 'ping') {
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

export async function forkCode(host: Host) {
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

export function namedEntry(
  serverId: string,
  displayName = serverId,
  extraTool?: string,
): McpServerSnapshotEntry {
  const tools = [fixtureTool('ping')]
  if (extraTool) tools.push(fixtureTool(extraTool, 'ping'))
  const base = entry(serverId, 'r1', tools)
  return {
    ...base,
    definition: { ...base.definition, displayName, toolDisclosure: 'always' },
  }
}

export async function runTurn(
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

export async function archivedHost(input: {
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

export function coldHost(input: {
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
