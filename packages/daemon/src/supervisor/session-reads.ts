import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { createSqliteStorage, readStoredSessionView, type ScanRead } from '@agnes/host'
import { daemonArtifactHistoryStamp } from '@agnes/host/internal/daemon-artifact-history-stamp'
import {
  type EventEnvelope,
  type RequestHeader,
  rpcError,
  type SessionRuntimeParams,
  type SessionViewParams,
  validateEvent,
} from '@agnes/protocol'
import type { TrustedArtifactHistory } from './artifact-authority-projection.js'
import { type ProjectionRoot, projectionRoots } from './artifact-projection-roots.js'
import { captureReplay, replayTypes } from './legacy-capture.js'
import type { WorkerPool } from './worker-pool.js'

/** A recorded session's view read from the daemon's own ledger connection. */
export type SessionViewRead = (
  sessionId: string,
  options: { maxNodes?: number; signal?: AbortSignal },
) => Promise<unknown>

type SessionFactRead = (sessionId: string) => ScanRead<EventEnvelope>
type SqliteStorage = ReturnType<typeof createSqliteStorage>
const defaultArtifactHistoryStorage = new WeakMap<SessionFactRead, SqliteStorage>()

function sqliteSessionFactRead(storage: SqliteStorage): SessionFactRead {
  return (key) => (query) => storage.scan(key, query)
}

/** Only opening the built-in ledger can associate its own fresh reader with its storage. */
export function openDefaultSessionLedger(options: Parameters<typeof createSqliteStorage>[0]) {
  const storage = createSqliteStorage(options)
  const sessionFactRead = sqliteSessionFactRead(storage)
  defaultArtifactHistoryStorage.set(sessionFactRead, storage)
  return { storage, sessionFactRead }
}

/** An invalidation hint for this exact reader and child. Host also fences scan and connection reuse. */
export function artifactHistoryStamp(read: SessionFactRead, childKey: string): symbol | undefined {
  const storage = defaultArtifactHistoryStorage.get(read)
  return storage && daemonArtifactHistoryStamp(storage, childKey)
}

/** A reader borrowed from a different assembly may still scan, but cannot supply a stamp here. */
export function sessionFactReadForStorage(read: SessionFactRead, storage?: SqliteStorage): SessionFactRead {
  const source = defaultArtifactHistoryStorage.get(read)
  return source && source !== storage ? (key) => read(key) : read
}

const MAX_RETAINED_ARTIFACT_ROOTS = 4096
const MAX_SINGLE_EVENT_BYTES = 16 * 1024 * 1024 + 65_536
const MAX_SCANNED_CANDIDATE_ROWS = 250_000

type RetainedArtifactRoot = {
  ref: ProjectionRoot
  header?: EventEnvelope
  seq: number
  ts: string
  id: string
  actor: EventEnvelope['actor']
}

// A validated header can contain large optional request metadata. Keep only the header fields
// required to revalidate this manifest entry, so retained memory scales with distinct roots.
function mediaHeader(row: EventEnvelope, ref: RetainedArtifactRoot['ref']): EventEnvelope {
  const {
    derived_hash,
    prompt_prefix_hash,
    tool_schema_hash,
    parser_version,
    contract_id,
    model,
    envelopeNonce,
    media,
  } = row.data as RequestHeader
  const entry = media?.manifest.find((i) => i.sha256 === ref.sha256 && i.mime === ref.mime)
  if (!media || !entry) throw new Error('artifact media manifest unavailable')
  return {
    seq: row.seq,
    ts: row.ts,
    id: row.id,
    lane: row.lane ?? 'main',
    type: 'request/header',
    v: 1,
    origin: 'system',
    trust: 'trusted',
    actor: row.actor,
    data: {
      derived_hash,
      prompt_prefix_hash,
      tool_schema_hash,
      parser_version,
      contract_id,
      model,
      envelopeNonce,
      media: { version: 1, route: media.route, manifest: [entry], selectionOrder: entry.selected ? [0] : [] },
    },
  }
}

