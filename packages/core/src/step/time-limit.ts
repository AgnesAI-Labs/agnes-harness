import type { OpStateObj } from '@agnes/core-common/step/op-state'
import { CoreError, type EventInput, type Seq } from '@agnes/core-common/types'
import { SCAN_PAGE_MAX } from '@agnes/core-ledger/log/storage'
import type { Actor } from '@agnes/protocol'
import { sessionIdentity } from '../loop/scope.js'
import type { SessionImpl, TurnMemory } from './session.js'
import { liveTurn } from './turn-view.js'

/**
 * A prompt's wall-clock limit. Hard deadlines cancel live work and ordinary timed turns can
 * return one tool-free closing answer at a step boundary. Like the step cap it travels as two `ignorable` rows of its
 * own, so an older core skips them and runs the turn without the notes.
 */
export const INBOX_TIME_LIMIT_EVENT = 'x/core/inbox-time-limit'
export const TURN_TIME_LIMIT_EVENT = 'x/core/turn-time-limit'
/** One day, the longest `--timeout` the CLI accepts. */
export const TIME_LIMIT_MAX_MS = 86_400_000

/** `deadlineAt` is epoch milliseconds, fixed when the prompt is queued so it does not move later. */
export type TurnTimeLimit = { timeLimitMs: number; deadlineAt: number; hardTimeLimit?: boolean }

export const isDeadlineExceeded = (limit: TurnTimeLimit | undefined, clockNow: number): boolean =>
  limit !== undefined && clockNow >= limit.deadlineAt

// The clock may move independently of timers (including during recovery or clock corrections).
export function armTurnDeadline(limit: TurnTimeLimit, now: () => number, expire: () => void): () => void {
  let live = true
  const check = () => {
    if (!live) return
    if (isDeadlineExceeded(limit, now())) expire()
    else timer = setTimeout(check, Math.max(1, limit.deadlineAt - now()))
  }
  let timer = setTimeout(check, Math.max(1, limit.deadlineAt - now()))
  return () => {
    live = false
    clearTimeout(timer)
  }
}

export const validTimeLimit = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= TIME_LIMIT_MAX_MS

export function timeLimitEvent(
  type: typeof INBOX_TIME_LIMIT_EVENT | typeof TURN_TIME_LIMIT_EVENT,
  actor: Actor,
  data: ({ itemId: string } | { turn: number }) & TurnTimeLimit,
): EventInput {
  return { type, origin: 'system', trust: 'trusted', actor, data, ignorable: true }
}

type Row = {
  itemId?: unknown
  turn?: unknown
  timeLimitMs?: unknown
  deadlineAt?: unknown
  hardTimeLimit?: unknown
}

async function readLimit(
  s: SessionImpl,
  type: string,
  range: { fromSeq: Seq } | undefined,
  matches: (row: Row) => boolean,
): Promise<TurnTimeLimit | undefined> {
  let toSeq: Seq | undefined
  for (;;) {
    const rows = await s.d.log.scan({
      type,
      order: 'desc',
      limit: SCAN_PAGE_MAX,
      ...(range ?? {}),
      ...(toSeq === undefined ? {} : { toSeq }),
    })
    for (const event of rows) {
      const data = (event.data ?? {}) as Row
      if (!matches(data)) continue
      if (
        !validTimeLimit(data.timeLimitMs) ||
        (data.hardTimeLimit !== undefined && typeof data.hardTimeLimit !== 'boolean') ||
        typeof data.deadlineAt !== 'number' ||
        !Number.isSafeInteger(data.deadlineAt)
      )
        throw new CoreError('E_ENVELOPE', 'stored per-turn time limit is invalid')
      return {
        timeLimitMs: data.timeLimitMs,
        deadlineAt: data.deadlineAt,
        ...(data.hardTimeLimit === true ? { hardTimeLimit: true } : {}),
      }
    }
    const oldest = rows.at(-1)
    if (rows.length < SCAN_PAGE_MAX || !oldest || oldest.seq <= 1) return undefined
    toSeq = (oldest.seq - 1) as Seq
  }
}

export const inboxTimeLimit = (s: SessionImpl, itemId: string) =>
  readLimit(s, INBOX_TIME_LIMIT_EVENT, undefined, (r) => r.itemId === itemId)

/** The open turn's limit. Turn memory is per process; recovery rebuilds it from the ledger. */
const turnTimeLimits = new WeakMap<TurnMemory, TurnTimeLimit>()

export function setTurnTimeLimit(turn: TurnMemory, limit: TurnTimeLimit | undefined): void {
  if (limit) turnTimeLimits.set(turn, limit)
}

export const turnTimeLimit = (turn: TurnMemory | null | undefined): TurnTimeLimit | undefined =>
  turn ? turnTimeLimits.get(liveTurn(turn)) : undefined

/** Recovery: reads the open turn's limit back off its own row, never from process memory. */
export async function rehydrateTimeLimit(s: SessionImpl, op: OpStateObj, turn: TurnMemory): Promise<void> {
  const range = { fromSeq: op.meta.triggerSeq }
  setTurnTimeLimit(turn, await readLimit(s, TURN_TIME_LIMIT_EVENT, range, (r) => r.turn === op.meta.turn))
}

export const timeoutError = { code: 'TIMEOUT', message: 'The turn reached its wall-clock deadline.' }

const deadlineCancellations = new WeakMap<TurnMemory, Promise<void>>()

