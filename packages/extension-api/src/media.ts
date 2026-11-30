import type { MediaKind, MediaReferenceImage } from '@agnes/protocol'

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

/**
 * Host-supplied media generation port for session tools (such as `generate_image`).
 * Keeps `@agnes/base` decoupled from `@agnes/ai` and `@agnes/host`.
 */
export interface MediaGenerationPort {
  hasCapability(kind: MediaKind): Promise<boolean>
  subscribe?(listener: () => void): () => void
  generateImage(req: MediaImageRequest, signal: AbortSignal): Promise<readonly MediaImageOutput[]>
}
