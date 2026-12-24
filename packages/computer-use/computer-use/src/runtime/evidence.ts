import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { EvidenceStep, EvidenceStore, Principal, Shot, ShotState } from '@agnes/cua-contract'

const day = 86400000
const maxRetainedBytes = 64 * 1024 * 1024
type Grant = {
  /** Monotonic history consent revision scoped to the session. */
  revision: number
  grantRevision: number
  readPixels: boolean
  historyScreenshots: boolean
  retentionMs?: number
  expiresAt?: number
  sensitive?: boolean
}
export interface EvidenceAuthority {
  /** Dedicated private Host database. The key must persist separately from it. */
  db: DatabaseSync
  key: Uint8Array
  retainedBytes?: number | undefined
  reserve?(owner: Principal, source: 'history' | 'reuse'): void
  now?(): number
  visible(owner: Principal): boolean
  authorize(owner: Principal, step: EvidenceStep): Grant | undefined
}
type Variant = 'thumb' | 'detail'
type Row = {
  id: string
  meta: Uint8Array
  state: ShotState
  expires: number
  consent: number
  pixels?: Uint8Array
}
type Binding = { marked?: boolean; step: EvidenceStep; at: number; mask: 'restricted-window-v1' }
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('EVIDENCE_UNAVAILABLE')
}
export function seal(key: Buffer, aad: string, data: Uint8Array) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad))
  return Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()])
}
export function unseal(key: Buffer, aad: string, bytes: Uint8Array) {
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  cipher.setAAD(Buffer.from(aad))
  cipher.setAuthTag(bytes.subarray(-16))
  const part = cipher.update(bytes.subarray(12, -16))
  try {
    return Buffer.concat([part, cipher.final()])
  } finally {
    part.fill(0)
  }
}
function principal({ actor, profile, session, lane, generation }: Principal) {
  check([actor, profile, session, lane, generation].every((x) => typeof x === 'string' && !!x))
  return Object.freeze({ actor, profile, session, lane, generation })
}
// Both variants share a single already masked, thumbnail-sized PNG. No raw
// screenshot, model artifact or path is accepted from the client.
function smallPng(bytes: Uint8Array) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 45 || bytes.length > 4194304) return false
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return (
    b.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452' &&
    [b.readUInt32BE(16), b.readUInt32BE(20)].every((n) => n > 0 && n <= 320)
  )
}

