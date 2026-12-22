import type { ModelAdapterAttemptObservation } from '@agnes/extension-api'
import type { InferenceEvent, RouteDecl } from '@agnes/protocol'
import { observeBounded } from '../../passive-observer.js'

const BUFFERED_STREAM_IDLE_MS = 600_000
const MAX_FINISH_GRACE_MS = 15_000

/** Resolve effective watchdog/idle/grace windows for one Pi stream call. */
export function resolvePiStreamTimeouts(input: {
  buffered: boolean
  isOpenAIStream: boolean
  streamLifetimeMs: number
  timeoutMs: { firstToken: number; total: number }
  enforceTotalTimeout?: boolean
  networkTimeouts?: RouteDecl['networkTimeouts']
}) {
  const { buffered, isOpenAIStream, streamLifetimeMs, timeoutMs, enforceTotalTimeout, networkTimeouts } =
    input
  const lifetimeMs = enforceTotalTimeout
    ? Math.max(1, Math.min(streamLifetimeMs, Math.floor(timeoutMs.total)))
    : streamLifetimeMs
  const firstContentMs = Math.max(1, Math.min(timeoutMs.total, networkTimeouts?.requestMs ?? 300_000))
  const firstTokenMs = buffered ? undefined : Math.max(1, Math.min(timeoutMs.firstToken, lifetimeMs))
  const rawIdleMs = buffered
    ? Math.max(BUFFERED_STREAM_IDLE_MS, networkTimeouts?.requestMs ?? 0)
    : (networkTimeouts?.streamIdleMs ?? 60_000)
  const idleMs = enforceTotalTimeout ? Math.max(1, Math.min(rawIdleMs, lifetimeMs)) : rawIdleMs
  const finishGraceMs = isOpenAIStream ? Math.max(1, Math.min(idleMs, MAX_FINISH_GRACE_MS)) : undefined
  const requestMs = enforceTotalTimeout
    ? Math.max(1, Math.min(networkTimeouts?.requestMs ?? 300_000, lifetimeMs))
    : networkTimeouts?.requestMs
  return { lifetimeMs, firstContentMs, firstTokenMs, idleMs, finishGraceMs, requestMs }
}

/** Build the wire error event for an aborted or locally timed-out attempt. */
export function streamTimeoutError(
  callerAborted: boolean,
  idleExpired: boolean,
  firstSeen: boolean,
  firstTokenMs: number | undefined,
  retryable: boolean,
): Extract<InferenceEvent, { type: 'error' }> {
  return {
    type: 'error',
    reason: callerAborted ? 'aborted' : 'error',
    code: callerAborted ? 'ABORTED' : 'TIMEOUT',
    message: callerAborted
      ? 'aborted'
      : idleExpired
        ? 'stream idle timeout'
        : firstSeen || firstTokenMs === undefined
          ? 'total timeout'
          : 'first token timeout',
    retryable,
  }
}

export async function observeAttempt(
  report: ((event: ModelAdapterAttemptObservation) => Promise<void>) | undefined,
  observation: ModelAdapterAttemptObservation,
  signal: AbortSignal,
): Promise<void> {
  if (!report) return
  try {
    await observeBounded(
      observation.status === 'cancelled' || observation.status === 'failed' ? undefined : signal,
      () => report(structuredClone(observation)),
    )
  } catch {
    /* Passive observer. */
  }
}

export const ABORTED = Symbol('aborted')

/** Resolves when the run is cancelled, whoever cancelled it, and never rejects. */
export function abortPromise(signal: AbortSignal): Promise<typeof ABORTED> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(ABORTED)
    else signal.addEventListener('abort', () => resolve(ABORTED), { once: true })
  })
}

