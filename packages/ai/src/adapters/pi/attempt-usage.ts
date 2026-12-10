import type { WireEvent } from '../../adapter.js'

type Usage = Extract<WireEvent, { type: 'usage' }>
/** Charges are independent of whether provisional model content is safe to replay. */
export async function* accumulateUsage(source: AsyncIterable<WireEvent>): AsyncIterable<WireEvent> {
  let total: Usage | undefined
  for await (const event of source) {
    if (event.type === 'usage') {
      const { tokens } = event
      if (!Object.values(tokens).every((n) => Number.isSafeInteger(n) && n >= 0)) continue
      const prior = total
      total = { ...event, tokens: { ...tokens } }
      if (prior) {
        for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
          if (prior.tokens[key] !== undefined)
            total.tokens[key] = (total.tokens[key] ?? 0) + (prior.tokens[key] ?? 0)
        }
        if (prior.tokens.reasoning === undefined || tokens.reasoning === undefined)
          delete total.tokens.reasoning
        else total.tokens.reasoning = prior.tokens.reasoning + tokens.reasoning
        if (prior.credits !== undefined) total.credits = (event.credits ?? 0) + prior.credits
      }
      continue
    }
    if (total && (event.type === 'error' || event.type === 'done')) yield total
    yield event
  }
}
