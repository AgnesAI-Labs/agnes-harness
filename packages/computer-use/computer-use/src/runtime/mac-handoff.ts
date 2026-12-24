import { lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { digest } from '@agnes/cua'
import type { Call, Handoff } from '@agnes/cua-contract'
import type { PersistenceMetadataNamespace } from '@agnes/extension-api'
import { createDesktopHandoffs, type HandoffStore, type ResolveHandoff } from './handoffs.js'
import { directory, present } from './mac-files.js'

type Resume = (claim: Handoff, signal: AbortSignal, current: () => Promise<boolean>) => Promise<void>
type Ports = HandoffStore
type Revision = (call: Call, appIdentity: string) => number

// Connections in one Host can interrupt an in-flight rebind immediately.
// Across processes the durable revision remains the authority.
const waking = new Map<string, AbortController>()

function check(value: unknown): asserts value {
  if (!value) throw Error('STALE_HANDOFF')
}

function open(home: string) {
  directory(home)
  const dir = join(home, 'mac-handoffs')
  if (!present(dir)) mkdirSync(dir, { mode: 0o700 })
  check((directory(dir).mode & 0o077n) === 0n)
  const path = join(dir, 'state.sqlite')
  if (!present(path)) writeFileSync(path, '', { flag: 'wx', mode: 0o600 })
  const file = lstatSync(path)
  check(file.isFile() && file.nlink === 1 && file.uid === process.getuid?.() && !(file.mode & 0o7077))
  const db = new DatabaseSync(path)
  try {
    db.exec(`PRAGMA trusted_schema=OFF;
      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY, binding TEXT NOT NULL, grantRevision INTEGER NOT NULL, record TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS handoff_inputs (
        principal TEXT PRIMARY KEY, seq INTEGER NOT NULL
      ) STRICT`)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

type Principal = { org: string; actor: string; session: string; lane: string }
function principal(profile: string, { org, actor, session, lane }: Principal) {
  return digest([profile, org, actor, session, lane])
}

// The direct user event, unlike a tool ID or connection generation, survives
// a Host restart. No further computer access from this event after parking.
export function afterHandoff(home: string, profile: string, id: Principal, seq: number) {
  if (!present(join(home, 'mac-handoffs'))) return true
  const db = open(home)
  try {
    const row = db.prepare('SELECT seq FROM handoff_inputs WHERE principal=?').get(principal(profile, id))
    return !row || (typeof row.seq === 'number' && Number.isSafeInteger(seq) && seq > row.seq)
  } finally {
    db.close()
  }
}

const fields = [
  'id',
  'owner',
  'operationId',
  'appIdentity',
  'targetDigest',
  'continuationRef',
  'reason',
  'expiresAt',
  'cancelEpoch',
  'revision',
  'state',
]
function validate(h: Handoff) {
  check(h && Object.keys(h).length === fields.length && fields.every((k) => Object.hasOwn(h, k)))
  check(
    [h.id, h.appIdentity, h.operationId, h.targetDigest, h.continuationRef].every(
      (s) => typeof s === 'string' && s.trim() && s.length <= 512,
    ),
  )
  check(['login', 'verification', 'user_action'].includes(h.reason))
  check(
    Number.isSafeInteger(h.revision) &&
      h.revision > 0 &&
      Number.isSafeInteger(h.cancelEpoch) &&
      h.cancelEpoch >= 0,
  )
  check(typeof h.expiresAt === 'string' && new Date(h.expiresAt).toISOString() === h.expiresAt)
}

// revision must be monotonic across revoke/regrant and plugin retirement.
// No live references, inputs, approvals or callback functions survive a restart.
export function createMacHandoffs(
  home: string,
  revision: Revision,
  now = Date.now,
  source?: { org: string; seq(tool: string): number | undefined },
) {
  const db = open(home)
  const read = db.prepare('SELECT * FROM handoffs WHERE id=?')
  const save = db.prepare(`INSERT INTO handoffs VALUES (?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET record=excluded.record`)
  const lifetime = new AbortController()
  function wakeKey(h: Handoff) {
    return digest([home, h.owner, h.id, h.continuationRef])
  }
  function forCall(call: Call) {
    const { rootId, definitionFingerprint, permissionMode } = call
    check(rootId && definitionFingerprint && (permissionMode === 'step' || permissionMode === 'app'))
    const binding = digest({ rootId, definitionFingerprint, permissionMode })
    let invalidate: AbortController | undefined
    const store: PersistenceMetadataNamespace = {
      transaction(fn) {
        db.exec('BEGIN IMMEDIATE')
        try {
          const result = fn()
          db.exec('COMMIT')
          const interrupted = invalidate
          invalidate = undefined
          interrupted?.abort()
          return result
        } catch (error) {
          invalidate = undefined
          if (db.isTransaction) db.exec('ROLLBACK')
          throw error
        }
      },
      get(key) {
        const row = read.get(key)
        if (!row) return
        check(row.binding === binding && typeof row.record === 'string')
        const h: Handoff = JSON.parse(row.record)
        validate(h)
        if (
          ['waiting_for_user', 'paused', 'resuming'].includes(h.state) &&
          (row.grantRevision !== revision(call, h.appIdentity) || !row.grantRevision)
        ) {
          const revoked: Handoff = {
            ...h,
            state: 'revoked',
            revision: h.revision + 1,
            cancelEpoch: h.cancelEpoch + 1,
          }
          store.set(key, revoked)
          return revoked
        }
        return h
      },
      set(key, value) {
        const h = value as Handoff
        validate(h)
        const grant = h.revision === 1 ? revision(call, h.appIdentity) : read.get(key)?.grantRevision
        check(typeof grant === 'number' && Number.isSafeInteger(grant) && grant > 0)
        if (source && h.revision === 1) {
          const seq = source.seq(call.toolUseId)
          check(typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0)
          const result = db
            .prepare(`INSERT INTO handoff_inputs VALUES (?,?)
            ON CONFLICT(principal) DO UPDATE SET seq=excluded.seq WHERE seq < excluded.seq`)
            .run(principal(call.profile, { ...call, org: source.org }), seq)
          check(result.changes === 1)
        }
        save.run(key, binding, grant, JSON.stringify(h))
        if (['revoked', 'expired', 'cancelled', 'paused'].includes(h.state))
          invalidate = waking.get(wakeKey(h))
      },
      entries() {
        throw Error('UNSUPPORTED')
      },
      delete() {
        throw Error('UNSUPPORTED')
      },
    }
    return createDesktopHandoffs(store, now)
  }

  const ports: Ports = {
    async park(call, h, signal) {
      validate(h)
      check(Date.parse(h.expiresAt) <= now() + 30 * 60_000)
      return forCall(call).park(call, h, signal)
    },
    async loadHandoff(call, id) {
      return forCall(call).loadHandoff(call, id)
    },
    async advance(call, id, rev, epoch, to) {
      // Do not yield between a pause request and its compare-and-swap.
      return forCall(call).advance(call, id, rev, epoch, to)
    },
  }
  function resolver(call: Call, resume: Resume): ResolveHandoff {
    const ctx = structuredClone(call)
    return forCall(ctx).resolver(ctx, async (claim, signal) => {
      const remaining = Date.parse(claim.expiresAt) - now()
      if (remaining <= 0) return
      const stop = new AbortController()
      const abort = AbortSignal.any([
        signal,
        stop.signal,
        lifetime.signal,
        AbortSignal.timeout(Math.min(remaining, 2147483647)),
      ])
      const key = wakeKey(claim)
      waking.set(key, stop)
      // Recheck after each asynchronous rebind, before asking Core to wake a live turn.
      async function current() {
        if (abort.aborted) return false
        const h = await ports.loadHandoff(ctx, claim.id)
        return (
          !abort.aborted &&
          h.state === 'resuming' &&
          h.revision === claim.revision &&
          h.cancelEpoch === ctx.cancelEpoch
        )
      }
      try {
        if ((await current()) && !abort.aborted) await resume(claim, abort, current)
      } finally {
        if (waking.get(key) === stop) waking.delete(key)
      }
    })
  }
  return {
    ...ports,
    resolver,
    extend(call: Call, h: Handoff) {
      return forCall(call).extend(call, h)
    },
    close() {
      lifetime.abort()
      if (db.isOpen) db.close()
    },
  }
}
