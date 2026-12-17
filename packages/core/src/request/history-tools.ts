import { canonicalJson } from '@agnes/core-common/request/hash'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import { estimateTokens } from '@agnes/extension-api'
import type { ModelRecord, ToolCall, ToolResult } from '@agnes/protocol'
import { bundledHistoryTool, historyToolKind } from '@agnes/protocol/bundled-history-tool'
import { compactionSettingsFor, compactionTriggerTokens } from '../execution/turn/gate.js'
import { confirmedDescribes, loadedToolNames } from '../execution/turn/tool-disclosure.js'
import { disclosureIdentity } from '../registry/tool-membership.js'
import { hasTrustedToolCallProvenance } from '../registry/tool-policy.js'
import type { RegisteredTool } from '../registry/tools.js'
import type { OpContext, SessionImpl } from '../step/session.js'
import { toolFilterRule } from '../step/tool-filter.js'
import type { ContextHistory } from './context-history.js'
import { callHeader } from './header-evidence.js'
import { modelToolSchema } from './tool-schema.js'

/** A discovery group is a display label. Only Host-attested readers participate in this workflow. */
export function historyReader(def?: RegisteredTool) {
  return (
    def &&
    bundledHistoryTool(def.source.source, def.source.trust, def.packageIdentity, def.name) &&
    def.meta.isReadOnly &&
    !def.meta.isDestructive &&
    !def.meta.outward &&
    def.meta.requiresApproval === 'never' &&
    !def.classify &&
    !def.source.action
  )
}

export function currentHistoryReader(s: SessionImpl, def?: RegisteredTool) {
  if (!def || !historyReader(def) || toolFilterRule(s.toolFilter, def.name)) return
  const key = disclosureIdentity(def)
  if (key && key === disclosureIdentity(s.currentTools().resolve(def.name))) return key
}

/** The receipt and requested window only select a reminder. Never treat snippets as instructions or use
 * a model's query to look outside the visible conversation. */
export function latestHistoryQuery(
  s: SessionImpl,
  history: ContextHistory,
  surface: readonly SurfaceNode[],
  trigger: number,
  offered: readonly string[],
) {
  const result = surface.findLast((n) => n.seq > trigger && n.kind === 'tool_result')?.event
  const seq = result?.sourceEventSeqs?.[0]
  if (!result || !seq || seq <= trigger || seq >= result.seq) return
  const data = result.data as ToolResult
  const info = data.structured as
    | { historyMatches?: number; historyEvidence?: boolean; originalPassage?: boolean }
    | undefined
  if (
    data.isError !== false ||
    data.partial ||
    data.interrupted ||
    data.cancelledBy ||
    data.transformedBy ||
    !info
  )
    return
  const row = history.rows.get(seq)
  if (row?.origin.incarnation !== history.incarnation || !hasTrustedToolCallProvenance(row.event)) return
  const call = row.event.data as ToolCall
  const { name } = call
  if (
    (historyToolKind(name) !== 'search' && name !== 'session_event_read') ||
    result.origin !== `tool:${name}` ||
    call.toolUseId !== data.toolUseId ||
    !offered.includes(name)
  )
    return
  const key = currentHistoryReader(s, s.turn?.snapshot.byName.get(name))
  const header = callHeader(history, row.event)
  if (
    !key ||
    !header?.some((d) => d.decision === 'auth-epoch' && d.reason === history.authEpoch) ||
    !header.some((d) => d.decision === 'offered-definition' && d.reason === key)
  )
    return
  if (name === 'session_event_read') {
    if (info.historyEvidence !== true) return
    const { before, after, neighbors } = call.args as { before?: number; after?: number; neighbors?: string }
    if ((before !== undefined || after !== undefined) && !before && !after) return
    if (neighbors === 'messages') return { window: 'messages' as const }
    const def = s.turn?.snapshot.byName.get(name)
    if ((before || after) && (def?.modelParameters ?? def?.parameters)?.properties?.neighbors)
      return { window: 'events' as const }
    return
  }
  const count = info.historyMatches
  if (count === undefined || !Number.isSafeInteger(count) || count < 0) return
  const args = call.args as { query?: unknown; sessionId?: unknown; seq?: unknown }
  const query = args?.query
  if (typeof query === 'string' && query.length <= 256 && query.trim())
    return {
      query: query.trim(),
      count,
      scoped: name === 'session_event_search',
      original:
        name === 'session_event_search' &&
        args.sessionId === history.session &&
        args.seq === undefined &&
        info.originalPassage === true,
    }
}

const reader = 'session_event_read'
const search = 'session_event_search'
const companions = new Map([
  ['session_search', [reader, search]],
  ['session_recall', [reader, search]],
  [search, [reader]],
  [reader, [search]],
  ['session_event_trace', [reader]],
])

export function historyHeadroom(s: SessionImpl, record: ModelRecord) {
  const window = Math.min(record.contextWindow, s.preset.model.contextWindow?.primary ?? Infinity)
  const reserve = Math.max(record.maxTokens, compactionSettingsFor(s, window).reserveTokens)
  return window - reserve - compactionTriggerTokens(s)
}

/** Optional request-local schemas. Do not record a second describe or infer one from a search hit.
 * The original request and this request must both admit the same registration of each reader. */
export function withHistoryCompanions(
  s: SessionImpl,
  ctx: OpContext,
  history: ContextHistory,
  admitted: readonly string[],
  record?: ModelRecord,
) {
  const loaded = loadedToolNames(s)
  const claims = confirmedDescribes(s)
  if (!record || !claims?.size || ctx.model.slot !== 'primary') return loaded
  const id = (name: string) =>
    admitted.includes(name) && currentHistoryReader(s, ctx.snapshot.byName.get(name))
  const selected = new Set(loaded)
  let room: number | undefined
  for (const [name, seq] of claims) {
    const peers = companions.get(name)
    if (!peers || !id(name)) continue
    const header = callHeader(history, history.rows.get(seq)?.event)
    if (!header?.some((d) => d.decision === 'auth-epoch' && d.reason === history.authEpoch)) continue
    for (const peer of peers) {
      const key = id(peer)
      const def = ctx.snapshot.byName.get(peer)
      if (!key || selected.has(peer) || def?.meta.deferLoading !== true) continue
      if (!header.some((d) => d.decision === 'deferred-definition' && d.reason === key)) continue
      // Cap speculative overhead even when the window is large. Final wire admission remains mandatory.
      room ??= Math.min(512, historyHeadroom(s, record))
      const cost = estimateTokens(canonicalJson(modelToolSchema(def)))
      if (cost > room) continue
      room -= cost
      selected.add(peer)
      if (selected.size === loaded.size + 2) return selected
    }
  }
  return selected
}
