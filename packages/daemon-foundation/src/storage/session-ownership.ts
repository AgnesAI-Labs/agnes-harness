import { types as utilTypes } from 'node:util'
import { archivedPreference, requireArchivePrincipal } from './session-archive.js'
import type { TableHandle } from './table.js'

const MAX_IDENTITY_LENGTH = 512

export type ActiveSessionPrincipal = Readonly<{ active: true; principalId: string }>
/**
 * Who made a session's first reservation, when the server could prove it: `bundled-app` for the release-granted bundled
 * application's verified connection. Absent for every other creator, and for any session reserved before this was kept.
 */
export type SessionCreator = 'bundled-app' | 'handoff'

/** Private server-owned binding. Both values come from authenticated server state, never payloads. */
export interface SessionPrincipalOwnership {
  /**
   * Reserves a new session for `principalId`. `creator` is written with the first reservation only, in the same
   * transaction; a replay of the reservation keeps whatever the first one recorded, and never adds a creator to it.
   */
  bindNew(sessionId: string, principalId: string, creator?: SessionCreator): boolean
  /** The creator the session's first reservation recorded, whatever its state; undefined when none was. */
  creator(sessionId: string): SessionCreator | undefined
  ownsNewReservation(sessionId: string, principalId: string): boolean
  activateNew(sessionId: string, principalId: string): boolean
  /**
   * Returns this principal's active reservation, new or fork, to pending: for a create or fork that
   * activated it so the session could start, and then failed. The key is left reserved, not reachable,
   * and the same request can finish it.
   */
  withdraw(sessionId: string, principalId: string): boolean
  inherit(parentSessionId: string, childSessionId: string, principalId: string, boundarySeq: number): boolean
  activateFork(
    parentSessionId: string,
    childSessionId: string,
    principalId: string,
    boundarySeq: number,
  ): boolean
  resolve(sessionId: string): ActiveSessionPrincipal | undefined
  /** Fork parent and boundary ledger seq of an active forked session; callers scope by principal first. */
  lineage(sessionId: string): ForkLineage | undefined
  activeSessionIds(principalId: string): readonly string[]
  /** Recheck untrusted candidates without relaxing validation of active rows outside the page. */
  activePageIds?(principalId: string, candidates: readonly string[]): readonly string[]
}

export type ForkLineage = Readonly<{ parent: string; forkAt: number }>
type ReservationKind = 'new' | 'fork'
type ReservationState = 'pending' | 'active'
type OwnershipRow = {
  principal_id: unknown
  reservation_kind: unknown
  reservation_state: unknown
  parent_session_id: unknown
  boundary_seq: unknown
}
type Reservation = Readonly<{
  principalId: string
  kind: ReservationKind
  state: ReservationState
  parentSessionId?: string
  boundarySeq?: number
}>

function validIdentity(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_IDENTITY_LENGTH &&
    value === value.normalize('NFC') &&
    ![...value].some((character) => {
      const code = character.codePointAt(0) ?? 0
      return code <= 0x1f || code === 0x7f
    })
  )
}

function printableId(column: 'session_id' | 'parent_session_id'): string {
  return `typeof(${column}) = 'text' AND length(${column}) BETWEEN 1 AND ${MAX_IDENTITY_LENGTH}
          AND instr(${column}, char(0)) = 0 AND ${column} NOT GLOB '*[^ -~]*'`
}

// Only provably valid rows may skip decoding; SQL NULL must also enter the exception index.
const ACTIVE_EXCEPTION = `reservation_state = 'active' AND (
  ${printableId('session_id')} AND (
    (reservation_kind = 'new' AND parent_session_id IS NULL AND boundary_seq IS NULL) OR
    (reservation_kind = 'fork' AND ${printableId('parent_session_id')}
      AND typeof(boundary_seq) = 'integer' AND boundary_seq BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER})
  )
) IS NOT TRUE`

function unavailable(): Error {
  return new Error('session principal ownership unavailable')
}

const isCreator = (value: unknown): value is SessionCreator => value === 'bundled-app' || value === 'handoff'

/** Durable insert-only ownership. Existing rows can be read or inherited, never reassigned to another principal. */
export class SessionPrincipalOwnershipIndex implements SessionPrincipalOwnership {
  private readonly table: TableHandle

