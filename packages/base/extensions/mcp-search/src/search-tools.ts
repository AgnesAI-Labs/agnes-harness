import { isDeepStrictEqual } from 'node:util'
import { TOOL_NAME_PATTERN, type ToolContext, type ToolDef } from '@agnes/extension-api'
import { defineTool } from '@agnes/plugin-runtime'
import { Type } from '@sinclair/typebox'
import { scoreToolIndexRows, type ToolIndexReader } from '../../../src/mcp/index-table.js'
import { mcpStablePrefix } from '../../../src/mcp/naming.js'
import type { McpCatalogHub, McpDiscoverySource } from '../../mcp-server/src/catalog-hub.js'
import { modelVisibleSkill, type SkillRuntimeDiscovery } from '../../skills/src/runtime.js'

const READ_ONLY = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe' as const,
  costHint: {},
  deferLoading: false,
  requiresApproval: 'never' as const,
}
const GENERIC_SKILL_TERMS = new Set('a an can find for help i list my please the you'.split(' '))

const fitsParameterBudget = (value: string) => new TextEncoder().encode(value).byteLength <= 8192

// Only the root and direct field schemas can lose prose. A property named
// "description" or the contents of a literal default or enum are data.
function withoutDescriptions(raw: string) {
  const schema = JSON.parse(raw)
  if (schema?.type !== 'object') return
  const fields = schema.properties
  if (fields !== undefined && (!fields || typeof fields !== 'object' || Array.isArray(fields))) return
  for (const node of [schema, ...Object.values(fields ?? {})])
    if (typeof node?.description === 'string') delete node.description
  return schema
}

function describeParameters(raw: string, model?: Record<string, unknown>) {
  if (fitsParameterBudget(raw)) return `parameters: ${raw}`
  const omitted = 'Parameter schema omitted due to size. Do not call based on this description.'
  try {
    const compact = withoutDescriptions(raw)
    if (!compact) return omitted
    const label = 'Descriptions shortened or omitted. Check field meanings before use.\nparameters: '
    // A model projection can deliberately hide fields. It is a substitute
    // here only when the remaining contract, including defaults, is identical.
    const projected = model && JSON.stringify(model)
    if (
      projected &&
      fitsParameterBudget(label + projected) &&
      isDeepStrictEqual(withoutDescriptions(projected), compact)
    )
      return label + projected
    const fallback = label + JSON.stringify(compact)
    if (fitsParameterBudget(fallback)) return fallback
  } catch {
    // Index rows may contain non-JSON text. Never expose a sliced definition.
  }
  return omitted
}

const normalized = (value: string): string => value.trim().toLocaleLowerCase('en-US')
const discoveryName = (value: string): string => value.normalize('NFKC').trim().toLowerCase()

function discoveryMatches(source: McpDiscoverySource, query: string): boolean {
  const label = discoveryName(source.label)
  const id = discoveryName(source.id)
  if (!query) return false
  if (query === label || query === id) return true
  return (label.length >= 2 && query.includes(label)) || (id.length >= 2 && query.includes(id))
}

function exactDiscoveryName(source: McpDiscoverySource, query: string): boolean {
  return discoveryName(source.id) === query || discoveryName(source.label) === query
}

function canJoin(source: McpDiscoverySource): boolean {
  const state = source.state()
  return state === 'connecting' || state === 'ready'
}

/**
 * One catalog to join. Exact id and display-name matches are taken from every configured source,
 * including one that has failed, before any readiness filter. A unique exact name that is failed
 * or later denied finishes this search; it must not fall through to a shorter live name. Several
 * exact names stay unresolved in any connection state. An explicit source is that server alone.
 * Partial matching runs only when nothing configured has the exact name, and only among sources
 * that are still connecting or ready.
 */
function chosenCatalog(
  sources: readonly McpDiscoverySource[],
  query: string,
  named: string,
): McpDiscoverySource | undefined {
  const exact = named
    ? sources.filter((source) => exactDiscoveryName(source, named))
    : query
      ? sources.filter((source) => exactDiscoveryName(source, query))
      : []
  if (exact.length > 1) return undefined
  const only = exact[0]
  if (only) return canJoin(only) ? only : undefined
  if (named || !query) return undefined
  const partials = sources.filter((source) => canJoin(source) && discoveryMatches(source, query))
  return partials.length === 1 ? partials[0] : undefined
}

