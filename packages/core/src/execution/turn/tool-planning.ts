import { sha256Hex } from '@agnes/core-common/request/hash'
import type { CostLedger, EffectIntent } from '@agnes/core-ledger/reduce/shapes'
import { estimateRequestTokens } from '@agnes/extension-api/host'
import type { RequestBody, RequestHeader, RequestSent } from '@agnes/protocol'
import type { ContextHistory } from '../../request/context-history.js'
import { toolSchemaHash } from '../../request/tool-schema.js'
import type { SessionImpl } from '../../step/session.js'

/** A compaction estimate, a fork's inherited usage and a different route cannot calibrate this turn. */
function previousInput(s: SessionImpl, history: ContextHistory, wire: RequestBody) {
  const anchor = s.state.lastLedgerTokens
  const op = s.op()
  if (!anchor || !op || op.step !== 0) return
  const charge = history.rows.get(anchor.seq)
  if (
    charge?.origin.session !== history.session ||
    charge.origin.incarnation !== history.incarnation ||
    charge.event.type !== 'cost/ledger' ||
    charge.event.lane !== s.lane ||
    charge.event.origin !== 'system' ||
    charge.event.trust !== 'trusted'
  )
    return
  const cost = charge.event.data as CostLedger
  if (cost.purpose !== 'inference' || cost.model !== wire.model || cost.interrupted || cost.adjustment) return
  for (const [end, turn] of s.state.completedTurns) {
    if (turn.lane !== s.lane || turn.turn !== op.meta.turn - 1) continue
    if (anchor.seq <= turn.startSeq || anchor.seq >= end) return
    if (s.surface().findLast((node) => node.kind === 'assistant')?.seq !== turn.lastAssistantSeq) return
    for (let seq = anchor.seq - 1; seq > turn.startSeq; seq--) {
      const sent = history.rows.get(seq)?.event
      if (sent?.type !== 'request/sent' || sent.lane !== s.lane) continue
      const stamp = sent.data as RequestSent
      const [headerSeq, intentSeq] = sent.sourceEventSeqs ?? []
      if (
        !headerSeq ||
        !intentSeq ||
        headerSeq <= turn.startSeq ||
        intentSeq <= headerSeq ||
        intentSeq >= seq
      )
        return
      const header = history.rows.get(headerSeq)?.event
      const intent = history.rows.get(intentSeq)?.event
      const data = intent?.data as EffectIntent | undefined
      if (
        sent.origin !== 'system' ||
        sent.trust !== 'trusted' ||
        header?.type !== 'request/header' ||
        header.origin !== 'system' ||
        header.trust !== 'trusted' ||
        header.lane !== s.lane ||
        (header.data as RequestHeader).prompt_prefix_hash !== sha256Hex('turn\n' + wire.system) ||
        intent?.type !== 'effect/intent' ||
        intent.origin !== 'system' ||
        intent.trust !== 'trusted' ||
        intent.lane !== s.lane ||
        data?.kind !== 'inference' ||
        data.slot !== 'primary' ||
        data.effectId !== cost.effectId ||
        stamp.model.route !== wire.route ||
        stamp.model.id !== wire.model ||
        stamp.contract_id !== wire.contractId ||
        stamp.tool_schema_hash !== toolSchemaHash(wire.tools)
      )
        return
      return cost.tokens.input + cost.tokens.cacheRead + cost.tokens.cacheWrite
    }
  }
}

/** Charge new text and the last assistant output at planning density. The completed
 * request measured its input only. Never apply that reading to a tool exchange. */
export function denseToolInput(s: SessionImpl, wire: RequestBody, limit: number, history?: ContextHistory) {
  const dense = estimateRequestTokens(wire, 'tool-planning')
  if (
    !history ||
    dense <= limit ||
    wire.messages.some(
      (m) =>
        m.role === 'tool_result' ||
        (m.role === 'assistant' && m.toolCalls?.length) ||
        m.content.some((b) => b.type !== 'text'),
    )
  )
    return dense
  const last = wire.messages.findLastIndex((m) => m.role === 'assistant')
  if (last <= 0) return dense
  const input = previousInput(s, history, wire)
  if (!input) return dense
  const conversation = { ...wire, system: '', tools: [], messages: wire.messages.slice(0, last) }
  const normal = estimateRequestTokens(conversation)
  if (input < normal) return dense
  // Keep both the live prefix at full density and the earlier provider input
  // plus all new text as floors. The original full-wire estimate caps this hint.
  const growth = estimateRequestTokens(
    { ...conversation, messages: wire.messages.slice(last) },
    'tool-planning',
  )
  const premium = estimateRequestTokens(conversation, 'tool-planning') - normal
  return Math.min(dense, Math.max(dense - premium, input + growth))
}
