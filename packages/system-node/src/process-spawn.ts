import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, parse } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import {
  createWindowsProcessJob,
  windowsEnvironmentNamesEqual,
  windowsProcessStartTimeSync,
} from './index.js'
import {
  claimWindowsConfinement,
  type RestrictedLaunch,
  restrictedLaunch,
  type WindowsConfinement,
  windowsJobLaunch,
} from './process-restricted.js'

export { sealWindowsConfinement, type WindowsConfinement } from './process-restricted.js'

const windows = process.platform === 'win32' // guards-allow-platform: shared Windows lifecycle leaf.

type ExitStatus = { code: number | null; signal: string | null }
export type WindowsJobProcess = {
  pid: number
  stdin: Writable
  stdout: Readable
  stderr: Readable
  completion: Promise<ExitStatus & { cancelled: boolean; error?: Error; stoppedProcesses?: number }>
  terminate(): void
}
type Options = {
  cwd: string
  env: Record<string, string>
  /** Trusted Node executable, supplied explicitly; never substitute the CLI's SEA executable. */
  nodeExecutable: string
  signal?: AbortSignal
  /** Revalidate invocation authority before broker spawn, target creation and target resume. */
  checkLaunch?: () => void
  startupTimeoutMs?: number
  /** Extra parsing only for a known batch wrapper forwarding %* to a native program. */
  windowsBatch?: 'script' | 'argv-proxy'
  /** Run the target with a write-restricted Low integrity token; see sealWindowsConfinement. */
  confinement?: WindowsConfinement
}
const error = (code: string, message: string): Error => Object.assign(new Error(message), { code })
const validPid = (value: unknown): boolean => Number.isSafeInteger(value) && Number(value) > 0

/**
 * Windows names are case-insensitive; later layers (including empty values) override earlier ones. An `undefined` value
 * removes the variable, in whatever case an earlier layer spelled it, unless a later layer sets it again.
 */
export function mergeWindowsEnvironment(
  ...layers: Array<Readonly<Record<string, string | undefined>> | undefined>
): Record<string, string> {
  return mergeEnvironmentLayers(windowsEnvironmentNamesEqual, layers)
}

/** `mergeWindowsEnvironment` with the name comparison given, so its layering can be tested on any platform. */
export function mergeEnvironmentLayers(
  equal: (left: string, right: string) => boolean,
  layers: ReadonlyArray<Readonly<Record<string, string | undefined>> | undefined>,
): Record<string, string> {
  const entries: Array<[string, string | undefined]> = []
  for (const layer of layers)
    for (const entry of Object.entries(layer ?? {})) {
      const existing = entries.findIndex(([name]) => equal(name, entry[0]))
      if (existing < 0) entries.push(entry)
      else entries[existing] = entry
    }
  return Object.fromEntries(entries.filter((entry): entry is [string, string] => entry[1] !== undefined))
}

