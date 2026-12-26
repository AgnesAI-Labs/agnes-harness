import type { ToolResult } from '@agnes/extension-api'
import type { deferredMarker } from './deferred-marker.js'
import { deliveredMediaKey } from './tool-artifacts.js'

/** Capture what the tool delivered before the result hook can replace its content. */
export function deliveredToolMedia(result: ToolResult): ReadonlySet<string> {
  return new Set(result.content.flatMap((block) => (block.type === 'text' ? [] : [deliveredMediaKey(block)])))
}

/** For tools with image delivery, the hook can only retain images the tool actually returned. */
export function retainDeliveredToolImages(
  name: string,
  result: ToolResult,
  delivered: ReadonlySet<string>,
): void {
  if (!['read', 'document_read', 'computer_use'].includes(name)) return
  result.content = result.content.filter(
    (block) =>
      block.type === 'text' ||
      !(block.type === 'image' || (block.mime ?? block.ref.mime).startsWith('image/')) ||
      delivered.has(deliveredMediaKey(block)),
  )
}

/** The candidate must retain the successful tool's original job ID. */
export function deferredJobCandidate(
  original: ReturnType<typeof deferredMarker>,
  marker: ReturnType<typeof deferredMarker>,
  originallySuccessful: boolean,
  result: ToolResult,
): string | undefined {
  return marker.present &&
    marker.jobId &&
    original.present &&
    original.jobId === marker.jobId &&
    originallySuccessful &&
    !result.isError
    ? marker.jobId
    : undefined
}
