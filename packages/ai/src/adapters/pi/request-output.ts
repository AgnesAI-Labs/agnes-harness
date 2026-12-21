import { zstdDecompressSync } from 'node:zlib'
import type { ModelRecord, RouteDecl } from '@agnes/protocol'
import type { Api, Model } from '@earendil-works/pi-ai'
import { knownModel } from '../../known-models.js'
import { guardedApis } from './physical-send.js'

const DEEPSEEK_API = /^https:\/\/api\.deepseek\.com(?:\/(?:v1|beta))?\/?$/

/** Keep catalogued capacities on compatible wires. Unknown reasoning models need an
 * explicit output allowance on gateways that otherwise pick their own small default. */
export function defaultOutputCap(
  api: string,
  baseUrl: string,
  record: ModelRecord,
  buffered: boolean,
): number | undefined {
  const fallback = buffered ? record.maxTokens : undefined
  if (api !== 'openai-completions' && api !== 'openai-responses') return fallback
  if (DEEPSEEK_API.test(baseUrl)) return Math.min(32_768, record.maxTokens)
  const known = knownModel(record.id)
  if (known) return Math.min(known.maxTokens, record.maxTokens)
  if (record.reasoning) return Math.min(65_536, record.maxTokens)
  return fallback
}

// Use the actual request destination: a record from the OpenAI catalogue can be routed to a relay.
export function wireCompat(api: string, baseUrl: string, record: ModelRecord): ModelRecord['compat'] {
  if (api !== 'openai-completions') return record.compat
  if (
    record.compat !== undefined &&
    (typeof record.compat !== 'object' || record.compat === null || Array.isArray(record.compat))
  )
    return record.compat
  const parsed = URL.parse(baseUrl)
  const host = parsed?.hostname.toLowerCase()
  const native =
    parsed?.origin === 'https://api.openai.com' && /^(?:o[134]|gpt-[56])(?:[.-]|$)/i.test(record.id)
  const baseten =
    parsed?.protocol === 'https:' && (host === 'baseten.co' || host?.endsWith('.baseten.co') === true)
  const explicitMode = (record.compat as { promptCacheKeyMode?: unknown } | undefined)?.promptCacheKeyMode
  return {
    maxTokensField: native ? 'max_completion_tokens' : 'max_tokens',
    ...record.compat,
    ...(baseten && explicitMode === undefined ? { promptCacheKeyMode: 'enabled' } : {}),
  }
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
  const compat = wireCompat(decl.api, decl.baseUrl, record)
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

function limits(values: unknown[]) {
  return values.length && values.every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0)
    ? Math.max(...(values as number[]))
    : null
}

const singleton = (count: unknown) => count === undefined || count === 1

/** Codex SSE compresses the serialized JSON before fetch. Limit decoded bytes to the offline envelope. */
export function decodedOutputBody(bytes: Uint8Array, encoding: string | null, localLimit?: number) {
  if (!encoding || encoding === 'identity') return bytes
  if (encoding !== 'zstd' || !localLimit || !Number.isSafeInteger(localLimit))
    throw new Error('Cannot verify encoded model request')
  return zstdDecompressSync(bytes, { maxOutputLength: localLimit })
}

function serializedOutputLimit(api: string, bytes: Uint8Array) {
  const payload = JSON.parse(new TextDecoder().decode(bytes))
  if (api === 'google-generative-ai' || api === 'google-vertex') {
    const config = payload.generationConfig
    return singleton(config?.candidateCount) ? limits([config?.maxOutputTokens]) : null
  }
  if (!singleton(payload.n) || !singleton(payload.best_of)) return null
  if (api === 'pi-messages') return limits([payload.options?.maxTokens])
  if (api.endsWith('responses')) return limits([payload.max_output_tokens])
  if (api === 'openai-completions')
    return limits(['max_tokens', 'max_completion_tokens'].filter((k) => k in payload).map((k) => payload[k]))
  return limits([payload.max_tokens])
}

const minimumOutput = (api: string) => (api.endsWith('responses') ? 16 : 1)

export function physicalOutput(api: string, bytes: Uint8Array, cap: number | undefined, gated: boolean) {
  if (!gated && cap === undefined) return { uncovered: false }
  if (!guardedApis.has(api)) return { outputTokens: null, uncovered: true }
  const outputTokens = serializedOutputLimit(api, bytes)
  const uncovered =
    cap !== undefined && (outputTokens === null || outputTokens > Math.max(cap, minimumOutput(api)))
  return { outputTokens, uncovered }
}

export function piOutputBounds(api: string, record: ModelRecord, requested: number | undefined) {
  const minimumOutputTokens = minimumOutput(api)
  const compat = record.compat as { supportsMaxOutputTokens?: boolean } | undefined
  if (
    api.endsWith('responses') &&
    api !== 'azure-openai-responses' &&
    compat?.supportsMaxOutputTokens === false
  )
    return { outputTokens: null, minimumOutputTokens }
  const defaults = record.samplingParams as Record<string, unknown> | undefined
  if (
    !singleton(defaults?.n) ||
    !singleton(defaults?.best_of) ||
    !singleton(defaults?.candidateCount) ||
    !singleton((defaults?.generationConfig as { candidateCount?: unknown } | undefined)?.candidateCount)
  )
    return { outputTokens: null, minimumOutputTokens }
  // These are the serializers that apply model sampling parameters to the top-level JSON.
  // Other guarded APIs take the stream option directly. Anthropic also supplies its model limit.
  const fields =
    api === 'openai-completions'
      ? ['max_tokens', 'max_completion_tokens']
      : api === 'openai-responses' || api === 'azure-openai-responses'
        ? ['max_output_tokens']
        : []
  const overrides = defaults
    ? fields.filter((key) => Object.hasOwn(defaults, key)).map((key) => defaults[key])
    : []
  const cap = requested ?? (api === 'anthropic-messages' ? record.maxTokens : undefined)
  const outputTokens = overrides.length
    ? limits(overrides)
    : cap === undefined
      ? null
      : Math.max(minimumOutputTokens, cap)
  return { outputTokens, minimumOutputTokens }
}
