export type HistoryAccess =
  | { kind: 'caller'; self: string; workspace: string; principal: string }
  | { kind: 'local'; principal: string; workspaces?: readonly string[] }

export type HistoryRow = {
  sessionId: string
  title: string
  workspace: string
  ts: string
  seq?: number
  type?: string
}

export type HistoryItem = HistoryRow & {
  snippet: string
  group?: 'events' | 'wording' | 'derived' | 'inbox'
  /** The literal, unhighlighted snippet occupies exactly this UTF-8 range in the text block. */
  sourceSpan?: { block: number; startByte: number; endByte: number }
}

export type HistoryPage = {
  items: HistoryItem[]
  partial?: boolean
  next?: string
  truncated: boolean
  generation: number
}

export type HistoryQuery = {
  workspaceMatch?: 'exact' | 'contains'
  access: HistoryAccess
  kind: 'search' | 'list' | 'recall'
  query: string
  title: string
  workspace: string
  sessionId: string
  omitSelf: boolean
  /** When omitting the caller, still match original events replaced by compaction on this lane. */
  compactedSelfLane?: string
  /** Optional presentation only for the active session tool. Not used for cursor queries. */
  eventTurn?: number
  beforeSeq?: number
  /** Narrow a literal search to one event in the named session. Never expands its visibility. */
  seq?: number
  cursor?: string
  limit?: number
}

export type StoredSession = {
  sessionId: string
  title: string
  workspace: string
  createdAt: string
}

export type StoredEvent = {
  sessionId: string
  seq: number
  ts: string
  type: string
  text: string
  body: string
  truncated: boolean
  sources: number[]
}

export type LineageNode = { kind: 'session'; session: StoredSession } | { kind: 'unavailable' }

export type SessionTrace = {
  session: StoredSession | undefined
  ancestors: LineageNode[]
  descendants: LineageNode[]
  truncated: boolean
}

export type EventTrace = {
  event: StoredEvent
  sources: Array<{ kind: 'event'; event: StoredEvent } | { kind: 'unavailable' }>
  citedBy: StoredEvent[]
}
