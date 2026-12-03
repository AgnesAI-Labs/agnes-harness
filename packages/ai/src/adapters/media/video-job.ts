/**
 * Async video job polling: a video generation request is submitted once and then polled until it
 * reaches a terminal state, rather than streamed like text or images. This module is deliberately
 * provider-agnostic — `VideoClient` is the shape any vendor's video API must be adapted to, and
 * `pollVideoStream` / `pollUntilDone` own the backoff, abort, and timeout policy in one place.
 */

export type VideoStatus = 'submitted' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired'

export interface VideoPollResult {
  status: VideoStatus
  url?: string
  progress?: number
  error?: string
}

export interface VideoClient {
  submit(req: { prompt: string; idempotencyKey: string }, signal: AbortSignal): Promise<{ jobId: string }>
  poll(jobId: string, signal: AbortSignal): Promise<VideoPollResult>
  cancel(jobId: string, signal: AbortSignal): Promise<void>
}

export type PollUntilDoneOptions = {
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  clock: () => number
  timeoutMs: number
  signal: AbortSignal
  maxDelayMs?: number
  onTick?: (status: VideoStatus, detail?: Readonly<{ progress?: number }>) => void
}

function isTerminal(status: VideoStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled' || status === 'expired'
}

const CANCEL_TIMEOUT_MS = 10_000
const MAX_TIMER_MS = 2_147_483_647

function createStepBudget(signal: AbortSignal, remainingMs: number) {
  const timeout = new AbortController()
  const timer =
    Number.isFinite(remainingMs) && remainingMs > 0 && remainingMs <= MAX_TIMER_MS
      ? setTimeout(() => timeout.abort(), remainingMs)
      : undefined
  return {
    signal: AbortSignal.any([signal, timeout.signal]),
    timedOut: () => timeout.signal.aborted,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer)
    },
  }
}

/**
 * Streams poll results in real time as each poll settles, using exponential backoff (2s, 4s, 8s, ...
 * capped at `maxDelayMs`, default 60s). Emits every update immediately rather than buffering until
 * completion, and always best-effort cancels the upstream job when `signal` aborts, the local
 * timeout expires, or iteration terminates before reaching a terminal provider state.
 */
export async function* pollVideoStream(
  client: VideoClient,
  jobId: string,
  opts: Omit<PollUntilDoneOptions, 'onTick'>,
): AsyncGenerator<VideoPollResult, VideoPollResult> {
  const started = opts.clock()
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(0, opts.timeoutMs) : 0
  const maxDelay = opts.maxDelayMs ?? 60_000
  let delay = 2000
  let settled = false
  let cancelPromise: Promise<void> | undefined

  const cancelOnce = (): Promise<void> => {
    if (!cancelPromise) {
      // The caller's signal may already be aborted (or local timeout reached), so cancellation uses
      // its own bounded signal + promise-level timeout guard so it always fires without hanging.
      const runCancel = Promise.resolve()
        .then(() => client.cancel(jobId, AbortSignal.timeout(CANCEL_TIMEOUT_MS)))
        .catch(() => undefined)
      cancelPromise = new Promise<void>((resolve) => {
        const guard = setTimeout(resolve, CANCEL_TIMEOUT_MS + 500)
        guard.unref?.()
        void runCancel.finally(() => {
          clearTimeout(guard)
          resolve()
        })
      })
    }
    return cancelPromise
  }

  const remainingMs = () => timeoutMs - (opts.clock() - started)

  try {
    for (;;) {
      if (opts.signal.aborted) {
        settled = true
        await cancelOnce()
        const cancelled: VideoPollResult = { status: 'cancelled' }
        yield cancelled
        return cancelled
      }

      const leftBeforePoll = remainingMs()
      if (leftBeforePoll <= 0) {
        settled = true
        await cancelOnce()
        const expired: VideoPollResult = { status: 'expired' }
        yield expired
        return expired
      }

      const pollBudget = createStepBudget(opts.signal, leftBeforePoll)
      let r: VideoPollResult
      try {
        r = await client.poll(jobId, pollBudget.signal)
      } catch (error) {
        if (opts.signal.aborted) {
          settled = true
          await cancelOnce()
          const cancelled: VideoPollResult = { status: 'cancelled' }
          yield cancelled
          return cancelled
        }
        if (pollBudget.timedOut() || remainingMs() <= 0) {
          settled = true
          await cancelOnce()
          const expired: VideoPollResult = { status: 'expired' }
          yield expired
          return expired
        }
        throw error
      } finally {
        pollBudget.dispose()
      }

      if (isTerminal(r.status)) {
        settled = true
        yield r
        return r
      }
      yield r

      if (opts.signal.aborted) {
        settled = true
        await cancelOnce()
        const cancelled: VideoPollResult = { status: 'cancelled' }
        yield cancelled
        return cancelled
      }

      const leftAfterPoll = remainingMs()
      if (leftAfterPoll <= 0) {
        settled = true
        await cancelOnce()
        const expired: VideoPollResult = { status: 'expired' }
        yield expired
        return expired
      }

      const sleepMs = Math.min(delay, leftAfterPoll)
      const sleepBudget = createStepBudget(opts.signal, leftAfterPoll)
      try {
        await opts.sleep(sleepMs, sleepBudget.signal)
      } catch (error) {
        if (opts.signal.aborted) {
          settled = true
          await cancelOnce()
          const cancelled: VideoPollResult = { status: 'cancelled' }
          yield cancelled
          return cancelled
        }
        if (sleepBudget.timedOut() || remainingMs() <= 0) {
          settled = true
          await cancelOnce()
          const expired: VideoPollResult = { status: 'expired' }
          yield expired
          return expired
        }
        throw error
      } finally {
        sleepBudget.dispose()
      }
      if (opts.signal.aborted) {
        settled = true
        await cancelOnce()
        const cancelled: VideoPollResult = { status: 'cancelled' }
        yield cancelled
        return cancelled
      }
      if (sleepBudget.timedOut() || remainingMs() <= 0) {
        settled = true
        await cancelOnce()
        const expired: VideoPollResult = { status: 'expired' }
        yield expired
        return expired
      }
      delay = Math.min(delay * 2, maxDelay)
    }
  } finally {
    if (!settled) {
      await cancelOnce()
    }
  }
}

/**
 * Polls a video job to a terminal state with exponential backoff: 2s, 4s, 8s, ... capped at 60s
 * between attempts, until either the job settles, the total elapsed time exceeds `timeoutMs`,
 * or `signal` aborts.
 */
export async function pollUntilDone(
  client: VideoClient,
  jobId: string,
  opts: PollUntilDoneOptions,
): Promise<VideoPollResult> {
  let final: VideoPollResult = { status: 'expired' }
  for await (const tick of pollVideoStream(client, jobId, opts)) {
    final = tick
    if (tick.status !== 'cancelled' && tick.status !== 'expired') {
      opts.onTick?.(tick.status, tick.progress === undefined ? undefined : { progress: tick.progress })
    }
  }
  return final
}
