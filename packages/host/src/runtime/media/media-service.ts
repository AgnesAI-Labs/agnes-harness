import type {
  MediaGenerationPort,
  MediaImageOutput,
  MediaImageRequest,
  MediaVideoOutput,
  MediaVideoRequest,
} from '@agnes/extension-api'
import {
  callChatModalitiesImage,
  callOpenAiImages,
  callOpenRouterImages,
  createPublicMediaFetch,
  DEFAULT_VIDEO_TIMEOUT_MS,
  generateOpenAiVideo,
  KNOWN_IMAGE_MODELS,
  KNOWN_VIDEO_MODELS,
  MediaImageWireError,
  MediaVideoWireError,
} from '@agnes/host-infrastructure'
import type {
  AiErrorCode,
  ConfigAccount,
  MediaCatalogResult,
  MediaKind,
  ModelSlotsSnapshot,
} from '@agnes/protocol'
import {
  buildMediaCatalog,
  resolveMediaCandidates,
  selectMediaCandidate,
  selectMediaDefaults,
} from './media-resolver.js'

export type MediaServiceFailure = 'unavailable' | 'ambiguous' | 'unsupported' | 'timeout' | 'provider'

export class MediaServiceError extends Error {
  constructor(
    readonly code: MediaServiceFailure,
    message: string,
    readonly detail: Readonly<{
      providerCode?: AiErrorCode
      retryable?: boolean
      retryAfterMs?: number
    }> = {},
  ) {
    super(message)
    this.name = 'MediaServiceError'
  }
}

export type MediaConfigurationReader = Readonly<{
  mediaAccounts(): Promise<readonly ConfigAccount[]>
  modelSlots?: (() => Promise<ModelSlotsSnapshot>) | undefined
  resolveRouteCredential?:
    | ((
        route: string,
      ) => Promise<Readonly<{ baseUrl: string; apiKey: string; providerId: string }> | undefined>)
    | undefined
}>

export type MediaServiceDeps = Readonly<{
  /** Pin default routing to the published selection. Always revalidate live accounts and credentials. */
  publishedDefaults?: () => Pick<MediaCatalogResult, 'image' | 'video'>
  configuration?: MediaConfigurationReader | undefined
  dataDir?: string | undefined
  fetchImpl?: typeof globalThis.fetch | undefined
  downloadFetch?: typeof globalThis.fetch | undefined
  knownImageModels?: ReadonlySet<string> | undefined
  knownVideoModels?: ReadonlySet<string> | undefined
  timeoutMs?: number | undefined
  videoTimeoutMs?: number | undefined
  sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined
}>

// Stay safely below Core's per-tool hard abort ceilings (180s image, 900s video) so local
// timeouts finish upstream cancellation and return a model-attributed error instead of Core's
// generic "outcome unknown" interruption.
const DEFAULT_IMAGE_TIMEOUT_MS = 150_000
const DEFAULT_SERVICE_VIDEO_TIMEOUT_MS = Math.min(DEFAULT_VIDEO_TIMEOUT_MS, 840_000)

/**
 * Host-level media generation service backing in-session agent tools
 * (`MediaGenerationPort` injected into `agnes/media-gen`).
 */
export class MediaService {
  private readonly listeners = new Set<() => void>()
  private readonly knownImageModels: ReadonlySet<string>
  private readonly knownVideoModels: ReadonlySet<string>
  private readonly timeoutMs: number
  private readonly videoTimeoutMs: number
  private readonly downloadFetch: typeof globalThis.fetch | undefined

  constructor(private readonly deps: MediaServiceDeps) {
    this.knownImageModels = deps.knownImageModels ?? KNOWN_IMAGE_MODELS
    this.knownVideoModels = deps.knownVideoModels ?? KNOWN_VIDEO_MODELS
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS
    this.videoTimeoutMs = deps.videoTimeoutMs ?? DEFAULT_SERVICE_VIDEO_TIMEOUT_MS
    this.downloadFetch = deps.downloadFetch ?? (deps.fetchImpl ? undefined : createPublicMediaFetch())
  }

