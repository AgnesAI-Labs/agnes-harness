import type { Principal, Ref } from './index.js'

export type ShotState =
  | 'available'
  | 'pending'
  | 'not_authorized'
  | 'sensitive'
  | 'expired'
  | 'revoked'
  | 'failed'
  | 'unsupported'
export type Shot = Readonly<{
  id: Ref
  session: Ref
  toolUseId: Ref
  operationId: Ref
  actionId?: Ref
  phase: 'before' | 'after' | 'observation'
  state: ShotState
  observation: Ref
  geometryRevision: number
  grantRevision: number
  expiresAt: string
}>
// Private Host context. Never include this binding in a tool result or a viewer projection.
export type EvidenceStep = Omit<Shot, 'id' | 'session' | 'state' | 'expiresAt'> &
  Readonly<{
    appIdentity: Ref
    targetDigest: string
    controlEpoch: number
  }>
export interface EvidenceStore {
  record?(
    owner: Principal,
    step: EvidenceStep,
    captureMasked: (checkConsent: () => void) => Promise<Uint8Array>,
    signal: AbortSignal,
  ): Promise<void>
  append(owner: Principal, meta: Shot & EvidenceStep, maskedBytes: Uint8Array): Promise<void>
  list(owner: Principal, toolUseId: Ref): Promise<readonly Shot[]>
  fetch(owner: Principal, id: Ref, variant: 'thumb' | 'detail', signal: AbortSignal): Promise<Uint8Array>
  invalidate(owner: Principal, revision: number): Promise<void>
}
export type VisualCue = Readonly<{
  owner: Ref
  leaseId: Ref
  actionId: Ref
  target: Ref
  geometryRevision: number
  controlEpoch: number
  seq: number
  kind: 'pointer' | 'border' | 'click' | 'drag' | 'clear'
  bounds: readonly [number, number, number, number]
  ttlMs: number
}>
export interface Overlay {
  show(event: VisualCue): void
  clear(leaseId: Ref, actionId: Ref): void
  dispose(): void
}

/** Pointer gesture drawn by the standalone animator. Coordinates are window-local platform units. */
export type VisualGesture =
  | { kind: 'move' }
  | { kind: 'click'; count: 1 | 2; holdMs: number }
  | { kind: 'drag'; toX: number; toY: number; durationMs: number }

/** Authorized drawing instruction a helper sends to the Host animator. Geometry is window-local. */
export type VisualFeedbackAction =
  | { kind: 'light'; owner: Ref; window: Ref }
  | {
      kind: 'point'
      owner: Ref
      window: Ref
      sequence: number
      x: number
      y: number
      gesture: VisualGesture
    }
  | { kind: 'clear'; owner: Ref }
  | { kind: 'clearAll' }