/** Owned finite command only. Shared daemons require a separate lifetime and must not use this gate. */
export function startWindowsJobProcess(argv: string[], options: Options): Promise<WindowsJobProcess> {
  if (!windows) return Promise.reject(error('ENOSYS', 'Windows process gate unavailable'))
  const timeout = options.startupTimeoutMs ?? 10_000
  if (
    !argv.length ||
    !argv[0] ||
    argv.some((arg) => typeof arg !== 'string' || arg.includes('\0')) ||
    !isAbsolute(options.cwd) ||
    parse(options.cwd).root.length < 2 ||
    options.cwd.includes('\0') ||
    !isAbsolute(options.nodeExecutable) ||
    parse(options.nodeExecutable).root.length < 2 ||
    options.nodeExecutable.includes('\0') ||
    !Number.isSafeInteger(timeout) ||
    timeout < 1 ||
    timeout > 2_147_483_647 ||
    (options.windowsBatch !== undefined && !['script', 'argv-proxy'].includes(options.windowsBatch)) ||
    Object.entries(options.env).some(
      ([key, value]) => !key || /[=\0]/.test(key) || typeof value !== 'string' || value.includes('\0'),
    )
  )
    return Promise.reject(error('EINVAL', 'Invalid Windows process gate options'))
  const confinement =
    options.confinement === undefined ? undefined : claimWindowsConfinement(options.confinement)
  if (options.confinement !== undefined && !confinement)
    return Promise.reject(
      error('E_WINDOWS_CONFINEMENT_INVALID', 'Windows confinement is not an unused sealed value'),
    )
  if (options.signal?.aborted)
    return Promise.reject(options.signal.reason ?? error('ABORT_ERR', 'Process start cancelled'))
  argv = [...argv]
  options = {
    ...options,
    env: mergeWindowsEnvironment(
      options.env,
      confinement?.tempRoot === undefined ? {} : { TEMP: confinement.tempRoot, TMP: confinement.tempRoot },
    ),
  }
  // NODE_OPTIONS/NODE_PATH and the business environment must not execute code before assignment.
  const bootstrapEnv = Object.fromEntries(
    ['SystemRoot', 'TEMP', 'TMP'].flatMap((key) =>
      process.env[key] === undefined ? [] : [[key, process.env[key] as string]],
    ),
  )
  let restricted: RestrictedLaunch | undefined
  let ordinary: ReturnType<typeof windowsJobLaunch> | undefined
  try {
    if (confinement)
      restricted = restrictedLaunch(
        argv,
        options.cwd,
        options.env,
        options.windowsBatch ?? 'script',
        confinement,
        bootstrapEnv,
      )
    else
      ordinary = windowsJobLaunch(
        argv,
        options.cwd,
        options.env,
        options.windowsBatch ?? 'script',
        bootstrapEnv,
      )
  } catch (cause) {
    return Promise.reject(cause)
  }
  return new Promise((resolve, reject) => {
    const job = createWindowsProcessJob()
    if (typeof job.contains !== 'function') {
      job.close()
      reject(error('E_SYSTEM_NATIVE_UNAVAILABLE', 'Rebuild native artifact for Windows launches'))
      return
    }
    let brokerPath: string
    try {
      brokerPath = createRequire(import.meta.url).resolve('@agnes/system-node/process-broker')
    } catch (cause) {
      job.close()
      reject(cause)
      return
    }
    let broker: ChildProcessWithoutNullStreams
    try {
      options.checkLaunch?.()
      broker = spawn(options.nodeExecutable, [brokerPath], {
        cwd: dirname(brokerPath),
        env: bootstrapEnv,
        windowsHide: true,
        detached: false,
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      }) as ChildProcessWithoutNullStreams // The first three stdio entries are explicitly pipes.
    } catch (cause) {
      job.close()
      reject(cause)
      return
    }
    let started = false
    let released = false
    // Every target stays suspended until the Host has proven it is inside this Job.
    let created: number | undefined
    let stopped = false
    let cancelled = false
    let failure: Error | undefined
    let targetExit: ExitStatus | undefined
    let stoppedProcesses: number | undefined
    let stopTimer: ReturnType<typeof setTimeout> | undefined
    let complete: (status: Awaited<WindowsJobProcess['completion']>) => void = () => {}
    const completion: WindowsJobProcess['completion'] = new Promise((done) => {
      complete = done
    })
    const terminate = () => {
      try {
        job.terminate()
      } catch (cause) {
        failure ??= cause as Error
      }
      // Also covers cancellation before the trusted broker was assigned to the Job.
      broker.kill('SIGKILL')
    }
    const stop = () => {
      if (stopped) return
      stopped = true
      if (released && !started && broker.connected) {
        // The suspended target may not have inherited this Job. Let its owning broker discard it
        // before terminating the broker; killing only the Job can otherwise leave its pipes open.
        stopTimer = setTimeout(terminate, 1000)
        try {
          broker.send({ type: 'abort' }, (cause) => {
            if (cause) terminate()
          })
        } catch {
          terminate()
        }
      } else terminate()
    }
    const abort = () => {
      cancelled = true
      stop()
    }
    const fail = (cause: Error) => {
      failure ??= cause
      stop()
    }
    const observation = setInterval(() => {
      try {
        job.terminationComplete()
      } catch (cause) {
        fail(cause as Error)
      }
    }, 20)
    const timer = setTimeout(
      () => fail(error('ETIMEDOUT', 'Windows process gate startup timed out')),
      timeout,
    )
    options.signal?.addEventListener('abort', abort, { once: true })
    // Close the registration race, without permitting the gate to release after cancellation.
    if (options.signal?.aborted) abort()
    broker.once('error', fail)
    broker.once('spawn', () => {
      if (stopped) broker.kill('SIGKILL')
    })
    broker.stdin.on('error', () => {}) // The target may intentionally exit without reading stdin.
    broker.stdout.on('error', fail)
    broker.stderr.on('error', fail)
    broker.on('message', (raw) => {
      if (stopped) return
      const message = raw as Record<string, unknown> | null
      if (!message || typeof message !== 'object') {
        fail(error('EPROTO', 'Invalid process gate reply'))
        return
      }
      if (message.type === 'ready' && message.version === 1 && !released) {
        try {
          const pid = broker.pid
          const identity = pid === undefined ? null : windowsProcessStartTimeSync(pid)
          if (pid === undefined || identity === null)
            throw error('E_PROCESS_EXITED', 'Process gate exited before assignment')
          job.assign(pid, identity)
          options.checkLaunch?.()
          released = true
          broker.send(
            restricted
              ? { type: 'run-restricted', cwd: options.cwd, ...restricted }
              : {
                  type: 'run',
                  cwd: options.cwd,
                  ...ordinary,
                },
            (cause) => {
              if (cause) fail(cause)
            },
          )
        } catch (cause) {
          fail(cause as Error)
        }
      } else if (
        message.type === 'created' &&
        released &&
        created === undefined &&
        validPid(message.pid) &&
        typeof message.start === 'string'
      ) {
        created = Number(message.pid)
        try {
          // Do not rely on implicit Job inheritance in a managed/nested Host. The target is still
          // suspended, and assign verifies the same creation identity before changing membership.
          if (!job.contains?.(created, message.start)) job.assign(created, message.start)
          if (!job.contains?.(created, message.start))
            throw error('E_JOB_MEMBERSHIP', 'Windows process is outside its Job')
          options.checkLaunch?.()
          broker.send({ type: 'resume' }, (cause) => {
            if (cause) fail(cause)
          })
        } catch (cause) {
          fail(cause as Error)
        }
      } else if (
        message.type === 'started' &&
        released &&
        !started &&
        validPid(message.pid) &&
        created !== undefined &&
        Number(message.pid) === created
      ) {
        started = true
        clearTimeout(timer)
        resolve({
          pid: Number(message.pid),
          stdin: broker.stdin,
          stdout: broker.stdout,
          stderr: broker.stderr,
          completion,
          terminate: abort,
        })
      } else if (
        message.type === 'exit' &&
        started &&
        !targetExit &&
        (message.code === null || Number.isInteger(message.code)) &&
        (message.signal === null || typeof message.signal === 'string')
      ) {
        targetExit = { code: message.code as number | null, signal: message.signal as string | null }
        try {
          // The target exited; the trusted broker is the one non-descendant still in the Job.
          stoppedProcesses = Math.max(0, job.activeProcessCount() - 1)
        } catch (cause) {
          failure ??= cause as Error
        }
        stop()
      } else if (
        message.type === 'error' &&
        typeof message.code === 'string' &&
        /^[A-Z0-9_]+$/.test(message.code)
      ) {
        const failure = error(message.code, 'Windows target process could not start')
        const win32Code = message.win32Code
        if (
          typeof win32Code === 'number' &&
          Number.isInteger(win32Code) &&
          win32Code > 0 &&
          win32Code <= 0xffffffff
        )
          Object.assign(failure, { win32Code })
        fail(failure)
      } else fail(error('EPROTO', 'Unexpected process gate reply'))
    })
    broker.once('exit', () => {
      stop()
      terminate()
    })
    broker.once('close', (code, signal) => {
      clearTimeout(timer)
      clearTimeout(stopTimer)
      clearInterval(observation)
      options.signal?.removeEventListener('abort', abort)
      void (async () => {
        try {
          const deadline = Date.now() + 5000
          while (!job.terminationComplete()) {
            if (Date.now() >= deadline)
              throw error('E_JOB_CLEANUP_TIMEOUT', 'Windows job did not finish terminating')
            await new Promise((done) => setTimeout(done, 10))
          }
        } catch (cause) {
          failure ??= cause as Error
        } finally {
          try {
            job.close()
          } catch (cause) {
            failure ??= cause as Error
          }
        }
        if (!targetExit && !cancelled)
          failure ??= error('E_PROCESS_GATE_EXIT', 'Process gate exited without a target result')
        if (!started) reject(failure ?? error('ABORT_ERR', 'Windows process start cancelled'))
        complete({
          ...(targetExit ?? { code, signal }),
          cancelled,
          ...(failure ? { error: failure } : {}),
          ...(stoppedProcesses === undefined ? {} : { stoppedProcesses }),
        })
      })()
    })
  })
}