/** Resolves after the delay, or as soon as the signal aborts. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    const t = setTimeout(res, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t)
        res()
      },
      { once: true },
    )
  })
}

// The caller's first-content window and the whole stream's lifetime start together.
// Only the former is discharged by model progress.
export class StreamWatchdog {
  readonly controller = new AbortController()
  readonly deadline: number
  private readonly lifetime: ReturnType<typeof setTimeout>
  private firstContent: ReturnType<typeof setTimeout> | undefined
  private first: ReturnType<typeof setTimeout> | undefined
  private readonly abort = () => this.controller.abort()
  constructor(
    private readonly parent: AbortSignal,
    firstContentMs: number,
    lifetimeMs: number,
    private readonly firstTokenMs?: number,
  ) {
    this.deadline = performance.now() + firstContentMs
    this.lifetime = setTimeout(this.abort, lifetimeMs)
    if (parent.aborted) this.abort()
    else parent.addEventListener('abort', this.abort, { once: true })
    this.armFirst()
  }
  armFirst() {
    this.content()
    this.firstContent = setTimeout(this.abort, Math.max(0, this.deadline - performance.now()))
    if (this.firstTokenMs !== undefined) this.first = setTimeout(this.abort, this.firstTokenMs)
  }
  pauseFirst() {
    clearTimeout(this.first)
  }
  content() {
    this.pauseFirst()
    clearTimeout(this.firstContent)
  }
  close() {
    this.content()
    clearTimeout(this.lifetime)
    this.parent.removeEventListener('abort', this.abort)
    this.abort()
  }
}

/** Each attempt owns the underlying stream, its semantic idle timer and its cancellation races. */
export class StreamAttempt {
  private readonly controller = new AbortController()
  readonly signal: AbortSignal
  private idle: ReturnType<typeof setTimeout> | undefined
  private count = 0
  private cancelled?: Promise<never>
  private reject?: () => void
  idleExpired = false
  constructor(
    parent: AbortSignal,
    private readonly idleMs: number,
  ) {
    this.signal = AbortSignal.any([parent, this.controller.signal])
  }
  private finished = false
  finishing() {
    this.finished = true
    clearTimeout(this.idle)
  }
  progress() {
    if (this.finished) return
    clearTimeout(this.idle)
    this.idle = setTimeout(() => {
      this.idleExpired = true
      this.controller.abort()
    }, this.idleMs)
  }
  next<T>(read: () => Promise<T>): Promise<T> {
    this.signal.throwIfAborted()
    // Retired promises and their reactions can now be collected with their old listener.
    if (this.count++ % 1024 === 0 || !this.cancelled) {
      if (this.reject) this.signal.removeEventListener('abort', this.reject)
      this.cancelled = new Promise<never>((_, reject) => {
        this.reject = () => reject(this.signal.reason)
        this.signal.addEventListener('abort', this.reject, { once: true })
      })
      this.cancelled.catch(() => {})
    }
    return Promise.race([this.cancelled, Promise.resolve().then(read)])
  }
  close(it: AsyncIterator<unknown>) {
    clearTimeout(this.idle)
    this.controller.abort()
    if (this.reject) this.signal.removeEventListener('abort', this.reject)
    try {
      void it.return?.(undefined).catch(() => {})
    } catch {
      /* A broken iterator cannot replace the stream result. */
    }
  }
}

/** Recognize only an actual OpenAI SSE data frame. Never treat text inside a model delta as a finish. */
export function finishGrace(onUsage?: (() => void) | undefined) {
  let line = ''
  let skip = false
  let data = ''
  const decoder = new TextDecoder()
  return (chunk: Uint8Array): boolean => {
    let finished = false
    for (const part of decoder.decode(chunk, { stream: true }).split(/(?<=\n)/)) {
      if (data.length + line.length + part.length > 256 * 1024) skip = true
      // Even while ignoring a large event, remember whether the current line was empty.
      line = skip ? (line || part.trimEnd() ? 'x' : '') : line + part
      if (!part.endsWith('\n')) continue
      const complete = line.trimEnd()
      line = ''
      if (complete) {
        if (!skip && complete.startsWith('data:')) data += complete.slice(5) + '\n'
        continue
      }
      const frame = data
      data = ''
      const inspect =
        !skip &&
        (frame.includes('finish_reason') ||
          frame.includes('"usage"') ||
          frame.includes('response.completed') ||
          frame.includes('response.incomplete'))
      skip = false
      if (!inspect) continue
      try {
        const payload = JSON.parse(frame)
        const terminal = payload.type === 'response.completed' || payload.type === 'response.incomplete'
        const usage = terminal ? payload.response?.usage : payload.usage
        if (usage && typeof usage === 'object') onUsage?.()
        if (terminal) finished = true
        const choice = payload.choices?.[0]
        if (choice && typeof choice.finish_reason === 'string' && choice.finish_reason) finished = true
      } catch {
        /* The wire parser owns malformed JSON. */
      }
    }
    return finished
  }
}
