import type { OpStateObj } from '@agnes/core-common/step/op-state'
import type { EventInput } from '@agnes/core-common/types'
import type { CostLedger } from '@agnes/core-ledger/reduce/shapes'
import type { ModelRecord, RequestBody as WireBody } from '@agnes/protocol'
import type { SessionImpl, TurnMemory } from '../../step/session.js'
import { isDeadlineExceeded, turnTimeLimit } from '../../step/time-limit.js'
import { isUnattended } from '../../step/turn-restore.js'
import { contextTokens, contextWindowFor } from './gate.js'
import { estimateTokens, resolveModel } from './inference.js'

const continuation = 'x/core/output-continuation'
const TIMED_DV_SHORT_TURN_MS = 1_200_000
const TIMED_DV_SHORT_STEP_OUTPUT_TOKENS = 16_384
const TIMED_DV_MAX_STEP_OUTPUT_TOKENS = 32_768
const TIMED_DV_MAX_TIME_LIMIT_MS = 3_600_000
const TIMED_DV_MAX_CONTINUATIONS = 3
const DEFAULT_FIRST_TOKEN_MS = 120_000
const MIN_TIMED_DV_STEP_TIMEOUT_MS = 120_000

const isTimedUnattendedDv = (s: SessionImpl, t = s.turn) =>
  s.preset.name === 'minimal-code-dv' && t !== null && isUnattended(t) && turnTimeLimit(t) !== undefined

/** Cap a single primary step's output allowance in timed unattended DV turns so runaway reasoning cannot consume the whole turn. */
export function timedDvStepOutputLimit(
  s: SessionImpl,
  t: TurnMemory,
  slot: string,
  resolved: number | undefined,
  record: ModelRecord | undefined,
): number | undefined {
  if (slot !== 'primary' || !isTimedUnattendedDv(s, t)) return resolved
  const limit = turnTimeLimit(t)
  if (!limit || limit.timeLimitMs > TIMED_DV_MAX_TIME_LIMIT_MS) return resolved
  const cap =
    limit.timeLimitMs <= TIMED_DV_SHORT_TURN_MS
      ? TIMED_DV_SHORT_STEP_OUTPUT_TOKENS
      : TIMED_DV_MAX_STEP_OUTPUT_TOKENS
  if (resolved !== undefined) return Math.min(resolved, cap)
  return record && record.api !== 'bedrock-converse-stream' && record.maxTokens > cap ? cap : undefined
}

/** Bound one primary inference request's wall-clock window in timed unattended DV turns without prematurely cutting active streaming before max_tokens. */
export function timedDvRequestTimeout(s: SessionImpl, slot: string): WireBody['timeoutMs'] | undefined {
  if (slot !== 'primary' || !isTimedUnattendedDv(s)) return undefined
  const limit = turnTimeLimit(s.turn)
  if (!limit) return undefined
  const remaining = limit.deadlineAt - s.d.clock()
  if (remaining < 100) return undefined
  const bound = Math.min(
    s.preset.model.timeoutMs,
    Math.max(MIN_TIMED_DV_STEP_TIMEOUT_MS, Math.floor(limit.timeLimitMs * 0.65)),
    remaining,
  )
  const total = Math.max(100, Math.floor(bound))
  return { firstToken: Math.max(100, Math.min(DEFAULT_FIRST_TOKEN_MS, total)), total }
}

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

const markers = (s: SessionImpl, op: OpStateObj, limit = 1) =>
  s.d.log.scan({ type: continuation, fromSeq: op.meta.triggerSeq, lane: s.lane, order: 'desc', limit })

export async function continuationThinking(s: SessionImpl, op: OpStateObj, slot: string) {
  const normal = s.preset.model.thinking[slot]
  if (op.phase.kind !== 'inference' || !op.phase.gen.attempt) return normal
  const [row] = await markers(s, op, 1)
  const data = row?.data as { step: number; thinkingOnly: boolean } | undefined
  if (!data?.thinkingOnly || op.step < data.step || op.step - data.step >= op.phase.gen.attempt) return normal
  const target = resolveModel(s, slot)
  const model = s.d.provider.models().find((m) => m.route === target.route && m.id === target.model)
  const levels = model?.thinkingLevelMap
  if (!model?.reasoning || !levels || typeof levels !== 'object') return 'off'
  const preferLow = isTimedUnattendedDv(s) && model.api === 'openai-completions'
  const order = preferLow
    ? (['low', 'minimal', 'medium', 'off', 'high', 'xhigh', 'max'] as const)
    : (['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const)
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
  const maxContinuations = isTimedUnattendedDv(s) ? TIMED_DV_MAX_CONTINUATIONS : 1
  const prior = await markers(s, op, maxContinuations)
  const latest = prior[0]?.data as { step?: number } | undefined
  const continuingSameStep =
    latest?.step !== undefined &&
    op.phase.kind === 'inference' &&
    op.phase.gen.attempt > 0 &&
    op.step >= latest.step &&
    op.step - latest.step <= op.phase.gen.attempt
  if (
    contextWindowFor(s, target.route, target.model) - estimate < 512 ||
    repeatedTail(text) ||
    repeatedTail(thinking) ||
    prior.length >= maxContinuations ||
    continuingSameStep
  )
    return false
  const cap = s.turn?.hardBudgetCap
  if (cap !== undefined) {
    const remaining = cap - s.state.creditsUsed - (cost.credits ?? 0)
    const quote = await s.d.runtime.billingProjected({ tokensEstimate: estimate, model: target.model })
    if (cost.credits === undefined || !(remaining > 0 && remaining >= quote.credits)) return false
  }
  if (isDeadlineExceeded(turnTimeLimit(s.turn), s.d.clock())) return false
  const thinkingOnly = !text.trim()
  rows.push(
    s.ev(continuation, { step: op.step, thinkingOnly }, { ignorable: true }),
    s.ev('user/message', {
      kind: 'runtime_context',
      content: [
        {
          type: 'text',
          text:
            thinkingOnly && isTimedUnattendedDv(s)
              ? 'Reasoning reached the per-step output limit before any visible reply or tool call. Proceed concisely with the next concrete tool call or final answer without repeating prior reasoning.'
              : 'Continue the interrupted answer from its last complete point. Give the remaining answer concisely without repeating previous text.',
        },
      ],
    }),
  )
  return true
}
