import { type ChildProcess, spawn } from 'node:child_process'
import { performance } from 'node:perf_hooks'

export type Identity =
  | { state: 'alive'; startId: string }
  | { state: 'dead' }
  | { state: 'unknown'; reason: string }
export type ReadIdentity = (pid: number) => Promise<Identity>
export async function safeSignal(
  owner: { pid: number; startId: string },
  identity: ReadIdentity,
  signal: () => void,
): Promise<boolean> {
  const actual = await identity(owner.pid)
  if (actual.state !== 'alive' || actual.startId !== owner.startId) return false
  signal()
  return true
}
/** Credential-free child environment. No inherited provider secrets, NODE_OPTIONS, HOME or PATH. */
export function childEnvironment(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return { AGH_HOME: home, AGNES_PROFILE: 'local-dev', LANG: 'en_US.UTF-8', ...extra }
}
export type OwnedIdentity = {
  pid: number
  startId: string
  beforeSpawnMs: number
  spawnSeenMs: number
  identitySeenMs: number
}
export type CloseFact = { code: number | null; signal: NodeJS.Signals | null; observedMs: number }
export type LaunchOptions = {
  cwd: string
  env: Record<string, string>
  identity: ReadIdentity
  captureBytes?: number
  input?: Uint8Array
}
export class OwnedProcess {
  private ended = false
  ready: Promise<void> = Promise.resolve()
  private identityPending = true
  private spawnSeenMs = 0
  private identitySeenMs = 0
  private closeFact: CloseFact | undefined
  private capture: Buffer | undefined
  private captured = 0
  private seenOutput = 0
  private overflow = false
  private inputFailed = false
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  private startId: string | undefined
  get pid(): number {
    if (this.child.pid === undefined) throw new Error('owned process PID unavailable')
    return this.child.pid
  }
  private constructor(
    private readonly child: ChildProcess,
    private readonly identity: ReadIdentity,
    private readonly beforeSpawnMs: number,
    captureBytes?: number,
    input?: Uint8Array,
  ) {
    if (captureBytes !== undefined) this.capture = Buffer.alloc(captureBytes)
    this.exited = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => {
        this.ended = true
        this.closeFact = { code, signal, observedMs: performance.now() }
        resolve({ code, signal })
      })
    })
    // A spawn error is also returned by start(); retain rejection for later callers without an unhandled promise.
    void this.exited.catch(() => undefined)
    // Opt-in helpers retain only bounded stdout; count and discard stderr against the same cap.
    const count = (length: number) => {
      const limit = this.capture?.length ?? 0
      this.seenOutput = Math.min(limit + 1, this.seenOutput + length)
      if (this.seenOutput > limit) this.overflow = true
    }
    // Ordinary product children only drain output.
    if (this.capture)
      child.stdout?.on('data', (bytes: Buffer) => {
        count(bytes.length)
        const remaining = (this.capture?.length ?? 0) - this.captured
        if (bytes.length > remaining) this.overflow = true
        const copied = Math.min(bytes.length, remaining)
        if (copied > 0) {
          bytes.copy(this.capture as Buffer, this.captured, 0, copied)
          this.captured += copied
        }
      })
    child.stdout?.resume()
    child.stdin?.on('error', () => {
      this.inputFailed = true
    })
    if (input) child.stdin?.end(input)
    if (this.capture) child.stderr?.on('data', (bytes: Buffer) => count(bytes.length))
    child.stderr?.resume()
  }
  static async start(command: string[], options: LaunchOptions) {
    const owned = OwnedProcess.launch(command, options)
    await owned.ready
    return owned
  }
  /** Acquire the actual child handle before asynchronous identity admission can stall or fail. */
  static launch(command: string[], options: LaunchOptions) {
    const [executable, ...args] = command
    if (!executable) throw new Error('missing executable')
    if (
      options.captureBytes !== undefined &&
      (!Number.isSafeInteger(options.captureBytes) ||
        options.captureBytes < 1 ||
        options.captureBytes > 65536)
    )
      throw new Error('capture bound')
    if (options.input && options.input.byteLength > 65536) throw new Error('input bound')
    const beforeSpawnMs = performance.now()
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })
    const owned = new OwnedProcess(
      child,
      options.identity,
      beforeSpawnMs,
      options.captureBytes,
      options.input,
    )
    owned.ready = new Promise<void>((resolve, reject) => {
      child.once('spawn', () => {
        owned.spawnSeenMs = performance.now()
        resolve()
      })
      child.once('error', reject)
    }).then(async () => {
      try {
        const id = await options.identity(owned.pid)
        owned.identitySeenMs = performance.now()
        if (id.state === 'alive' && !owned.ended && child.exitCode === null && child.signalCode === null)
          owned.startId = id.startId
      } catch {
        /* Unknown identity is not permission to signal a numeric PID. */
      }
      owned.identityPending = false
    })
    void owned.ready.catch(() => undefined)
    // Unknown identity is retained as unsupported; never guess and kill it by PID.
    return owned
  }
  owner(): OwnedIdentity | undefined {
    if (
      this.identityPending ||
      this.ended ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null ||
      !this.startId
    )
      return undefined
    return {
      pid: this.pid,
      startId: this.startId,
      beforeSpawnMs: this.beforeSpawnMs,
      spawnSeenMs: this.spawnSeenMs,
      identitySeenMs: this.identitySeenMs,
    }
  }
  closed(): CloseFact | undefined {
    return this.closeFact ? { ...this.closeFact } : undefined
  }
  capturedOutput() {
    return this.ended && this.capture
      ? {
          bytes: Buffer.from(this.capture.subarray(0, this.captured)),
          overflow: this.overflow,
          inputFailed: this.inputFailed,
        }
      : undefined
  }
  async drain(timeoutMs = 15_000): Promise<void> {
    const wait = async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          this.exited,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('owned process exit drain deadline')), timeoutMs)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    if (this.ended) {
      await this.exited
      return
    }
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      await wait()
      return
    }
    if (!(await this.stop())) throw new Error('owned process identity unavailable; refusing signal')
    try {
      await wait()
    } catch {
      if (!(await this.stop('SIGKILL'))) throw new Error('owned process cannot be safely escalated')
      await wait()
    }
  }
  async stop(signal: NodeJS.Signals = 'SIGTERM'): Promise<boolean> {
    const owner = this.owner()
    if (!owner) return false
    let signalled = false
    await safeSignal(owner, this.identity, () => {
      const current = this.owner()
      if (current?.pid === owner.pid && current.startId === owner.startId) signalled = this.child.kill(signal)
    })
    return signalled
  }
}

/** Acquire cleanup ownership before any caller work; retain the original failure after cleanup. */
export async function withOwnedProcess<T>(
  start: () => Promise<OwnedProcess>,
  use: (child: OwnedProcess) => Promise<T>,
  afterDrain?: (child: OwnedProcess) => Promise<void>,
): Promise<T> {
  const child = await start()
  let outcome: { ok: true; value: T } | { ok: false; error: unknown }
  let cleanupFailed = false
  let cleanupError: unknown
  try {
    outcome = { ok: true, value: await use(child) }
  } catch (error) {
    outcome = { ok: false, error }
  } finally {
    try {
      await child.drain()
    } catch (error) {
      cleanupFailed = true
      cleanupError = error
    }
    try {
      await afterDrain?.(child)
    } catch (error) {
      if (!cleanupFailed) cleanupError = error
      cleanupFailed = true
    }
  }
  if (!outcome.ok) throw outcome.error
  if (cleanupFailed) throw cleanupError
  return outcome.value
}
