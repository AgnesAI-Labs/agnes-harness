import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type EventEnvelope, rpcError, type ShareAuditEntry, type ShareSnapshot } from '@agnes/protocol'
import { openPrivateDatabase } from './share-storage-path.js'

const digest = (value: string) => createHash('sha256').update(value).digest()
const validId = /^[a-zA-Z0-9_-]{8,64}$/
const deny = (): never => {
  throw rpcError('CAPABILITY_DENIED')
}
export const SNAPSHOT_BYTES = 10 * 1024 * 1024
type Limits = { bytes: number; count: number; totalBytes: number }
const DEFAULT_LIMITS: Limits = { bytes: SNAPSHOT_BYTES, count: 100, totalBytes: 256 * 1024 * 1024 }

/** One store per daemon profile. Snapshot and audit writes commit or roll back together. */
export class ShareStore {
  private db: DatabaseSync | undefined
  private timer?: NodeJS.Timeout
  private readonly file?: string
  private readonly failures = new Map<string, { count: number; until: number }>()
  constructor(
    private readonly now: () => number,
    dir?: string,
    profile = 'default',
    private readonly limits = DEFAULT_LIMITS,
  ) {
    if (dir) this.file = join(dir, 'shares', `${digest(profile).toString('hex')}.sqlite`)
    if (this.file)
      this.timer = setInterval(() => {
        try {
          if (this.db || existsSync(this.file!))
            this.database().prepare('DELETE FROM shares WHERE expires <= ?').run(this.now())
        } catch {
          /* Retry on the next sweep. */
        }
      }, 60_000).unref()
  }
  private database() {
    if (this.db) return this.db
    const db = this.file ? openPrivateDatabase(this.file) : new DatabaseSync(':memory:')
    try {
      db.exec(`PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS shares(id TEXT PRIMARY KEY, session TEXT, verifier BLOB, expires INTEGER, bytes INTEGER, content TEXT, hash TEXT);
        CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY, session TEXT, id TEXT, at INTEGER, action TEXT);`)
      this.db = db
      this.gc()
      return db
    } catch (error) {
      this.db = undefined
      db.close()
      throw error
    }
  }
  dispose() {
    clearInterval(this.timer)
    this.db?.close()
    this.db = undefined
    this.gc()
  }
  gc() {
    this.db?.prepare('DELETE FROM shares WHERE expires <= ?').run(this.now())
    for (const [key, entry] of this.failures) if (entry.until <= this.now()) this.failures.delete(key)
  }
  private transaction<T>(fn: (db: DatabaseSync) => T) {
    const db = this.database()
    db.exec('BEGIN IMMEDIATE')
    try {
      const res = fn(db)
      db.exec('COMMIT')
      return res
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  private record(db: DatabaseSync, session: string, id: string, action: ShareAuditEntry['action']) {
    if (action === 'open')
      db.prepare("DELETE FROM audit WHERE session=? AND id=? AND action='open'").run(session, id)
    db.prepare('INSERT INTO audit(session,id,at,action) VALUES(?,?,?,?)').run(session, id, this.now(), action)
    const category = action === 'open' ? "action='open'" : "action<>'open'"
    db.exec(
      `DELETE FROM audit WHERE ${category} AND seq <= (SELECT seq FROM audit WHERE ${category} ORDER BY seq DESC LIMIT 1 OFFSET 4096)`,
    )
  }
  create(session: string, events: EventEnvelope[], ttl: number) {
    const content = JSON.stringify(events)
    const bytes = Buffer.byteLength(content)
    if (bytes > this.limits.bytes || !Number.isInteger(ttl) || ttl < 1 || ttl > 604800) deny()
    const shareId = randomBytes(18).toString('base64url')
    const token = randomBytes(32).toString('base64url')
    const expiresAt = this.now() + ttl * 1000
    const contentSha256 = digest(content).toString('hex')
    return this.transaction((db) => {
      this.gc()
      const used = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(bytes),0) AS bytes FROM shares').get()!
      if (Number(used.count) >= this.limits.count || Number(used.bytes) + bytes > this.limits.totalBytes)
        deny()
      db.prepare('INSERT INTO shares VALUES (?,?,?,?,?,?,?)').run(
        shareId,
        session,
        digest(token),
        expiresAt,
        bytes,
        content,
        contentSha256,
      )
      this.record(db, session, shareId, 'create')
      return { token, snapshot: { shareId, expiresAt, contentSha256, events } }
    })
  }
  open(shareId: string, token: string, source: string): ShareSnapshot {
    const prior = this.failures.get(source)
    if (prior && prior.until > this.now() && prior.count >= 5) deny()
    const db = this.database()
    this.gc()
    const failed = this.failures.get(source)
    if ((failed?.count ?? 0) >= 5 || (!failed && this.failures.size >= 4096)) deny()
    const row = validId.test(shareId)
      ? db.prepare('SELECT session,verifier FROM shares WHERE id=?').get(shareId)
      : undefined
    const verifier =
      row?.verifier instanceof Uint8Array && row.verifier.length === 32 ? row.verifier : Buffer.alloc(32)
    const match = timingSafeEqual(digest(token), verifier)
    if (!row || !match || !/^[a-zA-Z0-9_-]{43}$/.test(token)) {
      // At saturation reject additional sources until expiry, preserving existing cooldowns.
      if (failed || this.failures.size < 4096)
        this.failures.set(source, { count: (failed?.count ?? 0) + 1, until: this.now() + 60_000 })
      deny()
    }
    this.failures.delete(source)
    return this.transaction((db) => {
      this.assertShareCurrent(shareId)
      const current = db.prepare('SELECT content,hash,expires FROM shares WHERE id=?').get(shareId)!
      if (typeof current.content !== 'string' || current.hash !== digest(current.content).toString('hex'))
        return deny()
      this.record(db, String(row?.session), shareId, 'open')
      return {
        shareId,
        expiresAt: Number(current.expires),
        contentSha256: String(current.hash),
        events: JSON.parse(String(current.content)),
      }
    })
  }
  assertShareCurrent(id: string) {
    if (!this.db?.prepare('SELECT 1 FROM shares WHERE id=? AND expires>?').get(id, this.now())) deny()
  }
  revoke(session: string, id: string) {
    this.transaction((db) => {
      if (
        !validId.test(id) ||
        db.prepare('DELETE FROM shares WHERE id=? AND session=? AND expires>?').run(id, session, this.now())
          .changes !== 1
      )
        deny()
      this.record(db, session, id, 'revoke')
    })
  }
  audit(session: string) {
    const db = this.database()
    this.gc()
    return db
      .prepare('SELECT id AS shareId,at,action FROM audit WHERE session=? ORDER BY seq DESC LIMIT 200')
      .all(session)
      .filter(
        (row) =>
          typeof row.shareId === 'string' &&
          validId.test(row.shareId) &&
          typeof row.at === 'number' &&
          Number.isSafeInteger(row.at) &&
          row.at >= 0 &&
          (row.action === 'open' || row.action === 'create' || row.action === 'revoke'),
      )
  }
}
