import { DatabaseSync } from 'node:sqlite'
import type { ChannelMessage, ChatTarget, MessageRef } from '../adapter.js'
import { ChannelError } from '../errors.js'

export type InteractionSubject =
  | { kind: 'surface'; surfaceId: string; revision: number; actionId?: string }
  | { kind: 'approval'; decisionKey: string }
export type RefPart = {
  ref: MessageRef
  contentHash: string
  accountId?: string
  subject?: InteractionSubject
  closedApproval?: string
}
export type RefRow = { ref: MessageRef; contentHash: string }
export type DeliveryRefRow = RefRow & {
  parts: RefPart[]
  complete: boolean
  isUpdate: boolean
}

export type SendIntent = {
  nodeId: string
  deliveryEpoch?: string | null
  hash: string
  index: number
  pieceHash: string
  piece: ChannelMessage
  target: ChatTarget
  parts: RefPart[]
  isUpdate: boolean
}

export function sameDeliveryTarget(previous: Pick<ChatTarget, 'chatId' | 'accountId'>, current: ChatTarget) {
  return (
    previous.chatId === current.chatId &&
    (previous.accountId === undefined ||
      current.accountId === undefined ||
      previous.accountId === current.accountId)
  )
}

type StoredRef = { content_hash: string; parts_json: string; complete: number; is_update: number }
type InboundReceipt = { sessionId: string; complete: number }

const darwin = process.platform === 'darwin' // guards-allow-platform: F_FULLFSYNC is darwin-only.

/** Durable outbound progress, scoped by both chat route and actual daemon session identity. */
export class RefStore {
  private readonly db: DatabaseSync
  private readonly clock: () => number
  private closed = false
  private readonly path: string

