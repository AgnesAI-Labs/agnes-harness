import {
  ARTIFACT_RECLAIMED_FAILURE,
  type LocalArtifactReadStore,
  REQUEST_MEDIA_ARTIFACT_RECLAIMED,
  REQUEST_MEDIA_ARTIFACT_TOO_LARGE,
} from '@agnes/host'

export { requestMediaOriginIsValid } from '@agnes/host'

/**
 * Reads one authorized screenshot's bytes. The store keeps no MIME sidecar, so both image types
 * are tried and Core checks the actual image magic; a screenshot retention reclaimed is reclaimed
 * under either, so it ends the search. `stillAuthorized` re-checks the reader after the read.
 */
export async function readScreenshotBytes(
  artifacts: Pick<LocalArtifactReadStore, 'stat' | 'get'>,
  sha256: string,
  signal: AbortSignal,
  stillAuthorized: () => boolean,
  maxBytes = Infinity,
): Promise<
  Uint8Array | typeof REQUEST_MEDIA_ARTIFACT_RECLAIMED | typeof REQUEST_MEDIA_ARTIFACT_TOO_LARGE | undefined
> {
  for (const mime of ['image/png', 'image/jpeg'] as const) {
    let bytes: Uint8Array | typeof REQUEST_MEDIA_ARTIFACT_RECLAIMED
    try {
      const ref = await artifacts.stat({ sha256, mime }, signal)
      if (ref.sha256 !== sha256 || ref.mime !== mime || !Number.isSafeInteger(ref.size) || ref.size < 1)
        return undefined
      if (ref.size > maxBytes)
        return !signal.aborted && stillAuthorized() ? REQUEST_MEDIA_ARTIFACT_TOO_LARGE : undefined
      bytes = await artifacts.get(ref, signal)
      if (bytes.length !== ref.size || bytes.length > maxBytes) return undefined
    } catch (error) {
      if (error !== ARTIFACT_RECLAIMED_FAILURE) continue
      bytes = REQUEST_MEDIA_ARTIFACT_RECLAIMED
    }
    return stillAuthorized() ? bytes : undefined
  }
  return undefined
}
