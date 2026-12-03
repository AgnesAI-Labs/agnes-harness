import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { OpStateObj } from '@agnes/core-common/step/op-state'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import { mcpServerExtensionId, mcpStablePrefix } from '@agnes/extension-api/mcp-naming'
import type { RegisteredTool, RegistrySnapshot } from '../../registry/tools.js'
import { modelVisibleTool } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import { toolFilterRule } from '../../step/tool-filter.js'

const ADMITTED = 'x/core/mcp-catalog-admitted'
const BASELINE = 'x/core/mcp-catalog-baseline'
const MCP_OWNER = /^agnes\/mcp-[a-z0-9-]+-[a-f0-9]{8}$/

type ToolIdentity = Readonly<{ name: string; fingerprint: string; owner?: string }>
type Turn = NonNullable<SessionImpl['turn']>

function isMcpTool(tool: RegisteredTool): boolean {
  return (
    MCP_OWNER.test(tool.source.source) &&
    tool.source.trust === 'builtin' &&
    tool.packageIdentity === '@agnes/base'
  )
}

function isOwnedMcpTool(tool: RegisteredTool, owner: string): boolean {
  return isMcpTool(tool) && tool.source.source === owner
}

function allowsPrefix(names: readonly string[] | undefined, prefix: string): boolean {
  return names === undefined || names.some((name) => name.startsWith(prefix))
}

/** Deny lists name exact tools and do not block waiting for a server. An absent allow list permits it. */
export function mcpCatalogAuthorized(s: SessionImpl, serverId: string): boolean {
  const prefix = mcpStablePrefix(serverId)
  return (
    allowsPrefix(s.preset.tools.allow, prefix) &&
    allowsPrefix(s.toolFilter.allow, prefix) &&
    allowsPrefix(s.roleAuthority?.tools.ids, prefix)
  )
}

/** Ports handed only to the attested built-in discovery tool. */
export function searchCatalogAdmission(
  s: SessionImpl,
  name: string,
  def: RegisteredTool,
): {
  admitMcpCatalog?: (serverId: string, signal: AbortSignal) => Promise<void>
  authorizeMcpCatalog?: (serverId: string) => boolean
} {
  if (
    name !== 'tool_search' ||
    def.source.trust !== 'builtin' ||
    def.source.source !== 'agnes/mcp-search' ||
    def.packageIdentity !== '@agnes/base'
  )
    return {}
  return {
    admitMcpCatalog: (serverId, signal) => admitTurnMcpCatalog(s, serverId, signal),
    authorizeMcpCatalog: (serverId) => mcpCatalogAuthorized(s, serverId),
  }
}

function merge(
  snapshot: RegistrySnapshot,
  additions: readonly RegisteredTool[],
  rejected?: ReadonlySet<string>,
) {
  const byName = new Map([...snapshot.byName].filter(([name]) => !rejected?.has(name)))
  for (const tool of additions) if (!byName.has(tool.name)) byName.set(tool.name, tool)
  const defs = Object.freeze([...byName.values()].sort((a, b) => a.name.localeCompare(b.name)))
  const hash = sha256Hex(
    canonicalJson(defs.map((tool) => ({ name: tool.name, parameters: tool.parameters }))),
  )
  return Object.freeze({ ...snapshot, defs, byName, hash })
}

function identities(value: unknown): ToolIdentity[] {
  if (!Array.isArray(value)) return []
  const tools: ToolIdentity[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const name = (entry as { name?: unknown }).name
    const fingerprint = (entry as { fingerprint?: unknown }).fingerprint
    const owner = (entry as { owner?: unknown }).owner
    if (typeof name !== 'string' || typeof fingerprint !== 'string') continue
    tools.push({ name, fingerprint, ...(typeof owner === 'string' ? { owner } : {}) })
  }
  return tools
}

function trustedTurnRows(rows: readonly { origin?: string; trust?: string; data?: unknown }[], turn: number) {
  return rows.filter((row) => {
    if (row.origin !== 'system' || row.trust !== 'trusted') return false
    const data = row.data as { turn?: unknown } | undefined
    return data?.turn === turn
  })
}

/** Record the MCP tools this turn can already see, once, before the first model request. */
export async function ensureTurnMcpBaseline(s: SessionImpl): Promise<void> {
  const turn = s.turn
  const op = s.op()
  if (!turn || !op) return
  const rows = trustedTurnRows(
    await scanAll((query) => s.d.log.scan(query), {
      type: BASELINE,
      lane: s.lane,
      fromSeq: op.meta.triggerSeq,
      toSeq: s.lastSeq,
    }),
    op.meta.turn,
  )
  if (rows.length) return
  const tools = [...turn.snapshot.byName.values()]
    .filter((tool) => isMcpTool(tool))
    .map((tool) => ({ name: tool.name, fingerprint: tool.definitionFingerprint, owner: tool.source.source }))
    .sort((a, b) => a.name.localeCompare(b.name))
  await s.d.log.append([s.ev(BASELINE, { turn: op.meta.turn, tools }, { ignorable: true })])
}

