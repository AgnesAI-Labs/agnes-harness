import { randomUUID } from 'node:crypto'
import type { AiErrorCode, MediaReferenceImage } from '@agnes/protocol'
import { responseRetryPolicy } from '../../retry.js'
import {
  appendPath,
  checkedPayloadBase,
  classifyHttpStatus,
  parseRetryAfter,
  plain,
  readCapped,
  readCappedBytes,
  WireFailure,
} from '../payload-wire.js'
import { assertPublicMediaHost, isBlockedDownloadError, validateMediaDownloadUrl } from './download-policy.js'
import { buildNativeOpenRouterImageRequest } from './openrouter-image-request.js'

export { KNOWN_IMAGE_MODELS } from './openrouter-image-request.js'

export const MEDIA_IMAGE_WIRE_API = 'agnes-media-image'
export const MEDIA_IMAGE_ADAPTER_VERSION = '1.0.0'
export const MAX_GENERATED_IMAGE_BYTES = 25 * 1024 * 1024
const MAX_CHAT_RESPONSE_BYTES = 40 * 1024 * 1024
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])

export type MediaImageWireInput = Readonly<{
  baseUrl: string
  apiKey: string
  model: string
  prompt: string
  referenceImages?: readonly MediaReferenceImage[]
  aspectRatio?: string
  size?: string
  signal: AbortSignal
  fetchImpl?: typeof globalThis.fetch
  downloadFetch?: typeof globalThis.fetch
  clock?: () => number
}>

export type MediaImageWireItem = Readonly<{
  bytes: Uint8Array
  mimeType: string
  revisedPrompt?: string
}>

export type MediaImageWireResult = Readonly<{
  images: readonly MediaImageWireItem[]
  requestId?: string
}>

export class MediaImageWireError extends Error {
  constructor(
    readonly code: AiErrorCode,
    message: string,
    readonly detail: Readonly<{ status?: number; retryable: boolean; retryAfterMs?: number }> = {
      retryable: false,
    },
  ) {
    super(message)
    this.name = 'MediaImageWireError'
  }
}

function normalizeMime(mime: string | null | undefined): string {
  const base = (mime ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (base === 'image/jpg') return 'image/jpeg'
  return ALLOWED_IMAGE_MIMES.has(base) ? base : 'image/png'
}

function parseDataUrl(value: string): MediaImageWireItem | undefined {
  const match = /^data:([^;]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(value.trim())
  if (!match) return undefined
  const mimeType = normalizeMime(match[1])
  const bytes = Buffer.from(match[2]!.replace(/\s+/g, ''), 'base64')
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_GENERATED_IMAGE_BYTES) return undefined
  return { bytes: new Uint8Array(bytes), mimeType }
}

function mapAspectRatioToSize(aspectRatio: string | undefined): string | undefined {
  if (!aspectRatio) return undefined
  switch (aspectRatio.trim()) {
    case '1:1':
      return '1024x1024'
    case '16:9':
      return '1536x1024'
    case '9:16':
      return '1024x1536'
    case '4:3':
      return '1280x960'
    case '3:4':
      return '960x1280'
    default:
      return undefined
  }
}

function extractUpstreamErrorMessage(raw: string, secretToRedact?: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  let msg = ''
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (plain(parsed)) {
      const errObj = plain(parsed.error) ? parsed.error : undefined
      msg =
        (typeof errObj?.message === 'string' && errObj.message) ||
        (typeof parsed.message === 'string' && parsed.message) ||
        (typeof parsed.detail === 'string' && parsed.detail) ||
        (typeof parsed.error === 'string' && parsed.error) ||
        ''
    }
  } catch {
    // Only surface structured JSON error messages; never echo arbitrary raw response bodies.
    return undefined
  }
  let sanitized = msg
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!sanitized) return undefined
  if (secretToRedact && secretToRedact.length >= 6) {
    sanitized = sanitized.split(secretToRedact).join('[REDACTED]')
  }
  sanitized = sanitized
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9._-]{8,}\b/g, '[REDACTED]')
  return sanitized.length > 240 ? `${sanitized.slice(0, 240)}…` : sanitized
}

