import type { ModelRecord, RouteDecl } from '@agnes/protocol'
import type { Api, Model } from '@earendil-works/pi-ai'
import { knownModel } from '../../known-models.js'

const DEEPSEEK_API = /^https:\/\/api\.deepseek\.com(?:\/(?:v1|beta))?\/?$/

/** Keep catalogued capacities on compatible wires. Unknown reasoning models need an
 * explicit output allowance on gateways that otherwise pick their own small default. */
export function defaultOutputCap(api: string, baseUrl: string, record: ModelRecord): number | undefined {
  if (api !== 'openai-completions' && api !== 'openai-responses') return
  if (DEEPSEEK_API.test(baseUrl)) return Math.min(32_768, record.maxTokens)
  const known = knownModel(record.id)
  if (known) return Math.min(known.maxTokens, record.maxTokens)
  if (record.reasoning) return Math.min(16_384, record.maxTokens)
}

/**
 * The record's compat flags as the wire library reads them. A known model takes its cap as
 * `max_tokens`, the field DeepSeek documents: pi chooses it only for DeepSeek's own host, and a
 * gateway in front of the model may ignore `max_completion_tokens` (one did, 2026-11-12). A field
 * the record names wins.
 */
export function wireCompat(api: string, record: ModelRecord): ModelRecord['compat'] {
  if (api !== 'openai-completions' || !knownModel(record.id)) return record.compat
  if (record.compat === undefined) return { maxTokensField: 'max_tokens' }
  if (typeof record.compat !== 'object' || record.compat === null || Array.isArray(record.compat))
    return record.compat
  return { maxTokensField: 'max_tokens', ...record.compat }
}

/** The declared record, in the shape the wire library reads it. */
export function toPiModel(
  decl: RouteDecl,
  record: ModelRecord,
  headers: Record<string, string> = {},
): Model<Api> {
  const declaredThinkingMap = record.thinkingLevelMap as Record<string, string> | undefined
  // Once a catalogue publishes an explicit map, absence is unsupported rather than "let the wire
  // library guess". pi uses null for that distinction while the protocol's public map exposes only
  // usable string values, so restore the closed negative entries at this private boundary.
  const thinkingLevelMap = declaredThinkingMap
    ? Object.fromEntries(
        ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((level) => [
          level,
          Object.hasOwn(declaredThinkingMap, level) ? declaredThinkingMap[level] : null,
        ]),
      )
    : undefined
  const compat = wireCompat(decl.api, record)
  return {
    id: record.id,
    name: record.name,
    api: decl.api as Api,
    provider: decl.route,
    baseUrl: decl.baseUrl,
    reasoning: record.reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: record.input,
    ...(record.inputLimits ? { inputLimits: structuredClone(record.inputLimits) } : {}),
    cost: { ...record.cost },
    contextWindow: record.contextWindow,
    maxTokens: record.maxTokens,
    ...(record.samplingParams ? { samplingParams: record.samplingParams as Record<string, unknown> } : {}),
    // Per-request headers win over the ones the catalogue declared: the caller knows about this
    // request, the catalogue only about the route.
    headers: { ...(record.headers ?? {}), ...headers },
    ...(compat ? { compat: compat as never } : {}),
  }
}
