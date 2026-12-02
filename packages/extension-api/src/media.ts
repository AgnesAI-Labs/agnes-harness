import type { MediaKind, MediaReferenceImage } from '@agnes/protocol'

export interface MediaImageRequest {
  readonly prompt: string
  readonly referenceImages?: readonly MediaReferenceImage[]
  readonly aspectRatio?: string
  readonly size?: string
  readonly target?: Readonly<{ route?: string; model: string }>
}

export interface MediaImageOutput {
  readonly bytes: Uint8Array
  readonly mimeType: string
  readonly route: string
  readonly model: string
  readonly revisedPrompt?: string
}

export interface MediaVideoProgressUpdate {
  readonly jobId: string
  readonly status: 'submitted' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired'
  readonly progress?: number
}

export interface MediaVideoRequest {
  readonly prompt: string
  readonly referenceImage?: MediaReferenceImage
  readonly aspectRatio?: string
  readonly size?: string
  readonly durationSec?: number
  readonly target?: Readonly<{ route?: string; model: string }>
  readonly onProgress?: (update: MediaVideoProgressUpdate) => void
}

export interface MediaVideoOutput {
  readonly bytes: Uint8Array
  readonly mimeType: string
  readonly route: string
  readonly model: string
  readonly durationSec?: number
  readonly jobId?: string
}

/**
 * Host-provided media generation port injected into the bundled `agnes/media-gen` extension.
 * Credentials are resolved strictly inside the Host; extensions never see raw API keys.
 */
export interface MediaGenerationPort {
  hasCapability(kind: MediaKind): Promise<boolean>
  subscribe?(listener: () => void): () => void
  generateImage(req: MediaImageRequest, signal: AbortSignal): Promise<readonly MediaImageOutput[]>
  generateVideo?(req: MediaVideoRequest, signal: AbortSignal): Promise<MediaVideoOutput>
}