/** The durable cancellation identifies the deadline even when recovery must finish closing the turn. */
export async function requestTimeout(s: SessionImpl): Promise<void> {
  const op = s.op()
  const turn = s.turn
  if (!op || !turn) return
  const pending = deadlineCancellations.get(turn)
  if (pending) return pending
  if (op.control.status === 'cancel_requested') return
  const by = { id: 'core:turn-deadline', org: s.d.actor.org, role: 'system', deptPath: [], attrs: {} }
  const cancellation = s.abort(by, op.meta.turn).then(() => undefined)
  deadlineCancellations.set(turn, cancellation)
  return cancellation
}

const hardClocks = new WeakMap<TurnMemory, () => void>()
const closingClocks = new WeakMap<TurnMemory, TurnTimeLimit>()
export function beginSoftClosing(s: SessionImpl) {
  if (!s.turn || closingClocks.has(s.turn)) return
  closingClocks.set(s.turn, { deadlineAt: s.d.clock() + 5000, timeLimitMs: 5000, hardTimeLimit: true })
  armClaimedDeadline(s)
}
export function executionLimit(s: SessionImpl) {
  return (s.turn && closingClocks.get(s.turn)) ?? turnTimeLimit(s.turn)
}
export class TurnAdmissionStopped extends Error {}
export function checkTurnAdmission(s: SessionImpl, turn: number, op = s.op()): OpStateObj {
  const limit = executionLimit(s)
  if (
    !op ||
    op.meta.turn !== turn ||
    op.control.status === 'cancel_requested' ||
    s.ac.signal.aborted ||
    (limit?.hardTimeLimit && isDeadlineExceeded(limit, s.d.clock()))
  )
    throw new TurnAdmissionStopped()
  return op
}
export function endTurnCommitCheck(s: SessionImpl, reason: string, turn: number) {
  return reason === 'completed' || reason === 'max_steps'
    ? { commitCheck: () => checkTurnAdmission(s, turn) }
    : {}
}
export async function closeStoppedAdmission(s: SessionImpl, turn: number) {
  if (s.op()?.meta.turn !== turn) throw new CoreError('E_CAS', 'Turn changed during admission')
  if (s.op()?.control.status !== 'cancel_requested') {
    const limit = executionLimit(s)
    if (limit?.hardTimeLimit && isDeadlineExceeded(limit, s.d.clock())) await requestTimeout(s)
    else await s.abort(s.d.actor, turn)
  }
}
export function releaseTurnClock(s: SessionImpl) {
  if (s.turn) hardClocks.get(s.turn)?.()
}
function armHardClock(s: SessionImpl) {
  const turn = s.turn
  const limit = executionLimit(s)
  if (!turn || !limit?.hardTimeLimit || hardClocks.has(turn) || s.ac.signal.aborted) return
  const controller = s.ac
  const off = armTurnDeadline(limit, s.d.clock, () => {
    if (s.ac === controller && s.turn === turn) void requestTimeout(s).catch(() => controller.abort())
  })
  const clear = () => {
    off()
    controller.signal.removeEventListener('abort', clear)
    hardClocks.delete(turn)
  }
  controller.signal.addEventListener('abort', clear, { once: true })
  hardClocks.set(turn, clear)
}
export async function quietAdmission(s: SessionImpl, kind: 'enter' | 'step' | 'turn') {
  const gate = s.d.quiet
  if (!gate) return true
  const key = s.d.quietGroup ?? s.key
  armHardClock(s)
  const signal = s.ac.signal
  if (signal.aborted && kind !== 'turn') return false
  const pending = kind === 'enter' ? gate.enter(key) : gate.yieldPoint(kind, key)
  if (!pending) return true
  let stop!: () => void
  const cancel = new Promise<false>((resolve) => {
    stop = () => resolve(false)
  })
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  try {
    const admitted = await Promise.race([pending.then(() => true), cancel])
    if (!admitted && kind === 'enter')
      void pending.then(
        () => gate.leave(key),
        () => {},
      )
    return admitted
  } finally {
    signal.removeEventListener('abort', stop)
  }
}
/** A custom driver may claim its input after its step has started. Arm that same step's clock then. */
const stepClocks = new WeakMap<object, () => void>()
export function armClaimedDeadline(s: SessionImpl) {
  armHardClock(s)
  stepClocks.get(sessionIdentity(s))?.()
}

export function waitWithinTurnClock(s: SessionImpl, ms: number): Promise<void> {
  const limit = turnTimeLimit(s.turn)
  if (isDeadlineExceeded(limit, s.d.clock())) return requestTimeout(s)
  return withinTurnClock(s, () => s.sleep(ms))
}

export async function withinTurnClock<T>(s: SessionImpl, run: () => Promise<T>): Promise<T> {
  let disarm: (() => void) | undefined
  let cancellation: Promise<void> | undefined
  const arm = () => {
    const turn = s.turn
    const limit = turnTimeLimit(turn)
    armHardClock(s)
    if (!limit || limit.hardTimeLimit || disarm !== undefined) return
    const remaining = limit.deadlineAt - s.d.clock()
    if (remaining <= 0 && !limit.hardTimeLimit) return
    const controller = s.ac
    disarm = armTurnDeadline(
      limit,
      () => s.d.clock(),
      () => {
        if (
          stepClocks.get(sessionIdentity(s)) !== arm ||
          s.turn !== turn ||
          s.ac !== controller ||
          controller.signal.aborted
        )
          return
        cancellation = requestTimeout(s).then(() => {
          if (s.turn === turn && s.ac === controller) controller.abort('turn deadline reached')
        })
        // The owner awaits the writer in finally. Interrupt the driver even if the writer faults.
        void cancellation.catch(() => controller.abort('turn deadline recording failed'))
      },
    )
  }
  stepClocks.set(sessionIdentity(s), arm)
  arm()
  try {
    return await run()
  } finally {
    stepClocks.delete(sessionIdentity(s))
    disarm?.()
    await cancellation
  }
}
