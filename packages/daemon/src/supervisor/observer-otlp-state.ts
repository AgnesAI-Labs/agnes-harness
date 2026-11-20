import type { OtlpScopeDescriptor } from '@agnes/observability/observer'
import type { ObserverGrant } from '@agnes/protocol'
import type { OtlpPageJob } from '@agnes/worker-runtime'
import type { createOtlpControl } from './observer-otlp-control.js'
import type { createOtlpProgress } from './observer-otlp-progress.js'
export type OtlpRootProof = {
  supported: boolean
  throughSeq: number
  integrityDigest: string
  startDigest: string
  otlpGrants: number
  sourceBinding?: string
  grant?: ObserverGrant
  grantActorDigest?: string
}
export type OtlpControl = ReturnType<ReturnType<typeof createOtlpControl>['capture']>
export type OtlpScope = {
  id: string
  descriptor: OtlpScopeDescriptor
  control: OtlpControl
  ranges: Set<string>
  release(): void
  closed: boolean
  revision: boolean
  retiring?: Promise<void>
  /** N-2: the Worker fenced this scope for good; it retires as if fenced. */
  dead?: boolean
}
export type OtlpJob = {
  wire: OtlpPageJob
  scope: OtlpScope
  ordinal: number
  cursor?: string | undefined
  done: boolean
  active: boolean
  progressId: string
}
export type OtlpSession = {
  root: OtlpRootProof
  grant: ObserverGrant
  progress: ReturnType<typeof createOtlpProgress>
  scopes: Map<string, OtlpScope>
  epoch: number
  generation: string
  control: OtlpControl
  fenced: boolean
  reset?: {
    fromEpoch: number
    fromGeneration: string
    verified: boolean
    closed: boolean
    consumed: boolean
    originals: readonly Promise<void>[]
  }
  resetOriginals?: readonly Promise<void>[]
  nativeRetained?: { settled: boolean; drained: Promise<void>; off(): void }
  activationPrepared?: OtlpRootProof
  /** N-2: the logical turn whose live scope died; its later rows are dropped and counted. */
  deadTurn?: string
  /** A live resident child's own session: every root query and scope names this same child object. */
  child?: Readonly<{ parentSessionId: string; childIncarnation: string }>
}
