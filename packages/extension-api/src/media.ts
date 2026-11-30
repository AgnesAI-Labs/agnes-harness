import type { MediaJobStatus, MediaKind, MediaReferenceImage } from '@agnes/protocol'

export interface MediaImageRequest {
  readonly prompt: string
  readonly referenceImages?: readonly MediaReferenceImage[]
  readonly aspectRatio?: string
  readonly size?: string
  readonly target?: Readonly<{ route: string; model: string }>
}

export interface MediaImageOutput {
  readonly bytes: Uint8Array
  readonly mimeType: string
  readonly route: string
  readonly model: string
  readonly revisedPrompt?: string
}

export interface MediaVideoProgress {
  readonly status: MediaJobStatus
  readonly jobId?: string
  readonly progress?: number
}

export interface MediaVideoRequest {
  readonly prompt: string
  readonly referenceImage?: MediaReferenceImage
  readonly aspectRatio?: string
  readonly size?: string
  readonly durationSec?: number
  readonly target?: Readonly<{ route: string; model: string }>
  readonly onProgress?: (update: MediaVideoProgress) => void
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
 * Host-supplied media generation port for session tools (`generate_image` / `generate_video`).
 * Keeps `@agnes/base` decoupled from `@agnes/ai` and `@agnes/host`.
 */
export interface MediaGenerationPort {
  hasCapability(kind: MediaKind): Promise<boolean>
  subscribe?(listener: () => void): () => void
  generateImage(req: MediaImageRequest, signal: AbortSignal): Promise<readonly MediaImageOutput[]>
  generateVideo?(req: MediaVideoRequest, signal: AbortSignal): Promise<MediaVideoOutput>
}
