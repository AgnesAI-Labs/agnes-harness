import type { ConnectionState } from '@agnes/daemon-foundation/local/endpoint'
import { scanPages } from '@agnes/host'
import { runQueued } from './command-queue.js'
import { inputAuthor, withDeliveredBy } from './delivered-by.js'
import type { LocalContext } from './methods/acp.js'
import type { SessionEntry } from './sessions.js'

type FollowUpFailureStage = 'queue' | 'precheck' | 'activation' | 'run-outcome-unknown' | 'notification'

async function cancelledAfterPark(entry: SessionEntry, parkedAt: number): Promise<boolean> {
  for await (const page of scanPages((query) => entry.session.scan(query), {
    type: 'x/core/control',
    lane: 'main',
    fromSeq: parkedAt + 1,
  })) {
    if (
      page.some(({ data }) => {
        const fact = data as { action?: string; outcome?: string } | null
        return fact?.action === 'cancel' && fact.outcome === 'applied'
      })
    )
      return true
  }
  return false
}

/**
 * Preserve late steers at the completed boundary and reuse the existing continuation gates. With the submitting
 * connection, what the bundled application delivers into a session it created is shown as its delivery (display only).
 */
export async function enqueueFollowUp(
  cx: Pick<LocalContext, 'continueFollowUps' | 'sessionOwnership'>,
  entry: SessionEntry,
  kind: 'steer' | 'followUp',
  conn: Pick<ConnectionState, 'bundledApp' | 'principalId' | 'clientId'>,
  message: Parameters<SessionEntry['session']['enqueue']>[1],
): Promise<number> {
  const input = { ...message, actor: inputAuthor(conn, message.actor) }
  const admitted = withDeliveredBy(cx.sessionOwnership, conn, entry.key, input)
  const seq = await entry.session.enqueue(kind === 'steer' ? 'next-step' : 'next-turn', admitted)
  if (kind === 'followUp') cx.continueFollowUps?.(entry)
  else {
    // Core promotes only a steer admitted after completion. Read that durable decision
    // through the worker port; an old prompt may still be finishing its response.
    const [row] = await entry.session.scan({
      type: 'inbox',
      fromSeq: seq,
      toSeq: seq,
      limit: 1,
      lane: 'main',
    })
    const items = (row?.data as { items?: Array<{ target: string; commandId?: string }> } | undefined)?.items
    if (
      message.commandId &&
      items?.some((item) => item.commandId === message.commandId && item.target === 'next-turn')
    )
      cx.continueFollowUps?.(entry, undefined, true)
  }
  return seq
}

/** Reuse the persisted inbox; admission stays serialized, but model IO never holds its queue. */
export function createFollowUpRunner(
  cx: Pick<LocalContext, 'commandQueue' | 'activationBarrier' | 'onPromptStart' | 'onPromptEnd'>,
  pushed: (entry: SessionEntry, seq: number) => Promise<void>,
): (entry: SessionEntry, inherited?: NonNullable<SessionEntry['inflight']>, restart?: boolean) => void {
  return (entry, inherited, restart = false) => {
    if (!restart && entry.inflight && entry.inflight !== inherited) return
    const previous = entry.inflight
    const flight = inherited ?? { promptId: 'follow-up', abort: new AbortController() }
    entry.inflight = flight
    if (!inherited && !previous) cx.onPromptStart?.(entry.key)
    const finish = () => {
      if (entry.inflight !== flight) return
      entry.inflight = null
      cx.onPromptEnd?.(entry.key)
    }
    const abort = () => flight.abort.abort()
    entry.ac.signal.addEventListener('abort', abort, { once: true })
    let stage: FollowUpFailureStage = 'queue'
    let attempt = 1
    // Return the first prompt's response before admitting the next turn's notifications.
    void (async () => {
      await new Promise<void>((resolve) => setImmediate(resolve))
      let immediate = restart
      for (;;) {
        stage = 'queue'
        let running: ReturnType<SessionEntry['session']['run']> | undefined
        await runQueued(cx.commandQueue, entry.key, flight.abort.signal, async () => {
          stage = 'precheck'
          if (entry.inflight !== flight || entry.ac.signal.aborted || flight.abort.signal.aborted)
            return finish()
          const [end] = await entry.session.scan({ type: 'turn/end', order: 'desc', limit: 1, lane: 'main' })
          const reason = (end?.data as { reason?: string } | undefined)?.reason
          if (!immediate && reason === 'blocked') return finish()
          const [row] = await entry.session.scan({ type: 'inbox', order: 'desc', limit: 1, lane: 'main' })
          const items = (
            row?.data as { items?: Array<{ target: string; kind?: string; origin?: string }> } | null
          )?.items
          const first = items?.find((item) => item.target === 'next-turn')
          // An explicitly resumed backend action can deliver another backend receipt after parking.
          // A cancel can finish a parked turn without writing another turn/end.
          if (
            !immediate &&
            end &&
            reason === 'parked' &&
            (!restart || first?.kind !== 'follow_up' || first.origin !== 'system') &&
            !(await cancelledAfterPark(entry, end.seq))
          )
            return finish()
          const controls = await entry.session.controls.state()
          if (controls.paused) return finish()
          const open = immediate && (await entry.session.projectUI()).opState !== null
          if ((!first && !open) || (!immediate && first?.kind !== 'follow_up' && first?.kind !== 'steer'))
            return finish()
          immediate = false
          stage = 'activation'
          const queued = cx.activationBarrier.enqueue('turn')
          try {
            const invocation = await queued.start()
            running = invocation.run(() => {
              // A thrown or missing run result does not establish whether Core ran.
              stage = 'run-outcome-unknown'
              return entry.session.run({ until: 'turn-end', signal: flight.abort.signal })
            })
          } finally {
            queued.cancel()
          }
        })
        if (!running) return
        const outcome = await running
        stage = 'notification'
        await pushed(entry, outcome.lastSeq)
        if (
          entry.inflight !== flight ||
          (outcome.reason !== 'completed' && !(restart && outcome.reason === 'parked')) ||
          flight.abort.signal.aborted
        )
          return
        attempt++
      }
    })()
      .catch(() => {
        if (!entry.ac.signal.aborted && !flight.abort.signal.aborted)
          console.error('Queued follow-up could not continue.', { stage, attempt })
      })
      .finally(() => {
        entry.ac.signal.removeEventListener('abort', abort)
        finish()
      })
  }
}
