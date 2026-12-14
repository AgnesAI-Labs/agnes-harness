import { chargeToMicrocredits, conservativeModelCredits } from '@agnes/core-child-control/child/credits'
import { hasChildControl } from '@agnes/core-child-control/child/store'
import { canonicalJson } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import type { RequestBody } from '@agnes/protocol'
import type { TreePermit } from '../child/runtime-budget.js'
import type { SessionImpl } from '../step/session.js'
import type { SendOptions } from './context-send.js'
import { fundedOutputLimit } from './model-limits.js'

type Gate = NonNullable<SendOptions['beforePhysicalSend']>

/** An uncapped priced call still needs the serializer to attest the funded limit on every send. */
export function pricedOutputGate(s: SessionImpl, wire: RequestBody, inner?: Gate): Gate {
  const funded = fundedOutputLimit(s.d.provider, wire)
  return async (attempt, transport) => {
    if (
      attempt.route !== wire.route ||
      attempt.model !== wire.model ||
      !Number.isSafeInteger(funded) ||
      attempt.outputTokens == null ||
      !Number.isSafeInteger(attempt.outputTokens) ||
      attempt.outputTokens < 1 ||
      attempt.outputTokens > funded
    )
      throw new CoreError('E_BUDGET', 'Physical output exceeds the verified model bound')
    return inner?.(attempt, transport)
  }
}

/** The attempt and live catalogue must still match the price used for the held upper bound. */
export function primaryPriceGate(
  s: SessionImpl,
  wire: RequestBody,
  permit: TreePermit,
  inner?: Gate,
  onRefused?: () => void,
): Gate {
  const quote = permit.quote
  const funded = quote && fundedOutputLimit(s.d.provider, wire)
  const frozen = quote && canonicalJson(quote.pricing)
  return async (attempt, transport) => {
    const checkPrice = () => {
      // Nothing was held for a model no one has a price for, so there is no price to recheck.
      const catalogue = s.d.provider.catalogPricing
      if (!quote && (catalogue ? !catalogue.call(s.d.provider, wire.route, wire.model) : !attempt.pricing))
        return
      if (
        !quote ||
        attempt.route !== wire.route ||
        attempt.model !== wire.model ||
        canonicalJson(attempt.pricing ?? null) !== frozen ||
        canonicalJson(s.d.provider.catalogPricing?.(wire.route, wire.model) ?? null) !== frozen ||
        !attempt.pricing ||
        !funded ||
        !Number.isSafeInteger(funded) ||
        attempt.outputTokens == null ||
        !Number.isSafeInteger(attempt.outputTokens) ||
        attempt.outputTokens < 1 ||
        attempt.outputTokens > funded ||
        chargeToMicrocredits(
          conservativeModelCredits(
            quote.inputTokens,
            funded,
            attempt.pricing.rates,
            attempt.pricing.creditsPerUsd,
          ),
        ) > BigInt(quote.microCredits)
      ) {
        onRefused?.()
        throw new CoreError('E_BUDGET', 'Model reservation is spent or its price changed')
      }
    }
    checkPrice()
    const verify = await inner?.(attempt, transport)
    return () => {
      verify?.()
      checkPrice()
      const storage = s.d.log.storage
      const durable = hasChildControl(storage) && storage.claimReservationSend
      if (
        (quote || durable) &&
        (!durable ||
          permit.writerGeneration === undefined ||
          !durable.call(storage, permit.permitId, permit.writerGeneration))
      ) {
        onRefused?.()
        throw new CoreError('E_BUDGET', 'Model reservation already dispatched or unavailable')
      }
    }
  }
}
