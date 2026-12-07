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
  first(ref: ShortRef, mode: ReadMode, pageBytes?: number): Promise<RefReply>
  next(cursor: string, pageBytes?: number): Promise<RefReply>
}