function compactArtifactHistoryEnvelopes(
  laneId: string,
  roots: Iterable<RetainedArtifactRoot>,
): EventEnvelope[] {
  const envelopes: EventEnvelope[] = []
  for (const entry of roots) {
    if (entry.ref.verificationOnly && entry.header) envelopes.push(entry.header)
    else if (entry.ref.size !== undefined) {
      envelopes.push({
        seq: entry.seq,
        ts: entry.ts,
        id: entry.id,
        lane: laneId,
        type: 'x/core/artifact.registered',
        v: 1,
        actor: entry.actor,
        origin: 'system',
        trust: 'trusted',
        ignorable: true,
        data: {
          ...(entry.ref.localCapture ? { source: 'host-computer-use' } : {}),
          artifact: {
            sha256: entry.ref.sha256,
            size: entry.ref.size,
            mime: entry.ref.mime,
          },
        },
      } as unknown as EventEnvelope)
    } else if (entry.header) {
      envelopes.push(entry.header)
    }
  }
  return envelopes
}

/** Bounded, read-only roots from the daemon-owned ledger; never opens a worker or writer lease. */
export function artifactHistoryReader(read: SessionFactRead): TrustedArtifactHistory {
  return Object.freeze({
    async read(sessionId, laneId, signal) {
      const scan = read(sessionId)
      const observe = captureReplay()
      const seenRoots = new Map<string, RetainedArtifactRoot>()
      let fromSeq = 1,
        scanned = 0,
        pages = 0
      const check = () => {
        if (signal.aborted) throw new Error('artifact history unavailable')
      }
      check()
      const head = (await scan({ order: 'desc', limit: 1 }))[0]?.seq ?? 0
      if (!Number.isSafeInteger(head) || head < 0) throw new Error('artifact history unavailable')
      while (fromSeq <= head) {
        check()
        if (++pages % 20 === 0) await new Promise<void>((resolve) => setImmediate(resolve))
        check()
        const page = await scan({
          fromSeq,
          toSeq: head,
          lane: laneId,
          type: replayTypes,
          order: 'asc',
          limit: 100,
        })
        check()
        scanned += page.length
        if (page.length > 100 || scanned > MAX_SCANNED_CANDIDATE_ROWS)
          throw new Error('artifact history unavailable')
        for (const row of page) {
          if (!Number.isSafeInteger(row.seq) || row.seq < fromSeq || row.seq > head)
            throw new Error('artifact history unavailable')
          fromSeq = row.seq + 1
          if ((row.lane ?? 'main') !== laneId) continue
          if (Buffer.byteLength(JSON.stringify(row), 'utf8') > MAX_SINGLE_EVENT_BYTES)
            throw new Error('artifact history unavailable')
          const checked = validateEvent(row)
          if (!checked.ok) throw new Error('artifact history unavailable')
          observe(checked.value as EventEnvelope)
          const roots = projectionRoots(checked.value as EventEnvelope)
          if (!roots?.length) continue
          for (const ref of roots) {
            const identity = JSON.stringify([ref.sha256, ref.mime])
            const prev = seenRoots.get(identity)
            if (!prev) {
              seenRoots.set(identity, {
                ref,
                ...(ref.verificationOnly ? { header: checked.value as EventEnvelope } : {}),
                ...(ref.size === undefined && row.type === 'request/header'
                  ? { header: mediaHeader(row, ref) }
                  : {}),
                seq: row.seq,
                ts: row.ts,
                id: row.id,
                actor: row.actor,
              })
            } else if (prev.ref.size !== undefined && ref.size !== undefined && prev.ref.size !== ref.size) {
              throw new Error('artifact history unavailable')
            } else {
              // Either source can supply read authority. A local verification obligation survives
              // a later header, and a historical receipt alone never supplies authority.
              const size = prev.ref.size ?? ref.size
              prev.ref = {
                sha256: ref.sha256,
                mime: ref.mime,
                ...(size !== undefined ? { size } : {}),
                ...(prev.ref.localCapture || ref.localCapture ? { localCapture: true } : {}),
                ...(prev.ref.verificationOnly && ref.verificationOnly ? { verificationOnly: true } : {}),
              }
            }
            if (seenRoots.size > MAX_RETAINED_ARTIFACT_ROOTS) throw new Error('artifact history unavailable')
          }
        }
        if (page.length < 100) break
      }
      check()
      return compactArtifactHistoryEnvelopes(laneId, seenRoots.values())
    },
  })
}

