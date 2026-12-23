import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { OpStateObj } from '@agnes/core-common/step/op-state'
import type { EventInput } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { ToolContext } from '@agnes/extension-api'
import { mcpServerExtensionId, mcpStablePrefix } from '@agnes/extension-api/mcp-naming'
import { sessionIdentity } from '../../loop/scope.js'
import type { RegisteredTool, RegistrySnapshot } from '../../registry/tools.js'
import { frozenMcpCatalogScope } from '../../runtime/mcp-catalog-scope.js'
import { modelVisibleTool, toolsForModel } from '../../step/model-tools.js'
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

function isManagedBrowser(tool: RegisteredTool): boolean {
  return (
    tool.name === 'browser' &&
    tool.packageIdentity === '@agnes/browser' &&
    tool.source.pluginRowId === 'ext:browser/main' &&
    tool.source.trust === 'trusted'
  )
}

const sentNames = new WeakMap<object, Set<string>>()

/** Remember only attested names that were actually offered to this session. */
export function rememberMcpNames(s: SessionImpl, tools: readonly { name: string }[]): void {
  for (const { name } of tools) {
    const def = s.turn?.snapshot.byName.get(name)
    if (!def || !isMcpTool(def)) continue
    const session = sessionIdentity(s)
    const names = sentNames.get(session) ?? new Set<string>()
    names.delete(name)
    names.add(name)
    if (names.size > 1000) names.delete(names.values().next().value!)
    sentNames.set(session, names)
  }
}

export function missingToolMessage(s: SessionImpl, name: string): string {
  return sentNames.get(sessionIdentity(s))?.has(name)
    ? `Previously offered MCP tool ${name} is retired or unavailable in this catalog; search for a replacement.`
    : `unknown tool ${name}`
}

// A frozen turn may only continue to use the same admitted MCP or managed browser definition.
// Its connection or runtime registration can change between model requests or while an
// authorization prompt is outstanding.
export function currentCatalogTool(s: SessionImpl, definition: RegisteredTool): RegisteredTool | undefined {
  if (isManagedBrowser(definition)) {
    const current = s.currentTools().resolve(definition.name)
    // Host creates a fresh, immutable source object on each registration; auto-deferral
    // may copy the definition into a turn but preserves this registration identity.
    return current?.source === definition.source ? current : undefined
  }
  if (!isMcpTool(definition)) return definition
  const live = s.currentTools().resolve(definition.name)
  return live &&
    isOwnedMcpTool(live, definition.source.source) &&
    live.definitionFingerprint === definition.definitionFingerprint
    ? live
    : undefined
}

export function currentCatalogSnapshot(s: SessionImpl, snapshot: RegistrySnapshot): RegistrySnapshot {
  const retired = new Set(
    [...snapshot.byName.values()].filter((tool) => !currentCatalogTool(s, tool)).map((tool) => tool.name),
  )
  return retired.size ? merge(snapshot, [], retired) : snapshot
}

export function visibleCatalog(
  s: SessionImpl,
  snapshot: RegistrySnapshot,
  images: boolean,
): RegistrySnapshot {
  return toolsForModel(currentCatalogSnapshot(s, snapshot), images)
}

export function catalogDispatch(s: SessionImpl, def: RegisteredTool | undefined): RegisteredTool | undefined {
  if (!def || (!isMcpTool(def) && !isManagedBrowser(def))) return def
  return {
    ...def,
    execute: async (args, ctx) => {
      const live = currentCatalogTool(s, def)
      if (live) return live.execute(args, ctx)
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: isManagedBrowser(def)
              ? 'The browser runtime is no longer available for this call.'
              : `MCP tool ${def.name} was retired or replaced; search the current catalog.`,
          },
        ],
      }
    },
  }
}

/** The built-in discovery tool that can admit a catalog which is not in this request yet. */
function isCatalogSearch(tool: RegisteredTool): boolean {
  return (
    tool.name === 'tool_search' &&
    tool.source.trust === 'builtin' &&
    tool.source.source === 'agnes/mcp-search' &&
    tool.packageIdentity === '@agnes/base'
  )
}

function turnHasMcpVisibility(turn: Turn): boolean {
  for (const tool of turn.snapshot.byName.values()) {
    if (isMcpTool(tool) || isCatalogSearch(tool)) return true
  }
  return false
}