async function fetchChecked(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  apiLabel: string,
  now: () => number,
  secretToRedact?: string,
): Promise<Response> {
  let response: Response
  try {
    response = await fetchImpl(url, { ...init, redirect: 'error' })
  } catch (error) {
    if (error instanceof MediaImageWireError) throw error
    if (isBlockedDownloadError(error)) {
      throw new MediaImageWireError('FORMAT', `${apiLabel} blocked: ${(error as Error).message}`, {
        retryable: false,
      })
    }
    if (init.signal?.aborted) {
      throw new MediaImageWireError('ABORTED', `${apiLabel} aborted`, { retryable: false })
    }
    throw new MediaImageWireError('TRANSPORT', `${apiLabel} transport failed`, { retryable: true })
  }
  if (!response.ok) {
    let rawBody = ''
    try {
      rawBody = await readCapped(response, 8_192, init.signal ?? new AbortController().signal)
    } catch {
      await response.body?.cancel().catch(() => undefined)
    }
    const detail = extractUpstreamErrorMessage(rawBody, secretToRedact)
    const classified = classifyHttpStatus(response.status)
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'), now())
    throw new MediaImageWireError(
      classified.code,
      `${apiLabel} ${classified.code} (HTTP ${response.status})${detail ? `: ${detail}` : ''}`,
      {
        status: response.status,
        retryable: classified.retryable && !responseRetryPolicy(response.headers).refused,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      },
    )
  }
  return response
}

async function downloadExternalImage(
  rawUrl: string,
  base: URL,
  signal: AbortSignal,
  fetchImpl: typeof globalThis.fetch,
  downloadFetch: typeof globalThis.fetch | undefined,
  now: () => number,
): Promise<MediaImageWireItem> {
  const checked = validateMediaDownloadUrl(rawUrl, base, { requireHttps: false })
  if (typeof checked === 'string') {
    throw new MediaImageWireError('FORMAT', checked, { retryable: false })
  }
  const { url: parsed, isTrustedLocalOrigin } = checked
  let effectiveFetch: typeof globalThis.fetch
  if (isTrustedLocalOrigin) {
    effectiveFetch = fetchImpl
  } else if (downloadFetch) {
    effectiveFetch = downloadFetch
  } else {
    if (fetchImpl === globalThis.fetch) {
      try {
        await assertPublicMediaHost(parsed, signal)
      } catch (error) {
        if (signal.aborted) {
          throw new MediaImageWireError('ABORTED', 'media-image-download aborted', { retryable: false })
        }
        if (isBlockedDownloadError(error)) {
          throw new MediaImageWireError('FORMAT', (error as Error).message, { retryable: false })
        }
        throw new MediaImageWireError('TRANSPORT', 'media-image-download host resolution failed', {
          retryable: true,
        })
      }
    }
    effectiveFetch = fetchImpl
  }
  // Never forward API credentials when fetching a signed CDN URL.
  const response = await fetchChecked(
    effectiveFetch,
    parsed.href,
    { method: 'GET', headers: { accept: 'image/*' }, signal },
    'media-image-download',
    now,
  )
  const contentType = response.headers.get('content-type')
  if (contentType && !contentType.toLowerCase().startsWith('image/')) {
    await response.body?.cancel().catch(() => undefined)
    throw new MediaImageWireError('FORMAT', 'downloaded asset is not an image', { retryable: false })
  }
  let bytes: Uint8Array
  try {
    bytes = await readCappedBytes(response, MAX_GENERATED_IMAGE_BYTES, signal)
  } catch (error) {
    if (error instanceof WireFailure) {
      throw new MediaImageWireError('FORMAT', 'downloaded image exceeded size limit', { retryable: false })
    }
    throw error
  }
  if (bytes.byteLength === 0) {
    throw new MediaImageWireError('FORMAT', 'downloaded image is empty', { retryable: false })
  }
  return { bytes, mimeType: normalizeMime(contentType) }
}

