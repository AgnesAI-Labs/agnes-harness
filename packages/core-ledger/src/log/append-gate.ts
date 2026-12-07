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
import { withoutInlineMarkers } from './delivery-marker.js'
import { forkChecks } from './fork-seed.js'
import type { FullVerifyReport } from './history-verification.js'
import type { SessionLogImpl } from './session-log.js'
import type { IntegrityCommit, OpWrite, StorageAdapter } from './storage.js'
import { prepareEvents } from './validate.js'

export type AppendOptions = {
  /** Internal per-invocation writer claim, never serialized or exposed to extensions. */
  backgroundAuthority?: object
  /** Backend command authority recheck after queued writes, immediately before storage commit. */
  beforeCommit?: () => void | Promise<void>
  /** Synchronous authority fence after async rechecks, with no await before commit admission. */
  commitCheck?: () => void

  expectedRegisterSeq?: { register: string; key: string; seq: Seq | null }
  refineCaller?: boolean
  /** The program counter of one lane, committed as a register cell at the seq of the batch's last row. */
  opState?: OpWrite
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

export function prepareAppend(log: SessionLogImpl, o: OpenLogOptions, tx: EventInput[], opts: AppendOptions) {
  // No closed row is written with a delivery marker inline; see delivery-marker.ts.
  const events = prepareEvents(withoutInlineMarkers(tx), {
    ids: o.ids,
    clock: o.clock,
    refineCaller: opts.refineCaller === true,
  })
  const op = opts.opState
  if (op) {
    const checked = validateOpState(op.data)
    if (!checked.ok)
      throw new CoreError('E_ENVELOPE', describeValidationErrors(checked.errors), {
        errors: checked.errors,
      })
  }
  o.relationCheck?.(events, log, op, opts.backgroundAuthority)
  return { events, op }
}

/** Evidence-bearing decisions, permission reviews and final gate verdicts use the same ledger fence. */
function attestsHistory(event: EventInput): boolean {
  if (event.type === 'verifier/signal') return (event.data as { scope?: unknown })?.scope === 'turn'
  if (event.type === 'x/core/permission-auto-allowed') return true
  if (event.type === 'x/approval/review') return true
  if (event.register !== 'decision/state') return false
  const data = event.data as {
    result?: { reason?: string }
    consumption?: unknown
    invalidation?: unknown
  } | null
  return !data?.invalidation && (data?.result?.reason === 'answered' || !!data?.consumption)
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
  tx: EventInput[],
  opts: AppendOptions,
): Promise<void> | undefined {
  // Decisions and final verifier conclusions attest history; ordinary execution remains available.
  if (!tx.some(attestsHistory)) return
  if (opts.beforeFullVerify !== 'refuse') return log.fullVerified()
  requireVerifiedHistory(log)
}

function requireVerifiedHistory(log: SessionLogImpl): void {
  if (!log.historyVerified)
    throw new CoreError('E_LANE_BUSY', 'verifying history; retry the evidence operation after verification')
}

export function checkAppendCommit(
  log: SessionLogImpl,
  o: OpenLogOptions,
  events: PreparedEvent[],
  op: OpWrite | undefined,
  opts: AppendOptions,
): void {
  o.relationCheck?.(events, log, op, opts.backgroundAuthority)
  log.sealCheck()
  if (events.some(attestsHistory)) requireVerifiedHistory(log)
  opts.commitCheck?.()
  forkChecks.get(log)?.()
}
