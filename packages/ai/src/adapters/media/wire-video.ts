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
import { pollVideoStream, type VideoClient, type VideoPollResult, type VideoStatus } from './video-job.js'

export const MAX_GENERATED_VIDEO_BYTES = 100 * 1024 * 1024
export const DEFAULT_VIDEO_TIMEOUT_MS = 15 * 60 * 1000
const MAX_VIDEO_META_BYTES = 2 * 1024 * 1024
const ALLOWED_VIDEO_MIMES = new Set(['video/mp4', 'video/webm'])

/** Built-in model IDs known to natively generate videos via OpenAI `/v1/videos` or Agnes Video. */
export const KNOWN_VIDEO_MODELS: ReadonlySet<string> = new Set([
  'sora-2',
  'sora-2-pro',
  'agnes-video-2.5',
  'agnes-video-2.5-flash',
])

const AGNES_VIDEO_TIERS = new Set(['720P', '1080P', '1K', '2K'])
const AGNES_ASPECT_RATIOS = new Set(['16:9', '9:16', '21:9', '4:3', '3:4', '1:1'])

function isAgnesVideoModel(model: string): boolean {
  return /(?:^|\/)agnes-video-/i.test(model.trim())
}

function resolveAgnesVideoSize(model: string, size?: string): string {
  if (/flash$/i.test(model.trim())) return '720P'
  const raw = size?.trim().toUpperCase()
  if (raw && AGNES_VIDEO_TIERS.has(raw)) return raw
  if (raw === '1920X1080' || raw === '1080X1920') return '1080P'
  return '720P'
}

function resolveAgnesVideoSeconds(durationSec?: number): string {
  if (durationSec === undefined || !Number.isFinite(durationSec)) return '5'
  const clamped = Math.max(4, Math.min(12, Math.round(durationSec)))
  return String(clamped)
}

function resolveAgnesAspectRatio(aspectRatio?: string): string {
  const raw = aspectRatio?.trim()
  return raw && AGNES_ASPECT_RATIOS.has(raw) ? raw : '16:9'
}

export type OpenAiVideoClientOptions = Readonly<{
  baseUrl: string
  apiKey: string
  model: string
  size?: string
  aspectRatio?: string
  durationSec?: number
  referenceImage?: MediaReferenceImage
  fetchImpl?: typeof globalThis.fetch
  downloadFetch?: typeof globalThis.fetch
  clock?: () => number
}>

export type MediaVideoWireInput = OpenAiVideoClientOptions &
  Readonly<{
    prompt: string
    signal: AbortSignal
    timeoutMs?: number
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>
    onProgress?: (update: Readonly<{ status: VideoStatus; jobId: string; progress?: number }>) => void
  }>

export type MediaVideoWireResult = Readonly<{
  bytes: Uint8Array
  mimeType: string
  jobId: string
}>

export class MediaVideoWireError extends Error {
  constructor(
    readonly code: AiErrorCode,
    message: string,
    readonly detail: Readonly<{ status?: number; retryable: boolean; retryAfterMs?: number }> = {
      retryable: false,
    },
  ) {
    super(message)
    this.name = 'MediaVideoWireError'
  }
}

function redactErrorText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/(sk-|or-)[A-Za-z0-9_-]{8,}/g, '$1[REDACTED]')
    .slice(0, 400)
}

function extractMessage(raw: string): string | undefined {
  if (!raw.trim()) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (plain(parsed)) {
      const err = parsed.error
      if (plain(err) && typeof err.message === 'string' && err.message.trim()) {
        return redactErrorText(err.message)
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        return redactErrorText(parsed.message)
      }
    }
  } catch {
    // Plain-text error body.
  }
  return redactErrorText(raw.trim())
}