/**
 * Generates image(s) over OpenRouter / OpenAI-compatible Chat Completions with `modalities: ['image', ...]`.
 * Supports text-to-image and image-to-image (reference images sent as `image_url` blocks).
 */
export async function callChatModalitiesImage(input: MediaImageWireInput): Promise<MediaImageWireResult> {
  const base = checkedPayloadBase(input.baseUrl)
  if (typeof base === 'string') {
    throw new MediaImageWireError('CONTRACT_MISMATCH', `media-image invalid base URL: ${base}`, {
      retryable: false,
    })
  }
  const fetchImpl = input.fetchImpl ?? globalThis.fetch
  const now = input.clock ?? Date.now
  const content: Array<Record<string, unknown>> = [{ type: 'text', text: input.prompt }]
  for (const ref of input.referenceImages ?? []) {
    content.push({
      type: 'image_url',
      image_url: { url: `data:${ref.mimeType};base64,${ref.data}` },
    })
  }
  const payload: Record<string, unknown> = {
    model: input.model,
    messages: [{ role: 'user', content }],
    stream: false,
    modalities: ['image', 'text'],
    ...(input.aspectRatio ? { image_config: { aspect_ratio: input.aspectRatio } } : {}),
  }
  const url = appendPath(base, '/chat/completions').href
  const response = await fetchChecked(
    fetchImpl,
    url,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${input.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: input.signal,
    },
    'chat-modalities-image',
    now,
    input.apiKey,
  )
  let raw: string
  try {
    raw = await readCapped(response, MAX_CHAT_RESPONSE_BYTES, input.signal)
  } catch (error) {
    if (error instanceof WireFailure) {
      throw new MediaImageWireError('FORMAT', 'image response exceeded size limit', { retryable: false })
    }
    throw error
  }
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    throw new MediaImageWireError('FORMAT', 'image response is not valid JSON', { retryable: false })
  }
  if (!plain(body) || !Array.isArray(body.choices) || body.choices.length === 0) {
    throw new MediaImageWireError('FORMAT', 'image response missing choices', { retryable: false })
  }
  const choice = body.choices[0]
  const message = plain(choice) && plain(choice.message) ? choice.message : undefined
  if (!message) {
    throw new MediaImageWireError('FORMAT', 'image response missing message', { retryable: false })
  }
  const revisedPrompt =
    typeof message.content === 'string' && message.content.trim()
      ? message.content.trim().slice(0, 2000)
      : undefined
  const images: MediaImageWireItem[] = []

  const extractUrl = async (candidateUrl: string): Promise<void> => {
    const inline = parseDataUrl(candidateUrl)
    if (inline) {
      images.push({ ...inline, ...(revisedPrompt ? { revisedPrompt } : {}) })
      return
    }
    if (/^https?:\/\//i.test(candidateUrl)) {
      const downloaded = await downloadExternalImage(
        candidateUrl,
        base,
        input.signal,
        fetchImpl,
        input.downloadFetch,
        now,
      )
      images.push({ ...downloaded, ...(revisedPrompt ? { revisedPrompt } : {}) })
    }
  }

  if (Array.isArray(message.images)) {
    for (const entry of message.images) {
      if (!plain(entry)) continue
      const urlField = entry.image_url
      const target =
        typeof urlField === 'string'
          ? urlField
          : plain(urlField) && typeof urlField.url === 'string'
            ? urlField.url
            : typeof entry.url === 'string'
              ? entry.url
              : undefined
      if (target) await extractUrl(target)
    }
  }
  if (images.length === 0 && Array.isArray(message.content)) {
    for (const part of message.content) {
      if (!plain(part)) continue
      const urlField = part.image_url
      const target =
        typeof urlField === 'string'
          ? urlField
          : plain(urlField) && typeof urlField.url === 'string'
            ? urlField.url
            : undefined
      if (target) await extractUrl(target)
    }
  }
  if (images.length === 0 && typeof message.content === 'string') {
    const dataMatch = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/i.exec(message.content)
    if (dataMatch) await extractUrl(dataMatch[0])
  }
  if (images.length === 0) {
    throw new MediaImageWireError('FORMAT', 'model returned no image output', { retryable: false })
  }
  const requestId = response.headers.get('x-request-id') ?? undefined
  return { images, ...(requestId ? { requestId } : {}) }
}

