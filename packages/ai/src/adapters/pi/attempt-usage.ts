import type { AssistantMessageEvent } from '@earendil-works/pi-ai'
import type { WireEvent } from '../../adapter.js'

/** An empty SDK event corroborates an explicit admission refusal. Missing counts are inconclusive. */
export function emptyAdmissionError(event: AssistantMessageEvent): boolean {
  if (event.type !== 'error' || event.error.content.length || !event.error.usage) return false
  const { input, output, cacheRead, cacheWrite, totalTokens } = event.error.usage
  return [input, output, cacheRead, cacheWrite, totalTokens].every((count) => count === 0)
}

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
