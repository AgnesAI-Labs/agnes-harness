import type { Client } from '@agnes/sdk'
import type { Runner, RunnerLog } from './runner.js'

type Instance = Readonly<{
  client: Pick<Client, 'on'>
  runner: Pick<Runner, 'start' | 'stopIntake' | 'stop'> & Partial<Pick<Runner, 'status'>>
  onStarted?(isCurrent: () => boolean): void
}>

async function backoff(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

/** Owns exactly one Channel Runner and replaces it only after its SDK Client went terminal. */
export function createRunnerSupervisor(
  create: () => Promise<Instance>,
  log: Pick<RunnerLog, 'warn'>,
  options: { baseMs?: number; maxMs?: number; wait?: typeof backoff } = {},
): Pick<Runner, 'start' | 'stopIntake' | 'stop'> {
  const abort = new AbortController()
  let active: (Instance & { unsubscribe: () => void; intakeStopped: boolean }) | undefined
  let starting: Promise<void> | undefined
  let recovery: Promise<void> | undefined
  let stopping = false
  let authExpired = false
  let stopPromise: Promise<void> | undefined
  let retirementFailure: Error | undefined
  let retiring: Promise<void> | undefined

  function isAuthExpired(instance: Instance | undefined = active): boolean {
    if (instance?.runner.status?.().channel === 'auth-expired') authExpired = true
    return authExpired
  }

  function retire(drainMs = 5_000): Promise<void> {
    if (retirementFailure) return Promise.reject(retirementFailure)
    if (retiring) return retiring
    const old = active
    if (!old) return Promise.resolve()
    old.unsubscribe()
    stopIntake(old)
    retiring = (async () => {
      try {
        await old.runner.stop({ drainMs })
        if (active === old) active = undefined
      } catch {
        retirementFailure = new Error('channel shutdown could not be confirmed')
        throw retirementFailure
      }
    })().finally(() => {
      retiring = undefined
    })
    return retiring
  }

  function stopIntake(instance: NonNullable<typeof active>): void {
    if (instance.intakeStopped) return
    instance.intakeStopped = true
    instance.runner.stopIntake()
  }

  async function startFresh(): Promise<void> {
    if (isAuthExpired()) return
    const instance = await create()
    if (stopping) {
      active = { ...instance, unsubscribe: () => {}, intakeStopped: false }
      await retire(0)
      return
    }
    if (isAuthExpired(instance)) {
      active = { ...instance, unsubscribe: () => {}, intakeStopped: false }
      return
    }
    let closed = false
    const unsubscribe = instance.client.on('closed', () => {
      if (stopping || isAuthExpired(instance)) return
      closed = true
      scheduleRecovery()
    })
    active = { ...instance, unsubscribe, intakeStopped: false }
    const isCurrent = () =>
      !closed && !stopping && active?.runner === instance.runner && !active.intakeStopped
    try {
      await instance.runner.start()
      if (isAuthExpired(instance)) {
        unsubscribe()
        return
      }
      if (closed) throw new Error('channel SDK closed during startup')
      if (isCurrent()) instance.onStarted?.(isCurrent)
    } catch (error) {
      if (isAuthExpired(instance)) {
        unsubscribe()
        return
      }
      await retire()
      throw error
    }
  }

  function scheduleRecovery(): void {
    if (stopping || recovery || isAuthExpired()) return
    recovery = (async () => {
      // A terminal event may arrive while runner.start is still subscribing. Let that startup
      // settle before teardown so a late subscription cannot outlive the retired runner.
      await starting?.catch(() => undefined)
      if (stopping || isAuthExpired()) return
      await retire()
      let delay = options.baseMs ?? 250
      const max = options.maxMs ?? 5_000
      while (!stopping && !isAuthExpired()) {
        await (options.wait ?? backoff)(delay, abort.signal)
        if (stopping || isAuthExpired()) break
        try {
          await startFresh()
          return
        } catch {
          if (isAuthExpired()) return
          if (retirementFailure) throw retirementFailure
          if (!stopping) log.warn('channel daemon client rebuild failed; retrying')
          delay = Math.min(max, delay * 2)
        }
      }
    })()
      .catch(() => {
        log.warn('channel shutdown could not be confirmed; replacement blocked')
      })
      .finally(() => {
        recovery = undefined
      })
  }

  return {
    start() {
      if (retirementFailure) return Promise.reject(retirementFailure)
      if (stopping) return Promise.reject(new Error('channel runner supervisor is stopped'))
      if (active && !starting) return Promise.resolve()
      starting ??= startFresh().finally(() => {
        starting = undefined
      })
      return starting
    },
    stopIntake() {
      if (active) stopIntake(active)
    },
    stop(options) {
      stopPromise ??= (async () => {
        stopping = true
        abort.abort()
        await starting?.catch(() => undefined)
        await retire(options?.drainMs)
        await recovery
        await retire(options?.drainMs)
      })()
      return stopPromise
    },
  }
}