  constructor(capability: TableHandle) {
    try {
      if (!capability || typeof capability !== 'object' || utilTypes.isProxy(capability)) throw unavailable()
      const descriptors = Object.getOwnPropertyDescriptors(capability)
      const method = (name: 'exec' | 'get' | 'all' | 'transaction') => {
        const value = descriptors[name]?.value
        if (typeof value !== 'function' || utilTypes.isProxy(value)) throw unavailable()
        return value.bind(capability)
      }
      this.table = Object.freeze({
        exec: method('exec'),
        get: method('get'),
        all: method('all'),
        transaction: method('transaction'),
      }) as TableHandle
      this.table.exec(
        `CREATE TABLE IF NOT EXISTS session_principal_ownership (
          session_id TEXT PRIMARY KEY,
          principal_id TEXT NOT NULL,
          reservation_kind TEXT NOT NULL,
          reservation_state TEXT NOT NULL,
          parent_session_id TEXT,
          boundary_seq INTEGER
        )`,
      )
      this.table.exec(`CREATE INDEX IF NOT EXISTS session_principal_active_exceptions
        ON session_principal_ownership(principal_id) WHERE ${ACTIVE_EXCEPTION}`)
      this.table.exec(`CREATE VIEW IF NOT EXISTS context_active_owners AS
        SELECT session_id, principal_id, parent_session_id, boundary_seq FROM session_principal_ownership
        WHERE reservation_state = 'active' AND
          ((reservation_kind = 'new' AND parent_session_id IS NULL AND boundary_seq IS NULL) OR
           (reservation_kind = 'fork' AND parent_session_id IS NOT NULL AND boundary_seq >= 1))`)
      // A side table, so a database written before creators were kept needs no migration: its sessions have none.
      this.table.exec(
        `CREATE TABLE IF NOT EXISTS session_principal_creator (
          session_id TEXT PRIMARY KEY,
          creator TEXT NOT NULL
        )`,
      )
    } catch {
      throw unavailable()
    }
  }

  bindNew(sessionId: string, principalId: string, creator?: SessionCreator): boolean {
    if (!validIdentity(sessionId) || !validIdentity(principalId)) return false
    if (creator !== undefined && !isCreator(creator)) return false
    try {
      return this.table.transaction(() => {
        const current = this.read(sessionId)
        if (current !== undefined) return current.principalId === principalId && current.kind === 'new'
        this.table.exec(
          `INSERT INTO session_principal_ownership
           (session_id, principal_id, reservation_kind, reservation_state, parent_session_id, boundary_seq)
           VALUES (?, ?, 'new', 'pending', NULL, NULL)`,
          [sessionId, principalId],
        )
        if (creator)
          this.table.exec('INSERT INTO session_principal_creator (session_id, creator) VALUES (?, ?)', [
            sessionId,
            creator,
          ])
        return true
      })
    } catch {
      throw unavailable()
    }
  }

  creator(sessionId: string): SessionCreator | undefined {
    if (!validIdentity(sessionId)) return undefined
    try {
      const row = this.table.get<{ creator: unknown }>(
        'SELECT creator FROM session_principal_creator WHERE session_id = ?',
        [sessionId],
      )
      return isCreator(row?.creator) ? row.creator : undefined
    } catch {
      throw unavailable()
    }
  }

  ownsNewReservation(sessionId: string, principalId: string): boolean {
    if (!validIdentity(sessionId) || !validIdentity(principalId)) return false
    try {
      const current = this.read(sessionId)
      return current?.principalId === principalId && current.kind === 'new'
    } catch {
      throw unavailable()
    }
  }

  activateNew(sessionId: string, principalId: string): boolean {
    return this.activate({ sessionId, principalId, kind: 'new' })
  }

  withdraw(sessionId: string, principalId: string): boolean {
    if (!validIdentity(sessionId) || !validIdentity(principalId)) return false
    try {
      return this.table.transaction(() => {
        const current = this.read(sessionId)
        if (current?.principalId !== principalId) return false
        if (current.state === 'pending') return true
        this.table.exec(
          "UPDATE session_principal_ownership SET reservation_state = 'pending' WHERE session_id = ? AND reservation_state = 'active'",
          [sessionId],
        )
        return this.read(sessionId)?.state === 'pending'
      })
    } catch {
      throw unavailable()
    }
  }