const HARD_CATALOG = new Set(['E_STORAGE_FAULT', 'E_LEDGER_INTEGRITY', 'E_CLOSED', 'E_WRITER_LEASE'])

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function hardCatalogError(error: unknown): boolean {
  if (isAbortError(error)) return true
  const code =
    error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' && HARD_CATALOG.has(code)
}

type DiscoveryIndex = ToolIndexReader &
  Partial<Pick<McpCatalogHub, 'discoverySources' | 'ownerOf' | 'retiredBy' | 'adjustments'>>

type CatalogPorts = Pick<ToolContext['tools'], 'admitMcpCatalog' | 'authorizeMcpCatalog' | 'watchMcpCatalog'>

/**
 * Wait for one connecting catalog. A live authority subscription ends this caller's wait only:
 * the caller signal, the catalog connection, and that connection's original deadline stay as they were.
 */
async function waitForNamedCatalog(
  match: McpDiscoverySource,
  signal: AbortSignal,
  tools: CatalogPorts,
  name?: string,
): Promise<boolean> {
  if (match.state() !== 'connecting' || !match.waitForCatalog) return true
  const watch = tools.watchMcpCatalog
  if (!watch) {
    await match.waitForCatalog(signal)
    return true
  }
  let withdrawn = false
  let wake: (() => void) | undefined
  const onWithdrawn = () => {
    withdrawn = true
    wake?.()
  }
  const stop = name === undefined ? watch(match.id, onWithdrawn) : watch(match.id, onWithdrawn, name)
  const release = new AbortController()
  let finish = (): void => undefined
  try {
    const authorized =
      name === undefined ? tools.authorizeMcpCatalog?.(match.id) : tools.authorizeMcpCatalog?.(match.id, name)
    if (withdrawn || authorized === false) return false
    const child = AbortSignal.any([signal, release.signal])
    const lost = new Promise<void>((resolve) => {
      finish = () => {
        release.abort()
        resolve()
      }
      wake = finish
      if (withdrawn) finish()
    })
    const waiting = match.waitForCatalog(child).then(
      () => undefined,
      (error: unknown) => {
        if (withdrawn && !signal.aborted && isAbortError(error)) return undefined
        throw error
      },
    )
    // The loser can still reject after the race returns. Observe it so withdrawal cannot surface later.
    void waiting.catch(() => undefined)
    await Promise.race([waiting, lost])
    return !withdrawn
  } finally {
    wake = undefined
    finish()
    stop()
    release.abort()
  }
}

/** Join one uniquely named connecting catalog, then admit its tools into this turn. */
async function joinDiscoveredCatalog(
  index: ToolIndexReader & Pick<McpCatalogHub, 'discoverySources'>,
  args: { query: string; source?: string },
  ctx: {
    signal: AbortSignal
    tools: {
      list(): { name: string }[]
    } & CatalogPorts
  },
): Promise<void> {
  const sources = index.discoverySources?.() ?? []
  if (!sources.length || !ctx.tools.admitMcpCatalog) return
  const query = discoveryName(args.query)
  const named = discoveryName(args.source ?? '')
  // Authority is applied to this choice only. A denied or failed exact name must not fall through.
  const match = chosenCatalog(sources, query, named)
  if (!match) return
  // Session authority decides before this search waits on a host-wide catalog.
  if (ctx.tools.authorizeMcpCatalog && !ctx.tools.authorizeMcpCatalog(match.id)) return
  try {
    await waitForNamedCatalog(match, ctx.signal, ctx.tools)
  } catch (error) {
    if (hardCatalogError(error)) throw error
    // A failed catalog still leaves the ordinary search result.
  }
  ctx.signal.throwIfAborted()
  if (match.state() !== 'ready') return
  if (ctx.tools.authorizeMcpCatalog && !ctx.tools.authorizeMcpCatalog(match.id)) return
  // Core drops a call that committed nothing. An unexpected admission failure is not that case.
  await ctx.tools.admitMcpCatalog(match.id)
}

const asksForSkills = (query: string): boolean => {
  const input = normalized(query)
  return input.includes('skill') || input.includes('技能')
}

function skillQueryIsGeneric(query: string): boolean {
  const words = normalized(query)
    .replaceAll(/skills?/gu, ' ')
    .replaceAll('技能', ' ')
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter(Boolean)
  if (words.length === 0) return true
  if (words.every((word) => GENERIC_SKILL_TERMS.has(word))) return true
  const remaining = normalized(query)
    .replaceAll(/skills?|技能/giu, '')
    .replaceAll(/[\s\p{P}]/gu, '')
  return /^(请|帮我|你能|可以|找到|查找|列出|我的|有什么|有|吗|呢|了|一个|些|使用)*$/u.test(remaining)
}