function isOwnedMcpTool(tool: RegisteredTool, owner: string): boolean {
  return isMcpTool(tool) && tool.source.source === owner
}

/**
 * Names a turn may wait on. A role ceiling replaces the preset allow. A session allow only narrows.
 * Denies apply whenever an allow list exists. No allow list leaves discovery open; dispatch still gates.
 */
function effectiveCatalogNames(s: SessionImpl): readonly string[] | undefined {
  const role = s.roleAuthority?.tools.ids
  const preset = s.preset.tools.allow
  const sessionAllow = s.toolFilter.allow
  if (role === undefined && preset === undefined && sessionAllow === undefined) return undefined
  const base = role ?? preset ?? sessionAllow ?? []
  const narrowed =
    (role !== undefined || preset !== undefined) && sessionAllow !== undefined
      ? base.filter((name) => sessionAllow.includes(name))
      : base
  const deny = new Set(s.toolFilter.deny ?? [])
  return deny.size ? narrowed.filter((name) => !deny.has(name)) : narrowed
}

function attestedOwner(tool: RegisteredTool | undefined): string | undefined {
  return tool && isMcpTool(tool) ? tool.source.source : undefined
}

/** Live registration wins. A turn snapshot covers a tool that was known and then left the live view. */
function knownCatalogOwner(s: SessionImpl, name: string): string | undefined {
  const live = s.currentTools().resolve(name)
  if (live) return attestedOwner(live)
  return attestedOwner(s.turn?.snapshot?.byName?.get(name))
}

/**
 * A known tool selects only its attested server. A name with no owner evidence still uses the prefix,
 * so an unresolved overlapping id can join every candidate until the registry records one owner.
 */
export function mcpCatalogAuthorized(s: SessionImpl, serverId: string): boolean {
  const names = effectiveCatalogNames(s)
  if (names === undefined) return true
  const ownerId = mcpServerExtensionId(serverId)
  const prefix = mcpStablePrefix(serverId)
  return names.some((name) => {
    const known = knownCatalogOwner(s, name)
    return known !== undefined ? known === ownerId : name.startsWith(prefix)
  })
}

/** Diagnostic rows can be absent from the live registry. Check their canonical name
 * against the same role, preset and session restrictions as tool discovery. */
export function canDescribeMcp(s: SessionImpl, serverId: string, name?: string): boolean {
  if (!mcpCatalogAuthorized(s, serverId)) return false
  if (name === undefined) return true
  const names = effectiveCatalogNames(s)
  const owner = knownCatalogOwner(s, name)
  return (
    !toolFilterRule(s.toolFilter, name) &&
    (!names || names.includes(name)) &&
    (owner === undefined || owner === mcpServerExtensionId(serverId))
  )
}

/**
 * Subscribe to registry and settings changes before checking the selected discovery scope.
 * An absent name selects server authority. Otherwise use the same exact-name check as describe.
 */
function watchMcpCatalogAuthority(
  s: SessionImpl,
  serverId: string,
  onWithdrawn: () => void,
  name?: string,
): () => void {
  let stopped = false
  const check = () => {
    if (stopped) return
    try {
      if (!canDescribeMcp(s, serverId, name)) onWithdrawn()
    } catch (error) {
      stop()
      throw error
    }
  }
  const offTools = s.currentTools().onChange(check)
  const offSettings = s.onSettingsChanged(check)
  function stop() {
    stopped = true
    offTools()
    offSettings()
  }
  check()
  return stop
}

