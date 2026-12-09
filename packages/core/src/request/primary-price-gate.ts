import { chargeToMicrocredits, conservativeModelCredits } from '@agnes/core-child-control/child/credits'
import { canonicalJson } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import type { RequestBody } from '@agnes/protocol'
import type { TreePermit } from '../child/runtime-budget.js'
import type { SessionImpl } from '../step/session.js'
import type { SendOptions } from './context-send.js'

type Gate = NonNullable<SendOptions['beforePhysicalSend']>

/** The attempt and live catalogue must still match the price used for the held upper bound. */
export function primaryPriceGate(
  s: SessionImpl,
  wire: RequestBody,
  quote: TreePermit['quote'],
  inner?: Gate,
): Gate {
  const frozen = quote && canonicalJson(quote.pricing)
  return async (attempt, transport) => {
    const checkPrice = () => {
      if (!quote && !attempt.pricing && typeof s.d.provider.catalogPricing !== 'function') return
      if (
        !quote ||
        attempt.route !== wire.route ||
        attempt.model !== wire.model ||
        canonicalJson(attempt.pricing ?? null) !== frozen ||
        canonicalJson(s.d.provider.catalogPricing?.(wire.route, wire.model) ?? null) !== frozen ||
        !attempt.pricing ||
        !wire.sampling?.maxTokens ||
        chargeToMicrocredits(
          conservativeModelCredits(
            quote.inputTokens,
            wire.sampling.maxTokens,
            attempt.pricing.rates,
            attempt.pricing.creditsPerUsd,
          ),
        ) > quote.microCredits
      )
        throw new CoreError('E_BUDGET', 'Primary reservation price changed')
    }
    checkPrice()
    const verify = await inner?.(attempt, transport)
    return () => {
      verify?.()
      checkPrice()
    }
  }
}