type NativeImageVisitor = (encoded: string, mimeType: string, revisedPrompt: string | undefined) => void

function validateNativeInlineImage(
  item: Record<string, unknown>,
  value: string,
  visit?: NativeImageVisitor,
): void {
  const inline = /^data:([^;,]+);base64,/i.exec(value)
  const declaredMime = typeof item.media_type === 'string' ? item.media_type.trim().toLowerCase() : undefined
  const mimeType = inline?.[1]?.trim().toLowerCase() ?? declaredMime
  if (
    !mimeType ||
    !ALLOWED_IMAGE_MIMES.has(mimeType) ||
    (item.media_type !== undefined && declaredMime !== mimeType)
  ) {
    throw new MediaImageWireError(
      'FORMAT',
      'openrouter-images returned an unsupported or missing image media type',
    )
  }
  const encoded = inline ? value.slice(inline[0].length) : value
  const remainder = encoded.length % 4
  if (
    encoded.length > 4 * Math.ceil(MAX_GENERATED_IMAGE_BYTES / 3) ||
    remainder === 1 ||
    (remainder !== 0 && encoded.endsWith('=')) ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ||
    Buffer.byteLength(encoded, 'base64') > MAX_GENERATED_IMAGE_BYTES
  ) {
    throw new MediaImageWireError(
      'FORMAT',
      'openrouter-images returned invalid or oversized inline image data',
    )
  }
  visit?.(encoded, mimeType, typeof item.revised_prompt === 'string' ? item.revised_prompt : undefined)
}

export async function readNativeOpenRouterImageResponse(
  response: Response,
  signal: AbortSignal,
  visit?: NativeImageVisitor,
): Promise<string> {
  let raw: string
  let body: unknown
  try {
    raw = await readCapped(response, MAX_CHAT_RESPONSE_BYTES, signal)
    signal.throwIfAborted()
    body = JSON.parse(raw)
  } catch (error) {
    if (signal.aborted) throw new MediaImageWireError('ABORTED', 'openrouter-images aborted')
    if (error instanceof WireFailure || error instanceof SyntaxError) {
      throw new MediaImageWireError('FORMAT', 'openrouter-images returned an invalid or oversized response')
    }
    throw error
  }
  if (!plain(body) || body.error != null || !Array.isArray(body.data)) {
    throw new MediaImageWireError('FORMAT', 'openrouter-images returned an unexpected response')
  }
  let hasInlineImages = false
  for (const item of body.data) {
    if (plain(item) && typeof item.b64_json === 'string' && item.b64_json) {
      validateNativeInlineImage(item, item.b64_json, visit)
      hasInlineImages = true
    }
  }
  if (!hasInlineImages) throw new MediaImageWireError('FORMAT', 'openrouter-images returned no inline images')
  return raw
}