/** Ports handed only to the attested built-in discovery tool. */
export function searchCatalogAdmission(
  s: SessionImpl,
  name: string,
  def: RegisteredTool,
): {
  admitMcpCatalog?: (serverId: string, signal: AbortSignal) => Promise<void>
  authorizeMcpCatalog?: (serverId: string, name?: string) => boolean
  watchMcpCatalog?: ToolContext['tools']['watchMcpCatalog']
} {
  if (
    (name !== 'tool_search' && name !== 'tool_describe') ||
    def.source.trust !== 'builtin' ||
    def.source.source !== 'agnes/mcp-search' ||
    def.packageIdentity !== '@agnes/base'
  )
    return {}
  return {
    admitMcpCatalog: (serverId, signal) => admitTurnMcpCatalog(s, serverId, signal),
    authorizeMcpCatalog: (serverId, name) => canDescribeMcp(s, serverId, name),
    watchMcpCatalog: (serverId, onWithdrawn, toolName) =>
      watchMcpCatalogAuthority(s, serverId, onWithdrawn, toolName),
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

/**
 * The first MCP visibility for this turn.
 * An empty list is recorded when this turn can still gain an MCP tool: official catalog search is
 * in the snapshot, the snapshot freeze saw an enabled trusted mounted catalog, or the caller
 * observed the built-in readiness note. The mounted-catalog fact is taken when the snapshot
 * freezes, so a server that becomes ready before this request still commits the empty list.
 * A later arrival stays out until admission. A turn with none of those writes nothing, and its
 * program-counter transcript stays where it was.
 * Undefined when this turn already has a baseline, has no open operation, or has nothing to record.
 * The caller writes it in the same transaction as the model request.
 */
export async function turnMcpBaselineEvent(
  s: SessionImpl,
  catalogCanPublish = false,
): Promise<EventInput | undefined> {
  const turn = s.turn
  const op = s.op()
  if (!turn || !op || (!turnHasMcpVisibility(turn) && !catalogCanPublish && !frozenMcpCatalogScope(s)))
    return undefined
  const rows = trustedTurnRows(
    await scanAll((query) => s.d.log.scan(query), {
      type: BASELINE,
      lane: s.lane,
      fromSeq: op.meta.triggerSeq,
      toSeq: s.lastSeq,
    }),
    op.meta.turn,
  )
  if (rows.length) return undefined
  const tools = [...turn.snapshot.byName.values()]
    .filter((tool) => isMcpTool(tool))
    .map((tool) => ({ name: tool.name, fingerprint: tool.definitionFingerprint, owner: tool.source.source }))
    .sort((a, b) => a.name.localeCompare(b.name))
  return s.ev(BASELINE, { turn: op.meta.turn, tools }, { ignorable: true })
}

/** A refusal observed before storage. It is not an admission and does not fault the ledger. */
class CatalogAdmissionRefused extends Error {
  constructor() {
    super('mcp catalog admission refused before commit')
    this.name = 'CatalogAdmissionRefused'
  }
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
    [...s.currentTools().snapshot(s.lastSeq).byName.values()].filter((tool) => {
      const prior = turn.snapshot.byName.get(tool.name)
      return (
        isOwnedMcpTool(tool, owner) &&
        modelVisibleTool(tool, s.computerUseAllowed()) &&
        (!prior ||
          (isOwnedMcpTool(prior, owner) && prior.definitionFingerprint !== tool.definitionFingerprint))
      )
    })
  const tools: ToolIdentity[] = eligible().map((tool) => ({
    name: tool.name,
    fingerprint: tool.definitionFingerprint,
    owner,
  }))
  if (!tools.length) return
  const fingerprints = new Map(tools.map((tool) => [tool.name, tool.fingerprint]))
  const stillEligible = () => {
    const now = eligible().map((tool) => ({
      name: tool.name,
      fingerprint: tool.definitionFingerprint,
      owner,
    }))
    return (
      now.length === tools.length && now.every((tool) => fingerprints.get(tool.name) === tool.fingerprint)
    )
  }
  try {
    await s.d.log.append([s.ev(ADMITTED, { turn: op.meta.turn, serverId, tools }, { ignorable: true })], {
      commitCheck: () => {
        signal.throwIfAborted()
        if (
          s.turn !== turn ||
          s.op()?.meta.turn !== op.meta.turn ||
          !mcpCatalogAuthorized(s, serverId) ||
          !stillEligible()
        )
          throw new CatalogAdmissionRefused()
      },
    })
  } catch (error) {
    if (error instanceof CatalogAdmissionRefused) return
    throw error
  }
  if (s.turn === turn && s.op()?.meta.turn === op.meta.turn) {
    const additions = eligible().filter((tool) => fingerprints.get(tool.name) === tool.definitionFingerprint)
    turn.snapshot = merge(turn.snapshot, additions, new Set(additions.map((tool) => tool.name)))
  }
  signal.throwIfAborted()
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
