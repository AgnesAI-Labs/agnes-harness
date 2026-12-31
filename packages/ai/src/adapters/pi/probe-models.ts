import type { ModelRecord, ProbeReport, RouteDecl } from '@agnes/protocol'
import { deploymentFetch } from '@agnes/system-node/deployment-network'
import { MEDIA_IMAGE_WIRE_API } from '../media/wire-image.js'
import { ApiKeyProviderError } from './api-key-providers.js'

const MAX_CATALOG_BYTES = 1024 * 1024
const MAX_MODELS = 4096
const MODEL_ID = /^[^\p{Cc}\p{Z}\s]{1,256}$/u
const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const THINKING_VALUE = /^[^\p{Cc}\p{Zl}\p{Zp}]{1,128}$/u

/** Why a model listing failed; the endpoint's own text never becomes part of it. */
export type ProviderCatalogueFailure = Readonly<{
  reason: 'network' | 'timeout' | 'redirect' | 'http' | 'not-json' | 'empty' | 'invalid'
  status?: number
}>

type ThinkingLevelMap = Readonly<Record<string, string>>

/** IDs and explicit model metadata from a bounded listing, or why it failed. */
export type ProviderModels =
  | Readonly<{
      excludedModelIds?: readonly string[]
      ids: readonly string[]
      contextWindows?: Readonly<Record<string, number>>
      maxTokens?: Readonly<Record<string, number>>
      inputs?: Readonly<Record<string, readonly ModelRecord['input'][number][]>>
      thinkingLevelMaps?: Readonly<Record<string, ThinkingLevelMap>>
    }>
  | Readonly<{ failure: ProviderCatalogueFailure }>

const failed = (reason: ProviderCatalogueFailure['reason'], status?: number): ProviderModels => ({
  failure: status === undefined ? { reason } : { reason, status },
})

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const positiveSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

/** A partial repair would change the set of supported levels. Accept one complete declaration only. */
function modelThinkingMap(
  item: Record<string, unknown>,
  credential: string | undefined,
  api: string,
): ThinkingLevelMap | undefined {
  if (item.reasoning === false) return
  const camel = Object.hasOwn(item, 'thinkingLevelMap')
  const snake = Object.hasOwn(item, 'thinking_level_map')
  if (!camel && !snake) {
    // Only Chat Completions gateways declare these standard wire values as a list.
    const levels = item.reasoning_levels
    if (api !== 'openai-completions' || item.reasoning !== true || !Array.isArray(levels)) return
    const map: Record<string, string> = {}
    let enabled = false
    for (const level of levels) {
      if (typeof level !== 'string') return
      if (!THINKING_LEVELS.has(level)) continue
      map[level] = level
      if (level !== 'off') enabled = true
    }
    return enabled ? Object.freeze(map) : undefined
  }
  // An inconsistent or malformed explicit map does not authorize falling back to a different map.
  if (camel && snake) return
  const value = camel ? item.thinkingLevelMap : item.thinking_level_map
  if (!object(value)) return
  const entries = Object.entries(value)
  if (entries.length === 0) return
  const map: Record<string, string> = {}
  for (const [level, wire] of entries) {
    if (
      !THINKING_LEVELS.has(level) ||
      typeof wire !== 'string' ||
      !THINKING_VALUE.test(wire) ||
      wire.trim() === '' ||
      (credential !== undefined && wire.includes(credential))
    )
      return
    map[level] = wire
  }
  return Object.freeze(map)
}

/** Null is an explicit non-chat declaration. Undefined leaves the endpoint without modality evidence. */
function modelInput(item: Record<string, unknown>): ModelRecord['input'] | null | undefined {
  const output =
    item.output_modalities ??
    (object(item.architecture) ? item.architecture.output_modalities : undefined) ??
    item.output
  if (Array.isArray(output) && !output.includes('text')) return null
  const value =
    item.input_modalities ??
    (object(item.architecture) ? item.architecture.input_modalities : undefined) ??
    item.input
  if (!Array.isArray(value)) return undefined
  if (!value.includes('text')) return null
  return [...new Set(value.filter((one): one is 'text' | 'image' => one === 'text' || one === 'image'))]
}

/** The parsed body, or `invalid` (oversized, not UTF-8) / `not-json` (does not parse). */
async function boundedJson(
  response: Response,
  signal: AbortSignal,
): Promise<{ value: unknown } | ProviderCatalogueFailure> {
  const length = Number(response.headers.get('content-length'))
  if (Number.isFinite(length) && length > MAX_CATALOG_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    return { reason: 'invalid' }
  }
  if (!response.body) return { reason: 'not-json' }
  const reader = response.body.getReader()
  const cancel = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener('abort', cancel, { once: true })
  if (signal.aborted) cancel()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let text = ''
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      bytes += next.value.byteLength
      if (bytes > MAX_CATALOG_BYTES) {
        await reader.cancel().catch(() => undefined)
        return { reason: 'invalid' }
      }
      text += decoder.decode(next.value, { stream: true })
    }
    text += decoder.decode()
  } catch {
    return { reason: 'invalid' }
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
  try {
    return { value: JSON.parse(text) as unknown }
  } catch {
    return { reason: 'not-json' }
  }
}