  /** Notify subscribed session tool registries when accounts or default slots change. */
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
    const [accounts, slotsSnap] = await Promise.all([
      this.deps.configuration.mediaAccounts(),
      this.deps.configuration.modelSlots?.() ?? Promise.resolve(undefined),
    ])
    return buildMediaCatalog(accounts, slotsSnap?.slots, this.knownImageModels, this.knownVideoModels)
  }

  /** A deletion may narrow the published catalog, never activate uncommitted slot or model edits. */
  async revalidateCredentials(previous: MediaCatalogResult): Promise<MediaCatalogResult> {
    const accounts = await this.deps.configuration?.mediaAccounts()
    const usable = new Set(
      accounts
        ?.filter((account) => account.enabled && account.credentialConfigured)
        .map((account) => account.route),
    )
    return selectMediaDefaults(
      previous.candidates.filter((candidate) => usable.has(candidate.route)),
      {
        image: previous.image ?? null,
        video: previous.video ?? null,
      },
    )
  }

  async hasCapability(kind: MediaKind): Promise<boolean> {
    const cat = this.deps.publishedDefaults?.() ?? (await this.catalog())
    return cat[kind] !== undefined
  }

  private async resolveCandidateAndAccess(
    kind: MediaKind,
    target?: Readonly<{ route?: string; model: string }>,
  ) {
    if (!this.deps.configuration) {
      throw new MediaServiceError('unavailable', 'No media model configuration service available')
    }
    const published = this.deps.publishedDefaults?.()
    const [accounts, slots] = await Promise.all([
      this.deps.configuration.mediaAccounts(),
      published ? undefined : this.deps.configuration.modelSlots?.(),
    ])
    const candidates = resolveMediaCandidates(accounts, this.knownImageModels, this.knownVideoModels)
    // A missing published default must not fall back to a newly saved, unpublished one.
    const selection = selectMediaCandidate(
      candidates,
      kind,
      published ? { [kind]: null } : slots?.slots,
      target ?? published?.[kind],
    )
    if (!selection.ok) {
      const label = kind === 'video' ? 'video' : 'image'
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

  async generateImagesRaw(req: MediaImageRequest, signal: AbortSignal): Promise<readonly MediaImageOutput[]> {
    const { candidate, access } = await this.resolveCandidateAndAccess('image', req.target)
    const modelTag = candidate.label ? `${candidate.model} (${candidate.label})` : candidate.model
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs)
    const combinedSignal = AbortSignal.any([signal, timeoutSignal])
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
        ...(this.downloadFetch ? { downloadFetch: this.downloadFetch } : {}),
      }
      const call =
        candidate.wire === 'openai-images'
          ? callOpenAiImages
          : candidate.wire === 'openrouter-images'
            ? callOpenRouterImages
            : callChatModalitiesImage
      const res = await call(wireInput)
      return res.images.map((item) => ({
        bytes: item.bytes,
        mimeType: item.mimeType,
        route: candidate.route,
        model: candidate.model,
        ...(item.revisedPrompt ? { revisedPrompt: item.revisedPrompt } : {}),
      }))
    } catch (error) {
      if (timeoutSignal.aborted && !signal.aborted) {
        throw new MediaServiceError(
          'timeout',
          `[${modelTag}] Image generation timed out after ${Math.round(this.timeoutMs / 1000)}s`,
          { providerCode: 'TIMEOUT', retryable: true },
        )
      }
      if (error instanceof MediaImageWireError) {
        if (error.code === 'ABORTED' || error.code === 'TIMEOUT') {
          throw new MediaServiceError('timeout', `[${modelTag}] ${error.message}`, {
            providerCode: error.code,
            retryable: false,
          })
        }
        throw new MediaServiceError('provider', `[${modelTag}] ${error.message}`, {
          providerCode: error.code,
          retryable: error.detail.retryable,
          ...(error.detail.retryAfterMs === undefined ? {} : { retryAfterMs: error.detail.retryAfterMs }),
        })
      }
      if (combinedSignal.aborted) {
        throw new MediaServiceError('timeout', `[${modelTag}] Image generation timed out or was cancelled`)
      }
      throw new MediaServiceError('provider', `[${modelTag}] Image generation failed`)
    }
  }

  /**
   * Executes an async video generation job to completion (submit -> poll -> download) on behalf of
   * session tools (`generate_video`). Uses an independent 15m timeout budget and cancels the
   * upstream job via `DELETE /videos/{id}` if `signal` aborts.
   */
  async generateVideoRaw(req: MediaVideoRequest, signal: AbortSignal): Promise<MediaVideoOutput> {
    const { candidate, access } = await this.resolveCandidateAndAccess('video', req.target)
    const modelTag = candidate.label ? `${candidate.model} (${candidate.label})` : candidate.model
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
        ...(this.downloadFetch ? { downloadFetch: this.downloadFetch } : {}),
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
          throw new MediaServiceError('timeout', `[${modelTag}] ${error.message}`, {
            providerCode: error.code,
            retryable: false,
          })
        }
        throw new MediaServiceError('provider', `[${modelTag}] ${error.message}`, {
          providerCode: error.code,
          retryable: error.detail.retryable,
          ...(error.detail.retryAfterMs === undefined ? {} : { retryAfterMs: error.detail.retryAfterMs }),
        })
      }
      if (signal.aborted) {
        throw new MediaServiceError('timeout', `[${modelTag}] Video generation cancelled`)
      }
      throw new MediaServiceError('provider', `[${modelTag}] Video generation failed`)
    }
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
