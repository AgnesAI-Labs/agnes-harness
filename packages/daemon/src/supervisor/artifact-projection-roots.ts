import { type EventEnvelope, sessionArtifactRoots } from '@agnes/protocol'

export type ProjectionRoot = Readonly<{ sha256: string; mime: string; size?: number; localCapture?: true }>

/** Generic registrations may refer to remote storage. A Core-observed host capture is local. */
export function projectionRoots(event: EventEnvelope): readonly ProjectionRoot[] {
  const roots = sessionArtifactRoots(event) ?? []
  return event.type === 'x/core/artifact.registered' &&
    (event.data as { source?: string })?.source === 'host-computer-use'
    ? roots.map((ref) => ({ ...ref, localCapture: true }))
    : roots
}