/**
 * Performs the provider-owned part of configuration testing. It requests a bounded model catalogue
 * and returns IDs and explicit metadata, or the reason it could not. Host decides what those IDs may become.
 * A missing credential sends no authentication header at all.
 * Authentication/access refusals with a supplied credential throw a fixed-message ApiKeyProviderError carrying only HTTP status.
 */
export async function fetchProviderModels(options: {
  api: string
  baseUrl: string
  credential?: string
  signal?: AbortSignal
  request?: typeof globalThis.fetch
}): Promise<ProviderModels> {
  const credential =
    options.credential !== undefined && /\P{C}/u.test(options.credential.trim())
      ? options.credential
      : undefined
  if (
    ![
      'openai-completions',
      'openai-responses',
      'anthropic-messages',
      'google-generative-ai',
      MEDIA_IMAGE_WIRE_API,
    ].includes(options.api)
  )
    return failed('invalid')
  let url: URL
  try {
    url = new URL(options.baseUrl)
  } catch {
    return failed('network')
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.hostname.length === 0 ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  )
    return failed('network')
  const resource = options.api === 'anthropic-messages' ? 'v1/models' : 'models'
  url.pathname = `${url.pathname.replace(/\/$/, '')}/${resource}`
  if (options.api === 'google-generative-ai') url.searchParams.set('pageSize', '1000')
  // Some gateways publish max_input_tokens / max_output_tokens only on the detail listing; plain /models is the fallback.
  const detailUrl = new URL(url)
  detailUrl.searchParams.set('detail', 'true')
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (options.api === 'anthropic-messages') headers['anthropic-version'] = '2023-06-01'
  if (credential !== undefined) {
    if (options.api === 'anthropic-messages') headers['x-api-key'] = credential
    else if (options.api === 'google-generative-ai') headers['x-goog-api-key'] = credential
    else headers.Authorization = `Bearer ${credential}`
  }
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new DOMException('Catalogue deadline', 'TimeoutError')),
    15_000,
  )
  const timeout = controller.signal
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
  const read = async (target: URL): Promise<ProviderModels> => {
    let response: Response
    try {
      // A redirect is reported, never followed: the credential stays with the address it was given for.
      response = await (options.request ?? deploymentFetch)(target, {
        method: 'GET',
        redirect: 'manual',
        headers,
        signal,
      })
    } catch (error) {
      return failed(timeout.aborted || (error as Error)?.name === 'TimeoutError' ? 'timeout' : 'network')
    }
    if (signal.aborted) {
      void response.body?.cancel().catch(() => undefined)
      return failed(timeout.aborted ? 'timeout' : 'network')
    }
    if (response.redirected) {
      void response.body?.cancel().catch(() => undefined)
      return failed('redirect')
    }
    if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel().catch(() => undefined)
      if (credential !== undefined && (response.status === 401 || response.status === 403))
        throw new ApiKeyProviderError('CATALOG_UNAVAILABLE', response.status)
      if (response.status >= 300 && response.status < 400) return failed('redirect', response.status)
      return response.ok ? failed('not-json') : failed('http', response.status)
    }
    const body = await boundedJson(response, signal)
    if (signal.aborted) return failed(timeout.aborted ? 'timeout' : 'network')
    if (!('value' in body)) return failed(body.reason)
    if (!object(body.value)) return failed('invalid')
    const data = body.value.data ?? body.value.models
    if (Array.isArray(data) && data.length === 0) return failed('empty')
    if (!Array.isArray(data) || data.length > MAX_MODELS) return failed('invalid')
    const excludedModelIds: string[] = []
    const ids: string[] = []
    const contexts: [string, number][] = []
    const outputs: [string, number][] = []
    const inputs: [string, readonly ModelRecord['input'][number][]][] = []
    let thinkingLevelMaps: Record<string, ThinkingLevelMap> | undefined
    const seen = new Set<string>()
    for (const item of data) {
      if (!object(item)) return failed('invalid')
      // Gemini lists resource names (models/{id}); OpenAI/Anthropic list plain ids.
      // https://ai.google.dev/api/models#Model
      const id =
        options.api === 'google-generative-ai' && typeof item.name === 'string'
          ? item.name.replace(/^models\//, '')
          : item.id
      if (
        typeof id !== 'string' ||
        !MODEL_ID.test(id) ||
        (credential !== undefined && id.includes(credential))
      )
        return failed('invalid')
      if (seen.has(id)) return failed('invalid')
      seen.add(id)
      const input = modelInput(item)
      if (input === null) {
        excludedModelIds.push(id)
        continue
      }
      ids.push(id)
      if (input) inputs.push([id, input])
      const thinkingMap = modelThinkingMap(item, credential, options.api)
      if (thinkingMap) {
        // Even an ID such as "constructor" has no mapping unless the provider declared one.
        thinkingLevelMaps ??= Object.create(null) as Record<string, ThinkingLevelMap>
        thinkingLevelMaps[id] = thinkingMap
      }
      const contextWindow = [
        item.context_length,
        object(item.limit) ? item.limit.context : undefined,
        item.context_window,
        item.max_input_tokens,
        // vLLM and SGLang report the window under this name only.
        item.max_model_len,
      ].find(positiveSafeInteger)
      if (contextWindow !== undefined) contexts.push([id, contextWindow])
      if (positiveSafeInteger(item.max_output_tokens)) outputs.push([id, item.max_output_tokens])
    }
    return {
      ids: Object.freeze(ids),
      ...(excludedModelIds.length ? { excludedModelIds } : {}),
      ...(contexts.length ? { contextWindows: Object.freeze(Object.fromEntries(contexts)) } : {}),
      ...(outputs.length ? { maxTokens: Object.freeze(Object.fromEntries(outputs)) } : {}),
      ...(inputs.length ? { inputs: Object.freeze(Object.fromEntries(inputs)) } : {}),
      ...(thinkingLevelMaps ? { thinkingLevelMaps: Object.freeze(thinkingLevelMaps) } : {}),
    }
  }
  const probe = async () => {
    if (options.api !== 'openai-completions') return read(url)
    // Anything but a usable id list from the detail listing falls back to the plain one, whose answer is final.
    // A deadline or a caller's abort ends the probe instead: a second request would only repeat it.
    try {
      const detailed = await read(detailUrl)
      if ('ids' in detailed || ['timeout', 'redirect'].includes(detailed.failure.reason) || signal.aborted)
        return detailed
    } catch (error) {
      if (!(error instanceof ApiKeyProviderError) || timeout.aborted || options.signal?.aborted) throw error
    }
    return read(url)
  }
  let aborted!: () => void
  const interrupted = new Promise<ProviderModels>((resolve) => {
    aborted = () => resolve(failed(timeout.aborted ? 'timeout' : 'network'))
    signal.addEventListener('abort', aborted, { once: true })
  })
  try {
    if (signal.aborted) return failed('network')
    return await Promise.race([probe(), interrupted])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', aborted)
  }
}

