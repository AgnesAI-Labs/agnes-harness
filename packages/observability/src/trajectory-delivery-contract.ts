import type { EventEnvelope } from '@agnes/protocol'
import type { ObserverPrivacy } from './observer-privacy.js'

/** Trusted local source facts. Structural validation does not authenticate these inputs. */
export type TrajectorySourceRow = Readonly<{
  event: Readonly<EventEnvelope>
  integrityDigest: string | null
  eligibility: 'eligible' | 'history'
  exclusion: 'control' | 'feedback' | null
}>

/** Captured by the source owner after fixed-cut verification, before materialization. */
export type TrajectoryExecutionTarget = Readonly<{
  seq: number
  integrityDigest: string
  fixedSourceCut: number
  fixedSourceDigest: string
  grantDigest: string
  rulesDigest: string
  policyContextDigest: string
  ownerGeneration: number
}>

/** Original private context for the supported shared implementation; never wire content. */
export type TrajectoryPolicyImplementation = Readonly<{
  implementation: 'observer-mandatory-v1'
  rulesDigest: string
  contextDigest: string
  privacy: ObserverPrivacy
  tainted: boolean
  secrets: readonly string[]
}>

export interface TrajectoryProjectionInput {
  range: Readonly<{
    fromSeq: number
    /** Omit for first coverage, which must begin at eligible execution. */
    acceptedThrough?: number
    /** No selected execution means no source work, including control-only wakeups. */
    target: TrajectoryExecutionTarget | null
  }>
  rows: AsyncIterable<TrajectorySourceRow>
  policy: TrajectoryPolicyImplementation
  signal: AbortSignal
}

export type TrajectoryEnvelope =
  | Readonly<{
      version: 1
      kind: 'event'
      seq: number
      sourceIntegrity: string
      event: Readonly<EventEnvelope>
    }>
  | Readonly<{
      version: 1
      kind: 'omission'
      seq: number
      reason: 'history' | 'control' | 'feedback'
    }>

/** Producer transfers each nonempty byte buffer and never mutates it after yield. */
export type TrajectoryFrame = Readonly<{
  batchIndex: number
  index: number
  bytes: Uint8Array
  digest: string
  /** Only the last nonempty frame completes a batch. This is not durable authority. */
  complete?: Readonly<{
    fromSeq: number
    toSeq: number
    sourceDigest: string
    sourceCount: number
    payloadBytes: number
    payloadDigest: string
    frameCount: number
  }>
}>