/**
 * The ledger reads the daemon answers itself: fact chains always, and recorded session views when
 * the daemon's ledger is the Host's, which holds only for the default SQLite persistence.
 */
export function storageReads(
  o: {
    sessionFactRead?: SessionFactRead
    sessionViewRead?: SessionViewRead
    profile: { persistence?: unknown }
  },
  storage: SqliteStorage,
  defaultFactRead?: SessionFactRead,
): { sessionFactRead: SessionFactRead; sessionViewRead?: SessionViewRead } {
  const sessionViewRead =
    o.sessionViewRead ??
    (o.profile.persistence === undefined
      ? (key: string, options: { maxNodes?: number; signal?: AbortSignal }) =>
          readStoredSessionView(storage, key, options)
      : undefined)
  return {
    sessionFactRead: o.sessionFactRead
      ? sessionFactReadForStorage(o.sessionFactRead)
      : (defaultFactRead ?? sqliteSessionFactRead(storage)),
    ...(sessionViewRead ? { sessionViewRead } : {}),
  }
}

/**
 * Read through the shared Host without opening a session or acquiring its writer lease. A recorded
 * view needs only stored rows: with `viewRead` it is answered without waiting for a worker, and any
 * failure there other than a missing session is retried through the worker.
 */
export function registerWorkerSessionReads(
  endpoint: LocalEndpoint,
  pool: Pick<WorkerPool, 'acquireSharedWorker'>,
  requireOwner: (method: string, sessionId: string, context: CallContext) => void,
  viewRead?: SessionViewRead,
): void {
  endpoint.register('_agnes/v1/agents.resolve', async (params) => {
    const link = await pool.acquireSharedWorker()
    return link.command('agents.resolve', params as { ref: string })
  })
  endpoint.register('_agnes/v1/session.runtime', async (params, context) => {
    const input = params as SessionRuntimeParams
    requireOwner('session.runtime', input.sessionId, context)
    const link = await pool.acquireSharedWorker()
    return link.command('session.runtime', input)
  })
  endpoint.register('_agnes/v1/session.view', async (params, context) => {
    const input = params as SessionViewParams
    requireOwner('session.view', input.sessionId, context)
    if (viewRead)
      try {
        return await viewRead(input.sessionId, {
          ...(input.maxNodes === undefined ? {} : { maxNodes: input.maxNodes }),
          signal: context.signal,
        })
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'E_SESSION_NOT_FOUND')
          throw rpcError('SESSION_NOT_FOUND', { sessionId: input.sessionId })
      }
    const link = await pool.acquireSharedWorker()
    return link.command('session.view', input)
  })
}

/** Decodes the `[activity, key]` keyset position this lister issued for the previous page. */
export function recencyCursor(cursor: string | undefined): { at: string; key: string } | undefined {
  if (cursor === undefined) return undefined
  let value: unknown
  try {
    value = JSON.parse(cursor)
  } catch {
    value = undefined
  }
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    typeof value[0] !== 'string' ||
    typeof value[1] !== 'string'
  )
    throw rpcError('INVALID_PARAMS', { reason: 'session list cursor is malformed' })
  return { at: value[0], key: value[1] }
}