const textResult = (text: string, isError = false) => ({
  content: [{ type: 'text' as const, text }],
  ...(isError ? { isError: true as const } : {}),
})

function matchingSkills(runtime: SkillRuntimeDiscovery | undefined, query: string, limit: number) {
  if (!runtime || limit <= 0) return []
  const input = normalized(query)
  if (!input) return []
  const skillSearch = asksForSkills(input)
  const terms = input
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter((term) => term && term !== 'skill' && term !== 'skills' && term !== '技能')
  const generic = skillSearch && skillQueryIsGeneric(input)
  const ready = runtime
    .list()
    // `ready` is the narrow runtime projection of enabled + trusted + winner. The body remains
    // inside skill_read; this discovery bridge receives only the existing safe descriptor.
    .filter((skill) => skill.actual === 'ready' && modelVisibleSkill(runtime, skill.resourceId))
  return ready
    .map((skill) => {
      const name = normalized(skill.name)
      const description = normalized(skill.description ?? '')
      const nameMatch = input === name ? 20_000 : input.includes(name) ? 10_000 : 0
      const nameScore = terms.reduce((score, term) => score + (name.includes(term) ? 100 : 0), 0)
      const descriptionScore = terms.reduce((score, term) => score + (description.includes(term) ? 10 : 0), 0)
      return { skill, score: nameMatch + nameScore + descriptionScore }
    })
    .filter(({ score }) => generic || score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.skill.name.localeCompare(b.skill.name) ||
        a.skill.resourceId.localeCompare(b.skill.resourceId),
    )
    .slice(0, limit)
    .map(({ skill }) => skill)
}

const SEARCH_DESCRIPTION =
  'Search all available tools and ready Skills by name, description or parameter keywords. Call skill_read with the exact Skill name. Search loads matching deferred tools for the next request. Use tool_describe to inspect one tool by name.'

// The model keeps the historical query/limit schema. `source` stays on the execution schema so a
// caller can name one server without rewriting provider bytes for sessions that never search MCP.
const SEARCH_MODEL_PARAMETERS = Type.Object(
  {
    query: Type.String({ minLength: 1, maxLength: 256 }),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  },
  { additionalProperties: false },
)

