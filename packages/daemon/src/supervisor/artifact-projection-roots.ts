import { type EventEnvelope, sessionArtifactRoots } from '@agnes/protocol'

import { historicalCaptures } from './legacy-capture.js'

export type ProjectionRoot = Readonly<{
  sha256: string
  mime: string
  size?: number
  localCapture?: true
  verificationOnly?: true
}>

/** Generic registrations may refer to remote storage. A Core-observed host capture is local. */
export function projectionRoots(event: EventEnvelope): readonly ProjectionRoot[] {
  const legacy = historicalCaptures.get(event)
  if (legacy) return legacy.map((ref) => ({ ...ref, localCapture: true, verificationOnly: true }))
  const roots = sessionArtifactRoots(event) ?? []
  return event.type === 'x/core/artifact.registered' &&
    (event.data as { source?: string })?.source === 'host-computer-use'
    ? roots.map((ref) => ({ ...ref, localCapture: true }))
    : roots
}
