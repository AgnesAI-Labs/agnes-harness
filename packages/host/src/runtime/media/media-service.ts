import { randomUUID } from 'node:crypto'
import {
  callChatModalitiesImage,
  callOpenAiImages,
  DEFAULT_VIDEO_TIMEOUT_MS,
  generateOpenAiVideo,
  KNOWN_IMAGE_MODELS,
  KNOWN_VIDEO_MODELS,
  MediaImageWireError,
  MediaVideoWireError,
} from '@agnes/ai'
import type {
  MediaGenerationPort,
  MediaImageOutput,
  MediaImageRequest,
  MediaVideoOutput,
  MediaVideoRequest,
} from '@agnes/extension-api'
import type {
  AiErrorCode,
  ConfigSnapshot,
  MediaCatalogResult,
  MediaGenerateParams,
  MediaGenerateResult,
  MediaHistoryItem,
  MediaHistoryReadResult,
  MediaJobSnapshot,
  MediaJobStatus,
  MediaKind,
  ModelSlotsSnapshot,
} from '@agnes/protocol'
import { buildMediaCatalog, selectMediaCandidate } from './media-resolver.js'
import { MediaLibraryStore } from './media-store.js'

export type MediaServiceFailure = 'unavailable' | 'ambiguous' | 'unsupported' | 'timeout' | 'provider'

export class MediaServiceError extends Error {
  constructor(
    readonly code: MediaServiceFailure,
    message: string,
    readonly detail: Readonly<{ providerCode?: AiErrorCode; retryable?: boolean; retryAfterMs?: number }> = {},
  ) {
    super(message)
    this.name = 'MediaServiceError'
  }
}

export type MediaConfigurationReader = Readonly<{
  get(): Promise<ConfigSnapshot>
  modelSlots?: (() => Promise<ModelSlotsSnapshot>) | undefined
  resolveRouteCredential?:
    | ((route: string) => Promise<Readonly<{ baseUrl: string; apiKey: string; providerId: string }> | undefined>)
    | undefined
}>

export type MediaServiceDeps = Readonly<{
  configuration?: MediaConfigurationReader | undefined
  dataDir: string
  fetchImpl?: typeof globalThis.fetch | undefined
  knownImageModels?: ReadonlySet<string> | undefined
  knownVideoModels?: ReadonlySet<string> | undefined
  timeoutMs?: number | undefined
  videoTimeoutMs?: number | undefined
  sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined
}>

const DEFAULT_IMAGE_TIMEOUT_MS = 180_000
const MAX_TRACKED_JOBS = 50

type ManagedMediaJob = {
  snapshot: MediaJobSnapshot
  controller: AbortController
}

function isTerminalJobStatus(status: MediaJobStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled' || status === 'expired'
}

/**
 * Unified Host-level media generation service shared by standalone Studio RPCs (`_agnes/v1/media.*`)
 * and in-session agent tools (`MediaGenerationPort`).
 */
export class MediaService {
  readonly store: MediaLibraryStore
  private readonly listeners = new Set<() => void>()
  private readonly jobs = new Map<string, ManagedMediaJob>()
  private readonly knownImageModels: ReadonlySet<string>
  private readonly knownVideoModels: ReadonlySet<string>
  private readonly timeoutMs: number
  private readonly videoTimeoutMs: number

  constructor(private readonly deps: MediaServiceDeps) {
    this.store = new MediaLibraryStore(deps.dataDir)
    this.knownImageModels = deps.knownImageModels ?? KNOWN_IMAGE_MODELS
    this.knownVideoModels = deps.knownVideoModels ?? KNOWN_VIDEO_MODELS
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS
    this.videoTimeoutMs = deps.videoTimeoutMs ?? DEFAULT_VIDEO_TIMEOUT_MS
  }

  /** Notify subscribed session tool registries when accounts/slots change. */
  notifyConfigChanged(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // Ignore subscriber errors during config broadcasts.
      }
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async catalog(): Promise<MediaCatalogResult> {
    if (!this.deps.configuration) {
      return { candidates: [], imageReason: 'unconfigured', videoReason: 'unconfigured' }
    }
    const [config, slotsSnap] = await Promise.all([
      this.deps.configuration.get(),
      this.deps.configuration.modelSlots?.() ?? Promise.resolve(undefined),
    ])
    return buildMediaCatalog(
      config.accounts ?? [],
      slotsSnap?.slots,
      this.knownImageModels,
      this.knownVideoModels,
    )
  }