export const toolSearchTool = (index: DiscoveryIndex, skills?: SkillRuntimeDiscovery) =>
  defineTool({
    name: 'tool_search',
    description: SEARCH_DESCRIPTION,
    parameters: Type.Object(
      {
        query: Type.String({ minLength: 1, maxLength: 256 }),
        source: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 128,
            description: 'MCP server display name or id explicitly requested for this lookup',
          }),
        ),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
      },
      { additionalProperties: false },
    ),
    modelParameters: SEARCH_MODEL_PARAMETERS,
    meta: READ_ONLY,
    async execute(args, ctx) {
      const search = async () => {
        await joinDiscoveredCatalog(index, args, ctx)
        const limit = args.limit ?? 5
        const skillHits = matchingSkills(skills, args.query, limit)
        const exactSkill = skillHits.some((skill) => normalized(skill.name) === normalized(args.query))
        // A Skill lookup must retain a discovery slot even if matching deferred tools occupy the
        // index. Otherwise an exact Skill can be silently hidden by an unrelated MCP result.
        const reserveSkillSlot = skillHits.length > 0 && (asksForSkills(args.query) || exactSkill)
        const toolLimit = reserveSkillSlot ? limit - 1 : limit
        // A ready row can arrive after the turn snapshot was frozen. Its index identifies
        // the owner, but only Core can admit the live definition under this session's filter.
        const aliases = new Map(
          (index.adjustments?.() ?? []).flatMap((server) =>
            server.renamed.map(({ name, as }) => [as, name] as const),
          ),
        )
        if (!args.source && index.ownerOf && ctx.tools.admitMcpCatalog) {
          // The index ranks all servers. Only rows actually admitted by Core may occupy a slot.
          let present = new Set(ctx.tools.list().map((tool) => tool.name))
          const checked = new Set<string>()
          for (let size = toolLimit; size > 0; size *= 2) {
            const hits = index.search(args.query, size)
            for (const hit of hits) {
              if (present.has(hit.name)) continue
              const owner = index.ownerOf(hit.name)
              if (!owner || checked.has(owner)) continue
              checked.add(owner)
              if (ctx.tools.authorizeMcpCatalog?.(owner) === false) continue
              await ctx.tools.admitMcpCatalog(owner)
              present = new Set(ctx.tools.list().map((tool) => tool.name))
            }
            if (hits.length < size || hits.filter((hit) => present.has(hit.name)).length >= toolLimit) break
          }
        }
        const catalog = ctx.tools.list()
        const names = new Set(catalog.map((tool) => tool.name))
        // A deferred tool's group label (an MCP server's name) is searchable with its description,
        // because that label is all the model saw of the tool before searching.
        const local = catalog.map((tool) => ({
          name: tool.name,
          description: tool.meta.discoveryGroup
            ? `${tool.description} ${tool.meta.discoveryGroup}`
            : tool.description,
          schema: JSON.stringify(tool.parameters),
          ...(aliases.has(tool.name) ? { remoteName: aliases.get(tool.name)! } : {}),
        }))
        const hits = [
          ...scoreToolIndexRows(local, args.query, toolLimit),
          // Visible catalog rows are authoritative. Overfetch so indexed duplicates cannot hide
          // lower-ranked MCP-only results, then use the same canonical ranking for both sources.
          ...(ctx.tools.availability
            ? []
            : index.search(args.query, toolLimit + names.size).filter((hit) => !names.has(hit.name))),
        ]
          .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
          .filter((hit, i, all) => all.findIndex((row) => row.name === hit.name) === i)
          .slice(0, toolLimit)
        const toolRows = []
        for (const { name } of hits) {
          const tool = catalog.find((item) => item.name === name)
          const availability = ctx.tools.availability?.(name)
          if (
            ctx.tools.disclose &&
            tool?.meta.deferLoading === true &&
            (availability?.status === 'deferred' || availability?.reason === 'catalog')
          ) {
            await ctx.tools.disclose(name)
            toolRows.push(
              `${name} — ${tool.description}\nLoaded for the next model request. Normal validation and authorization still apply.`,
            )
            continue
          }
          toolRows.push(
            `${name} — ${tool?.description ?? index.get(name)?.description ?? ''}` +
              `\n${ctx.tools.availability?.(name).message ?? 'Availability unknown (request snapshot unavailable); use the schemas supplied in the current model request and refresh discovery after the next model request.'}`,
          )
        }
        const visibleTools = toolRows.slice(0, toolLimit)
        const visibleSkills = skillHits.slice(0, limit - visibleTools.length)
        if (visibleTools.length === 0 && visibleSkills.length === 0)
          return textResult(skills ? 'no matching tools or ready Skills' : 'no matching tools')
        const skillRows = visibleSkills.map(
          (skill) =>
            `Skill ${skill.name} — ${skill.description ?? ''}\n` +
            'Call skill_read with this exact name. Do not search the workspace filesystem.',
        )
        return textResult([...visibleTools, ...skillRows].join('\n'))
      }
      if (!skills) return search()
      if (typeof skills.runInWorkspace !== 'function')
        throw Object.assign(new Error('E_WORKSPACE_REQUIRED: Skill discovery has no workspace invocation'), {
          code: 'E_WORKSPACE_REQUIRED',
        })
      return skills.runInWorkspace(ctx.session.key, async () => search())
    },
  })

/**
 * The MCP tools a bare tool name (`create_issue`) can mean: each `mcp__<server>__create_issue`, visible
 * or indexed. A model often drops the server prefix it was shown once; the exact name still wins.
 */
function mcpToolsNamed(name: string, visible: readonly string[], index: ToolIndexReader): string[] {
  if (name.startsWith('mcp__')) return []
  const suffix = `__${name}`
  return [...new Set([...visible, ...index.search(name, 100).map((hit) => hit.name)])]
    .filter((candidate) => {
      if (!candidate.startsWith('mcp__') || !candidate.endsWith(suffix)) return false
      const server = candidate.slice('mcp__'.length, -suffix.length)
      return server.length > 0 && !server.includes('__')
    })
    .sort()
}

