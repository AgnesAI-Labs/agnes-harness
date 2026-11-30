import {
  callChatModalitiesImage,
  callOpenAiImages,
  KNOWN_IMAGE_MODELS,
  MediaImageWireError,
} from '@agnes/ai'
import type { MediaGenerationPort, MediaImageOutput, MediaImageRequest } from '@agnes/extension-api'
import type {
  AiErrorCode,
  ConfigSnapshot,
  MediaCatalogResult,
  MediaGenerateParams,
  MediaGenerateResult,
  MediaHistoryItem,
  MediaHistoryReadResult,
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
  timeoutMs?: number | undefined
}>

const DEFAULT_IMAGE_TIMEOUT_MS = 180_000

/**
 * Unified Host-level media generation service shared by standalone Studio RPCs (`_agnes/v1/media.*`)
 * and in-session agent tools (`MediaGenerationPort`).
 */
export class MediaService {
  readonly store: MediaLibraryStore
  private readonly listeners = new Set<() => void>()
  private readonly knownImageModels: ReadonlySet<string>
  private readonly timeoutMs: number

  constructor(private readonly deps: MediaServiceDeps) {
    this.store = new MediaLibraryStore(deps.dataDir)
    this.knownImageModels = deps.knownImageModels ?? KNOWN_IMAGE_MODELS
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS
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
    return buildMediaCatalog(config.accounts ?? [], slotsSnap?.slots, this.knownImageModels)
  }

  async hasCapability(kind: MediaKind): Promise<boolean> {
    if (kind === 'video') return false
    const cat = await this.catalog()
    return cat.candidates.some((c) => c.mediaKind === kind)
  }

  async generateImagesRaw(
    req: MediaImageRequest,
    signal: AbortSignal,
  ): Promise<readonly MediaImageOutput[]> {
    if (!this.deps.configuration) {
      throw new MediaServiceError('unavailable', 'No media model configuration service available')
    }
    const [config, slotsSnap] = await Promise.all([
      this.deps.configuration.get(),
      this.deps.configuration.modelSlots?.() ?? Promise.resolve(undefined),
    ])
    const cat = buildMediaCatalog(config.accounts ?? [], slotsSnap?.slots, this.knownImageModels)
    const selection = selectMediaCandidate(cat.candidates, 'image', slotsSnap?.slots, req.target)
    if (!selection.ok) {
      if (selection.reason === 'ambiguous') {
        throw new MediaServiceError(
          'ambiguous',
          'Multiple image generation models are configured; select a default in Settings → Models & accounts.',
        )
      }
      throw new MediaServiceError(
        'unavailable',
        'No usable image generation model is configured. Add one in Settings → Models & accounts.',
      )
    }
    const { candidate } = selection
    const access = await this.deps.configuration.resolveRouteCredential?.(candidate.route)
    if (!access) {
      throw new MediaServiceError(
        'unavailable',
        'The selected image generation model has no valid API credential.',
      )
    }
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

  /** Generates media for standalone Studio page and persists to `<dataDir>/media/`. */
  async generateForStudio(params: MediaGenerateParams, signal: AbortSignal): Promise<MediaGenerateResult> {
    if (params.kind === 'video') {
      throw new MediaServiceError('unsupported', 'Video generation will be enabled in Phase 2.')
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
    }
  }
}
