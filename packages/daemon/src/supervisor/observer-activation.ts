/**
 * The Observer is off by default. Its 5 s tick runs only while the owner has at least one channel
 * enabled, and after the last one is disabled only until the work of that enabled period has
 * drained. `observing` reads the settled owner policy: true is on, false is off, and undefined (an
 * unreadable or mid-commit policy) keeps the current mode, so a transient read neither starts nor
 * stops the Observer. Before `start` (and after `stop`) mode changes run no timer.
 */
export function createObserverActivation(options: {
  signal: AbortSignal
  observing(): Promise<boolean | undefined>
  /** Whether an earlier enabled period left local usage state that a drain must settle. */
  retained(): boolean
  wake(): void
  intervalMs?: number
}) {
  let mode: 'off' | 'on' | 'draining' = 'off',
    started = false
  let timer: ReturnType<typeof setInterval> | undefined
  const read = () => options.observing().catch(() => undefined)
  const run = () => {
    if (!started || mode === 'off' || options.signal.aborted) return
    if (!timer) {
      timer = setInterval(options.wake, options.intervalMs ?? 5000)
      timer.unref()
    }
    options.wake()
  }
  const stop = () => {
    if (timer) clearInterval(timer)
    timer = undefined
  }
  const evaluate = async (startup = false) => {
    const on = await read()
    if (options.signal.aborted) return
    if (on) mode = 'on'
    else if (on === false && mode === 'on') mode = 'draining'
    else if (startup && mode === 'off' && options.retained()) mode = 'draining'
    run()
  }
  return {
    /** Daemon start: run the tick only if a channel is enabled or an earlier period left work. */
    start() {
      started = true
      return evaluate(true)
    },
    /** After every owner policy operation: start, begin draining, or stay as is. */
    evaluate: () => evaluate(),
    /** One tick's work: the reconcile pass while on, drain work while draining, else nothing. */
    async next(): Promise<'reconcile' | 'drain' | undefined> {
      const on = await read()
      if (on || (on === undefined && mode === 'on')) {
        mode = 'on'
        return 'reconcile'
      }
      if (mode === 'on') mode = 'draining'
      return mode === 'draining' ? 'drain' : undefined
    },
    /** An explicit owner operation while off may leave a hold or open files; drain them. */
    settle() {
      if (mode !== 'off') return
      mode = 'draining'
      run()
    },
    /** The drain finished: nothing runs until the owner enables a channel again. */
    drained() {
      if (mode === 'draining') mode = 'off'
      if (mode === 'off') stop()
    },
    stop() {
      started = false
      stop()
    },
    status: () => ({ mode, timer: timer !== undefined }),
  }
}
export type ObserverActivation = ReturnType<typeof createObserverActivation>

/**
 * Drain after the last channel is disabled: no new source reads or pins. Revocation fences already
 * ran synchronously in the policy operation; this waits for fenced deliveries and OTLP scopes to
 * settle and releases each session's inspection source hold (record holds stay under retention).
 * Returns false to retry on the next tick.
 */
export async function drainObserver(o: {
  signal: AbortSignal
  /** Disposes the coordinator: discovery, source pages and pins stop. */
  coordinator(): Promise<void>
  delivery: { fenceAll(): void; idle(): boolean }
  otlp: { fence(): void; health(): { scopes: number; jobs: number } }
  usage: { releaseInspection(signal: AbortSignal): Promise<void> }
}): Promise<boolean> {
  await o.coordinator()
  o.delivery.fenceAll()
  o.otlp.fence()
  const otlp = o.otlp.health()
  if (!o.delivery.idle() || otlp.scopes || otlp.jobs) return false
  await o.usage.releaseInspection(o.signal)
  return true
}
