export type SourceKind = 'document' | 'conversation'
export type Role = 'source' | 'user' | 'assistant'
export type Trust = 'trusted' | 'untrusted'
export type Turn = { role: 'user' | 'assistant'; text: string }
/** Search reports the status at the query time; read reports it now. */
export type SourceStatus = 'current' | 'superseded' | 'deleted'
export type ClaimStatus = 'current' | 'corrected' | 'retracted'
export type Uncitable = 'corrected' | 'retracted' | 'source_superseded' | 'source_deleted'
/** An empty principal sees shared rows only. */
export type Reader = { principal: string }
/** Tools always pass the caller's principal; `null` (shared rows) is for loading scripts only. */
export type Writer = { principal: string | null }
/** `ref`: the requested path for `file`, the final URL for `web`. */
export type Origin = { kind: 'text' | 'file' | 'web'; ref?: string }
/** `trust` is for loading scripts only; otherwise it follows `origin.kind`. */
export type IngestInput = {
  uri: string
  title?: string
  effectiveAt?: number
  origin: Origin
  trust?: Trust
} & ({ text: string } | { turns: Turn[] } | { deleted: true })
export interface ClaimView {
  id: number
  subject: string
  text: string
  origin: 'source' | 'user' | 'inferred'
  status: ClaimStatus
  citable: boolean
  reason?: Uncitable
  /** The reason given when the claim was corrected or retracted. */
  note?: string
  changedAt?: string
  correctedFrom?: number
  replacedBy?: number
  conflict?: string
  trust: Trust
  lineStart: number
  lineEnd: number
}
export interface KbHit {
  kind: 'passage' | 'claim' | 'deleted'
  cite: string
  uri: string
  seq: number
  title: string
  sourceKind: SourceKind
  role: Role
  origin: Origin
  trust: Trust
  contentHash: string
  /** ISO 8601, UTC. */
  effectiveAt: string
  validTo?: string
  capturedAt: string
  sourceStatus: SourceStatus
  lineStart: number
  lineEnd: number
  /** Empty for `kind: 'deleted'`. */
  text: string
  rank: number
  newest: boolean
  newerSources: number
  /** Claims anchored on this passage, including corrected and retracted ones. */
  claims: ClaimView[]
  /** Only for `asOf` searches. */
  laterChange?: { status: 'superseded' | 'deleted'; at: string }
  /** Only for `kind: 'deleted'`. */
  deleted?: { at: string; lastSeq: number; lastEffectiveAt: string }
  /** Filled by the plugin. */
  fileChange?: 'modified' | 'missing'
}
export interface KbRead {
  cite: string
  uri: string
  seq: number
  title: string
  origin: Origin
  trust: Trust
  capturedAt: string
  sourceStatus: SourceStatus
  effectiveAt: string
  /** When this version stopped being current. */
  validTo?: string
  contentHash: string
  /** Empty for a deletion record, and for a quote without a line range that is not in the version. */
  lines: { from: number; to: number; role: Role; text: string }[]
  deleted?: { at: string; lastSeq: number }
  /** Whether the quote is in the requested lines, or in the version when no line range was given. */
  quoteFound?: boolean
  claims: ClaimView[]
  truncated: boolean
  fileChange?: 'modified' | 'missing'
}
export type NewClaim = {
  subject: string
  text: string
  origin: 'source' | 'user' | 'inferred'
  cite: string
  quote: string
}
export interface Catalog {
  /** Visible version rows, deletion records included. */
  records: number
  current: { uri: string; title: string; seq: number; effectiveAt: number; trust: Trust }[]
}
/** `uri` limits the search to that source; one the reader cannot see is treated as never existing. */
export type SearchQuery = { query: string; limit?: number; asOf?: number; uri?: string } & Reader
export type SearchResult = {
  hits: KbHit[]
  sources: number
  /**
   * Set on an `asOf` search when the source of `uri` had no version yet at that time; without `uri`, when
   * nothing matched at that time but matching sources took effect later.
   */
  noRecordAtTime?: true
}
export type ReadQuery = (
  | { cite: string }
  | { uri: string; seq?: number; lineStart?: number; lineEnd?: number }
) &
  Reader & { quote?: string }
export interface KnowledgeStore {
  ingest(
    i: IngestInput,
    w: Writer,
  ): { uri: string; seq: number; created: boolean; passages: number; trust: Trust }
  addClaim(c: NewClaim, w: Writer): { id: number }
  correct(c: { id: number; reason: string; replacement: NewClaim }, w: Writer): { id: number }
  retract(c: { id: number; reason: string }, w: Writer): void
  /** `limit` 1–60, default 10; at most 3 passages per source unless `uri` names one. */
  search(q: SearchQuery): SearchResult
  /**
   * Takes no `asOf`: an explicit version is returned with its status now. A `quote` without a line range
   * starts the lines a few before its first occurrence.
   */
  read(q: ReadQuery): KbRead
  catalog(r: Reader): Catalog
  rebuildIndex(): { docs: number; chunks: number }
  close(): void
}

export type KbErrorCode =
  | 'KB_FETCH_FAILED'
  | 'KB_SOURCE_TRUNCATED'
  | 'KB_BAD_URI'
  | 'KB_BAD_TIME'
  | 'KB_TIME_ORDER'
  | 'KB_TOO_LARGE'
  | 'KB_EMPTY'
  | 'KB_NOT_TEXT'
  | 'KB_SECRET_LIKE'
  | 'KB_NOT_FOUND'
  | 'KB_READ_ONLY'
  | 'KB_NO_PRINCIPAL'
  | 'KB_EVIDENCE_NOT_FOUND'
  | 'KB_EVIDENCE_AMBIGUOUS'
  | 'KB_EVIDENCE_STALE'
  | 'KB_CONFLICT'
  | 'KB_RETRACTED'
  | 'KB_STORE_STALE'

export class KnowledgeError extends Error {
  override readonly name = 'KnowledgeError'
  constructor(
    readonly code: KbErrorCode,
    message: string,
  ) {
    super(message)
  }
}

/** Largest text a source version may hold, in UTF-8 bytes. */
export const MAX_SOURCE_BYTES = 2 * 1024 * 1024
