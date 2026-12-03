import type { Disposer, HookReturnMap } from '@agnes/extension-api'
import { type Context, defineAgnesPlugin } from '@agnes/plugin-runtime'
import type { McpCatalogHub, McpServerReadiness } from '../../mcp-server/src/catalog-hub.js'
import type { SkillRuntimeDiscovery } from '../../skills/src/runtime.js'
import { toolDescribeTool, toolSearchTool } from './search-tools.js'

export type McpSearchExtensionDeps = Readonly<{
  /** The same Host-private hub every MCP server row writes its catalog into (stage 2b, D110'). */
  catalogHub: McpCatalogHub
  skillDiscovery?: SkillRuntimeDiscovery
}>

/**
 * `tool_search`/`tool_describe`, reading the cross-server deferred-tool index through `McpCatalogHub`
 * (stage 2b, D110'/D123). It took over from `agnes/mcp-client` in step 4 and is loaded from
 * `package.json`'s `agnes.extensions` the way mcp-client was.
 *
 * `skillDiscovery` lists ready Skills for a Skill query. Host hands it a live view of the Skills
 * generation `agnes/skills` currently serves (design §3.9, D123), so a resource reload never has to
 * reload this extension: Skills registered through the Cordis root service land in the same registry
 * and are listed on the next call.
 */
export function mcpSearchExtension(deps: McpSearchExtensionDeps) {
  return defineAgnesPlugin({
    inject: ['tools', 'hooks'],
    apply(ctx: Context) {
      const disposers: Disposer[] = [
        ctx.tools.register(toolSearchTool(deps.catalogHub, deps.skillDiscovery)),
        ctx.tools.register(toolDescribeTool(deps.catalogHub)),
        ctx.hooks.register('context', async () => mcpReadinessContext(deps.catalogHub.unready())),
      ]
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        for (const dispose of disposers.reverse()) dispose()
      }
    },
  })
}

/**
 * The model's note on configured MCP servers whose tools are missing from this request: still
 * connecting after the turn's bounded wait, or failed. Without it a missing tool reads as one that
 * does not exist. A live note: sent when the set changes, and cleared once every server is ready.
 */
export function mcpReadinessContext(unready: readonly McpServerReadiness[]): HookReturnMap['context'] {
  const connecting = unready.filter((server) => server.state === 'connecting').map((server) => server.name)
  const failed = unready.filter((server) => server.state === 'failed').map((server) => server.name)
  const lines = [
    ...(connecting.length
      ? [
          `MCP servers still connecting: ${connecting.join(', ')}. Their tools are not available yet; they are offered from a later turn once the server connects.`,
        ]
      : []),
    ...(failed.length
      ? [
          `MCP servers that failed to connect: ${failed.join(', ')}. Their tools are not available in this run; do not wait for them, use other tools.`,
        ]
      : []),
  ]
  return {
    refreshOnRequest: true,
    ...(lines.length
      ? {
          sections: [
            { id: 'mcp:readiness', order: 118, content: lines.join('\n'), delivery: 'live-note' as const },
          ],
        }
      : {}),
  }
}
