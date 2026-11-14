import { type ChildProcess, spawn } from 'node:child_process'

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
export class OwnedProcess {
  private ended = false
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  private startId: string | undefined
  get pid(): number {
    if (this.child.pid === undefined) throw new Error('owned process PID unavailable')
    return this.child.pid
  }
  private constructor(
    private readonly child: ChildProcess,
    private readonly identity: ReadIdentity,
  ) {
    this.exited = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => {
        this.ended = true
        resolve({ code, signal })
      })
    })
    // A spawn error is also returned by start(); retain rejection for later callers without an unhandled promise.
    void this.exited.catch(() => undefined)
    // Drain, never retain or publish product output that could contain bodies or credentials.
    child.stdout?.resume()
    child.stderr?.resume()
  }
  static async start(
    command: string[],
    options: { cwd: string; env: Record<string, string>; identity: ReadIdentity },
  ) {
    const [executable, ...args] = command
    if (!executable) throw new Error('missing executable')
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const owned = new OwnedProcess(child, options.identity)
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    const id = await options.identity(owned.pid)
    if (id.state === 'alive') owned.startId = id.startId
    // Unknown identity is retained as unsupported; never guess and kill it by PID.
    return owned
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
    if (this.ended || this.child.exitCode !== null || this.child.signalCode !== null || !this.startId)
      return false
    return safeSignal({ pid: this.pid, startId: this.startId }, this.identity, () => {
      if (!this.ended) this.child.kill(signal)
    })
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