  inherit(
    parentSessionId: string,
    childSessionId: string,
    principalId: string,
    boundarySeq: number,
  ): boolean {
    if (
      !validIdentity(parentSessionId) ||
      !validIdentity(childSessionId) ||
      !validIdentity(principalId) ||
      parentSessionId === childSessionId ||
      !Number.isSafeInteger(boundarySeq) ||
      boundarySeq < 1
    )
      return false
    try {
      return this.table.transaction(() => {
        const parent = this.read(parentSessionId)
        if (parent?.principalId !== principalId || parent.state !== 'active') return false
        const childOwner = this.read(childSessionId)
        if (childOwner !== undefined)
          return (
            childOwner.principalId === principalId &&
            childOwner.kind === 'fork' &&
            childOwner.parentSessionId === parentSessionId &&
            childOwner.boundarySeq === boundarySeq
          )
        this.table.exec(
          `INSERT INTO session_principal_ownership
           (session_id, principal_id, reservation_kind, reservation_state, parent_session_id, boundary_seq)
           VALUES (?, ?, 'fork', 'pending', ?, ?)`,
          [childSessionId, principalId, parentSessionId, boundarySeq],
        )
        return true
      })
    } catch {
      throw unavailable()
    }
  }

  activateFork(
    parentSessionId: string,
    childSessionId: string,
    principalId: string,
    boundarySeq: number,
  ): boolean {
    if (!validIdentity(parentSessionId) || !Number.isSafeInteger(boundarySeq) || boundarySeq < 1) return false
    return this.activate({
      sessionId: childSessionId,
      principalId,
      kind: 'fork',
      parentSessionId,
      boundarySeq,
    })
  }

  resolve(sessionId: string): ActiveSessionPrincipal | undefined {
    if (!validIdentity(sessionId)) return undefined
    try {
      const reservation = this.read(sessionId)
      return reservation?.state === 'active'
        ? Object.freeze({ active: true, principalId: reservation.principalId })
        : undefined
    } catch {
      throw unavailable()
    }
  }

  lineage(sessionId: string): ForkLineage | undefined {
    if (!validIdentity(sessionId)) return undefined
    try {
      const r = this.read(sessionId)
      return r?.state === 'active' && r.kind === 'fork'
        ? Object.freeze({ parent: r.parentSessionId!, forkAt: r.boundarySeq! })
        : undefined
    } catch {
      throw unavailable()
    }
  }

  activeSessionIds(principalId: string): readonly string[] {
    if (!validIdentity(principalId)) return []
    try {
      return Object.freeze(
        this.table
          .all<OwnershipRow & { session_id: unknown }>(
            `SELECT session_id, principal_id, reservation_kind, reservation_state,
                    parent_session_id, boundary_seq FROM session_principal_ownership
             WHERE principal_id = ? AND reservation_state = 'active' ORDER BY session_id`,
            [principalId],
          )
          .map((row) => this.activeRowId(row, principalId)),
      )
    } catch {
      throw unavailable()
    }
  }

  activePageIds(principalId: string, candidates: readonly string[]): readonly string[] {
    if (!validIdentity(principalId)) return []
    try {
      const ids = new Set(candidates.filter(validIdentity))
      // The 500-row page limit plus one lookahead row.
      if (ids.size > 501 || /[^ -~]/.test(principalId))
        return Object.freeze(this.activeSessionIds(principalId).filter((id) => ids.has(id)))
      return this.readActivePageIds(principalId, ids, false)
    } catch {
      throw unavailable()
    }
  }

  /**
   * Built-in shared SQLite only. Omit candidates for the code-unit listing fallback, or pass the
   * selected keys (including the lookahead and any cursor key to publish) for a fresh recheck.
   * The results are a set of keys. Derive ordering and the cursor in the listing layer.
   */
  activeArchivedSessionIds(principalId: string, candidates?: readonly string[]): readonly string[] {
    requireArchivePrincipal(principalId)
    if (!validIdentity(principalId)) return []
    try {
      const ids = candidates && new Set(candidates.filter(validIdentity))
      return this.readActivePageIds(principalId, ids, true)
    } catch {
      throw unavailable()
    }
  }

