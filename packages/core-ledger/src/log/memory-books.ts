import { CoreError, type Event, type Seq, type SessionKey } from '@agnes/core-common/types'
import { MemoryStorageBase } from './memory-storage-base.js'
import {
  type IntegrityMetadata,
  type IntegrityRow,
  type LeaseClaim,
  RegisterMap,
  type RegisterRow,
  registerKey,
} from './storage.js'

type Book = {
  events: Event[]
  integrity: Map<Seq, IntegrityMetadata>
  registers: RegisterMap
  /** Whether a durable session row would already exist for this key. */
  opened?: true
  // The claim's own `ttlMs` travels with the lease: renewal resets the full term, so without it
  // `renew()` could only ever preserve the time already remaining and the lease would still lapse
  // while its holder is alive and renewing on schedule.
  // Explicitly `| undefined`: releasing a lease writes undefined back, which the repo's
  // exactOptionalPropertyTypes setting does not allow for a merely optional property.
  lease?: { runId: string; until: number; ttlMs: number } | undefined
  parent?: { key: SessionKey; boundarySeq: Seq }
  /** Program-counter cells written as cells, by lane. A child never sees its parent's. */
  opCells?: Map<string, RegisterRow>
}

export abstract class MemoryBooks extends MemoryStorageBase {
  protected readonly books = new Map<SessionKey, Book>()
  protected integrityRowsOf(key: SessionKey): IntegrityRow[] | undefined {
    const b = this.books.get(key)
    return b && this.prefixedIntegrity(key, b)
  }

  protected book(key: SessionKey): Book {
    let b = this.books.get(key)
    if (!b) {
      b = {
        events: [],
        integrity: new Map(),
        registers: new RegisterMap(),
      }
      this.books.set(key, b)
    }
    return b
  }

  protected assertLease(b: Book, runId: string): void {
    if (!b.lease || b.lease.runId !== runId || b.lease.until < this.clock())
      throw new CoreError('E_WRITER_LEASE', 'writer lease not held', {
        expected: b.lease?.runId ?? null,
        actual: runId,
      })
  }

  /** Holds the lease for a write: extends a held one, or takes back a lapsed or missing one. */
  protected holdLease(b: Book, runId: string, claim: LeaseClaim | undefined): void {
    let ttlMs = b.lease?.ttlMs
    try {
      this.assertLease(b, runId)
    } catch (error) {
      if (!claim || (b.lease && b.lease.runId !== runId) || this.lastSeq(b) !== claim.expectedLastSeq)
        throw error
      ttlMs = claim.ttlMs
    }
    if (claim && ttlMs !== undefined) b.lease = { runId, until: this.clock() + ttlMs, ttlMs }
  }

  protected lastSeq(b: Book): Seq {
    if (b.events.length) return (b.events[b.events.length - 1] as Event).seq
    // An empty child ledger still starts numbering after the boundary it forked at.
    return b.parent?.boundarySeq ?? 0
  }

  // A child ledger stores no copy of its parent's rows; the parent prefix is spliced onto the read
  // path instead, which is sound because the prefix is append-only below the boundary.
  protected prefixed(b: Book): Event[] {
    if (!b.parent) return b.events
    const boundarySeq = b.parent.boundarySeq
    const p = this.book(b.parent.key)
    return [...this.prefixed(p).filter((e) => e.seq <= boundarySeq), ...b.events]
  }

  protected prefixedIntegrity(key: SessionKey, b: Book): IntegrityRow[] {
    const own = b.events.map((event) => ({
      sessionKey: key,
      event,
      integrity: b.integrity.get(event.seq) ?? null,
    }))
    if (!b.parent) return own
    const boundarySeq = b.parent.boundarySeq
    return [
      ...this.prefixedIntegrity(b.parent.key, this.book(b.parent.key)).filter(
        (row) => row.event.seq <= boundarySeq,
      ),
      ...own,
    ]
  }

  /**
   * The register cells a reader of this book sees. A child ledger holds only its own rows, so its
   * view is folded from the spliced read path: the parent chain up to the fork boundary, then the
   * child's own rows on top. The fold is replayed rather than copied off the parent's live map,
   * which would leak cells the parent wrote after the fork, and it applies tombstones from either
   * side in seq order. A root book has no prefix, so its incrementally maintained map is the view.
   */
  protected registerView(b: Book): RegisterMap {
    if (!b.parent) return b.registers
    const view = new RegisterMap()
    for (const e of this.prefixed(b)) {
      if (e.register) view.apply({ register: e.register, key: registerKey(e), seq: e.seq, data: e.data })
    }
    for (const row of b.opCells?.values() ?? []) view.apply(row)
    return view
  }

  /** Writes one program-counter cell of this book only; a child's view folds its own cells alone. */
  protected setOpCell(b: Book, row: RegisterRow): void {
    b.opCells ??= new Map()
    if (row.data === null) b.opCells.delete(row.key)
    else b.opCells.set(row.key, row)
    b.registers.apply(row)
  }
}
