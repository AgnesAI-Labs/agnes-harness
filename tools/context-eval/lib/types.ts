import type { LedgerRow } from './ledger.ts'

export type RunCtx = {
  runId: string
  /** Fresh empty folder (plus the trajectory's seed files) the session works in. */
  workspace: string
  /** Names of the stub tools on offer when the run starts. */
  offered: string[]
  specFile: string
}

export type TurnOutcome = { reason: string; exitCode: number; text: string; errorCode?: string; wallMs: number }

export type Driver = {
  kind: 'cli' | 'in-process'
  dataDir(): string
  /** Once per process: home, profile, stub tools. */
  prepare(): Promise<void>
  /** Per run, after the spec and state files are written. */
  begin(run: RunCtx): Promise<void>
  /** The stub's offered tool list changed (state file already written). */
  offer(names: string[]): Promise<void>
  turn(text: string): Promise<TurnOutcome>
  end(): Promise<{ sessionKey: string | null; rows: LedgerRow[] }>
  close(): Promise<void>
}