export async function callOpenRouterImages(input: MediaImageWireInput): Promise<MediaImageWireResult> {
  const base = checkedPayloadBase(input.baseUrl)
  if (typeof base === 'string') {
    throw new MediaImageWireError('CONTRACT_MISMATCH', `openrouter-images invalid base URL: ${base}`)
  }
  const request = buildNativeOpenRouterImageRequest(base, input)
  if (!request) return callChatModalitiesImage(input)
  const response = await fetchChecked(
    input.fetchImpl ?? globalThis.fetch,
    request.url,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${input.apiKey}`,
      },
      body: request.body,
      signal: input.signal,
    },
    'openrouter-images',
    input.clock ?? Date.now,
    input.apiKey,
  )
  const images: MediaImageWireItem[] = []
  await readNativeOpenRouterImageResponse(response, input.signal, (encoded, mimeType, revisedPrompt) => {
    images.push({
      bytes: Buffer.from(encoded, 'base64'),
      mimeType,
      ...(revisedPrompt ? { revisedPrompt } : {}),
    })
  })
  const requestId = response.headers.get('x-request-id') ?? undefined
  return { images, ...(requestId ? { requestId } : {}) }
}

function buildEditMultipart(
  fields: Record<string, string>,
  refs: readonly MediaReferenceImage[],
  boundary: string,
): Uint8Array {
  const chunks: Uint8Array[] = []
  const enc = new TextEncoder()
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(
      enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`),
    )
  }
  refs.forEach((ref, index) => {
    const ext = ref.mimeType === 'image/jpeg' ? 'jpg' : ref.mimeType === 'image/webp' ? 'webp' : 'png'
    const fieldName = refs.length > 1 ? 'image[]' : 'image'
    chunks.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="ref-${index}.${ext}"\r\nContent-Type: ${ref.mimeType}\r\n\r\n`,
      ),
    )
    chunks.push(new Uint8Array(Buffer.from(ref.data, 'base64')))
    chunks.push(enc.encode('\r\n'))
  })
  chunks.push(enc.encode(`--${boundary}--\r\n`))
  return Buffer.concat(chunks)
}

export type ImageEditStrategy = 'openai-edits' | 'generations-json' | 'chat-modalities'

const MAX_STRATEGY_CACHE_ENTRIES = 256
const editStrategyCache = new Map<string, ImageEditStrategy>()

/** Clears the in-process detected image-edit protocol cache (mainly for deterministic tests). */
export function clearImageEditStrategyCache(): void {
  editStrategyCache.clear()
}

function strategyCacheKey(base: URL, model: string): string {
  return `${base.origin}${base.pathname.replace(/\/+$/, '')}\0${model.trim().toLowerCase()}`
}

function rememberEditStrategy(key: string, strategy: ImageEditStrategy): void {
  if (editStrategyCache.size >= MAX_STRATEGY_CACHE_ENTRIES && !editStrategyCache.has(key)) {
    const oldest = editStrategyCache.keys().next().value
    if (oldest !== undefined) editStrategyCache.delete(oldest)
  }
  editStrategyCache.set(key, strategy)
}

function isAgnesImageModel(model: string): boolean {
  return /^agnes-image-/i.test(model.trim())
}

function prefersGenerationsJsonEdit(model: string): boolean {
  return /^(agnes-image-|seedream|doubao-seedream)/i.test(model.trim())
}

const NON_FALLBACK_REASON_RE =
  /safety|moderation|policy|nsfw|content[\s_-]?filter|violat|quota|credit|balance|billing|insufficient|invalid[\s_-]?api[\s_-]?key|unauthorized/i

/**
 * Only falls back to another edit protocol when the gateway rejects the route/method/content-type
 * itself (zero-cost gateway refusal). Never retries on auth key errors (401), rate limits (429),
 * server faults (5xx), timeouts, or safety/quota refusals.
 */
function shouldFallbackEditStrategy(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted || !(error instanceof MediaImageWireError)) return false
  if (
    error.code === 'ABORTED' ||
    error.code === 'TIMEOUT' ||
    error.code === 'RATE_LIMIT' ||
    error.code === 'QUOTA' ||
    error.code === 'TRANSPORT'
  ) {
    return false
  }
  const status = error.detail.status
  if (status === 401 || status === undefined) return false
  if (NON_FALLBACK_REASON_RE.test(error.message)) return false
  return (
    status === 403 ||
    status === 404 ||
    status === 405 ||
    status === 415 ||
    status === 422 ||
    status === 501 ||
    status === 400
  )
}

function orderedEditStrategies(base: URL, model: string): readonly ImageEditStrategy[] {
  const defaults: readonly ImageEditStrategy[] = prefersGenerationsJsonEdit(model)
    ? ['generations-json', 'openai-edits', 'chat-modalities']
    : ['openai-edits', 'generations-json', 'chat-modalities']
  const cached = editStrategyCache.get(strategyCacheKey(base, model))
  if (!cached) return defaults
  return [cached, ...defaults.filter((item) => item !== cached)]
}

async function parseOpenAiImagesResponse(
  response: Response,
  base: URL,
  input: MediaImageWireInput,
  fetchImpl: typeof globalThis.fetch,
  now: () => number,
): Promise<MediaImageWireResult> {
  let raw: string
  try {
    raw = await readCapped(response, MAX_CHAT_RESPONSE_BYTES, input.signal)
  } catch (error) {
    if (error instanceof WireFailure) {
      throw new MediaImageWireError('FORMAT', 'openai-images response exceeded size limit', {
        retryable: false,
      })
    }
    throw error
  }
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    throw new MediaImageWireError('FORMAT', 'openai-images response is not valid JSON', { retryable: false })
  }
  if (!plain(body) || !Array.isArray(body.data) || body.data.length === 0) {
    throw new MediaImageWireError('FORMAT', 'openai-images response missing data', { retryable: false })
  }
  const images: MediaImageWireItem[] = []
  for (const item of body.data) {
    if (!plain(item)) continue
    const revisedPrompt = typeof item.revised_prompt === 'string' ? item.revised_prompt : undefined
    if (typeof item.b64_json === 'string' && item.b64_json.length > 0) {
      const bytes = Buffer.from(item.b64_json, 'base64')
      if (bytes.byteLength > 0 && bytes.byteLength <= MAX_GENERATED_IMAGE_BYTES) {
        images.push({
          bytes: new Uint8Array(bytes),
          mimeType: 'image/png',
          ...(revisedPrompt ? { revisedPrompt } : {}),
        })
      }
    } else if (typeof item.url === 'string' && /^https?:\/\//i.test(item.url)) {
      const downloaded = await downloadExternalImage(
        item.url,
        base,
        input.signal,
        fetchImpl,
        input.downloadFetch,
        now,
      )
      images.push({ ...downloaded, ...(revisedPrompt ? { revisedPrompt } : {}) })
    }
  }
  if (images.length === 0) {
    throw new MediaImageWireError('FORMAT', 'openai-images returned no image data', { retryable: false })
  }
  const requestId = response.headers.get('x-request-id') ?? undefined
  return { images, ...(requestId ? { requestId } : {}) }
}

/**
 * Generates or edits image(s) over OpenAI Images compatible endpoints, automatically detecting
 * the reference-image edit protocol per `(baseUrl, model)`:
 * - Text-to-image: `POST <baseUrl>/images/generations` (falling back to `/chat/completions` on 404/405/501)
 * - Image-to-image edits: chooses the preferred strategy (`generations-json` for Agnes Image / Seedream,
 *   `openai-edits` multipart for standard OpenAI Images), automatically falls back across
 *   `openai-edits` <-> `generations-json` -> `chat-modalities` on zero-cost gateway rejections,
 *   and caches the winning strategy per `(baseUrl, model)`.
 */
export async function callOpenAiImages(input: MediaImageWireInput): Promise<MediaImageWireResult> {
  const base = checkedPayloadBase(input.baseUrl)
  if (typeof base === 'string') {
    throw new MediaImageWireError('CONTRACT_MISMATCH', `openai-images invalid base URL: ${base}`, {
      retryable: false,
    })
  }
  const fetchImpl = input.fetchImpl ?? globalThis.fetch
  const now = input.clock ?? Date.now
  const effectiveSize = input.size?.trim() || mapAspectRatioToSize(input.aspectRatio)
  const agnesImage = isAgnesImageModel(input.model)
  const hasRefs = (input.referenceImages?.length ?? 0) > 0

  if (!hasRefs) {
    const payload: Record<string, unknown> = {
      model: input.model,
      prompt: input.prompt,
      n: 1,
      response_format: 'b64_json',
      ...(agnesImage && input.aspectRatio ? { ratio: input.aspectRatio } : {}),
      ...(effectiveSize ? { size: effectiveSize } : {}),
    }
    try {
      const response = await fetchChecked(
        fetchImpl,
        appendPath(base, '/images/generations').href,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            authorization: `Bearer ${input.apiKey}`,
          },
          body: JSON.stringify(payload),
          signal: input.signal,
        },
        'openai-images',
        now,
        input.apiKey,
      )
      return await parseOpenAiImagesResponse(response, base, input, fetchImpl, now)
    } catch (error) {
      const status = error instanceof MediaImageWireError ? error.detail.status : undefined
      if (!input.signal.aborted && (status === 404 || status === 405 || status === 501)) {
        return await callChatModalitiesImage(input)
      }
      throw error
    }
  }

  const cacheKey = strategyCacheKey(base, input.model)
  const strategies = orderedEditStrategies(base, input.model)
  let primaryError: unknown

  for (let i = 0; i < strategies.length; i++) {
    const strategy = strategies[i]!
    try {
      let result: MediaImageWireResult
      if (strategy === 'openai-edits') {
        const boundary = `agnes-img-${randomUUID()}`
        const fields: Record<string, string> = {
          model: input.model,
          prompt: input.prompt,
          n: '1',
          response_format: 'b64_json',
          ...(effectiveSize ? { size: effectiveSize } : {}),
        }
        const body = buildEditMultipart(fields, input.referenceImages!, boundary)
        const response = await fetchChecked(
          fetchImpl,
          appendPath(base, '/images/edits').href,
          {
            method: 'POST',
            headers: {
              'content-type': `multipart/form-data; boundary=${boundary}`,
              accept: 'application/json',
              authorization: `Bearer ${input.apiKey}`,
            },
            body: Buffer.from(body),
            signal: input.signal,
          },
          'openai-images-edit',
          now,
          input.apiKey,
        )
        result = await parseOpenAiImagesResponse(response, base, input, fetchImpl, now)
      } else if (strategy === 'generations-json') {
        const payload: Record<string, unknown> = {
          model: input.model,
          prompt: input.prompt,
          n: 1,
          image: input.referenceImages!.map((ref) => `data:${ref.mimeType};base64,${ref.data}`),
          response_format: 'b64_json',
          ...(agnesImage
            ? {
                ...(input.aspectRatio ? { ratio: input.aspectRatio } : {}),
                return_base64: true,
              }
            : {}),
          ...(effectiveSize ? { size: effectiveSize } : {}),
        }
        const response = await fetchChecked(
          fetchImpl,
          appendPath(base, '/images/generations').href,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json',
              authorization: `Bearer ${input.apiKey}`,
            },
            body: JSON.stringify(payload),
            signal: input.signal,
          },
          'openai-images-json-edit',
          now,
          input.apiKey,
        )
        result = await parseOpenAiImagesResponse(response, base, input, fetchImpl, now)
      } else {
        result = await callChatModalitiesImage(input)
      }
      rememberEditStrategy(cacheKey, strategy)
      return result
    } catch (error) {
      if (primaryError === undefined) primaryError = error
      const hasNext = i < strategies.length - 1
      if (!hasNext || !shouldFallbackEditStrategy(error, input.signal)) {
        throw primaryError
      }
    }
  }

  throw primaryError
}