  async hasCapability(kind: MediaKind): Promise<boolean> {
    const cat = await this.catalog()
    return cat.candidates.some((c) => c.mediaKind === kind)
  }

  private async resolveCandidateAndAccess(
    kind: MediaKind,
    target?: Readonly<{ route: string; model: string }>,
  ) {
    if (!this.deps.configuration) {
      throw new MediaServiceError('unavailable', 'No media model configuration service available')
    }
    const [config, slotsSnap] = await Promise.all([
      this.deps.configuration.get(),
      this.deps.configuration.modelSlots?.() ?? Promise.resolve(undefined),
    ])
    const cat = buildMediaCatalog(
      config.accounts ?? [],
      slotsSnap?.slots,
      this.knownImageModels,
      this.knownVideoModels,
    )
    const selection = selectMediaCandidate(cat.candidates, kind, slotsSnap?.slots, target)
    if (!selection.ok) {
      const label = kind === 'video' ? 'video' : 'image'
      if (selection.reason === 'ambiguous') {
        throw new MediaServiceError(
          'ambiguous',
          `Multiple ${label} generation models are configured; select a default in Settings → Models & accounts.`,
        )
      }
      throw new MediaServiceError(
        'unavailable',
        `No usable ${label} generation model is configured. Add one in Settings → Models & accounts.`,
      )
    }
    const { candidate } = selection
    const access = await this.deps.configuration.resolveRouteCredential?.(candidate.route)
    if (!access) {
      throw new MediaServiceError(
        'unavailable',
        `The selected ${kind} generation model has no valid API credential.`,
      )
    }
    return { candidate, access }
  }

