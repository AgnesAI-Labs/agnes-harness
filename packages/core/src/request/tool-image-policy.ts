import type { EventEnvelope } from '@agnes/protocol'

export type ToolImagePolicy = Readonly<{
  host: 'worker' | 'cli'
  highResolution: boolean
  capture: Readonly<{ maxImageDimension: number; maxBytesPerImage: number; maxImagesPerModelRequest: number }>
  maxInspections: number
  /** Budget of a request whose newest images come from a tool other than read. */
  nonRead: Readonly<{ maxImages: number; maxPixels: number }>
}>

/** CLI and child sessions have a narrower reader than projected root sessions. */
export function requestMediaOriginIsValid(event: Pick<EventEnvelope, 'origin' | 'trust'>): boolean {
  return (
    (['tool:computer_use', 'tool:document_read'].includes(event.origin) && event.trust === 'untrusted') ||
    (event.origin === 'tool:read' && event.trust === 'trusted')
  )
}

export function restrictedToolImages(policy: ToolImagePolicy | undefined, key: string) {
  return !!policy && (policy.host === 'cli' || key.includes('/'))
}

export function eligibleToolImage(
  block: { type?: unknown; name?: unknown; mimeType?: unknown },
  event: Pick<EventEnvelope, 'origin' | 'trust'>,
  restricted: boolean,
) {
  const kind = classifyToolImageRef(block)
  return (
    !!kind &&
    (!restricted || (kind === block.mimeType && kind !== 'legacy' && requestMediaOriginIsValid(event)))
  )
}

/** Only the two still-image formats accepted by the request decoder can consume pixel slots. */
export function toolRasterMime(value: unknown) {
  if (typeof value !== 'string') return undefined
  const mime = value.trim().toLowerCase()
  return mime === 'image/png' || mime === 'image/jpeg' ? mime : undefined
}

// Reference-only files may be mentioned in text even when their pixels cannot be delivered.
export function isToolImageLink(block: { type?: unknown; name?: unknown; mimeType?: unknown }) {
  return (
    block.type === 'resource_link' &&
    (block.name === 'image' ||
      (typeof block.mimeType === 'string' && /^image\//i.test(block.mimeType.trim())))
  )
}

/** A missing MIME on an old explicit image still requires trusted bytes and format verification. */
export function classifyToolImageRef(block: { type?: unknown; name?: unknown; mimeType?: unknown }) {
  if (block.type !== 'resource_link') return undefined
  return block.mimeType === undefined && block.name === 'image' ? 'legacy' : toolRasterMime(block.mimeType)
}
