import { randomUUID } from 'node:crypto'
import { readlinkSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { CoreError, type LeaseClaim } from '@agnes/core'
import { defaultProcessIdentity } from './process-identity-default.js'

// A PID probe is meaningful only in the issuing kernel boot and PID namespace. An
// unavailable identity (including platforms without a boot identifier) falls back to TTL.
async function identifyWriterScope(): Promise<string | null> {
  const self = await defaultProcessIdentity(process.pid)
  if (self.state !== 'alive') return null
  const [os, boot] = self.startId.split(':')
  if (os === 'darwin') return `darwin:${boot}`
  if (os === 'linux') {
    try {
      return `linux:${boot}:${readlinkSync('/proc/self/ns/pid')}`
    } catch {
      return null
    }
  }
  return null
}
let writerScope: Promise<string | null> | undefined

async function writerIsDead(
  owner: { pid: number; scope: string } | undefined,
  scope: string | null,
): Promise<boolean> {
  if (
    !owner ||
    owner.scope !== scope ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0 ||
    owner.pid > 2147483647 ||
    owner.pid === process.pid
  )
    return false
  try {
    process.kill(owner.pid, 0)
    return (await defaultProcessIdentity(owner.pid)).state === 'dead'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

const instance = randomUUID()
type Lease = {
  run_id: string
  until: number
  ttl_ms: number
  generation: number
  pid: number | null
  scope: string | null
  token: string | null
  instance: string | null
}
type Probe = { scope: string | null; dead?: Lease }
const denied = () => new CoreError('E_WRITER_LEASE', 'writer lease not held')

export function writerLeases(
  db: DatabaseSync,
  clock: () => number,
  grants: { active: Map<string, string>; idle: string },
) {
  const lease = db.prepare(`SELECT l.*, o.pid, o.scope, t.token, t.instance FROM writer_claims l
    LEFT JOIN writer_claim_owners o USING(session_key,run_id) LEFT JOIN writer_claim_tokens t USING(session_key,run_id)
    WHERE l.session_key = ?`)
  const current = (key: string) => lease.get(key) as Lease | undefined
  const token = db.prepare('SELECT token FROM writer_claim_tokens WHERE session_key = ? AND run_id = ?')
  const stamp = db.prepare(
    'INSERT INTO writer_claim_tokens(session_key,run_id,instance,token) VALUES (?,?,?,?)',
  )
  const upsert =
    db.prepare(`INSERT INTO writer_claims(session_key,run_id,until,ttl_ms,generation) VALUES(?,?,?,?,1)
    ON CONFLICT(session_key) DO UPDATE SET run_id=excluded.run_id, until=excluded.until,
    ttl_ms=excluded.ttl_ms, generation=generation+?`)
  const renew = db.prepare('UPDATE writer_claims SET until=? WHERE session_key=?')
  const release = db.prepare('DELETE FROM writer_claims WHERE session_key=? AND run_id=?')
  const markIdle = db.prepare('UPDATE writer_claim_tokens SET token=? WHERE session_key=?')
  const owner = db.prepare('INSERT INTO writer_claim_owners(session_key,run_id,scope,pid) VALUES(?,?,?,?)')
  let scope: string | null = null
  function take(
    key: string,
    runId: string,
    ttl: number,
    id: string,
    takeover: boolean,
    ownerScope: string | null,
  ) {
    upsert.run(key, runId, clock() + ttl, ttl, Number(takeover))
    stamp.run(key, runId, instance, id)
    if (ownerScope !== null) owner.run(key, runId, ownerScope, process.pid)
    return id
  }
  function owns(key: string, runId: string) {
    return token.get(key, runId)?.token === (grants.active.get(key) ?? grants.idle)
  }
  return {
    async probe(key: string): Promise<Probe> {
      writerScope ??= identifyWriterScope().catch(() => null)
      scope = await writerScope
      const l = current(key)
      if (
        l &&
        l.until >= clock() &&
        l.pid !== null &&
        l.scope !== null &&
        (await writerIsDead({ pid: l.pid, scope: l.scope }, scope))
      )
        return { scope, dead: l }
      return { scope }
    },
    acquire(key: string, runId: string, ttl: number, probe: Probe) {
      const l = current(key)
      const same =
        l?.run_id === runId &&
        (l.instance
          ? l.instance === instance
          : l.pid === null || (l.scope === probe.scope && l.pid === process.pid))
      const dead = probe.dead
      if (
        l &&
        l.until >= clock() &&
        !same &&
        !(
          dead &&
          l.pid === dead.pid &&
          l.scope === dead.scope &&
          l.generation === dead.generation &&
          l.run_id === dead.run_id &&
          l.token === dead.token
        )
      )
        throw new CoreError('E_WRITER_LEASE', 'session held by another writer', { holder: l.run_id })
      return take(
        key,
        runId,
        ttl,
        same && l.token ? l.token : randomUUID(),
        !same,
        same && l.pid === null && l.until >= clock() ? null : probe.scope,
      )
    },
    hold(
      key: string,
      runId: string,
      claim: LeaseClaim | undefined,
      lastSeq: (key: string) => number,
      extend = false,
    ) {
      if (!owns(key, runId)) throw denied()
      const l = current(key)
      if (l && l.run_id !== runId) throw denied()
      if (l && l.until >= clock()) {
        if (extend || claim) renew.run(clock() + l.ttl_ms, key)
      } else {
        if (!claim || lastSeq(key) !== claim.expectedLastSeq) throw denied()
        take(key, runId, claim.ttlMs, grants.active.get(key) ?? grants.idle, false, scope)
      }
    },
    release(key: string, runId: string) {
      if (!owns(key, runId)) return false
      release.run(key, runId)
      // The adapter may reclaim its own idle row. No in-memory entry is needed after release.
      markIdle.run(grants.idle, key)
      return true
    },
  }
}
