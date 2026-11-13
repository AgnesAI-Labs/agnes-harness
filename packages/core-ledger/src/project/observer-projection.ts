import type { ObserverCallView } from '@agnes/protocol'

/** Identity of one immutable original-rule projection cut; never external authorization. */
export type ObserverCanonicalCallCut = Readonly<{
  streamId: string
  turnId: string
  turnStartSeq: number
  sourceCut: number
  rulesDigest: string
}>

/** Original committed structural evidence. Missing or ambiguous links remain unknown. */
export type ObserverCanonicalCallContext = Readonly<{
  call: ObserverCallView
  /** Unique request/sent sequence, not a possibly reused request/header sequence. */
  requestSeq: number | null
  stepStartSeq: number | null
  startedAt: string | null
  endedAt: string | null
}>

/** Whole changed views only, at most 64 entries and 1 MiB, ordered by original call sequence. */
export type ObserverCanonicalChangedCallPage = Readonly<{
  cut: ObserverCanonicalCallCut
  entries: readonly ObserverCanonicalCallContext[]
  /** Owner-bound to this immutable cut and projection generation. */
  cursor?: string
}>
