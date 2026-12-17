import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import {
  type CatalogPricing,
  catalogCredits,
  type ModelRecord,
  type Provider,
  type RequestBody,
} from '@agnes/protocol'
import { treeBudgetApplies } from '../child/runtime-budget.js'
import { contextWindowFor } from '../execution/turn/gate.js'
import { fallbackImageInputTokens, wireImageCount } from '../execution/turn/image-input-bound.js'
import { attemptProviderCount } from '../step/calibrate.js'
import { isChildSession } from '../step/child-session.js'
import type { SessionImpl } from '../step/session.js'
import type { SendOptions } from './context-send.js'
import { fitsPrimaryBounds, inputBound, reservationInput } from './model-limits.js'

export const isSystemOne = (api: string) => api === 'typesafe-systemone' || api === 'agnes-sys1'

export type DecisionQuote = Readonly<{
  inputTokens: number
  credits: number
  unpriced?: true
  beforePhysicalSend: NonNullable<SendOptions['beforePhysicalSend']>
}>

/** A System One answer has no remote output limit. Only its input can be priced in advance.
 * Independently bind the exact public envelope (including key order) to the adapter's byte bound. */
export function quoteDecision(
  s: SessionImpl,
  wire: RequestBody,
  target: {
    record: ModelRecord
    description: ReturnType<NonNullable<Provider['describeRoute']>>
    pricing: CatalogPricing | undefined
  },
  currentTarget: () => boolean,
): DecisionQuote | null {
  const { route, model, payload } = wire
  const { record, description, pricing } = target
  if (
    !s.d.provider.physicalSendGate ||
    !isSystemOne(record.api) ||
    description?.api !== record.api ||
    description.adapter.id !== record.api ||
    !description.routeDigest ||
    record.pricingUnknown ||
    record.cost.output !== 0 ||
    [record.cost.input, record.cost.cacheRead, record.cost.cacheWrite].some(
      (rate) => !Number.isFinite(rate) || rate < 0,
    ) ||
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload) ||
    wire.system ||
    wire.messages.length ||
    wire.tools.length ||
    wire.contractId !== null
  )
    return null
  let effectivePricing: CatalogPricing
  let unpriced = false
  if (pricing !== undefined) {
    if (
      pricing.unit !== 'USD/1M tokens' ||
      pricing.rounding !== 'nearest-microcredit' ||
      !Number.isFinite(pricing.creditsPerUsd) ||
      pricing.creditsPerUsd <= 0 ||
      pricing.rates.output !== 0 ||
      [pricing.rates.input, pricing.rates.cacheRead, pricing.rates.cacheWrite].some(
        (rate) => !Number.isFinite(rate) || rate < 0,
      ) ||
      canonicalJson(record.cost) !== canonicalJson(pricing.rates)
    )
      return null
    effectivePricing = pricing
  } else {
    // Without cost.credits_per_usd (e.g. accounts saved in Settings or default local-dev), admit
    // ordinary decisions at USD rate 1 just like @agnes/ai, primary inference, and summaryPrice.
    effectivePricing = Object.freeze({
      unit: 'USD/1M tokens',
      rounding: 'nearest-microcredit',
      rates: Object.freeze({ ...record.cost }),
      creditsPerUsd: 1,
    })
    unpriced = true
  }
  const bounds = s.d.provider.localBounds?.(wire)
  const body = JSON.stringify({ model, state: payload.state, questions: payload.questions })
  const inputTokens = bounds?.inputTokens
  const window = contextWindowFor(s, route, model, wire.slot)
  const byteLimit = record.inputLimits?.maxRequestBytes
  if (
    bounds?.outputTokens !== null ||
    bounds.requestBytes !== Buffer.byteLength(body) ||
    inputTokens !== bounds.requestBytes ||
    !Number.isSafeInteger(window) ||
    !Number.isSafeInteger(record.contextWindow) ||
    inputTokens > Math.min(window, record.contextWindow) ||
    (byteLimit !== undefined && (!Number.isSafeInteger(byteLimit) || inputTokens > byteLimit))
  )
    return null
  const credits = catalogCredits(
    effectivePricing.rates,
    { input: inputTokens, output: 0, cacheRead: 0, cacheWrite: 0 },
    effectivePricing.creditsPerUsd,
  )
  if (!Number.isFinite(credits)) return null
  const hash = sha256Hex(body)
  const tariff = canonicalJson(effectivePricing)
  let used = false
  return {
    inputTokens,
    credits,
    ...(unpriced ? { unpriced: true as const } : {}),
    async beforePhysicalSend(attempt) {
      if (await treeBudgetApplies(s)) throw new CoreError('E_BUDGET', 'Decision requires a bounded output')
      return () => {
        s.loopScope.assertAlive()
        if (
          used ||
          !attempt.attemptId ||
          attempt.route !== route ||
          attempt.model !== model ||
          attempt.outputTokens !== null ||
          attempt.sentHash !== hash ||
          canonicalJson(attempt.pricing ?? null) !== tariff ||
          (unpriced && s.d.provider.catalogPricing?.(route, model) != null) ||
          !currentTarget() ||
          s.turn?.ledgerFailed ||
          isChildSession(s) ||
          s.turn?.hardBudgetCap !== undefined ||
          s.preset.treeBudgetCredits !== null
        )
          throw new CoreError('E_BUDGET', 'Decision request or price changed before dispatch')
        used = true
      }
    },
  }
}

/** An unbound prepare may have only a text estimate. At admission the history-bound wire can be counted. */
export async function sideCallInputBound(
  s: SessionImpl,
  wire: RequestBody,
  estimate: number,
  counted: boolean,
  localCount: boolean,
  signal: AbortSignal,
) {
  const record = s.d.provider.models().find((r) => r.route === wire.route && r.id === wire.model)
  if (!record || !wire.sampling?.maxTokens || wire.sampling.maxTokens > record.maxTokens) return
  let input = inputBound(s.d.provider, wire, counted ? estimate : undefined)
  if (input === undefined) {
    const result = await attemptProviderCount(s, wire, estimate, signal, false)
    if (result.kind === 'counted') {
      input = inputBound(s.d.provider, wire, result.count.tokens)
      localCount = result.count.source === 'local-tokenizer'
    }
  }
  if (input === undefined && wireImageCount(wire))
    input =
      (await fallbackImageInputTokens(s, wire, undefined, wireImageCount(wire), estimate, signal)) ??
      undefined
  const window = contextWindowFor(s, wire.route, wire.model, wire.slot)
  if (input !== undefined && fitsPrimaryBounds(s.d.provider, wire, record, input, window))
    return { input, reservation: reservationInput(s.d.provider, wire, input, localCount) }
}
