// Crash-continuation orchestration: ask the reclaim store for claims whose deadline has already
// passed, and for each one decide from the `op.state` cell it reports whether there was an open turn
// when the writer died. This module owns no SQL; the store behind `ReclaimStore` does.

/** What a reclaim found once it held the claim: the open turn, if any lane has one. */
export type ReclaimedClaim = { opState: { seq: number; data: unknown } | undefined; seq: number }

export type ReclaimStore = {
  listExpired(now: number): Array<{
    sessionKey: string
    runId: string
    until: number
    generation: number
  }>
  /** The re-check, the op.state read and an idle delete, atomically. */
  claimForReclaim(sessionKey: string, runId: string, until: number, now: number): ReclaimedClaim | null
}

/**
 * The narrow shape this module needs from daemon's notice sink. The real `NoticeSink` is
 * `local/notice.ts` and satisfies this structurally through its `emit(kind, info)` method.
 * Kept as its own local type rather than imported from worker-pool.ts's
 * `NoticeEmitter` (same shape, same reasoning) so lease/ does not pick up a dependency on
 * supervisor/ just to name a notice sink.
 */
export type ReclaimNotices = { emit(kind: string, info?: { sessionId?: string; detail?: unknown }): void }

/**
 * What `session.resume()` reports: core's `step/resume.ts` shape, with state, phase and actions.
 * `packages/daemon` does not depend on `@agnes/core` (see package.json), so this is a
 * structural copy by convention, the same way lease.ts copies `writer_claims`'s row shape instead of
 * importing it.
 */
export type ResumeReport = {
  state: 'idle' | 'resumed'
  phase?: string
  actions: Array<{ effectId: string; action: string }>
}

export type ReclaimRecord = { sessionKey: string; lastSeq: number; resumed: boolean; lastStep?: number }

type OpStateShape = { step?: number } | null

/**
 * One crash-continuation pass. For every claim whose deadline has already passed `now`:
 *  - no open turn (`op.state`'s row is missing, or its `data` decodes to the JSON tombstone `null`)
 *    -> the session was idle when its writer died, so the claim is just released.
 *  - an open turn -> the claim is deliberately left in place (not released first): the new worker
 *    `openForResume` starts opens the session inside core, which bumps `generation` and overwrites
 *    this very row in its own transaction. Releasing here first would leave a window between this
 *    delete and that open where a third writer could claim the session from under the resume.
 *    An opener that awaits preparation can recheck the claim before starting the open.
 *    `openForResume(...).session.resume()` is then called and a `'resumed'` notice emitted.
 *  - `resume()` throwing is recorded (`resumed:false`, no notice, no claim touched) and left for the
 *    next pass rather than thrown onward, so one bad session in a batch does not stop the rest.
 */
export async function reclaimExpired(o: {
  store: ReclaimStore
  now: number
  /** Null when the opener declines recovery. After async preparation, call recheck just before opening. */
  openForResume: (
    sessionKey: string,
    runId: string,
    recheck: () => boolean,
  ) => Promise<{
    session: { resume(): Promise<ResumeReport> }
    /** This attempt can still resume and report success. */
    isCurrent?: () => boolean
  } | null>
  notices: ReclaimNotices
  log?: (m: string) => void
  signal?: AbortSignal
}): Promise<ReclaimRecord[]> {
  const out: ReclaimRecord[] = []
  for (const c of o.store.listExpired(o.now)) {
    if (o.signal?.aborted) break
    // A writer that is alive takes its lease back on its next write; if it did so after the listing,
    // the claim is no longer the one listed and is left alone.
    const readClaim = () => o.store.claimForReclaim(c.sessionKey, c.runId, c.until, o.now)
    const claimed = readClaim()
    if (!claimed) continue
    const opState = claimed.opState
    const op = opState?.data as OpStateShape | undefined
    if (!opState || !op) {
      out.push({ sessionKey: c.sessionKey, lastSeq: claimed.seq, resumed: false })
      continue
    }
    const lastSeq = opState.seq
    const recheck = (): boolean => {
      if (o.signal?.aborted) return false
      // An idle claim can have been released by this read. Only the original open op may proceed.
      const current = readClaim()?.opState
      return current?.seq === lastSeq && Boolean(current.data)
    }
    try {
      const opened = await o.openForResume(c.sessionKey, c.runId, recheck)
      if (o.signal?.aborted) break
      if (!opened || opened.isCurrent?.() === false) continue
      const report = await opened.session.resume()
      if (o.signal?.aborted) break
      if (opened.isCurrent?.() === false) continue
      o.notices.emit('resumed', {
        sessionId: c.sessionKey,
        detail: {
          lastStep: op.step,
          pending: report.actions.length,
          ...(report.phase !== undefined ? { phase: report.phase } : {}),
        },
      })
      out.push({
        sessionKey: c.sessionKey,
        lastSeq,
        resumed: true,
        ...(op.step !== undefined ? { lastStep: op.step } : {}),
      })
    } catch (e) {
      if (o.signal?.aborted) break
      o.log?.(`reclaim ${c.sessionKey} failed: ${String(e)}`)
      out.push({ sessionKey: c.sessionKey, lastSeq, resumed: false })
    }
  }
  return out
}
