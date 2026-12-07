import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { type SessionDeps, sanitize, sha256Hex } from '@agnes/core'
import type { ArtifactRef, ContentBlock } from '@agnes/protocol'
import {
  catchUpArtifactRefIndex,
  openArtifactRefIndex,
  verifyRootsUnderLedgerLock,
} from './artifact-ref-index.js'
import { openPrivateArtifactDatabase, withComputerUseArtifactMutation } from './private-artifact-store.js'

type Approval = NonNullable<SessionDeps['contextArtifactApproval']>
type Binding = Parameters<Approval>[0]
type Scope = Omit<Binding, 'ref'>
export type SpillHold = Scope & { objectSha: string; size: number; holdId: string; expiresAt: number }

export const CONTEXT_SPILL_DATABASE = 'context-spill.db'
const locked = withComputerUseArtifactMutation

function database(dir: string) {
  const db = openPrivateArtifactDatabase(dir, CONTEXT_SPILL_DATABASE, 'Context spill storage')
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS objects (sha TEXT PRIMARY KEY, bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS holds (id TEXT PRIMARY KEY, sha TEXT NOT NULL, expires INTEGER NOT NULL,
        session TEXT NOT NULL, incarnation TEXT NOT NULL, lane TEXT NOT NULL, effect TEXT NOT NULL, event TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS hold_object ON holds(sha,expires)`)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

class ExpiredSpillHold extends Error {
  constructor() {
    super('context spill hold expired')
  }
}
function heldBytes(db: DatabaseSync, hold: SpillHold, now: number) {
  if (hold.expiresAt <= now) throw new ExpiredSpillHold()
  const row = db
    .prepare(`SELECT bytes FROM objects JOIN holds USING (sha)
    WHERE id=? AND sha=? AND expires=? AND expires>? AND session=? AND incarnation=? AND lane=? AND effect=? AND event=?`)
    .get(
      hold.holdId,
      hold.objectSha,
      hold.expiresAt,
      now,
      hold.session,
      hold.incarnation,
      hold.lane,
      hold.effectId,
      hold.resultId,
    )
  const bytes = row?.bytes
  if (!(bytes instanceof Uint8Array) || bytes.length !== hold.size || sha256Hex(bytes) !== hold.objectSha)
    throw new Error('context spill hold expired or changed')
  return bytes
}

/** Private staged bytes have no public CAS path. Holds and bytes become durable together. */
export function createContextSpillStore(dir: string, clock = Date.now) {
  const active = new Map<string, { hold: SpillHold; bytes: Uint8Array }>()
  const key = (scope: Scope, digest: string) =>
    JSON.stringify([scope.session, scope.incarnation, scope.lane, scope.effectId, scope.resultId, digest])

  async function stage(
    producer: Omit<Scope, 'resultId'> & { resultId?: string },
    text: string,
    ttl = 60_000,
  ): Promise<SpillHold> {
    const scope = { ...producer }
    if (
      !Number.isSafeInteger(ttl) ||
      ttl < 1 ||
      !scope.session ||
      !scope.lane ||
      !scope.effectId ||
      !scope.incarnation
    )
      throw new Error('invalid context spill hold')
    const bytes = new TextEncoder().encode(sanitize(text))
    const sha = sha256Hex(bytes)
    return locked(dir, async () => {
      const db = database(dir)
      try {
        const hold = {
          ...scope,
          resultId: scope.resultId ?? '',
          holdId: randomUUID(),
          objectSha: sha,
          size: bytes.length,
          expiresAt: clock() + ttl,
        }
        db.exec('BEGIN IMMEDIATE')
        db.prepare('INSERT OR IGNORE INTO objects VALUES(?,?)').run(sha, bytes)
        db.prepare('INSERT INTO holds VALUES(?,?,?,?,?,?,?,?)').run(
          hold.holdId,
          sha,
          hold.expiresAt,
          scope.session,
          scope.incarnation,
          scope.lane,
          scope.effectId,
          hold.resultId,
        )
        db.exec('COMMIT')
        return Object.freeze(hold)
      } finally {
        db.close()
      }
    })
  }

  async function publish<T>(supplied: readonly SpillHold[], commit: () => Promise<T>): Promise<T> {
    const holds = supplied.map((hold) => ({ ...hold }))
    return locked(dir, async () => {
      const db = database(dir)
      const keys = []
      try {
        for (const hold of holds) {
          if (!hold.resultId) throw new Error('context spill requires a final receipt')
          const bytes = heldBytes(db, hold, clock())
          const k = key(hold, hold.objectSha)
          keys.push(k)
          active.set(k, { hold, bytes })
        }
        const result = await commit()
        // A crash at handoff leaves both roots. GC independently proves ledger absence.
        for (const hold of holds) db.prepare('DELETE FROM holds WHERE id=?').run(hold.holdId)
        return result
      } finally {
        for (const k of keys) active.delete(k)
        db.close()
      }
    })
  }

  const approval: Approval = async (b) => {
    const found = active.get(key(b, b.ref.sha256))
    if (!found || b.ref.mime !== 'text/plain' || b.ref.size !== found.bytes.length) return
    return {
      current: () => {
        if (active.get(key(b, b.ref.sha256)) !== found) return false
        if (found.hold.expiresAt <= clock()) throw new ExpiredSpillHold()
        return true
      },
      object: found.bytes.slice(),
      codec: 'utf8',
      block: 0,
      bytes: [0, found.bytes.length],
      spanSha: found.hold.objectSha,
    }
  }
  approval.withSettlement = async (scope, row, commit) => {
    const data = row.data as { content: ContentBlock[]; artifactRefs?: ArtifactRef[] }
    const holds: SpillHold[] = []
    const content: ContentBlock[] = []
    const refs = [...(data.artifactRefs ?? [])]
    for (const block of data.content) {
      if (block.type !== 'text' || Buffer.byteLength(block.text) <= 8192 || refs.length >= 64) {
        content.push(block)
        continue
      }
      const hold = await stage({ ...scope, resultId: row.id! }, block.text)
      holds.push(hold)
      refs.push({ sha256: hold.objectSha, size: hold.size, mime: 'text/plain' })
      content.push({
        type: 'resource_link',
        uri: 'artifact://' + hold.objectSha,
        mimeType: 'text/plain',
        name: 'Tool result',
      })
    }
    if (!holds.length) return commit()
    try {
      return await publish(holds, () => {
        row.data = { ...data, content, artifactRefs: refs }
        return commit()
      })
    } catch (error) {
      // Only the private pre-commit expiry check may retry settlement. Unknown storage outcomes
      // propagate, and neither branch invokes the tool again.
      if (!(error instanceof ExpiredSpillHold)) throw error
      row.data = {
        ...data,
        content: data.content.map((block, i) =>
          content[i] === block
            ? block
            : { type: 'text', text: '[Tool output unavailable after its staging hold expired.]' },
        ),
      }
      return commit()
    }
  }
  return { stage, publish, approval }
}

export async function collectContextSpills(dir: string, ledger: DatabaseSync, now = Date.now()) {
  const index = await openArtifactRefIndex(dir)
  let after = ''
  let deleted = 0
  try {
    await catchUpArtifactRefIndex({ index, ledger, signal: AbortSignal.timeout(30_000) })
    for (;;) {
      const page = await locked(dir, async () => {
        const db = database(dir)
        try {
          ledger.exec('BEGIN IMMEDIATE')
          try {
            const candidates = db
              .prepare(`SELECT sha FROM objects o WHERE sha>? AND NOT EXISTS
              (SELECT 1 FROM holds h WHERE h.sha=o.sha AND h.expires>?) ORDER BY sha LIMIT 500`)
              .all(after, now)
            const digests = new Set(candidates.map((row) => String(row.sha)))
            const roots = await verifyRootsUnderLedgerLock({ ledger, index, candidates: digests })
            if (!roots) throw new Error('context spill root inventory unavailable')
            const approval =
              ledger.prepare(`SELECT 1 FROM ledger_context_rows_v2 c, json_each(c.fields,'$.approval.evidence') e
              WHERE json_extract(e.value,'$.artifact.objectSha')=? LIMIT 1`)
            const remove = db.prepare('DELETE FROM objects WHERE sha=?')
            for (const sha of digests) {
              if (
                !roots.ledger.has(sha) &&
                !roots.requestMedia.has(sha) &&
                !roots.attachments?.has(sha) &&
                !approval.get(sha)
              )
                deleted += Number(remove.run(sha).changes)
            }
            db.prepare('DELETE FROM holds WHERE expires<=?').run(now)
            return candidates
          } finally {
            ledger.exec('ROLLBACK')
          }
        } finally {
          db.close()
        }
      })
      if (page.length < 500) return deleted
      after = String(page[page.length - 1]!.sha)
    }
  } finally {
    index.close()
  }
}
