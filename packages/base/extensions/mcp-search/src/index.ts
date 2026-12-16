import type { Disposer, HookReturnMap } from '@agnes/extension-api'
import { sanitize } from '@agnes/extension-api/host'
import { type Context, defineAgnesPlugin } from '@agnes/plugin-runtime'
import type {
  McpCatalogAdjustment,
  McpCatalogHub,
  McpServerReadiness,
} from '../../mcp-server/src/catalog-hub.js'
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
        ctx.hooks.register('context', async (_, { canDescribeMcp }) =>
          canDescribeMcp
            ? mcpReadinessContext(
                deps.catalogHub.unready(canDescribeMcp),
                deps.catalogHub.adjustments(canDescribeMcp),
                deps.catalogHub.retirements?.().filter(({ server, name }) => canDescribeMcp(server, name)),
              )
            : mcpReadinessContext([]),
        ),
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

/** Remote names come from the server: only a plain identifier is repeated to the model. */
const PLAIN_NAME = /^[A-Za-z0-9_.:-]{1,256}$/
const MAX_LISTED = 8
const MAX_SERVERS = 4

/**
 * A configured display name on one bounded line: the shared sanitizer drops zero-width, bidi and
 * framing characters, and every other control character (C0, C1, U+2028/2029) becomes a space.
 */
function serverName(name: string): string {
  return (
    sanitize(name)
      .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
      .trim()
      .slice(0, 100) || 'unnamed'
  )
}

/** At most MAX_SERVERS names, then how many more. */
function servers(names: readonly string[]): string {
  const shown = names.slice(0, MAX_SERVERS).map(serverName)
  const more = names.length - shown.length
  return `${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}`
}

function listed(items: readonly string[], unnamed = 0): string {
  const shown = items.slice(0, MAX_LISTED)
  const more = items.length - shown.length + unnamed
  return `${shown.join(', ')}${more > 0 ? `${shown.length ? ', and ' : ''}${more} more` : ''}`
}

function schemaEvidence(json: string | undefined): string {
  // Status data is external. Only a compact structural JSON excerpt belongs in a live note.
  return json && /^[a-zA-Z0-9_",:{}[\]_-]{1,256}$/.test(json) ? ` ${json}` : ''
}

/** One line per server whose catalog skipped or renamed tools, bounded in servers and names. */
function adjustmentLines(adjusted: readonly McpCatalogAdjustment[]): string[] {
  const lines = adjusted.slice(0, MAX_SERVERS).map((server) => {
    const plain = server.skipped.filter((tool) => tool.name !== undefined && PLAIN_NAME.test(tool.name))
    const parts = [
      ...(server.skipped.length
        ? [
            `not offered: ${listed(
              plain.map((tool) =>
                tool.code === 'superseded'
                  ? `${tool.name} (declaration ${tool.declarationIndex} superseded by ${tool.winnerIndex})`
                  : `${tool.name} (${tool.code})${schemaEvidence(tool.schemaJson)}`,
              ),
              server.skipped.length - plain.length,
            )}`,
          ]
        : []),
      ...(server.renamed.length
        ? [
            `renamed: ${listed(
              server.renamed
                .filter((tool) => PLAIN_NAME.test(tool.name))
                .map((tool) => `${tool.name} is ${tool.as}`),
              server.renamed.filter((tool) => !PLAIN_NAME.test(tool.name)).length,
            )}`,
          ]
        : []),
    ]
    return `MCP server ${serverName(server.name)} tools ${parts.join('; ')}.`
  })
  const rest = adjusted.length - MAX_SERVERS
  return rest > 0 ? [...lines, `${rest} more MCP servers also skipped or renamed tools.`] : lines
}

function reviewLines(adjusted: readonly McpCatalogAdjustment[]): string[] {
  const reviewed = adjusted.filter((entry) => entry.withheld)
  if (reviewed.length === 0) return []
  return [
    ...reviewed.slice(0, MAX_SERVERS).map(({ name, withheld }) => {
      const states = [
        ...(withheld?.rejected ? ['rejected tool definitions'] : []),
        ...(withheld?.pending ? ['tool definitions awaiting review'] : []),
      ]
      return `MCP server ${serverName(name)} is connected. Its catalog has ${states.join(' and ')}.`
    }),
    'Catalog review withholds these tools from discovery and calls. Report a missing tool as unavailable, and use the server status to describe connectivity. The connection settings show the review decision for each tool.',
  ]
}

/**
 * The model's note on configured MCP servers whose tools are missing from this request: still
 * connecting after the turn's bounded wait, or not connected after failing (the row may retry); and tools a connected server lists that are
 * not offered (with the reason) or are offered under a changed name. Without it a missing tool reads
 * as one that does not exist. A live note: sent when it changes, and cleared once nothing is left.
 */
export function mcpReadinessContext(
  unready: readonly McpServerReadiness[],
  adjusted: readonly McpCatalogAdjustment[] = [],
  retired: readonly { name: string; server: string }[] = [],
): HookReturnMap['context'] {
  const connecting = unready.filter((server) => server.state === 'connecting').map((server) => server.name)
  const failed = unready.filter((server) => server.state === 'failed').map((server) => server.name)
  const retiredNames = retired.map(({ name }) => name).filter((name) => PLAIN_NAME.test(name))
  const lines = [
    ...(connecting.length
      ? [
          `MCP servers still connecting: ${servers(connecting)}. Their tools are not in this request yet. Call tool_search with the server name to wait for that catalog and use its tools in this turn.`,
        ]
      : []),
    ...(failed.length
      ? [
          `MCP servers not connected now: ${servers(failed)}. Their tools are not available now; do not wait for them, use other tools.`,
        ]
      : []),
    ...adjustmentLines(adjusted.filter(({ skipped, renamed }) => skipped.length || renamed.length)),
    ...(retiredNames.length
      ? [
          `Retired MCP tools: ${listed(retiredNames)}. Search the current catalog before calling a replacement.`,
        ]
      : []),
  ]
  const reviews = reviewLines(adjusted)
  const sections = [
    ...(lines.length
      ? [{ id: 'mcp:readiness', order: 118, content: lines.join('\n'), delivery: 'live-note' as const }]
      : []),
    ...(reviews.length
      ? [{ id: 'mcp:tool-review', order: 119, content: reviews.join('\n'), delivery: 'live-note' as const }]
      : []),
  ]
  return {
    refreshOnRequest: true,
    ...(sections.length ? { sections } : {}),
  }
}
