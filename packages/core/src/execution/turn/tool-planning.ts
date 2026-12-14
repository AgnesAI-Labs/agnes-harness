import { sha256Hex } from '@agnes/core-common/request/hash'
import type { CostLedger, EffectIntent } from '@agnes/core-ledger/reduce/shapes'
import { estimateRequestTokens } from '@agnes/extension-api/host'
import type { RequestBody, RequestHeader, RequestSent } from '@agnes/protocol'
import type { ContextHistory } from '../../request/context-history.js'
import { NESTED_RESULT_PREFIX } from '../../request/render-history.js'
import { toolSchemaHash } from '../../request/tool-schema.js'
import type { SessionImpl, TurnMemory } from '../../step/session.js'

/** A compaction estimate, a fork's inherited usage and a different route cannot calibrate this turn. */
function reportedInput(s: SessionImpl, history: ContextHistory, wire: RequestBody) {
  const anchor = s.state.lastLedgerTokens
  if (!anchor) return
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
  return { anchor, cost, input: cost.tokens.input + cost.tokens.cacheRead + cost.tokens.cacheWrite }
}

function previousInput(s: SessionImpl, history: ContextHistory, wire: RequestBody) {
  const op = s.op()
  if (!op || op.step !== 0) return
  const measured = reportedInput(s, history, wire)
  if (!measured) return
  const { anchor, cost } = measured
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
      return measured.input
    }
  }
}

/** A completed request measured its input only. Keep tool calls, receipts,
 * the last assistant output and new messages at full planning density. */
export function denseToolInput(s: SessionImpl, wire: RequestBody, limit: number, history?: ContextHistory) {
  const dense = estimateRequestTokens(wire, 'tool-planning')
  if (!history || dense <= limit || wire.messages.some((m) => m.content.some((b) => b.type !== 'text')))
    return dense
  const last = wire.messages.findLastIndex((m) => m.role === 'assistant' && !m.toolCalls?.length)
  if (last <= 0) return dense
  const tail = wire.messages.slice(last)
  if (tail.some((m, i) => i > 0 && m.role !== 'user')) return dense
  const input = previousInput(s, history, wire)
  if (!input) return dense
  return priceGrowth(wire, last, input, dense)
}

/** How a `[nested result]` notice opens once it is rendered for the model. */
const NESTED_NOTICE = `<harness kind="notice">\n${NESTED_RESULT_PREFIX}`

function priceGrowth(wire: RequestBody, last: number, input: number, dense: number) {
  const conversation = { ...wire, system: '', tools: [], messages: wire.messages.slice(0, last) }
  const normal = estimateRequestTokens(conversation)
  if (input < normal) return dense
  // A read several turns ago shouldn't inflate every later line of prose.
  // Discount only the extra density of plain dialogue, never that of tool data.
  const prose = conversation.messages.filter((m) => {
    if (m.role === 'assistant') return !m.toolCalls?.length
    // Deferred nested calls deliver their preview in a user-role runtime note.
    const header = m.content[0]
    return m.role === 'user' && header?.type === 'text' && !header.text.startsWith(NESTED_NOTICE)
  })
  const text = { ...conversation, messages: prose }
  const baseline = prose.length === conversation.messages.length ? normal : estimateRequestTokens(text)
  const premium = estimateRequestTokens(text, 'tool-planning') - baseline
  const growth = estimateRequestTokens(
    { ...conversation, messages: wire.messages.slice(last) },
    'tool-planning',
  )
  return Math.min(dense, Math.max(dense - premium, input + growth))
}

// Retain a digest only while the tool turn is open. Per-request notes were
// charged on the old request but do not become part of the reusable prefix.
const measuredSteps = new WeakMap<
  TurnMemory,
  {
    size: number
    digest: string
    effectId: string
    step: number
    intent: number
  }
>()

function prefix(wire: RequestBody, size: number) {
  return sha256Hex(
    JSON.stringify([
      wire.route,
      wire.model,
      wire.contractId,
      wire.system,
      wire.tools,
      wire.messages.slice(0, size),
    ]),
  )
}

export function rememberToolStep(
  turn: TurnMemory,
  wire: RequestBody,
  effectId: string,
  step: number,
  intent: number,
) {
  const size = wire.messages.length - (wire.requestOnlyMessages ?? 0)
  if (size < 1 || wire.messages.some((m) => m.content.some((b) => b.type !== 'text'))) return
  measuredSteps.set(turn, { size, digest: prefix(wire, size), step, effectId, intent })
}

/** Only after a failed summary. Require a reported primary charge for this
 * exact step and a settled exchange. All newly added data keeps full density. */
export function measuredToolInput(s: SessionImpl, history: ContextHistory, wire: RequestBody) {
  const prior = s.turn && measuredSteps.get(s.turn)
  if (!prior || s.op()?.step !== prior.step) return
  const paid = reportedInput(s, history, wire)
  if (!paid || paid.cost.effectId !== prior.effectId || paid.anchor.seq <= prior.intent) return
  const response = wire.messages[prior.size]
  if (
    response?.role !== 'assistant' ||
    !response.toolCalls?.length ||
    wire.messages.some((m) => m.content.some((b) => b.type !== 'text'))
  )
    return
  const replies = new Set(
    wire.messages.slice(prior.size + 1).flatMap((m) => (m.role === 'tool_result' ? [m.toolUseId] : [])),
  )
  if (response.toolCalls.some((c) => !replies.has(c.toolUseId)) || prefix(wire, prior.size) !== prior.digest)
    return
  return priceGrowth(wire, prior.size, paid.input, estimateRequestTokens(wire, 'tool-planning'))
}
