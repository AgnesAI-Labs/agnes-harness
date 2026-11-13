import type { ObserverObservedUsage, ObserverTokens } from '../gen/ts/session-v1.js'

export const TOKEN_BUCKETS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'] as const

/** Numeric legacy fields alone never prove that an adapter observed a bucket. */
export function observeTokenUsage(usage: Readonly<ObserverObservedUsage>): ObserverTokens {
  return Object.fromEntries(
    TOKEN_BUCKETS.map((key) => {
      const observation = usage.observation?.[key]
      const value = usage.tokens[key]
      if (observation?.state === 'unsupported') return [key, { value: null, state: 'unsupported' }]
      if (!Number.isSafeInteger(value) || value === undefined || value < 0)
        return [key, { value: null, state: 'unknown' }]
      if (observation?.state === 'reported') return [key, { value, state: 'reported' }]
      if (
        observation?.state === 'derived' &&
        (observation.rule === 'sum-v1' || observation.rule === 'input-exclusive-cache-v1')
      )
        return [key, { value, state: 'derived', rule: observation.rule }]
      return [key, { value: null, state: 'unknown' }]
    }),
  ) as ObserverTokens
}
