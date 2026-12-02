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

/**
 * Streams poll results in real time as each poll settles, using exponential backoff (2s, 4s, 8s, ...
 * capped at `maxDelayMs`, default 60s). Emits every update immediately rather than buffering until
 * completion, cancels the upstream job on `signal` abort, and reports `expired` on timeout.
 */
export async function* pollVideoStream(
  client: VideoClient,
  jobId: string,
  opts: Omit<PollUntilDoneOptions, 'onTick'>,
): AsyncGenerator<VideoPollResult, VideoPollResult> {
  const started = opts.clock()
  const maxDelay = opts.maxDelayMs ?? 60_000
  let delay = 2000
  for (;;) {
    if (opts.signal.aborted) {
      // The abort signal is already fired, so cancellation itself must not be tied to it — a fresh
      // controller is used so `cancel` actually gets to run instead of being aborted before it starts.
      await client.cancel(jobId, new AbortController().signal).catch(() => undefined)
      const cancelled: VideoPollResult = { status: 'cancelled' }
      yield cancelled
      return cancelled
    }
    const r = await client.poll(jobId, opts.signal)
    yield r
    if (isTerminal(r.status)) return r
    if (opts.clock() - started >= opts.timeoutMs) {
      const expired: VideoPollResult = { status: 'expired' }
      yield expired
      return expired
    }
    await opts.sleep(delay, opts.signal)
    delay = Math.min(delay * 2, maxDelay)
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
