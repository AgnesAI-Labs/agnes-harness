import {
  type Clock,
  CoreError,
  type Event,
  type EventInput,
  type IdMinter,
  type PreparedEvent,
  type Seq,
  type SessionKey,
} from '@agnes/core-common/types'
import { describeValidationErrors, validateOpState } from '@agnes/protocol'
import { classifyAppend } from './context-session.js'
import { withoutInlineMarkers } from './delivery-marker.js'
import { forkChecks } from './fork-seed.js'
import type { FullVerifyReport } from './history-verification.js'
import type { SessionLogImpl } from './session-log.js'
import type { IntegrityCommit, OpWrite, StorageAdapter } from './storage.js'
import { bindBatchParents, prepareEvents } from './validate.js'

export type AppendOptions = {
  contextAuthority?: object

  /** Internal per-invocation writer claim, never serialized or exposed to extensions. */
  backgroundAuthority?: object
  /** Cancellation discards optional rule notifications while preserving settled effects and row indices. */
  reminderSignal?: AbortSignal
  /** Backend command authority recheck after queued writes, immediately before storage commit. */
  beforeCommit?: () => void | Promise<void>
  /** Synchronous authority fence after async rechecks, with no await before commit admission. */
  commitCheck?: () => void

  expectedRegisterSeq?: { register: string; key: string; seq: Seq | null }
  refineCaller?: boolean
  /** The program counter of one lane, committed as a register cell at the seq of the batch's last row. */
  opState?: OpWrite
  opStateAt?: (firstSeq: Seq) => OpWrite
  /** Zero-based [child, parent] pairs resolved against this append's assigned sequence range. */
  batchParents?: readonly (readonly [number, number])[]
  /** Refuse a pending evidence write when the caller already holds its own writer lock. */
  beforeFullVerify?: 'allow' | 'refuse'
}

/** What one committed batch carried besides its rows. */
export type AppendedExtra = {
  /** One entry per event; implementers may ignore it. */
  integrity?: readonly IntegrityCommit[]
  /** The program-counter cell this batch wrote, when it wrote one. */
  op?: OpWrite
}

/** Injectable timer pair, so lease renewal can be driven by hand in tests. */
export type Timers = {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export type OpenLogOptions = {
  contextPipeline?: import('@agnes/core-common/context-pipeline').ContextPipelinePins
  /** Creation batch required for a new v2 ledger (or matching delegated shell). */
  contextStart?: EventInput[]
  contextCreationCheck?: () => void

  storage: StorageAdapter
  key: SessionKey
  writerRunId: string
  ttlMs: number
  ids: IdMinter
  clock: Clock
  timers?: Timers
  /** `op` is the program-counter cell the batch will write, when it writes one. */
  relationCheck?: (
    events: PreparedEvent[],
    log: SessionLogImpl,
    op: OpWrite | undefined,
    backgroundAuthority?: object,
  ) => void
  onAppended?: (events: Event[], extra: AppendedExtra) => void
  /** Folds open-time checked pages in order; the prefix remains provisional until fullVerified(). */
  verification?: import('./integrity.js').VerificationOptions
  replay?: {
    page(events: Event[]): void
  }
  /** Called once per background full verification, including the one started on open. */
  onFullVerify?: (r: FullVerifyReport) => void
}

export function prepareAppend(o: OpenLogOptions, tx: EventInput[], opts: AppendOptions) {
  // No closed row is written with a delivery marker inline; see delivery-marker.ts.
  return prepareEvents(withoutInlineMarkers(tx), {
    ids: o.ids,
    clock: o.clock,
    refineCaller: opts.refineCaller === true,
  })
}

/** Resolves what depends on the sequence range the batch is assigned once it holds the gate. */
export function bindAppend(events: PreparedEvent[], firstSeq: Seq, opts: AppendOptions): OpWrite | undefined {
  if (opts.batchParents) bindBatchParents(events, firstSeq, opts.batchParents)
  const op = opts.opStateAt?.(firstSeq) ?? opts.opState
  if (op) {
    const checked = validateOpState(op.data)
    if (!checked.ok)
      throw new CoreError('E_ENVELOPE', describeValidationErrors(checked.errors), {
        errors: checked.errors,
      })
  }
  return op
}

export class AppendGate {
  drain: Promise<void> = Promise.resolve()

  enter() {
    let release!: () => void
    const gate = new Promise<void>((res) => {
      release = res
    })
    const previous = this.drain
    this.drain = previous.then(() => gate)
    return { previous, release }
  }
}

export function verifyAppendHistory(
  log: SessionLogImpl,
  tx: PreparedEvent[],
  opts: AppendOptions,
): Promise<void> | undefined {
  // Decisions and final verifier conclusions attest history; ordinary execution remains available.
  if (!classifyAppend(log, tx, opts).history) return
  if (opts.beforeFullVerify !== 'refuse') return log.fullVerified()
  requireVerifiedHistory(log)
}

export function requireVerifiedHistory(log: SessionLogImpl): void {
  log.sealCheck()
  if (log.isClosed || log.integrityStatus().state === 'stopped')
    throw new CoreError('E_CLOSED', 'session closed before history verification')

  if (!log.historyVerified)
    throw new CoreError('E_LANE_BUSY', 'verifying history; retry the evidence operation after verification', {
      cause: 'HISTORY_VERIFICATION_PENDING',
    })
}

export function checkAppendCommit(
  log: SessionLogImpl,
  o: OpenLogOptions,
  events: PreparedEvent[],
  op: OpWrite | undefined,
  opts: AppendOptions,
): boolean {
  log.sealCheck()
  const batch = classifyAppend(log, events, opts)
  o.relationCheck?.(events, log, op, opts.backgroundAuthority)
  if (batch.history) requireVerifiedHistory(log)
  opts.commitCheck?.()
  if (opts.reminderSignal?.aborted) {
    for (const [i, row] of events.entries())
      if (row.type === 'x/core/tool-reminder') {
        events[i] = { ...row, type: 'x/core/cancelled-reminder', data: {} }
      }
  }
  forkChecks.get(log)?.()
  return batch.protocol
}
