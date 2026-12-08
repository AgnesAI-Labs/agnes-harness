import type { OpStateObj } from '@agnes/core-common/step/op-state'
import type { EventInput } from '@agnes/core-common/types'
import type { CostLedger } from '@agnes/core-ledger/reduce/shapes'
import type { SessionImpl } from '../../step/session.js'
import { isDeadlineExceeded, turnTimeLimit } from '../../step/time-limit.js'
import { contextTokens, contextWindowFor } from './gate.js'
import { estimateTokens, resolveModel } from './inference.js'

const continuation = 'x/core/output-continuation'

// A repeated suffix can start anywhere in the last 64 KiB. Prefix-function matching on the
// reversed suffix checks all candidate periods in linear time, even for a single repeated byte.
function repeatedTail(text: string): boolean {
  const tail = Buffer.from(text.slice(-65536)).subarray(-65536).reverse()
  const prefix = new Uint32Array(tail.length)
  for (let i = 1; i < tail.length; i++) {
    let j = prefix[i - 1] ?? 0
    while (j && tail[i] !== tail[j]) j = prefix[j - 1] ?? 0
    if (tail[i] === tail[j]) j++
    prefix[i] = j
    const period = i + 1 - j
    if (i >= 511 && period * 4 <= i + 1) return true
  }
  return false
}

const marker = (s: SessionImpl, op: OpStateObj) =>
  s.d.log.scan({ type: continuation, fromSeq: op.meta.triggerSeq, lane: s.lane, limit: 1 })

export async function continuationThinking(s: SessionImpl, op: OpStateObj, slot: string) {
  const normal = s.preset.model.thinking[slot]
  if (op.phase.kind !== 'inference' || !op.phase.gen.attempt) return normal
  const [row] = await marker(s, op)
  const data = row?.data as { step: number; thinkingOnly: boolean } | undefined
  if (!data?.thinkingOnly || op.step < data.step || op.step - data.step >= op.phase.gen.attempt) return normal
  const target = resolveModel(s, slot)
  const levels = s.d.provider
    .models()
    .find((m) => m.route === target.route && m.id === target.model)?.thinkingLevelMap
  if (!levels || typeof levels !== 'object') return 'off'
  const order = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
  return (
    order.find((level) => {
      const mapped = Reflect.get(levels, level)
      return typeof mapped === 'string' && mapped.trim().length > 0
    }) ?? normal
  )
}

export async function appendContinuation(
  s: SessionImpl,
  op: OpStateObj,
  rows: EventInput[],
  text: string,
  thinking: string,
): Promise<boolean> {
  const target = resolveModel(s, 'primary')
  const cost = rows.find((row) => row.type === 'cost/ledger')?.data as CostLedger | undefined
  if (!cost) return false
  const tokens = cost.tokens
  const estimate = Math.max(
    contextTokens(s) + estimateTokens(text) + estimateTokens(thinking),
    tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite,
  )
  if (
    contextWindowFor(s, target.route, target.model) - estimate < 512 ||
    repeatedTail(text) ||
    repeatedTail(thinking) ||
    (await marker(s, op)).length
  )
    return false
  const cap = s.turn?.hardBudgetCap
  if (cap !== undefined) {
    const remaining = cap - s.state.creditsUsed - (cost.credits ?? 0)
    const quote = await s.d.runtime.billingProjected({ tokensEstimate: estimate, model: target.model })
    if (cost.credits === undefined || !(remaining > 0 && remaining >= quote.credits)) return false
  }
  if (isDeadlineExceeded(turnTimeLimit(s.turn), s.d.clock())) return false
  rows.push(
    s.ev(continuation, { step: op.step, thinkingOnly: !text.trim() }, { ignorable: true }),
    s.ev('user/message', {
      kind: 'runtime_context',
      content: [
        {
          type: 'text',
          text: 'Continue the interrupted answer from its last complete point. Give the remaining answer concisely without repeating previous text.',
        },
      ],
    }),
  )
  return true
}
