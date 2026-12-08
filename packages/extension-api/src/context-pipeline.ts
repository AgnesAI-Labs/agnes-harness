import { validateAgainst } from '@agnes/protocol'
import {
  ResultPolicy as PolicySchema,
  type RefError,
  type ContextPipelinePins as WirePins,
} from '@agnes/protocol/gen/context-pipeline'

export type ContextPipelinePins = Readonly<WirePins>
export type ResultPolicy = Readonly<
  Omit<PolicySchema, 'evidenceFields'> & { evidenceFields?: readonly string[] }
>

export function isResultPolicy(value: unknown): value is ResultPolicy {
  return validateAgainst(PolicySchema, value).ok
}

type Bytes = readonly [start: number, endExclusive: number]
export type ReadMode = 'snapshot' | 'current'
export type ShortRef = string

export type RefReply =
  | Readonly<{ ok: false; code: RefError }>
  | Readonly<{
      ok: true
      requested: ShortRef
      resolvedRef: ShortRef
      version: string
      freshness: 'historical' | 'current' | 'unknown'
      expiresAt: string | null
      spanSha: string
      spanBytes: number
      pageBounds: Bytes
      text: string
      lastPage: boolean
      cursor: string | null
    }>

/** Host binds the caller and issuance view before handing out this port. */
export interface BoundRefReader {
  first(ref: ShortRef, mode: ReadMode, pageBytes?: number, signal?: AbortSignal): Promise<RefReply>
  next(cursor: string, pageBytes?: number, signal?: AbortSignal): Promise<RefReply>
}

/** Read authority handed only to the bundled session-query consumer during one invocation. */
export interface BoundHistoryView {
  session: string
  incarnation: string
  lane: string
  cut: number
  workspace: string
  principal: string
  authEpoch: string
  digest: string
  purpose: 'search' | 'audit'
  projectAuthorized(
    project: (event: {
      type: string
      ts: string | number
      origin: string
      trust: string
      data: unknown
      sourceEventSeqs?: readonly number[]
    }) => string,
  ): Promise<ReadonlyMap<number, string>>
  authorizeEvent(
    origin: { session: string; incarnation: string; lane: string },
    seq: number,
    eventId: string,
    digest: string,
    type: string,
  ): boolean
  authorize(origin: { session: string; incarnation: string; lane: string }, requiredSeq: number): boolean
  verifyDelivery(): Promise<boolean>
  current(): boolean
}

export function bundledHistoryTool(
  source: string,
  trust: string,
  identity: string | undefined,
  name: string,
) {
  return (
    trust === 'builtin' &&
    source === 'agnes/session-query' &&
    identity === '@agnes/base' &&
    [
      'session_ref_read',
      'session_search',
      'session_recall',
      'session_event_search',
      'session_event_read',
      'session_trace',
      'session_event_trace',
    ].includes(name)
  )
}
