import { performance } from 'node:perf_hooks'
import { OwnedProcess, type ReadIdentity } from './processes.js'
/** Sequential credential-free metadata helper. An undrained operation blocks all later launches. */
export class HostCommands {
  private active: OwnedProcess | undefined
  private blocked = false
  private readySettled = false
  constructor(
    private readonly identity: ReadIdentity,
    private readonly cwd: string,
    private readonly deadlineMs = 2000,
  ) {
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 2000)
      throw new Error('metadata-deadline-bound')
  }
  async run(executable: string, args: string[], input?: Uint8Array) {
    if (this.blocked || this.active)
      return { status: 'unverified' as const, reason: 'undrained-helper', bytes: null }
    if (
      args.length > 8 ||
      [executable, ...args].some((s) => s.length > 1024 || s.includes('\0')) ||
      (input && input.byteLength > 65536)
    )
      return { status: 'unverified' as const, reason: 'command-bound', bytes: null }
    let timer: ReturnType<typeof setTimeout> | undefined
    this.readySettled = false
    const startedMs = performance.now()
    try {
      const child = OwnedProcess.launch([executable, ...args], {
        cwd: this.cwd,
        env: { LANG: 'C', LC_ALL: 'C' },
        identity: this.identity,
        captureBytes: 65536,
        ...(input ? { input } : {}),
      })
      this.active = child
      let timedOut = false,
        ready = false
      const operation = child.ready.then(
        () => {
          ready = true
          this.readySettled = true
          return child.exited
        },
        () => {
          ready = true
          this.readySettled = true
          throw new Error('metadata-start')
        },
      )
      const exit = await Promise.race([
        operation,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true
            resolve(undefined)
          }, this.deadlineMs)
        }),
      ])
      if (performance.now() - startedMs > this.deadlineMs) timedOut = true
      if (timedOut || !exit) {
        if (!ready) {
          this.blocked = true
          return { status: 'unverified' as const, reason: 'undrained-helper', bytes: null }
        }
        try {
          await child.drain(this.deadlineMs)
        } catch {
          this.blocked = true
          return { status: 'unverified' as const, reason: 'undrained-helper', bytes: null }
        }
        return { status: 'unverified' as const, reason: 'command-deadline', bytes: null }
      }
      const capture = child.capturedOutput()
      if (exit.code !== 0 || exit.signal !== null || !capture || capture.overflow || capture.inputFailed)
        return { status: 'unverified' as const, reason: 'command-failed-or-output-bound', bytes: null }
      return { status: 'captured' as const, reason: null, bytes: capture.bytes }
    } catch {
      return { status: 'unverified' as const, reason: 'command-unavailable', bytes: null }
    } finally {
      clearTimeout(timer)
      if (this.active?.closed() && this.readySettled) this.active = undefined
      else if (this.active) this.blocked = true
    }
  }
  async drain() {
    if (!this.active) return true
    try {
      await this.active.drain(this.deadlineMs)
      if (this.active.closed() && this.readySettled) {
        this.active = undefined
        return true
      }
    } catch {
      /* Keep the original operation; never infer death from a timeout. */
    }
    this.blocked = true
    return false
  }
}
