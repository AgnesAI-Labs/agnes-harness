import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type McpConnection, type McpRemoteTool, type McpServerOpener, mcpStablePrefix } from '@agnes/base'
import type { Host } from '@agnes/host'
import { createTestHost } from '@agnes/host/testkit'
import type { McpServerDefinitionInput } from '@agnes/protocol'
import { afterEach } from 'vitest'
import type { McpServerSnapshotEntry } from '../src/mcp-server-rows.js'
import { approvedMcpDefinition, fixtureTool } from './mcp-review-fixture.js'

export const baseDir = fileURLToPath(new URL('../../base', import.meta.url))
export const ALPHA_PREFIX = mcpStablePrefix('alpha')
export const BETA_PREFIX = mcpStablePrefix('beta')
export const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

export function entry(
  serverId: string,
  revision = 'r1',
  tools: readonly McpRemoteTool[] | null = [fixtureTool('ping')],
): McpServerSnapshotEntry {
  const definition = {
    serverId,
    displayName: serverId,
    transport: { kind: 'stdio', executable: `/usr/local/bin/${serverId}-mcp`, args: [] },
    secretBinding: { kind: 'none' },
  } satisfies McpServerDefinitionInput
  return {
    definition: tools ? approvedMcpDefinition(definition, tools) : definition,
    revision,
    desired: 'enabled',
    trust: 'trusted',
  }
}

/** Counts connects and closes per server; every connection offers one `ping` tool. */
export function countingOpener() {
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
export let hostDir = ''
export async function testHost(script?: Parameters<typeof createTestHost>[0]['script']): Promise<Host> {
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

export const tool = (host: Host, name: string) => host.kernel.tools.resolve(name)