async function describeConnectingMcpTool(index: DiscoveryIndex, name: string, ctx: ToolContext) {
  const { signal, tools } = ctx
  if (!tools.admitMcpCatalog || !index.ownerOf || !name.startsWith('mcp__') || !TOOL_NAME_PATTERN.test(name))
    return
  // Resolve ambiguity across all mounted sources before considering readiness or session authority.
  const matches = (index.discoverySources?.() ?? []).filter(({ id }) => {
    const prefix = mcpStablePrefix(id)
    return name.length > prefix.length && name.startsWith(prefix)
  })
  const [match, other] = matches
  if (
    !match ||
    other ||
    match.state() !== 'connecting' ||
    !match.waitForCatalog ||
    tools.authorizeMcpCatalog?.(match.id, name) !== true
  )
    return

  signal.throwIfAborted()
  let joined: boolean
  try {
    joined = await waitForNamedCatalog(match, signal, tools, name)
  } catch (error) {
    if (hardCatalogError(error)) throw error
    signal.throwIfAborted()
    return
  }
  signal.throwIfAborted()
  // The same id may now refer to another mount. A live exact owner is required even if the
  // connection became ready, since the tool could be unknown or withheld pending review.
  const isCurrent = () =>
    match.state() === 'ready' &&
    index.discoverySources?.().includes(match) &&
    index.ownerOf?.(name) === match.id &&
    tools.authorizeMcpCatalog?.(match.id, name) === true
  if (!joined || !isCurrent()) return
  await tools.admitMcpCatalog(match.id)
  signal.throwIfAborted()
  const visible = () => isCurrent() && tools.list().find((tool) => tool.name === name)
  if (!visible()) return
  await tools.disclose?.(name)
  signal.throwIfAborted()
  const tool = visible()
  if (tool) return describeVisibleTool(tool)
}

function describeVisibleTool(tool: ToolDef) {
  return textResult(
    `${tool.name}: ${tool.description}\n${describeParameters(JSON.stringify(tool.parameters), tool.modelParameters)}`,
  )
}

export const toolDescribeTool = (index: DiscoveryIndex) =>
  defineTool({
    name: 'tool_describe',
    description:
      'Load an available tool by exact name for subsequent model requests and show its parameters. An MCP tool may also be named without its mcp__<server>__ prefix when only one server offers it. Loading grants no permission; normal validation and authorization still apply.',
    parameters: Type.Object(
      { name: Type.String({ minLength: 1, maxLength: 256 }) },
      { additionalProperties: false },
    ),
    meta: READ_ONLY,
    async execute(args, ctx) {
      const tools = ctx.tools.list()
      const visibleNames = new Set(tools.map((tool) => tool.name))
      const raw = args.name
      const candidates =
        visibleNames.has(raw) || index.get(raw)
          ? [raw]
          : [
              ...new Set([
                ...mcpToolsNamed(raw, [...visibleNames], index),
                ...(index.adjustments?.() ?? []).flatMap((server) =>
                  server.renamed.filter((row) => row.name === raw).map((row) => row.as),
                ),
              ]),
            ]
      if (!candidates.length && !index.retiredBy?.(raw))
        return (await describeConnectingMcpTool(index, raw, ctx)) ?? textResult(`unknown tool: ${raw}`, true)
      const owners = new Set(
        candidates.filter((name) => !visibleNames.has(name)).map((name) => index.ownerOf?.(name)),
      )
      for (const owner of owners)
        if (owner && ctx.tools.authorizeMcpCatalog?.(owner) !== false)
          await ctx.tools.admitMcpCatalog?.(owner)
      const admitted = new Map(ctx.tools.list().map((tool) => [tool.name, tool]))
      const named = candidates
        .filter((name) => admitted.has(name) || (!ctx.tools.availability && index.get(name)))
        .sort()
      if (named.length > 1)
        return textResult(
          `ambiguous tool name: ${raw}; more than one MCP server offers it. Use one exact name: ${named.join(', ')}`,
          true,
        )
      const name = named[0] ?? raw
      const visible = admitted.get(name)
      if (visible) {
        await ctx.tools.disclose?.(visible.name)
        return describeVisibleTool(visible)
      }
      const row = ctx.tools.availability ? undefined : index.get(name)
      if (!row) {
        const retired = index.retiredBy?.(name)
        if (retired && ctx.tools.authorizeMcpCatalog?.(retired, name) === true)
          return textResult(
            `Retired MCP tool ${name} from server ${retired}; search the current catalog for a replacement.`,
            true,
          )
        return textResult(`unknown tool: ${args.name}`, true)
      }
      return textResult(`${row.name}: ${row.description}\n${describeParameters(row.schema)}`)
    },
  })