/** Admit one server's tools into the open turn after discovery waited for that server's catalog. */
export async function admitTurnMcpCatalog(
  s: SessionImpl,
  serverId: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  const turn = s.turn
  const op = s.op()
  if (!turn || !op || !mcpCatalogAuthorized(s, serverId)) return
  const owner = mcpServerExtensionId(serverId)
  const eligible = () =>
    [...s.currentTools().snapshot(s.lastSeq).byName.values()].filter(
      (tool) =>
        isOwnedMcpTool(tool, owner) &&
        !turn.snapshot.byName.has(tool.name) &&
        modelVisibleTool(tool, s.computerUseAllowed()),
    )
  const tools: ToolIdentity[] = eligible().map((tool) => ({
    name: tool.name,
    fingerprint: tool.definitionFingerprint,
    owner,
  }))
  if (!tools.length) return
  const fingerprints = new Map(tools.map((tool) => [tool.name, tool.fingerprint]))
  await s.d.log.append([s.ev(ADMITTED, { turn: op.meta.turn, serverId, tools }, { ignorable: true })])
  signal.throwIfAborted()
  if (s.turn !== turn || s.op()?.meta.turn !== op.meta.turn) return
  turn.snapshot = merge(
    turn.snapshot,
    eligible().filter((tool) => fingerprints.get(tool.name) === tool.definitionFingerprint),
  )
}

function legacyRestore(turn: Turn, rows: readonly { data?: unknown }[], turnId: number): void {
  const rejected = new Set<string>()
  for (const row of rows) {
    const data = row.data as { turn?: unknown; serverId?: unknown; tools?: unknown }
    if (data?.turn !== turnId || typeof data.serverId !== 'string') continue
    const owner = mcpServerExtensionId(data.serverId)
    for (const entry of identities(data.tools)) {
      const tool = turn.snapshot.byName.get(entry.name)
      if (tool && isOwnedMcpTool(tool, owner) && tool.definitionFingerprint === entry.fingerprint)
        rejected.delete(entry.name)
      else if (tool) rejected.add(entry.name)
    }
  }
  if (rejected.size) turn.snapshot = merge(turn.snapshot, [], rejected)
}

/**
 * A turn with a baseline keeps an MCP tool only when that baseline or a later admission recorded it
 * and the live owner, fingerprint and authorization still match. A turn from before baselines exist
 * only drops an admission whose fingerprint no longer matches.
 */
export async function restoreTurnMcpCatalog(s: SessionImpl, op: OpStateObj, turn: Turn): Promise<void> {
  const range = { lane: s.lane, fromSeq: op.meta.triggerSeq, toSeq: s.lastSeq }
  const [baselineRows, admittedRows] = await Promise.all([
    scanAll((query) => s.d.log.scan(query), { ...range, type: BASELINE }),
    scanAll((query) => s.d.log.scan(query), { ...range, type: ADMITTED }),
  ])
  const baseline = trustedTurnRows(baselineRows, op.meta.turn)[0]
  const admitted = trustedTurnRows(admittedRows, op.meta.turn)
  if (!baseline) {
    legacyRestore(turn, admitted, op.meta.turn)
    return
  }
  const allowed = new Map<string, { fingerprint: string; owner: string }>()
  for (const entry of identities((baseline.data as { tools?: unknown }).tools)) {
    if (entry.owner) allowed.set(entry.name, { fingerprint: entry.fingerprint, owner: entry.owner })
  }
  for (const row of admitted) {
    const data = row.data as { serverId?: unknown; tools?: unknown }
    if (typeof data.serverId !== 'string') continue
    const owner = mcpServerExtensionId(data.serverId)
    for (const entry of identities(data.tools))
      allowed.set(entry.name, { fingerprint: entry.fingerprint, owner: entry.owner ?? owner })
  }
  const rejected = new Set<string>()
  for (const tool of turn.snapshot.byName.values()) {
    if (!isMcpTool(tool)) continue
    const record = allowed.get(tool.name)
    const authorized =
      modelVisibleTool(tool, s.computerUseAllowed()) && toolFilterRule(s.toolFilter, tool.name) === undefined
    if (
      !record ||
      record.fingerprint !== tool.definitionFingerprint ||
      !isOwnedMcpTool(tool, record.owner) ||
      !authorized
    )
      rejected.add(tool.name)
  }
  if (rejected.size) turn.snapshot = merge(turn.snapshot, [], rejected)
}