export function createDesktopEvidence(authority: EvidenceAuthority) {
  const { db, now = Date.now, retainedBytes = maxRetainedBytes } = authority
  check(Number.isSafeInteger(retainedBytes) && retainedBytes >= 0)
  const budget = Math.min(retainedBytes, maxRetainedBytes)
  check(authority.key.length === 32 && authority.key.some(Boolean))
  const key = Buffer.from(authority.key)
  function derive(...parts: unknown[]) {
    return createHmac('sha256', key).update(JSON.stringify(parts)).digest()
  }
  function scope(input: Principal) {
    const owner = principal(input)
    check(authority.visible(owner) === true)
    const session = derive('session', owner.actor, owner.profile, owner.session).toString('hex')
    const bucket = derive('scope', owner).toString('hex')
    return { owner, session, bucket, secret: derive('key', owner) }
  }
  type Scope = ReturnType<typeof scope>
  db.exec(`CREATE TABLE IF NOT EXISTS desktop_history (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, session TEXT NOT NULL,
    bucket TEXT NOT NULL, tool TEXT NOT NULL, slot TEXT NOT NULL, consent INTEGER NOT NULL,
    state TEXT NOT NULL, expires INTEGER NOT NULL, meta BLOB NOT NULL, pixels BLOB,
    UNIQUE(bucket,slot));
    CREATE INDEX IF NOT EXISTS desktop_history_tool ON desktop_history(bucket,tool,seq);
    CREATE INDEX IF NOT EXISTS desktop_history_session ON desktop_history(session,expires);
    CREATE TABLE IF NOT EXISTS desktop_denials (session TEXT PRIMARY KEY, revision INTEGER NOT NULL)`)
  // One private store spans all chats and lanes. Count the sealed pixels
  // (including any markers) once, even when both variants are requested.
  const retained =
    'SELECT coalesce(sum(length(pixels)),0) AS bytes FROM desktop_history WHERE pixels IS NOT NULL'
  const hasRoom = db.prepare(`SELECT 1 FROM (${retained}) WHERE bytes < ?`)
  function grant(s: Scope, step: EvidenceStep) {
    if (!authority.visible(s.owner)) return
    const g = authority.authorize(s.owner, structuredClone(step))
    if (
      !g ||
      g.grantRevision !== step.grantRevision ||
      !Number.isSafeInteger(g.revision) ||
      g.revision < 1 ||
      !Number.isSafeInteger(step.grantRevision) ||
      step.grantRevision < 1 ||
      g.historyScreenshots !== true ||
      g.readPixels !== true
    )
      return
    const floor = db.prepare('SELECT revision FROM desktop_denials WHERE session=?').get(s.session)
    if (floor && Number(floor.revision) >= g.revision) return
    const duration = g.retentionMs ?? day
    if (!Number.isSafeInteger(duration) || duration < 1) return
    return { ...g, duration: Math.min(duration, day) }
  }
  function decode(s: Scope, row: Row): Binding {
    const plain = unseal(s.secret, JSON.stringify([row.id, row.consent, row.expires]), row.meta)
    try {
      return JSON.parse(plain.toString())
    } finally {
      plain.fill(0)
    }
  }
  function state(s: Scope, row: Row, binding: Binding): ShotState {
    if (row.state !== 'available' && row.state !== 'pending') return row.state
    if (now() >= row.expires) return 'expired'
    const g = grant(s, binding.step)
    if (!g || g.revision !== row.consent || g.sensitive) return 'revoked'
    if (now() >= Math.min(binding.at + g.duration, g.expiresAt ?? Infinity)) return 'expired'
    if (row.state === 'pending' && now() - binding.at > 30000) return 'failed'
    return row.state
  }
  function clear(id: string, status: ShotState) {
    db.prepare(
      "UPDATE desktop_history SET state=?,pixels=NULL WHERE id=? AND state IN ('available','pending')",
    ).run(status, id)
  }
  function purge() {
    db.prepare(
      "UPDATE desktop_history SET state='expired',pixels=NULL WHERE expires<=? AND state IN ('available','pending')",
    ).run(now())
  }
  async function save(
    input: Principal,
    data: EvidenceStep,
    take: (checkConsent: () => void) => Promise<Uint8Array>,
    signal: AbortSignal,
    requested?: Shot,
    validate?: () => void,
    source: 'history' | 'reuse' = requested ? 'reuse' : 'history',
  ) {
    signal.throwIfAborted()
    const s = scope(input)
    const step: EvidenceStep & { markers?: unknown } = structuredClone(data)
    const markers = step.markers
    delete step.markers
    check(
      step.appIdentity &&
        step.targetDigest &&
        step.toolUseId &&
        step.operationId &&
        step.observation &&
        ['before', 'after', 'observation'].includes(step.phase) &&
        (step.phase === 'observation' || step.actionId),
    )
    const g = grant(s, step)
    const at = now()
    const expires = Math.min(
      at + (g?.duration ?? day),
      g?.expiresAt ?? Infinity,
      requested ? Date.parse(requested.expiresAt) : Infinity,
    )
    check(expires > at && Number.isSafeInteger(expires))
    const binding: Binding = { ...(markers ? { marked: true } : {}), step, at, mask: 'restricted-window-v1' }
    const id = requested?.id ?? randomUUID()
    const consent = g?.revision ?? 0
    const meta = seal(s.secret, JSON.stringify([id, consent, expires]), Buffer.from(JSON.stringify(binding)))
    const tool = derive('tool', s.bucket, step.toolUseId).toString('hex')
    const slot = derive('slot', tool, step.actionId ?? null, step.phase).toString('hex')
    const initial = !g ? 'not_authorized' : g.sensitive ? 'sensitive' : 'pending'
    purge()
    const written = db
      .prepare(`INSERT INTO desktop_history
      (id,session,bucket,tool,slot,consent,state,expires,meta) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(bucket,slot) DO NOTHING`)
      .run(id, s.session, s.bucket, tool, slot, consent, initial, expires, meta)
    if (!written.changes || initial !== 'pending') return
    let pixels: Uint8Array | undefined
    try {
      const checkConsent = () => {
        signal.throwIfAborted()
        const row = db.prepare('SELECT state FROM desktop_history WHERE id=?').get(id)
        check(
          row?.state === 'pending' &&
            state(s, { id, meta, expires, consent, state: 'pending' }, binding) === 'pending',
        )
        validate?.()
      }
      checkConsent()
      // Claim a write only for a unique, authorized slot. A full store
      // cannot start another capture. The exact size is known after sealing.
      if (!hasRoom.get(budget)) throw Error('RESOURCE_BUSY')
      authority.reserve?.(s.owner, source)
      pixels = await take(checkConsent)
      signal.throwIfAborted()
      const status = state(s, { id, meta, expires, consent, state: 'pending' }, binding)
      if (status !== 'pending') return clear(id, status)
      check(smallPng(pixels))
      // Geometry is stored alongside the masked PNG, never burned into it.
      // Clearing the pixel column also clears all marker coordinates.
      const body = markers ? Buffer.concat([Buffer.from(JSON.stringify(markers) + '\n'), pixels]) : pixels
      const blob = seal(s.secret, id, body)
      if (body !== pixels) body.fill(0)
      // Revalidate after asynchronous capture and sealing, immediately before
      // changing pending to available. A rejected frame never becomes readable.
      validate?.()
      signal.throwIfAborted()
      // Other connections can fill the store during capture. Publish atomically.
      const updated = db
        .prepare(`UPDATE desktop_history SET state='available',pixels=?
        WHERE id=? AND state='pending' AND expires>? AND (${retained})<=?`)
        .run(blob, id, now(), budget - blob.length)
      if (!updated.changes) clear(id, 'failed')
    } catch (error) {
      clear(id, 'failed')
      throw error
    } finally {
      pixels?.fill(0)
    }
  }
  function lookup(s: Scope, id: string, includeBytes: boolean) {
    const fields = includeBytes ? 'meta,id,state,expires,consent,pixels' : 'meta,id,state,expires,consent'
    const row = db
      .prepare('SELECT ' + fields + ' FROM desktop_history WHERE bucket=? AND id=?')
      .get(s.bucket, id) as Row | undefined
    check(row)
    const status = state(s, row, decode(s, row))
    if (status !== row.state) clear(id, status)
    check(status === 'available')
    return row
  }
  const tickets = new Map<string, { bucket: string; id: string; variant: Variant; until: number }>()
  function issue(owner: Principal, id: string, variant: Variant) {
    check(variant === 'thumb' || variant === 'detail')
    const s = scope(owner)
    const row = lookup(s, id, false)
    const time = now()
    for (const [token, t] of tickets) if (t.until <= time) tickets.delete(token)
    check(tickets.size < 128)
    const token = randomUUID()
    tickets.set(token, { bucket: s.bucket, id, variant, until: Math.min(row.expires, time + 5000) })
    return token
  }
  function redeem(owner: Principal, token: string, signal: AbortSignal) {
    const t = tickets.get(token)
    tickets.delete(token)
    signal.throwIfAborted()
    const s = scope(owner)
    check(t && t.bucket === s.bucket && t.until > now())
    const row = lookup(s, t.id, true)
    check(row.pixels)
    const plain = unseal(s.secret, t.id, row.pixels)
    let bytes = plain
    let markers: string | undefined
    try {
      if (decode(s, row).marked) {
        const offset = plain.indexOf(10)
        check(offset > 0 && offset <= 6144)
        if (t.variant === 'detail') markers = plain.subarray(0, offset).toString('base64url')
        bytes = plain.subarray(offset + 1)
        plain.fill(0, 0, offset + 1)
      }
      lookup(s, t.id, false)
      signal.throwIfAborted()
      check(t.until > now())
      return {
        bytes,
        variant: t.variant,
        markers,
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'image/png',
          'X-Content-Type-Options': 'nosniff',
        },
      }
    } catch (error) {
      plain.fill(0)
      throw error
    }
  }
  const store: Required<EvidenceStore> = {
    record: (owner, step, take, signal) => save(owner, step, take, signal),
    async append(owner, meta, bytes) {
      check(meta.session === owner.session && meta.state === 'available' && /^[0-9a-f-]{36}$/.test(meta.id))
      try {
        await save(owner, meta, async () => bytes, new AbortController().signal, meta)
      } finally {
        bytes.fill(0)
      }
    },
    async list(owner, toolUseId) {
      const s = scope(owner)
      const tool = derive('tool', s.bucket, toolUseId).toString('hex')
      const rows = db
        .prepare(
          'SELECT id,meta,state,expires,consent FROM desktop_history WHERE bucket=? AND tool=? ORDER BY seq',
        )
        .all(s.bucket, tool) as Row[]
      return rows.map((row) => {
        const bound = decode(s, row)
        const { operationId, actionId, phase, geometryRevision, grantRevision, observation } = bound.step
        check(bound.step.toolUseId === toolUseId)
        const status = state(s, row, bound)
        if (status !== row.state) clear(row.id, status)
        return {
          id: row.id,
          session: s.owner.session,
          toolUseId,
          operationId,
          ...(actionId ? { actionId } : {}),
          phase,
          geometryRevision,
          grantRevision,
          observation,
          state: status,
          ...(bound.marked && status === 'available' ? { marked: true } : {}),
          expiresAt: new Date(row.expires).toISOString(),
        }
      })
    },
    async fetch(owner, id, variant, signal) {
      signal.throwIfAborted()
      return redeem(owner, issue(owner, id, variant), signal).bytes
    },
    async invalidate(input, revision) {
      const owner = principal(input)
      const session = derive('session', owner.actor, owner.profile, owner.session).toString('hex')
      check(Number.isSafeInteger(revision) && revision >= 1)
      db.prepare(`INSERT INTO desktop_denials VALUES (?,?)
        ON CONFLICT(session) DO UPDATE SET revision=max(revision,excluded.revision)`).run(session, revision)
      db.prepare(`UPDATE desktop_history SET state='revoked', pixels=NULL
        WHERE session=? AND consent<=? AND state IN ('available','pending')`).run(session, revision)
    },
  }
  // Clear withdrawn grants without listing a record or decrypting any pixels.
  function sweep(owner: Principal, deleted: boolean) {
    const session = derive('session', owner.actor, owner.profile, owner.session).toString('hex')
    if (deleted) {
      db.prepare('DELETE FROM desktop_history WHERE session=?').run(session)
      return
    }
    const rows = db
      .prepare(
        "SELECT id,consent,expires,meta,bucket,state FROM desktop_history WHERE session=? AND state IN ('pending','available')",
      )
      .all(session) as (Row & { bucket: string })[]
    for (const row of rows) {
      const bucket = derive('scope', principal(owner)).toString('hex')
      if (bucket !== row.bucket) continue
      const s = { session, bucket, owner, secret: derive('key', principal(owner)) }
      const status = state(s, row, decode(s, row))
      if (status !== row.state) clear(row.id, status)
    }
  }
  function recordChecked(
    owner: Principal,
    step: EvidenceStep,
    take: Parameters<typeof save>[2],
    signal: AbortSignal,
    validate: () => void,
    source: 'history' | 'reuse' = 'history',
  ) {
    return save(owner, step, take, signal, undefined, validate, source)
  }
  function deliver(owner: Principal, id: string, variant: Variant, signal: AbortSignal) {
    return redeem(owner, issue(owner, id, variant), signal)
  }
  return {
    ...store,
    deliver,
    recordChecked,
    issue,
    redeem,
    purge,
    sweep,
    dispose: () => {
      tickets.clear()
      key.fill(0)
    },
  }
}

export type DesktopStore = ReturnType<typeof createDesktopEvidence>