function normalizeVideoMime(mime: string | null | undefined): string {
  const base = (mime ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return ALLOWED_VIDEO_MIMES.has(base) ? base : 'video/mp4'
}

function normalizeVideoStatus(raw: unknown): VideoStatus {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  switch (s) {
    case 'queued':
    case 'pending':
    case 'submitted':
      return 'submitted'
    case 'in_progress':
    case 'processing':
    case 'running':
      return 'running'
    case 'completed':
    case 'succeeded':
    case 'done':
      return 'succeeded'
    case 'cancelled':
    case 'canceled':
      return 'cancelled'
    case 'expired':
    case 'timeout':
    case 'timed_out':
      return 'expired'
    default:
      return 'failed'
  }
}

function resolveVideoSize(size?: string, aspectRatio?: string): string | undefined {
  if (size?.trim()) return size.trim()
  switch (aspectRatio?.trim()) {
    case '16:9':
      return '1280x720'
    case '9:16':
      return '720x1280'
    case '1:1':
      return '720x720'
    case '4:3':
      return '1024x768'
    case '3:4':
      return '768x1024'
    default:
      return undefined
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_TIMER_MS = 2_147_483_647

function assertSafeJobId(jobId: string): string {
  const trimmed = jobId.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\?#\0\r\n]/.test(trimmed)) {
    throw new MediaVideoWireError('FORMAT', 'Invalid video job id')
  }
  return trimmed
}

function checkDownloadUrl(
  raw: string,
  base: URL,
  allowTrustedLocal = true,
): { url: URL; isTrustedLocalOrigin: boolean } {
  const checked = validateMediaDownloadUrl(raw, base, { requireHttps: true, allowTrustedLocal })
  if (typeof checked === 'string') {
    throw new MediaVideoWireError('FORMAT', checked)
  }
  return checked
}

function extForRefMime(mimeType: MediaReferenceImage['mimeType']): string {
  if (mimeType === 'image/jpeg') return 'jpg'
  if (mimeType === 'image/webp') return 'webp'
  return 'png'
}

async function throwHttpFailure(res: Response, signal: AbortSignal, clock: () => number): Promise<never> {
  const body = (await readCapped(res, 16_384, signal)) ?? ''
  const classified = classifyHttpStatus(res.status)
  const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'), clock())
  const msg = extractMessage(body) ?? `Video provider HTTP ${res.status}`
  throw new MediaVideoWireError(classified.code, msg, {
    status: res.status,
    retryable: classified.retryable && !responseRetryPolicy(res.headers).refused,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  })
}

const defaultSleep = (ms: number, signal: AbortSignal) => {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(t)
      resolve()
    }
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * OpenAI `/v1/videos` compatible async video client (`POST /videos`, `GET /videos/{id}`,
 * `DELETE /videos/{id}`, `GET /videos/{id}/content`). Works with OpenAI Sora and compatible gateways.
 */
export class OpenAiVideosClient implements VideoClient {
  private readonly base: URL
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly downloadFetch: typeof globalThis.fetch | undefined
  private readonly clock: () => number

  constructor(private readonly opts: OpenAiVideoClientOptions) {
    const checked = checkedPayloadBase(opts.baseUrl)
    if (typeof checked === 'string') {
      throw new MediaVideoWireError('FORMAT', checked)
    }
    this.base = checked
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch
    this.downloadFetch = opts.downloadFetch
    this.clock = opts.clock ?? Date.now
  }

  async submit(
    req: { prompt: string; idempotencyKey: string },
    signal: AbortSignal,
  ): Promise<{ jobId: string }> {
    const url = appendPath(this.base, '/videos').href
    const agnesVideo = isAgnesVideoModel(this.opts.model)
    const size = resolveVideoSize(this.opts.size, this.opts.aspectRatio)
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.opts.apiKey}`,
      accept: 'application/json',
      'idempotency-key': req.idempotencyKey,
    }
    let body: BodyInit
    if (agnesVideo) {
      if (this.opts.referenceImage) {
        throw new MediaVideoWireError(
          'FORMAT',
          'Agnes Video 2.5 requires publicly reachable image URLs for keyframe/reference mode; local image upload is not supported yet.',
        )
      }
      headers['content-type'] = 'application/json'
      body = JSON.stringify({
        model: this.opts.model,
        prompt: req.prompt,
        mode: 'text',
        seconds: resolveAgnesVideoSeconds(this.opts.durationSec),
        size: resolveAgnesVideoSize(this.opts.model, this.opts.size),
        aspect_ratio: resolveAgnesAspectRatio(this.opts.aspectRatio),
      })
    } else if (this.opts.referenceImage) {
      const form = new FormData()
      form.append('model', this.opts.model)
      form.append('prompt', req.prompt)
      if (size) form.append('size', size)
      if (this.opts.durationSec !== undefined) form.append('seconds', String(this.opts.durationSec))
      const refBytes = Buffer.from(this.opts.referenceImage.data, 'base64')
      form.append(
        'input_reference',
        new Blob([refBytes], { type: this.opts.referenceImage.mimeType }),
        `reference.${extForRefMime(this.opts.referenceImage.mimeType)}`,
      )
      body = form
    } else {
      headers['content-type'] = 'application/json'
      body = JSON.stringify({
        model: this.opts.model,
        prompt: req.prompt,
        ...(size ? { size } : {}),
        ...(this.opts.durationSec !== undefined ? { seconds: String(this.opts.durationSec) } : {}),
      })
    }

    let res: Response
    try {
      res = await this.fetchImpl(url, { method: 'POST', headers, body, redirect: 'error', signal })
    } catch (error) {
      if (signal.aborted) throw new MediaVideoWireError('ABORTED', 'Video generation cancelled')
      throw new MediaVideoWireError(
        'TRANSPORT',
        redactErrorText(error instanceof Error ? error.message : 'Video submit request failed'),
        { retryable: true },
      )
    }
    if (!res.ok) await throwHttpFailure(res, signal, this.clock)
    const raw = await readCapped(res, MAX_VIDEO_META_BYTES, signal)
    if (signal.aborted) throw new MediaVideoWireError('ABORTED', 'Video generation cancelled')
    if (!raw) throw new MediaVideoWireError('FORMAT', 'Empty response from video submit endpoint')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new MediaVideoWireError('FORMAT', 'Invalid JSON from video submit endpoint')
    }
    const obj = plain(parsed) ? parsed : undefined
    const nested = obj && plain(obj.data) ? obj.data : undefined
    const rawJobId = agnesVideo
      ? (typeof obj?.video_id === 'string' && obj.video_id) ||
        (typeof nested?.video_id === 'string' && nested.video_id) ||
        (typeof obj?.id === 'string' && obj.id) ||
        (typeof obj?.job_id === 'string' && obj.job_id) ||
        (typeof nested?.id === 'string' && nested.id) ||
        ''
      : (typeof obj?.id === 'string' && obj.id) ||
        (typeof obj?.job_id === 'string' && obj.job_id) ||
        (typeof nested?.id === 'string' && nested.id) ||
        ''
    if (!rawJobId) throw new MediaVideoWireError('FORMAT', 'Video submit response missing job id')
    return { jobId: assertSafeJobId(rawJobId) }
  }

  async poll(jobId: string, signal: AbortSignal): Promise<VideoPollResult> {
    const safeJobId = assertSafeJobId(jobId)
    let url: string
    if (isAgnesVideoModel(this.opts.model)) {
      const pollUrl = new URL('/agnesapi', this.base.origin)
      pollUrl.searchParams.set('video_id', safeJobId)
      pollUrl.searchParams.set('model_name', this.opts.model)
      url = pollUrl.href
    } else {
      url = appendPath(this.base, `/videos/${encodeURIComponent(safeJobId)}`).href
    }
    let res: Response
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${this.opts.apiKey}`,
          accept: 'application/json',
        },
        redirect: 'error',
        signal,
      })
    } catch (error) {
      if (signal.aborted) throw new MediaVideoWireError('ABORTED', 'Video generation cancelled')
      throw new MediaVideoWireError(
        'TRANSPORT',
        redactErrorText(error instanceof Error ? error.message : 'Video status request failed'),
        { retryable: true },
      )
    }
    if (!res.ok) await throwHttpFailure(res, signal, this.clock)
    const raw = await readCapped(res, MAX_VIDEO_META_BYTES, signal)
    if (signal.aborted) throw new MediaVideoWireError('ABORTED', 'Video generation cancelled')
    if (!raw) throw new MediaVideoWireError('FORMAT', 'Empty response from video status endpoint')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new MediaVideoWireError('FORMAT', 'Invalid JSON from video status endpoint')
    }
    if (!plain(parsed)) throw new MediaVideoWireError('FORMAT', 'Unexpected video status payload')
    const status = normalizeVideoStatus(parsed.status)
    const rawProgress =
      typeof parsed.progress === 'number' && Number.isFinite(parsed.progress)
        ? Math.max(0, Math.min(100, parsed.progress))
        : undefined
    const urlCandidate =
      (typeof parsed.video_url === 'string' && parsed.video_url) ||
      (typeof parsed.url === 'string' && parsed.url) ||
      (typeof parsed.download_url === 'string' && parsed.download_url) ||
      (typeof parsed.output_url === 'string' && parsed.output_url) ||
      undefined
    let errorText: string | undefined
    if (plain(parsed.error) && typeof parsed.error.message === 'string') {
      errorText = redactErrorText(parsed.error.message)
    } else if (typeof parsed.error === 'string' && parsed.error.trim()) {
      errorText = redactErrorText(parsed.error)
    } else if (typeof parsed.failure_reason === 'string' && parsed.failure_reason.trim()) {
      errorText = redactErrorText(parsed.failure_reason)
    }
    return {
      status,
      ...(rawProgress === undefined ? {} : { progress: rawProgress }),
      ...(urlCandidate ? { url: urlCandidate } : {}),
      ...(errorText ? { error: errorText } : {}),
    }
  }

  async cancel(jobId: string, signal: AbortSignal): Promise<void> {
    let safeJobId: string
    try {
      safeJobId = assertSafeJobId(jobId)
    } catch {
      return
    }
    const deleteUrl = appendPath(this.base, `/videos/${encodeURIComponent(safeJobId)}`).href
    try {
      const res = await this.fetchImpl(deleteUrl, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${this.opts.apiKey}` },
        redirect: 'error',
        signal,
      })
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        await res.body?.cancel().catch(() => undefined)
        const cancelUrl = appendPath(this.base, `/videos/${encodeURIComponent(safeJobId)}/cancel`).href
        const fallback = await this.fetchImpl(cancelUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.opts.apiKey}` },
          redirect: 'error',
          signal,
        })
        await fallback.body?.cancel().catch(() => undefined)
        return
      }
      await res.body?.cancel().catch(() => undefined)
    } catch {
      // Best-effort upstream cancellation; local abort still succeeds.
    }
  }

  private async fetchDownloadHop(
    target: { url: URL; isTrustedLocalOrigin: boolean },
    redirect: RequestRedirect,
    allowAuth: boolean,
    signal: AbortSignal,
  ): Promise<Response> {
    const sameOrigin = allowAuth && target.url.origin === this.base.origin
    let hopFetch: typeof globalThis.fetch
    if (target.isTrustedLocalOrigin) {
      hopFetch = this.fetchImpl
    } else if (this.downloadFetch) {
      hopFetch = this.downloadFetch
    } else {
      if (this.fetchImpl === globalThis.fetch) {
        await assertPublicMediaHost(target.url, signal)
      }
      hopFetch = this.fetchImpl
    }
    return hopFetch(target.url.href, {
      method: 'GET',
      // Never forward API key on cross-origin CDN downloads or redirects.
      headers: sameOrigin ? { authorization: `Bearer ${this.opts.apiKey}` } : {},
      redirect,
      signal,
    })
  }

  async download(
    jobId: string,
    directUrl: string | undefined,
    signal: AbortSignal,
  ): Promise<Readonly<{ bytes: Uint8Array; mimeType: string }>> {
    const safeJobId = assertSafeJobId(jobId)
    const target = checkDownloadUrl(
      directUrl ?? appendPath(this.base, `/videos/${encodeURIComponent(safeJobId)}/content`).href,
      this.base,
    )
    const hop1SameOrigin = target.url.origin === this.base.origin
    let res: Response
    try {
      res = await this.fetchDownloadHop(target, 'manual', hop1SameOrigin, signal)
      if (REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers.get('location')
        await res.body?.cancel().catch(() => undefined)
        if (!location) throw new MediaVideoWireError('FORMAT', 'Video download redirect missing location')
        let resolvedLocation: string
        try {
          resolvedLocation = new URL(location, target.url).href
        } catch {
          throw new MediaVideoWireError('FORMAT', 'Invalid video download redirect location')
        }
        // Once a download leaves the provider origin, a redirect back to base.origin must never
        // regain Authorization headers or the local-origin loopback exemption.
        const nextTarget = checkDownloadUrl(resolvedLocation, this.base, target.isTrustedLocalOrigin)
        res = await this.fetchDownloadHop(nextTarget, 'error', hop1SameOrigin, signal)
      }
    } catch (error) {
      if (error instanceof MediaVideoWireError) throw error
      if (isBlockedDownloadError(error)) {
        throw new MediaVideoWireError('FORMAT', (error as Error).message)
      }
      if (signal.aborted) throw new MediaVideoWireError('ABORTED', 'Video download cancelled')
      throw new MediaVideoWireError(
        'TRANSPORT',
        redactErrorText(error instanceof Error ? error.message : 'Video download failed'),
        { retryable: true },
      )
    }
    if (!res.ok) await throwHttpFailure(res, signal, this.clock)
    const mimeType = normalizeVideoMime(res.headers.get('content-type'))
    try {
      const bytes = await readCappedBytes(res, MAX_GENERATED_VIDEO_BYTES, signal)
      if (signal.aborted) throw new MediaVideoWireError('ABORTED', 'Video download cancelled')
      if (!bytes || bytes.byteLength === 0) {
        throw new MediaVideoWireError('FORMAT', 'Video download returned empty payload')
      }
      return { bytes, mimeType }
    } catch (error) {
      if (error instanceof MediaVideoWireError) throw error
      if (error instanceof WireFailure) {
        throw new MediaVideoWireError('FORMAT', 'Generated video exceeds 100 MiB size limit')
      }
      if (signal.aborted) throw new MediaVideoWireError('ABORTED', 'Video download cancelled')
      throw new MediaVideoWireError('TRANSPORT', 'Failed to read generated video stream', { retryable: true })
    }
  }
}

