import { withPhase } from '@agnes/core-common/step/op-state'
import { clipUtf16 } from '@agnes/core-ledger/project/clip'
import type { Inbox, InboxItem } from '@agnes/core-ledger/reduce/shapes'
import { pendingContextEvent } from '../execution/turn/context-entries.js'
import { claimedInputEvents } from './delivery-marker.js'
import { inboxEvent } from './inbox.js'
import type { SessionImpl } from './session.js'
import { turnTimeLimit } from './time-limit.js'

/**
 * Task reports: what the harness tells the model about a background task, as `kind="task"` messages.
 * A report is queued like input, so it is written once, in arrival order, before the model's next
 * request: into the open turn when there is one, otherwise it opens a turn and wakes an idle session.
 */
export type TaskReport = {
  /** Who reports: `agnes/jobs` for a command, `agnes/child` for a child agent. */
  source: string
  /** Names this one report, so a repeated delivery is written once. */
  commandId: string
  /** The task id the model knows, such as `t3`. */
  id: string
  status: string
  exit?: number | string
  signal?: string
  seconds?: number
  steps?: number
  /** The body: what the task was and what it produced. It is delivered as untrusted input. */
  text: string
}

/** The fields a task report's tag is rendered from, as they sit on the row beside its text. */
export function taskFields(
  report: Pick<TaskReport, 'id' | 'status' | 'exit' | 'signal' | 'seconds' | 'steps'>,
) {
  const { id, status, exit, signal, seconds, steps } = report
  return {
    id,
    status,
    ...(exit === undefined ? {} : { exit }),
    ...(signal === undefined ? {} : { signal }),
    ...(seconds === undefined ? {} : { seconds }),
    ...(steps === undefined ? {} : { steps }),
  }
}

const open = new Map<string, SessionImpl>()
const keyOf = (session: { key: string; lane: string }) => `${session.key}\0${session.lane}`

/** A started session receives the reports addressed to it until it closes. */
export function receiveTaskReports(s: SessionImpl): void {
  open.set(keyOf(s), s)
  s.onClosed(() => {
    if (open.get(keyOf(s)) === s) open.delete(keyOf(s))
  })
}

/** Queues a report for its session. False when the session is not open here or already has it. */
export async function deliverTaskReport(
  session: { key: string; lane: string },
  report: TaskReport,
): Promise<boolean> {
  const s = open.get(keyOf(session))
  if (!s || s.closingOrClosed) return false
  const before = s.lastSeq
  await s.enqueue(
    'next-turn',
    {
      content: [{ type: 'text', text: report.text }],
      system: {
        source: report.source,
        type: 'task',
        summary: clipUtf16(report.text, 2048) || report.id,
        data: { task: taskFields(report) },
      },
      actor: s.d.actor,
      commandId: report.commandId,
      kind: 'task',
      trust: 'untrusted',
      origin: 'system',
    },
    { dedupeByCommandId: true },
  )
  return s.lastSeq > before
}

const isTaskReport = (item: InboxItem) =>
  item.target === 'next-turn' && item.kind === 'task' && item.origin === 'system'

/**
 * Writes every report that has arrived into the open turn, in arrival order, after the context
 * message that is due. With `resume` the turn goes back to the model, which had ended its message.
 */
export async function claimTaskReports(s: SessionImpl, resume = false): Promise<boolean> {
  return s.locked(async () => {
    const op = s.op()
    const inbox = s.latest('inbox') as Inbox | undefined
    if (!op || !s.turn || !inbox || s.ac.signal.aborted) return false
    const reports = inbox.items.filter(isTaskReport)
    if (!reports.length) return false
    const context = await pendingContextEvent(s, s.turn)
    const events = await Promise.all(reports.map((item) => claimedInputEvents(s, item, s.lane)))
    await s.d.log.append(
      [
        inboxEvent(s.lane, s.d.actor, { items: inbox.items.filter((item) => !reports.includes(item)) }),
        ...(context ? [context] : []),
        ...events.flat(),
      ],
      {
        expectedRegisterSeq: { register: 'op.state', key: s.lane, seq: s.opSeq() },
        ...(resume
          ? {
              opState: {
                lane: s.lane,
                data: withPhase(op, {
                  kind: 'checkpoint',
                  continuation: 'need_assistant',
                  triggerSeq: op.meta.triggerSeq,
                }),
              },
            }
          : {}),
      },
    )
    return true
  })
}

/**
 * Holds a turn whose model ended its message while a task it is waiting on still runs, until a
 * report arrives and is written. Ends without one when the turn is cancelled or its time is up.
 */
export async function waitForTaskReport(s: SessionImpl): Promise<'claimed' | 'aborted' | 'timeout'> {
  const limit = turnTimeLimit(s.turn)
  const signal = limit
    ? AbortSignal.any([s.ac.signal, AbortSignal.timeout(Math.max(1, limit.deadlineAt - s.d.clock()))])
    : s.ac.signal
  while (!signal.aborted) {
    let wake!: () => void
    const arrived = new Promise<void>((resolve) => {
      wake = resolve
    })
    const off = s.d.log.observeCommitted(['inbox'], wake)
    signal.addEventListener('abort', wake, { once: true })
    try {
      if (await claimTaskReports(s, true)) return 'claimed'
      if (!signal.aborted) await arrived
    } finally {
      off()
      signal.removeEventListener('abort', wake)
    }
  }
  return s.ac.signal.aborted ? 'aborted' : 'timeout'
}