/** Reachability only. Response contents never become catalogue or capability evidence. */
export async function probeModelsEndpoint(
  decl: RouteDecl | undefined,
  credential: string | undefined,
  keyless: boolean,
  signal: AbortSignal,
): Promise<ProbeReport['checks'][number]> {
  const failed = (detail: string) => ({ name: 'models_endpoint', ok: false, detail })
  if (signal.aborted) return failed('aborted')
  if (!decl) return failed('unknown route')
  if (!['openai-completions', 'openai-responses', 'anthropic-messages'].includes(decl.api))
    return failed('protocol-specific catalogue probe is not implemented')
  if (credential === undefined && !(keyless && decl.credentialRef === undefined))
    return failed('credential is not bound')
  const anthropic = decl.api === 'anthropic-messages'
  if (anthropic && (decl.route === 'github-copilot' || credential?.includes('sk-ant-oat')))
    return failed('catalogue authentication variant is not implemented')
  const headers: Record<string, string> = anthropic ? { 'anthropic-version': '2023-06-01' } : {}
  if (credential !== undefined) {
    if (anthropic) headers['x-api-key'] = credential
    else headers.Authorization = `Bearer ${credential}`
  }
  const ac = new AbortController()
  const onAbort = () => ac.abort()
  signal.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => ac.abort(), 30_000)
  try {
    const url = new URL(decl.baseUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      return failed('invalid endpoint')
    url.pathname = `${url.pathname.replace(/\/$/, '')}/${anthropic ? 'v1/models' : 'models'}`
    url.hash = ''
    const response = await deploymentFetch(url, {
      signal: ac.signal,
      redirect: 'error',
      headers,
    })
    // Headers are all this reachability check needs. Do not buffer an unbounded response body.
    await response.body?.cancel()
    return { name: 'models_endpoint', ok: response.ok, detail: `status=${response.status}` }
  } catch {
    return failed(ac.signal.aborted ? 'catalogue probe interrupted' : 'catalogue probe failed')
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
    ac.abort()
  }
}