  private readActivePageIds(
    principalId: string,
    ids: ReadonlySet<string> | undefined,
    archivedOnly: boolean,
  ): readonly string[] {
    // A large explicit candidate set still seeks only its own keys, within SQLite's bind limit.
    const list = ids && ids.size > 501 ? 'SELECT value FROM json_each(?)' : undefined
    const keys = ids ? ` AND session_id IN (${list ?? (Array(ids.size).fill('?').join(', ') || 'NULL')})` : ''
    const values = ids ? (list ? [JSON.stringify([...ids])] : [...ids]) : []
    // Keep the principal predicate on bounded archive checks from driving a scan of all its keys.
    const owner = archivedOnly && ids ? '(principal_id = ?) IS TRUE' : 'principal_id = ?'
    const archived = archivedOnly
      ? ` AND ${archivedPreference('session_principal_ownership.session_id')}`
      : ''
    // A single read snapshot also validates exceptional ownership rows outside the selected keys.
    const rows = this.table.all<OwnershipRow & { session_id: unknown; exception: number }>(
      `SELECT session_id, principal_id, reservation_kind, reservation_state,
              parent_session_id, boundary_seq, 0 AS exception
       FROM session_principal_ownership
       WHERE ${owner} AND reservation_state = 'active'${keys}${archived}
       UNION ALL
       SELECT session_id, principal_id, reservation_kind, reservation_state,
              parent_session_id, boundary_seq, 1 AS exception
       FROM session_principal_ownership INDEXED BY session_principal_active_exceptions
       WHERE principal_id = ? AND ${ACTIVE_EXCEPTION}`,
      [principalId, ...values, principalId],
    )
    const page: string[] = []
    for (const row of rows) {
      const id = this.activeRowId(row, principalId)
      if (row.exception === 1) continue
      if (row.exception !== 0 || (ids && !ids.has(id))) throw unavailable()
      page.push(id)
    }
    return Object.freeze(page)
  }

  private activeRowId(row: OwnershipRow & { session_id: unknown }, principalId: string): string {
    if (!validIdentity(row.session_id)) throw unavailable()
    const reservation = this.decode(row)
    if (reservation.principalId !== principalId || reservation.state !== 'active') throw unavailable()
    return row.session_id
  }

  private activate(input: {
    sessionId: string
    principalId: string
    kind: ReservationKind
    parentSessionId?: string
    boundarySeq?: number
  }): boolean {
    if (!validIdentity(input.sessionId) || !validIdentity(input.principalId)) return false
    try {
      return this.table.transaction(() => {
        const current = this.read(input.sessionId)
        if (
          !current ||
          current.principalId !== input.principalId ||
          current.kind !== input.kind ||
          current.parentSessionId !== input.parentSessionId ||
          current.boundarySeq !== input.boundarySeq
        )
          return false
        if (current.state === 'active') return true
        this.table.exec(
          "UPDATE session_principal_ownership SET reservation_state = 'active' WHERE session_id = ? AND reservation_state = 'pending'",
          [input.sessionId],
        )
        return this.read(input.sessionId)?.state === 'active'
      })
    } catch {
      throw unavailable()
    }
  }

  private read(sessionId: string): Reservation | undefined {
    const row = this.table.get<OwnershipRow>(
      `SELECT principal_id, reservation_kind, reservation_state, parent_session_id, boundary_seq
       FROM session_principal_ownership WHERE session_id = ?`,
      [sessionId],
    )
    if (!row) return undefined
    return this.decode(row)
  }

  private decode(row: OwnershipRow): Reservation {
    if (
      !validIdentity(row.principal_id) ||
      (row.reservation_kind !== 'new' && row.reservation_kind !== 'fork') ||
      (row.reservation_state !== 'pending' && row.reservation_state !== 'active')
    )
      throw unavailable()
    if (row.reservation_kind === 'new') {
      if (row.parent_session_id !== null || row.boundary_seq !== null) throw unavailable()
      return { principalId: row.principal_id, kind: 'new', state: row.reservation_state }
    }
    if (
      !validIdentity(row.parent_session_id) ||
      !Number.isSafeInteger(row.boundary_seq) ||
      (row.boundary_seq as number) < 1
    )
      throw unavailable()
    return {
      principalId: row.principal_id,
      kind: 'fork',
      state: row.reservation_state,
      parentSessionId: row.parent_session_id,
      boundarySeq: row.boundary_seq as number,
    }
  }
}

/** Embedded/local form with the same insert-only semantics. */
export class MemorySessionPrincipalOwnership implements SessionPrincipalOwnership {
  private readonly owners = new Map<string, Reservation>()
  private readonly creators = new Map<string, SessionCreator>()

