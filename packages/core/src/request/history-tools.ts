import { canonicalJson } from '@agnes/core-common/request/hash'
import { estimateTokens } from '@agnes/extension-api'
import type { ModelRecord } from '@agnes/protocol'
import { bundledHistoryTool } from '@agnes/protocol/bundled-history-tool'
import { compactionSettingsFor, compactionTriggerTokens } from '../execution/turn/gate.js'
import { confirmedDescribes, loadedToolNames } from '../execution/turn/tool-disclosure.js'
import { disclosureIdentity } from '../registry/tool-membership.js'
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
