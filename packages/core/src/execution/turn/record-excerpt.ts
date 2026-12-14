import { isHarnessNote } from '@agnes/protocol'
import { CoreError } from '@agnes/core-common/types'
import type { CompactionOutput } from '@agnes/extension-api'
import type { AssistantMessage, UserMessage } from '@agnes/protocol'
import { isRebuiltContextNote } from '../../request/derive.js'
import { tableLayout } from '../../request/record-table.js'
import { replyText } from '../../request/reply-location.js'
import type { SessionImpl, StepOutcome } from '../../step/session.js'
import { commitEngineReplacement, rangePlan } from './compaction-commit.js'
import { sources } from './compaction-originals.js'
import { type CompactionPlan, summaryRange } from './compaction-summary.js'
import { issueStructured, type Planning } from './structured-compaction.js'

type Base = Parameters<typeof commitEngineReplacement>[3]

// Only the automatic engine can offer this shortcut. No manual range,
// background ticket or pre-existing paid attempt may be displaced.
export async function closedTable(
  s: SessionImpl,
  output: Extract<CompactionOutput, { kind: 'plan' }>,
  base: Base,
) {
  const p = base.planning
  if (
    !('tryRecords' in output) ||
    output.tryRecords !== true ||
    base.phase.reason !== 'threshold' ||
    !p ||
    base.issued
  )
    return
  try {
    return await tableExchange(s, output.plan, base, p)
  } catch (error) {
    // A table that does not fit or has no renderer can still use the ordinary plan.
    if (
      error instanceof CoreError &&
      (error.code === 'E_BUDGET' ||
        (error.code === 'E_ENVELOPE' && error.detail?.recovery === 'summary-language')) &&
      s.surface() === p.surface &&
      s.op()?.phase.kind === 'compaction'
    )
      return
    throw error
  }
}

async function tableExchange(
  s: SessionImpl,
  plan: CompactionPlan,
  base: Base,
  p: Planning,
): Promise<StepOutcome | undefined> {
  if (
    p.history.assembly !== 'layered' ||
    plan.previousSummarySeq ||
    plan.turnPrefixRange ||
    plan.customInstructions
  )
    return
  const stop = p.surface.findIndex((n) => n.seq === plan.summarizeRange[1])
  if (stop < 1) return
  const pair = []
  for (let i = 0; i <= stop && pair.length < 2; i++) {
    const n = p.surface[i]!
    if (!isRebuiltContextNote(n)) pair.push(n)
  }
  const user = pair[0],
    reply = pair[1]
  if (
    !user ||
    !reply ||
    user.seq < plan.summarizeRange[0] ||
    user.kind !== 'user' ||
    reply.kind !== 'assistant' ||
    user.pinned ||
    reply.pinned
  )
    return
  const a = user.event,
    b = reply.event
  if (
    a.origin !== 'principal' ||
    a.actor.role !== 'owner' ||
    a.trust !== 'trusted' ||
    b.origin !== 'model' ||
    b.trust !== 'trusted' ||
    typeof b.surfaceOp === 'object' ||
    p.history.rows.get(user.seq)?.origin.incarnation !== p.history.incarnation ||
    p.history.rows.get(reply.seq)?.origin.incarnation !== p.history.incarnation
  )
    return
  const q = a.data as UserMessage,
    answer = b.data as AssistantMessage
  const doc = q.content[0],
    ack = answer.content[0]
  if (
    q.system ||
    isHarnessNote(q.kind) ||
    q.content.length !== 1 ||
    doc?.type !== 'text' ||
    doc.reference ||
    !doc.text.includes('\n') ||
    answer.stopReason !== 'end_turn' ||
    answer.content.length !== 1 ||
    ack?.type !== 'text' ||
    !ack.text.trim() ||
    Buffer.byteLength(ack.text) > 2048
  )
    return
  const size = Buffer.byteLength(doc.text)
  if (size <= 8192 || size > 256 * 1024 || doc.text.split('\n', 32).length < 32) return
  const completed = [...s.state.completedTurns].some(
    ([end, turn]) =>
      end <= p.stamps.baseUpto &&
      turn.lane === s.lane &&
      turn.startSeq === user.seq + 1 &&
      turn.lastAssistantSeq === reply.seq,
  )
  if (!completed || base.argsTokens.has(reply.seq)) return
  const range = [user.seq, reply.seq] as const
  const local = rangePlan(range, p.surface)
  const replace = summaryRange(local, p.surface)
  if (replace.nodes.some((n) => n.pinned || (!isRebuiltContextNote(n) && n !== user && n !== reply))) return
  // Look at the source under the same frozen authority as the real writer.
  // Do not issue a new ticket until the record layout has proved reversible.
  const selected = sources(p, replace.seqs)
  const orig = selected.blocks.filter((b) => b.origin.seq === user.seq)
  const block = orig[0]
  if (!block || orig.length !== 1 || block.purpose !== 'material') return
  const layout = tableLayout(p.history, p.stamps.baseUpto, block, false)
  if (!layout?.exact) return
  const issued = await issueStructured(s, p, { plan: local, replace }, 'fixed')
  if (!issued.citable.has(block.id)) return
  const finalLayout =
    issued.plan.language === 'zh' ? tableLayout(p.history, p.stamps.baseUpto, block, true) : layout
  if (!finalLayout?.exact) return
  const replies = issued.blocks.filter((b) => b.origin.seq === reply.seq)
  const response = replies[0]
  if (!response || replies.length !== 1 || replyText(p.history, response) !== ack.text) return
  const { head, end } = finalLayout
  const reason = 'protected-evidence' as const
  issued.recordQuotes = []
  if (head) issued.recordQuotes.push({ source: block.id, bytes: [0, head], reason })
  if (end < size) issued.recordQuotes.push({ source: block.id, bytes: [end, size], reason })
  issued.recordQuotes.push({ source: response.id, bytes: response.bytes, reason })
  issued.excerpt = 'direct'
  const text =
    (issued.plan.language === 'zh'
      ? '表格中的记录按原顺序保留。'
      : 'The table preserves the records in source order.') +
    ' [' +
    block.id +
    ']'
  return commitEngineReplacement(s, { kind: 'replacement', mode: 'summary', range, text }, p.surface, {
    ...base,
    issued,
  })
}