function createDeadlineSignal(signal: AbortSignal, remainingMs: number) {
  const timeout = new AbortController()
  const timer =
    Number.isFinite(remainingMs) && remainingMs > 0 && remainingMs <= MAX_TIMER_MS
      ? setTimeout(() => timeout.abort(), remainingMs)
      : undefined
  if (remainingMs <= 0) timeout.abort()
  return {
    signal: AbortSignal.any([signal, timeout.signal]),
    timedOut: () => timeout.signal.aborted && !signal.aborted,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer)
    },
  }
}

/**
 * Full OpenAI `/v1/videos` execution: submit job, stream poll updates until terminal status,
 * cancel upstream job on abort/timeout, and download final MP4/WebM bytes within a shared budget.
 */
export async function generateOpenAiVideo(input: MediaVideoWireInput): Promise<MediaVideoWireResult> {
  const client = new OpenAiVideosClient(input)
  const clock = input.clock ?? Date.now
  const rawTimeout = input.timeoutMs ?? DEFAULT_VIDEO_TIMEOUT_MS
  const totalTimeoutMs = Number.isFinite(rawTimeout) ? Math.max(0, rawTimeout) : 0
  const started = clock()
  const remaining = () => Math.max(0, totalTimeoutMs - (clock() - started))

  const submitBudget = createDeadlineSignal(input.signal, remaining())
  let jobId: string
  try {
    const submitted = await client.submit(
      { prompt: input.prompt, idempotencyKey: randomUUID() },
      submitBudget.signal,
    )
    jobId = submitted.jobId
  } catch (error) {
    if (submitBudget.timedOut()) {
      throw new MediaVideoWireError('TIMEOUT', 'Video generation timed out before submit completed')
    }
    throw error
  } finally {
    submitBudget.dispose()
  }

  let enteredPoll = false
  let final: VideoPollResult = { status: 'expired' }
  try {
    input.onProgress?.({ status: 'submitted', jobId })
    enteredPoll = true
    for await (const tick of pollVideoStream(client, jobId, {
      sleep: input.sleep ?? defaultSleep,
      clock,
      timeoutMs: remaining(),
      maxDelayMs: 15_000,
      signal: input.signal,
    })) {
      final = tick
      input.onProgress?.({
        status: tick.status,
        jobId,
        ...(tick.progress === undefined ? {} : { progress: tick.progress }),
      })
    }
  } finally {
    if (!enteredPoll) {
      await Promise.resolve()
        .then(() => client.cancel(jobId, AbortSignal.timeout(10_000)))
        .catch(() => undefined)
    }
  }

  if (final.status === 'cancelled') {
    throw new MediaVideoWireError('ABORTED', 'Video generation cancelled')
  }
  if (final.status === 'expired') {
    throw new MediaVideoWireError('TIMEOUT', 'Video generation timed out before completing')
  }
  if (final.status !== 'succeeded') {
    throw new MediaVideoWireError('TRANSPORT', final.error ?? 'Video generation failed', { retryable: false })
  }

  const downloadBudget = createDeadlineSignal(input.signal, remaining())
  try {
    const downloaded = await client.download(jobId, final.url, downloadBudget.signal)
    return {
      bytes: downloaded.bytes,
      mimeType: downloaded.mimeType,
      jobId,
    }
  } catch (error) {
    if (downloadBudget.timedOut()) {
      throw new MediaVideoWireError('TIMEOUT', 'Video download timed out before completing')
    }
    throw error
  } finally {
    downloadBudget.dispose()
  }
}