  bindNew(sessionId: string, principalId: string, creator?: SessionCreator): boolean {
    if (!validIdentity(sessionId) || !validIdentity(principalId)) return false
    if (creator !== undefined && !isCreator(creator)) return false
    const current = this.owners.get(sessionId)
    if (current !== undefined) return current.principalId === principalId && current.kind === 'new'
    this.owners.set(sessionId, { principalId, kind: 'new', state: 'pending' })
    if (creator) this.creators.set(sessionId, creator)
    return true
  }

  creator(sessionId: string): SessionCreator | undefined {
    return validIdentity(sessionId) ? this.creators.get(sessionId) : undefined
  }

  ownsNewReservation(sessionId: string, principalId: string): boolean {
    if (!validIdentity(sessionId) || !validIdentity(principalId)) return false
    const current = this.owners.get(sessionId)
    return current?.principalId === principalId && current.kind === 'new'
  }

  activateNew(sessionId: string, principalId: string): boolean {
    return this.activate({ sessionId, principalId, kind: 'new' })
  }

  withdraw(sessionId: string, principalId: string): boolean {
    if (!validIdentity(sessionId) || !validIdentity(principalId)) return false
    const current = this.owners.get(sessionId)
    if (current?.principalId !== principalId) return false
    this.owners.set(sessionId, { ...current, state: 'pending' })
    return true
  }

  inherit(
    parentSessionId: string,
    childSessionId: string,
    principalId: string,
    boundarySeq: number,
  ): boolean {
    if (
      !validIdentity(parentSessionId) ||
      !validIdentity(childSessionId) ||
      !validIdentity(principalId) ||
      parentSessionId === childSessionId ||
      !Number.isSafeInteger(boundarySeq) ||
      boundarySeq < 1 ||
      this.owners.get(parentSessionId)?.principalId !== principalId ||
      this.owners.get(parentSessionId)?.state !== 'active'
    )
      return false
    const childOwner = this.owners.get(childSessionId)
    if (childOwner !== undefined)
      return (
        childOwner.principalId === principalId &&
        childOwner.kind === 'fork' &&
        childOwner.parentSessionId === parentSessionId &&
        childOwner.boundarySeq === boundarySeq
      )
    this.owners.set(childSessionId, {
      principalId,
      kind: 'fork',
      state: 'pending',
      parentSessionId,
      boundarySeq,
    })
    return true
  }

  activateFork(
    parentSessionId: string,
    childSessionId: string,
    principalId: string,
    boundarySeq: number,
  ): boolean {
    if (!validIdentity(parentSessionId) || !Number.isSafeInteger(boundarySeq) || boundarySeq < 1) return false
    return this.activate({
      sessionId: childSessionId,
      principalId,
      kind: 'fork',
      parentSessionId,
      boundarySeq,
    })
  }

  resolve(sessionId: string): ActiveSessionPrincipal | undefined {
    if (!validIdentity(sessionId)) return undefined
    const reservation = this.owners.get(sessionId)
    return reservation?.state === 'active'
      ? Object.freeze({ active: true, principalId: reservation.principalId })
      : undefined
  }

  lineage(sessionId: string): ForkLineage | undefined {
    const r = validIdentity(sessionId) ? this.owners.get(sessionId) : undefined
    return r?.state === 'active' && r.kind === 'fork'
      ? Object.freeze({ parent: r.parentSessionId!, forkAt: r.boundarySeq! })
      : undefined
  }

  activeSessionIds(principalId: string): readonly string[] {
    if (!validIdentity(principalId)) return []
    return Object.freeze(
      [...this.owners.entries()]
        .filter(
          ([, reservation]) => reservation.principalId === principalId && reservation.state === 'active',
        )
        .map(([sessionId]) => sessionId)
        .sort(),
    )
  }

  private activate(input: {
    sessionId: string
    principalId: string
    kind: ReservationKind
    parentSessionId?: string
    boundarySeq?: number
  }): boolean {
    if (!validIdentity(input.sessionId) || !validIdentity(input.principalId)) return false
    const current = this.owners.get(input.sessionId)
    if (
      !current ||
      current.principalId !== input.principalId ||
      current.kind !== input.kind ||
      current.parentSessionId !== input.parentSessionId ||
      current.boundarySeq !== input.boundarySeq
    )
      return false
    this.owners.set(input.sessionId, { ...current, state: 'active' })
    return true
  }
}
