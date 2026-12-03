import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { OpStateObj } from '@agnes/core-common/step/op-state'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import { mcpServerExtensionId } from '@agnes/extension-api/mcp-naming'
import type { RegisteredTool, RegistrySnapshot } from '../../registry/tools.js'
import { modelVisibleTool } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'

const EVENT = 'x/core/mcp-catalog-admitted'

type ToolIdentity = Readonly<{ name: string; fingerprint: string }>
type Turn = NonNullable<SessionImpl['turn']>

function isOwnedMcpTool(tool: RegisteredTool, owner: string): boolean {
  return tool.source.source === owner && tool.source.trust === 'builtin' && tool.packageIdentity === '@agnes/base'
}

function merge(snapshot: RegistrySnapshot, additions: readonly RegisteredTool[], rejected?: ReadonlySet<string>) {
  const byName = new Map([...snapshot.byName].filter(([name]) => !rejected?.has(name)))
  for (const tool of additions) if (!byName.has(tool.name)) byName.set(tool.name, tool)
  const defs = Object.freeze([...byName.values()].sort((a, b) => a.name.localeCompare(b.name)))
  const hash = sha256Hex(canonicalJson(defs.map((tool) => ({ name: tool.name, parameters: tool.parameters }))))
  return Object.freeze({ ...snapshot, defs, byName, hash })
}

/** Admit one server's tools into the open turn after discovery waited for that server's catalog. */
export async function admitTurnMcpCatalog(s: SessionImpl, serverId: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const turn = s.turn
  const op = s.op()
  if (!turn || !op) return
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
  }))
  if (!tools.length) return
  const fingerprints = new Map(tools.map((tool) => [tool.name, tool.fingerprint]))
  await s.d.log.append([s.ev(EVENT, { turn: op.meta.turn, serverId, tools }, { ignorable: true })])
  signal.throwIfAborted()
  if (s.turn !== turn || s.op()?.meta.turn !== op.meta.turn) return
  turn.snapshot = merge(
    turn.snapshot,
    eligible().filter((tool) => fingerprints.get(tool.name) === tool.definitionFingerprint),
  )
}

/** Drop admitted tools whose live definition no longer matches the fingerprint recorded for this turn. */
export async function restoreTurnMcpCatalog(s: SessionImpl, op: OpStateObj, turn: Turn): Promise<void> {
  const rows = await scanAll((query) => s.d.log.scan(query), {
    type: EVENT,
    lane: s.lane,
    fromSeq: op.meta.triggerSeq,
    toSeq: s.lastSeq,
  })
  const rejected = new Set<string>()
  for (const row of rows) {
    if (row.origin !== 'system' || row.trust !== 'trusted') continue
    const data = row.data as { turn?: unknown; serverId?: unknown; tools?: unknown }
    if (data?.turn !== op.meta.turn || typeof data.serverId !== 'string' || !Array.isArray(data.tools)) continue
    const owner = mcpServerExtensionId(data.serverId)
    for (const entry of data.tools) {
      if (!entry || typeof entry !== 'object') continue
      const name = (entry as { name?: unknown }).name
      const fingerprint = (entry as { fingerprint?: unknown }).fingerprint
      if (typeof name !== 'string' || typeof fingerprint !== 'string') continue
      const tool = turn.snapshot.byName.get(name)
      if (tool && isOwnedMcpTool(tool, owner) && tool.definitionFingerprint === fingerprint) rejected.delete(name)
      else if (tool) rejected.add(name)
    }
  }
  if (rejected.size) turn.snapshot = merge(turn.snapshot, [], rejected)
}