  async generateImagesRaw(
    req: MediaImageRequest,
    signal: AbortSignal,
  ): Promise<readonly MediaImageOutput[]> {
    const { candidate, access } = await this.resolveCandidateAndAccess('image', req.target)
    const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)])
    try {
      const wireInput = {
        baseUrl: access.baseUrl,
        apiKey: access.apiKey,
        model: candidate.model,
        prompt: req.prompt,
        ...(req.referenceImages?.length ? { referenceImages: req.referenceImages } : {}),
        ...(req.aspectRatio ? { aspectRatio: req.aspectRatio } : {}),
        ...(req.size ? { size: req.size } : {}),
        signal: combinedSignal,
        ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
      }
      const res =
        candidate.wire === 'openai-images'
          ? await callOpenAiImages(wireInput)
          : await callChatModalitiesImage(wireInput)
      return res.images.map((item) => ({
        bytes: item.bytes,
        mimeType: item.mimeType,
        route: candidate.route,
        model: candidate.model,
        ...(item.revisedPrompt ? { revisedPrompt: item.revisedPrompt } : {}),
      }))
    } catch (error) {
      if (error instanceof MediaImageWireError) {
        if (error.code === 'ABORTED' || error.code === 'TIMEOUT') {
          throw new MediaServiceError('timeout', error.message, {
            providerCode: error.code,
            retryable: false,
          })
        }
        throw new MediaServiceError('provider', error.message, {
          providerCode: error.code,
          retryable: error.detail.retryable,
          ...(error.detail.retryAfterMs === undefined ? {} : { retryAfterMs: error.detail.retryAfterMs }),
        })
      }
      if (combinedSignal.aborted) {
        throw new MediaServiceError('timeout', 'Image generation timed out or was cancelled')
      }
      throw new MediaServiceError('provider', 'Image generation failed')
    }
  }

  /**
   * Executes an async video generation job to completion (submit -> poll -> download) on behalf of
   * session tools (`generate_video`). Uses its own timeout budget (default 15m) independent of the
   * 120s SideCallPort cap and cancels the upstream job if `signal` aborts.
   */
  async generateVideoRaw(req: MediaVideoRequest, signal: AbortSignal): Promise<MediaVideoOutput> {
    const { candidate, access } = await this.resolveCandidateAndAccess('video', req.target)
    try {
      const res = await generateOpenAiVideo({
        baseUrl: access.baseUrl,
        apiKey: access.apiKey,
        model: candidate.model,
        prompt: req.prompt,
        ...(req.referenceImage ? { referenceImage: req.referenceImage } : {}),
        ...(req.aspectRatio ? { aspectRatio: req.aspectRatio } : {}),
        ...(req.size ? { size: req.size } : {}),
        ...(req.durationSec === undefined ? {} : { durationSec: req.durationSec }),
        timeoutMs: this.videoTimeoutMs,
        signal,
        ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
        ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
        ...(req.onProgress ? { onProgress: req.onProgress } : {}),
      })
      return {
        bytes: res.bytes,
        mimeType: res.mimeType,
        route: candidate.route,
        model: candidate.model,
        ...(req.durationSec === undefined ? {} : { durationSec: req.durationSec }),
        jobId: res.jobId,
      }
    } catch (error) {
      if (error instanceof MediaVideoWireError) {
        if (error.code === 'ABORTED' || error.code === 'TIMEOUT') {
          throw new MediaServiceError('timeout', error.message, {
            providerCode: error.code,
            retryable: false,
          })
        }
        throw new MediaServiceError('provider', error.message, {
          providerCode: error.code,
          retryable: error.detail.retryable,
          ...(error.detail.retryAfterMs === undefined ? {} : { retryAfterMs: error.detail.retryAfterMs }),
        })
      }
      if (signal.aborted) {
        throw new MediaServiceError('timeout', 'Video generation cancelled')
      }
      throw new MediaServiceError('provider', 'Video generation failed')
    }
  }

  private trimTrackedJobs(): void {
    if (this.jobs.size <= MAX_TRACKED_JOBS) return
    for (const [id, entry] of this.jobs) {
      if (this.jobs.size <= MAX_TRACKED_JOBS) break
      if (isTerminalJobStatus(entry.snapshot.status)) this.jobs.delete(id)
    }
  }

  /**
   * Generates media for the standalone Studio page:
   * - `image`: runs synchronously and persists to `<dataDir>/media/`, returning `{ items }`.
   * - `video`: validates candidate/credential up front, launches an async background job tracked by
   *   `jobId`, and immediately returns `{ items: [], job }` so the UI can poll progress or cancel.
   */
  async generateForStudio(params: MediaGenerateParams, signal: AbortSignal): Promise<MediaGenerateResult> {
    if (params.kind === 'video') {
      const target = params.route && params.model ? { route: params.route, model: params.model } : undefined
      const { candidate, access } = await this.resolveCandidateAndAccess('video', target)
      const jobId = randomUUID()
      const now = new Date().toISOString()
      const modelLabel = `${candidate.accountLabel} · ${candidate.label}`
      const controller = new AbortController()
      const managed: ManagedMediaJob = {
        controller,
        snapshot: {
          jobId,
          kind: 'video',
          status: 'submitted',
          progress: 0,
          prompt: params.prompt,
          route: candidate.route,
          model: candidate.model,
          modelLabel,
          ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
          ...(params.durationSec === undefined ? {} : { durationSec: params.durationSec }),
          createdAt: now,
          updatedAt: now,
        },
      }
      this.jobs.set(jobId, managed)
      this.trimTrackedJobs()

      const refImage = params.referenceImages?.[0]
      void (async () => {
        try {
          const result = await generateOpenAiVideo({
            baseUrl: access.baseUrl,
            apiKey: access.apiKey,
            model: candidate.model,
            prompt: params.prompt,
            ...(refImage ? { referenceImage: refImage } : {}),
            ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
            ...(params.size ? { size: params.size } : {}),
            ...(params.durationSec === undefined ? {} : { durationSec: params.durationSec }),
            timeoutMs: this.videoTimeoutMs,
            signal: controller.signal,
            ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
            ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
            onProgress: (update) => {
              if (isTerminalJobStatus(managed.snapshot.status)) return
              // Do not mark succeeded before bytes are downloaded and persisted locally.
              const nextStatus: MediaJobStatus =
                update.status === 'succeeded' ? 'running' : update.status
              managed.snapshot = {
                ...managed.snapshot,
                status: nextStatus,
                ...(update.progress === undefined ? {} : { progress: update.progress }),
                updatedAt: new Date().toISOString(),
              }
            },
          })
          if (controller.signal.aborted) {
            managed.snapshot = {
              ...managed.snapshot,
              status: 'cancelled',
              updatedAt: new Date().toISOString(),
            }
            return
          }
          const saved = await this.store.put({
            kind: 'video',
            prompt: params.prompt,
            route: candidate.route,
            model: candidate.model,
            modelLabel,
            ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
            ...(params.durationSec === undefined ? {} : { durationSec: params.durationSec }),
            mimeType: result.mimeType,
            bytes: result.bytes,
          })
          managed.snapshot = {
            ...managed.snapshot,
            status: 'succeeded',
            progress: 100,
            item: saved,
            updatedAt: new Date().toISOString(),
          }
        } catch (error) {
          if (controller.signal.aborted) {
            managed.snapshot = {
              ...managed.snapshot,
              status: 'cancelled',
              updatedAt: new Date().toISOString(),
            }
            return
          }
          const isTimeout = error instanceof MediaVideoWireError && error.code === 'TIMEOUT'
          const message = error instanceof Error ? error.message : 'Video generation failed'
          managed.snapshot = {
            ...managed.snapshot,
            status: isTimeout ? 'expired' : 'failed',
            error: message.slice(0, 1024),
            updatedAt: new Date().toISOString(),
          }
        }
      })()

      return { items: [], job: { ...managed.snapshot } }
    }

    const outputs = await this.generateImagesRaw(
      {
        prompt: params.prompt,
        ...(params.referenceImages?.length ? { referenceImages: params.referenceImages } : {}),
        ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
        ...(params.size ? { size: params.size } : {}),
        ...(params.route && params.model ? { target: { route: params.route, model: params.model } } : {}),
      },
      signal,
    )
    const cat = await this.catalog()
    const items: MediaHistoryItem[] = []
    for (const out of outputs) {
      const matched = cat.candidates.find((c) => c.route === out.route && c.model === out.model)
      const saved = await this.store.put({
        kind: 'image',
        prompt: params.prompt,
        ...(out.revisedPrompt ? { revisedPrompt: out.revisedPrompt } : {}),
        route: out.route,
        model: out.model,
        ...(matched ? { modelLabel: `${matched.accountLabel} · ${matched.label}` } : {}),
        ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
        mimeType: out.mimeType,
        bytes: out.bytes,
      })
      items.push(saved)
    }
    return { items }
  }

  listJobs(): MediaJobSnapshot[] {
    return Array.from(this.jobs.values(), (entry) => ({ ...entry.snapshot })).reverse()
  }

  getJob(jobId: string): MediaJobSnapshot | undefined {
    const entry = this.jobs.get(jobId)
    return entry ? { ...entry.snapshot } : undefined
  }

  cancelJob(jobId: string): MediaJobSnapshot | undefined {
    const entry = this.jobs.get(jobId)
    if (!entry) return undefined
    if (!isTerminalJobStatus(entry.snapshot.status)) {
      entry.snapshot = {
        ...entry.snapshot,
        status: 'cancelled',
        updatedAt: new Date().toISOString(),
      }
      entry.controller.abort()
    }
    return { ...entry.snapshot }
  }

  listHistory(params: { kind?: MediaKind; limit?: number }): Promise<MediaHistoryItem[]> {
    return this.store.list(params)
  }

  readHistory(id: string, offset?: number, length?: number): Promise<MediaHistoryReadResult | undefined> {
    return this.store.readChunk(id, offset, length)
  }

  deleteHistory(id: string): Promise<boolean> {
    return this.store.delete(id)
  }

  /** Creates a `MediaGenerationPort` instance suitable for injecting into Base extensions. */
  asPort(): MediaGenerationPort {
    return {
      hasCapability: (kind) => this.hasCapability(kind),
      subscribe: (listener) => this.subscribe(listener),
      generateImage: (req, signal) => this.generateImagesRaw(req, signal),
      generateVideo: (req, signal) => this.generateVideoRaw(req, signal),
    }
  }
}
