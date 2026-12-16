import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { OpContext } from '../../step/session.js'
import { turnMaxSteps } from '../../step/step-cap.js'
import { turnTimeLimit } from '../../step/time-limit.js'
import { isUnattended } from '../../step/turn-restore.js'
import { closingRequest } from './wrap-up.js'

const NOTE =
  "Before finalizing, the execution record may lack a passing check after the last edit or contain an unresolved failure. Inspect the actual deliverable and prior evidence. If needed and permitted, run one small non-destructive check where competing interpretations give different results. Predict the result independently from the user's requirements, compare it to the observed result and preserve the failing exit status. Correct only a proven mismatch and verify it. If evidence already suffices, finish now. Respect the original scope, budget and reply format."

// A hint for skipping an optional reminder. Never used to approve or execute a command.
function testHint(data: Record<string, unknown>): boolean {
  const args = data.args as { command?: unknown; cmd?: unknown } | null
  const command = args?.command ?? args?.cmd
  return (
    typeof command === 'string' &&
    /(?:^|[\s;&|])(?:assert\b|pytest\b|unittest\b|ctest\b|(?:go|cargo|npm|pnpm|bun|make)\s+test\b)/m.test(
      command,
    )
  )
}

// Read the turn ledger rather than the projected context, so a resumed or compacted
// turn sees the same reminder. Do not copy tool text into the follow-up message.
export async function deliveryReview(ctx: OpContext): Promise<string | undefined> {
  const { session: s, state: op, signal } = ctx
  const turn = s.turn
  if (!op || signal.aborted || !turn || !isUnattended(turn)) return
  const limit = turnTimeLimit(turn)
  const max = turnMaxSteps(s)
  if (!limit || (max !== null && max - op.step < 4)) return
  const last = s.lastSeq
  const current = () =>
    !signal.aborted &&
    s.turn === turn &&
    s.lastSeq === last &&
    limit.deadlineAt - s.d.clock() >= 60_000 &&
    !closingRequest(s)
  if (!current()) return

  const pending = new Map<string, { name: unknown; hint: boolean }>()
  let edited = false
  let after = false
  let uncertain = false
  const pages = scanPages((q) => s.d.log.scan(q), {
    lane: s.lane,
    fromSeq: op.meta.triggerSeq,
    toSeq: last,
    type: ['user/message', 'repair/decision', 'tool/call', 'tool/result'],
  })
  for await (const page of pages) {
    if (!current()) return
    for (const row of page) {
      const d = (row.data ?? {}) as Record<string, unknown>
      if (row.type === 'repair/decision') return
      if (
        row.type === 'user/message' &&
        d.kind === 'runtime_context' &&
        Array.isArray(d.content) &&
        d.content.some((p) => p?.type === 'text' && p.text === NOTE)
      )
        return
      const id = d.toolUseId
      if (typeof id !== 'string') continue
      if (row.type === 'tool/call') {
        pending.set(id, { name: d.name, hint: d.name === 'shell' && testHint(d) })
        continue
      }
      if (row.type !== 'tool/result') continue
      const call = pending.get(id)
      if (!call) continue
      pending.delete(id)
      const ok = d.isError === false
      if (call.name === 'write' || call.name === 'edit') {
        if (ok) {
          edited = true
          after = false
        }
        uncertain = !ok
      } else if (call.name === 'shell') {
        if (!ok || d.exitCode !== 0 || d.timedOut !== false || d.signal != null) {
          uncertain = true
          after = false
        } else if (call.hint) {
          after = true
          uncertain = false
        }
      }
    }
  }
  return (uncertain || (edited && !after)) && current() ? NOTE : undefined
}