  constructor(path: string, options: { clock?: () => number } = {}) {
    this.clock = options.clock ?? Date.now
    this.path = path
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    // WAL survives a power loss uncorrupted only if checkpoints reach the medium; on darwin that
    // takes F_FULLFSYNC.
    if (darwin) this.db.exec('PRAGMA checkpoint_fullfsync = ON')
    try {
      this.initialize()
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private initialize(): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.requireCurrentLayout()
      this.db.exec(`CREATE TABLE IF NOT EXISTS refs_v2 (
      session_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      parts_json TEXT NOT NULL,
      complete INTEGER NOT NULL,
      is_update INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_key, session_id, node_id)
    )`)
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS send_intents (session_key TEXT NOT NULL, session_id TEXT NOT NULL, node_id TEXT NOT NULL, intent_json TEXT NOT NULL, PRIMARY KEY (session_key, session_id, node_id))`,
      )
      this.db.exec(`CREATE TABLE IF NOT EXISTS turn_attachment_reservations (
        session_key TEXT NOT NULL,
        session_id TEXT NOT NULL,
        delivery_epoch TEXT NOT NULL,
        turn_seq INTEGER NOT NULL,
        node_id TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        PRIMARY KEY (session_key, session_id, delivery_epoch, turn_seq, node_id)
      )`)
      this.db.exec(`CREATE TABLE IF NOT EXISTS ref_sessions (
        session_key TEXT NOT NULL,
        session_id TEXT NOT NULL,
        retired_at INTEGER,
        PRIMARY KEY (session_key, session_id)
      )`)
      this.db.exec('CREATE INDEX IF NOT EXISTS refs_v2_updated_at ON refs_v2(updated_at)')
      this.db.exec(`CREATE TABLE IF NOT EXISTS inbound_receipts (
        event_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        complete INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      )`)
      this.db.exec('CREATE INDEX IF NOT EXISTS inbound_receipts_updated_at ON inbound_receipts(updated_at)')
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private requireCurrentLayout(): void {
    const present = new Set(
      (
        this.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('refs', 'refs_v2')")
          .all() as Array<{ name: string }>
      ).map((row) => row.name),
    )
    const columns = present.has('refs_v2')
      ? (this.db.prepare('PRAGMA table_info(refs_v2)').all() as Array<{ name: string }>)
      : []
    if (
      present.has('refs') ||
      (present.has('refs_v2') && !columns.some((column) => column.name === 'is_update'))
    ) {
      throw new ChannelError(
        'E_STATE_STALE',
        `channel ref store ${this.path} was written by an older version; back it up and delete it to reset (cards sent before the reset will no longer update)`,
        { path: this.path },
      )
    }
  }

  get(sessionKey: string, nodeId: string, sessionId = sessionKey): RefRow | undefined {
    const state = this.getState(sessionKey, nodeId, sessionId)
    return state === undefined ? undefined : { ref: state.ref, contentHash: state.contentHash }
  }

  inboundReceipt(key: string): InboundReceipt | undefined {
    return this.db
      .prepare('SELECT session_id AS sessionId, complete FROM inbound_receipts WHERE event_key = ?')
      .get(key) as InboundReceipt | undefined
  }

  beginInbound(key: string, sessionId: string): InboundReceipt {
    this.db
      .prepare(`INSERT INTO inbound_receipts (event_key, session_id, updated_at)
        VALUES (?, ?, ?) ON CONFLICT(event_key) DO NOTHING`)
      .run(key, sessionId, this.clock())
    return this.inboundReceipt(key)!
  }

  completeInbound(key: string): void {
    this.db
      .prepare('UPDATE inbound_receipts SET complete = 1, updated_at = ? WHERE event_key = ?')
      .run(this.clock(), key)
  }

  getState(sessionKey: string, nodeId: string, sessionId = sessionKey): DeliveryRefRow | undefined {
    const row = this.db
      .prepare(
        'SELECT content_hash, parts_json, complete, is_update FROM refs_v2 WHERE session_key = ? AND session_id = ? AND node_id = ?',
      )
      .get(sessionKey, sessionId, nodeId) as StoredRef | undefined
    return row === undefined ? undefined : fromStored(row)
  }

  put(
    sessionKey: string,
    nodeId: string,
    ref: MessageRef,
    contentHash: string,
    sessionId = sessionKey,
  ): void {
    this.putProgress(sessionKey, sessionId, nodeId, contentHash, [{ ref, contentHash }], true, false)
  }

  putProgress(
    sessionKey: string,
    sessionId: string,
    nodeId: string,
    contentHash: string,
    parts: RefPart[],
    complete: boolean,
    isUpdate: boolean,
    activate = true,
  ): boolean {
    if (parts.length === 0 || this.closed) return false
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(`INSERT INTO refs_v2
      (session_key, session_id, node_id, content_hash, parts_json, complete, is_update, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_key, session_id, node_id) DO UPDATE SET
        content_hash = excluded.content_hash,
        parts_json = excluded.parts_json,
        complete = excluded.complete,
        is_update = excluded.is_update,
        updated_at = excluded.updated_at`)
        .run(
          sessionKey,
          sessionId,
          nodeId,
          contentHash,
          JSON.stringify(parts),
          complete ? 1 : 0,
          isUpdate ? 1 : 0,
          this.clock(),
        )
      if (activate) {
        this.db
          .prepare(`INSERT INTO ref_sessions (session_key, session_id, retired_at)
        VALUES (?, ?, NULL)
        ON CONFLICT(session_key, session_id) DO UPDATE SET retired_at = NULL`)
          .run(sessionKey, sessionId)
      }
      this.db.exec('COMMIT')
      return true
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  forSession(sessionKey: string, sessionId = sessionKey, target?: ChatTarget): Map<string, DeliveryRefRow> {
    return this.readSessionReceipts(sessionKey, sessionId, target)
  }

  /** Surface reconciliation still needs full delivery if an intent or partial receipt is present. */
  forSurfaceReconciliation(
    sessionKey: string,
    sessionId: string,
    target: ChatTarget,
  ): Map<string, DeliveryRefRow> | undefined {
    const pending = this.db
      .prepare('SELECT 1 FROM send_intents WHERE session_key = ? AND session_id = ? LIMIT 1')
      .get(sessionKey, sessionId)
    if (pending) return
    const receipts = this.readSessionReceipts(sessionKey, sessionId, target, true)
    for (const receipt of receipts.values()) {
      if (!receipt.complete) return
    }
    return receipts
  }

  private readSessionReceipts(
    sessionKey: string,
    sessionId: string,
    target: ChatTarget | undefined,
    surfacesOrIncomplete = false,
  ): Map<string, DeliveryRefRow> {
    const scope = surfacesOrIncomplete ? " AND (complete = 0 OR node_id GLOB 'surface:*')" : ''
    const rows = this.db
      .prepare(`SELECT node_id, content_hash, parts_json, complete, is_update FROM refs_v2
        WHERE session_key = ? AND session_id = ?${scope} ORDER BY node_id`)
      .all(sessionKey, sessionId) as Array<StoredRef & { node_id: string }>
    const receipts = new Map<string, DeliveryRefRow>()
    for (const row of rows) {
      const receipt = fromStored(row)
      if (
        target &&
        receipt.parts.some(
          ({ accountId, ref }) =>
            !sameDeliveryTarget({ ...ref, ...(accountId === undefined ? {} : { accountId }) }, target),
        )
      )
        continue
      receipts.set(row.node_id, receipt)
    }
    return receipts
  }

  putIntent(sessionKey: string, sessionId: string, intent: SendIntent): void {
    this.db
      .prepare(`INSERT INTO send_intents VALUES (?, ?, ?, ?)
      ON CONFLICT(session_key, session_id, node_id) DO UPDATE SET intent_json = excluded.intent_json`)
      .run(sessionKey, sessionId, intent.nodeId, JSON.stringify(intent))
  }

  intents(sessionKey: string, sessionId: string): SendIntent[] {
    const rows = this.db
      .prepare('SELECT intent_json FROM send_intents WHERE session_key = ? AND session_id = ?')
      .all(sessionKey, sessionId) as Array<{ intent_json: string }>
    return rows.map((row) => JSON.parse(row.intent_json) as SendIntent)
  }

  clearIntent(sessionKey: string, sessionId: string, nodeId: string): void {
    this.db
      .prepare('DELETE FROM send_intents WHERE session_key = ? AND session_id = ? AND node_id = ?')
      .run(sessionKey, sessionId, nodeId)
  }

  /** Reserve before sending. Retrying an existing delivery uses the same slot and bytes. */
  reserveTurnAttachment(
    key: { sessionKey: string; sessionId: string; epoch: string; turnSeq: number; nodeId: string },
    bytes: number,
    limits: { files: number; bytes: number },
  ): boolean {
    const { sessionKey, sessionId, epoch, turnSeq, nodeId } = key
    this.db
      .prepare(`INSERT OR IGNORE INTO turn_attachment_reservations
      SELECT ?, ?, ?, ?, ?, ? WHERE (
        SELECT COUNT(*) < ? AND COALESCE(SUM(bytes), 0) + ? <= ?
        FROM turn_attachment_reservations
        WHERE session_key = ? AND session_id = ? AND delivery_epoch = ? AND turn_seq = ?
      )`)
      .run(
        sessionKey,
        sessionId,
        epoch,
        turnSeq,
        nodeId,
        bytes,
        limits.files,
        bytes,
        limits.bytes,
        sessionKey,
        sessionId,
        epoch,
        turnSeq,
      )
    return (
      this.db
        .prepare(`SELECT 1 FROM turn_attachment_reservations
      WHERE session_key = ? AND session_id = ? AND delivery_epoch = ? AND turn_seq = ? AND node_id = ?`)
        .get(sessionKey, sessionId, epoch, turnSeq, nodeId) !== undefined
    )
  }

  retireSession(sessionKey: string, sessionId: string): void {
    if (this.closed) return
    this.db
      .prepare(`INSERT INTO ref_sessions (session_key, session_id, retired_at)
      VALUES (?, ?, ?)
      ON CONFLICT(session_key, session_id) DO UPDATE SET retired_at = excluded.retired_at`)
      .run(sessionKey, sessionId, this.clock())
  }

  /** Only explicitly retired session namespaces are eligible; stable active refs never age out. */
  gc(cutoffMs: number): number {
    if (this.closed) return 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('DELETE FROM inbound_receipts WHERE updated_at < ?').run(cutoffMs)
      const result = this.db
        .prepare(`DELETE FROM refs_v2
        WHERE EXISTS (
          SELECT 1 FROM ref_sessions s
          WHERE s.session_key = refs_v2.session_key
            AND s.session_id = refs_v2.session_id
            AND s.retired_at IS NOT NULL
            AND s.retired_at < ?
        )`)
        .run(cutoffMs)
      this.db
        .prepare(
          `DELETE FROM send_intents WHERE EXISTS (SELECT 1 FROM ref_sessions s WHERE s.session_key = send_intents.session_key AND s.session_id = send_intents.session_id AND s.retired_at IS NOT NULL AND s.retired_at < ?)`,
        )
        .run(cutoffMs)
      this.db
        .prepare(`DELETE FROM turn_attachment_reservations WHERE EXISTS (
        SELECT 1 FROM ref_sessions s
        WHERE s.session_key = turn_attachment_reservations.session_key
          AND s.session_id = turn_attachment_reservations.session_id
          AND s.retired_at IS NOT NULL AND s.retired_at < ?
      )`)
        .run(cutoffMs)
      this.db
        .prepare(`DELETE FROM ref_sessions
        WHERE retired_at IS NOT NULL AND retired_at < ?
          AND NOT EXISTS (
            SELECT 1 FROM refs_v2 r
            WHERE r.session_key = ref_sessions.session_key AND r.session_id = ref_sessions.session_id
          )`)
        .run(cutoffMs)
      this.db.exec('COMMIT')
      return Number(result.changes)
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}

function fromStored(row: StoredRef): DeliveryRefRow {
  const parts = JSON.parse(row.parts_json) as RefPart[]
  const first = parts[0]
  if (first === undefined) throw new Error('outbound ref row has no parts')
  return {
    ref: first.ref,
    contentHash: row.content_hash,
    parts,
    complete: row.complete === 1,
    isUpdate: row.is_update === 1,
  }
}
