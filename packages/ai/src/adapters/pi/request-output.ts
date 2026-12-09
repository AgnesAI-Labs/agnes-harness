import { zstdDecompressSync } from 'node:zlib'
import type { ModelRecord } from '@agnes/protocol'
import { knownModel } from '../../known-models.js'
import { guardedApis } from './physical-send.js'

const DEEPSEEK_API = /^https:\/\/api\.deepseek\.com(?:\/(?:v1|beta))?\/?$/

/**
 * The output cap a streamed request carries when its caller set none.
 *
 * DeepSeek omits max_tokens at an 8K non-thinking default, regardless of catalog capacity
 * (https://api-docs.deepseek.com/api/create-chat-completion/, verified 2026-10-12), so its own API
 * gets a bounded default. A model in known-models behind any other OpenAI-compatible endpoint
 * gets the table's output limit, as DeepSeek Harness sends its default cap on every request: a
 * gateway sent no cap applies its own, and one cut DeepSeek V4.1 flash at 65,536 tokens
 * mid-reasoning (2026-11-12). Never above the catalog capacity, which also prices child/compaction
 * holds. Any other model is sent without a cap.
 */
export function defaultOutputCap(
  api: string,
  baseUrl: string,
  record: ModelRecord,
  buffered: boolean,
): number | undefined {
  if (buffered) return record.maxTokens
  if (DEEPSEEK_API.test(baseUrl)) return Math.min(32768, record.maxTokens)
  const known = api === 'openai-completions' ? knownModel(record.id) : undefined
  return known ? Math.min(known.maxTokens, record.maxTokens) : undefined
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
