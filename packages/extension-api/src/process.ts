import type { SandboxEnforcement } from './common.js'
import type { SandboxExecRequest } from './sandbox-provider.js'

export type ProcessOutput = Readonly<{ stream: 'stdout' | 'stderr'; text: string }>
export type ProcessExit = Readonly<{
  code: number | null
  signal?: string
  error?: Error
  sandboxDenial?: string
  stoppedProcesses?: number
  /**
   * The process exited, but something outside the process tree it stopped (such as a daemon that
   * moved to its own session) still held the output open. The Host stopped capturing the output about
   * a second after the exit and left that process running.
   */
  detachedOutput?: true
  /**
   * The Host let go of a still-running process tree through `release()`. Nothing was stopped and
   * nothing after this is captured; `code` is null.
   */
  released?: true
}>
/** Open is invocation-authorized; the returned process is owned by the session, not the call. */
export type SandboxProcessRequest = SandboxExecRequest &
  Readonly<{
    pty?: Readonly<{ columns: number; rows: number }>
  }>
export interface SandboxProcess {
  /** PID of the supervised process when the provider exposes one. */
  readonly pid?: number
  /** Launch supplied all input and closed stdin. */
  readonly stdinSealed?: true
  readonly enforcement: SandboxEnforcement
  /** Resolves after the PTY output stream ends, even if its process is still alive. */
  readonly ptyOutputEnded?: Promise<void>
  readonly exited: Promise<ProcessExit>
  onOutput(listener: (chunk: ProcessOutput) => void): () => void
  write(text: string): Promise<void>
  resize(columns: number, rows: number): Promise<void>
  signal(signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP'): Promise<void>
  /** Kill the process tree and join its exit; idempotent. */
  close(): Promise<void>
  /**
   * Let go of the process tree without stopping it, so it outlives the Host. Later output is read
   * by a detached drain and dropped, so a write does not fail once the Host is gone. `exited` then
   * settles with `released: true`. Optional; idempotent; a no-op once the process has ended.
   */
  release?(): Promise<void>
}
export type OpenProcess = (request: SandboxProcessRequest) => Promise<SandboxProcess>
