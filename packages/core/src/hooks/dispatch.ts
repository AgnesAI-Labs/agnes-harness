import { presetDefaults } from '@agnes/core-common/step/preset'
import { withTimeout } from '@agnes/core-effects/effects/wrap'
import type { Timers } from '@agnes/core-ledger/log/session-log'
import { HOOK_TABLE, type HookEvent } from '@agnes/protocol'
import { HookBlockedError } from './block.js'

type HookFailure = 'timeout' | 'cancelled' | 'execution' | 'result'
export type DispatchFailure = { event: HookEvent; source: string; message: string; failure: HookFailure }
export type DispatchEntry<T> = {
  source: string
  pluginRowId?: string
  /** Close invocation-owned effects even when timeout stops awaiting the handler. */
  close?: () => Promise<void> | undefined
  contextBlocking?: boolean
  /** The owner took this plugin's access away: what it then fails to do is no reason to block. */
  withdrawn?: () => boolean
  timeoutMs?: number
  /** Invocation must not commit shared state; commit runs only after successful bounded completion. */
  invoke: (context: { signal: AbortSignal; replayed: boolean }) => T | Promise<T>
}
export type DispatchOutcome<T> =
  | { kind: 'ok'; results: Array<{ source: string; value: T }> }
  | { kind: 'rejected'; source: string; reason: string; failure: HookFailure; blocked?: HookBlockedError }

type Options = {
  eventsPerTurn?: number
  timers?: Timers
  onFailure: (failure: DispatchFailure) => unknown
  diag: (
    name: 'hook-failed' | 'hook-quota',
    data: { event: HookEvent; source?: string; message?: string; failure?: HookFailure },
  ) => unknown
}

const systemTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** Per-session scheduling only. The engine owns author/wire validation and event-specific commits. */
export class HookDispatch {
  private used = 0
  private quotaReported = false
  private readonly limit: number

  constructor(private readonly options: Options) {
    this.limit = options.eventsPerTurn ?? presetDefaults().ext.eventsPerTurn
    if (!Number.isSafeInteger(this.limit) || this.limit < 0) throw new Error('invalid hook event quota')
  }

  resetTurn(): void {
    this.used = 0
    this.quotaReported = false
  }

  private report(
    name: 'hook-failed' | 'hook-quota',
    event: HookEvent,
    source?: string,
    failure: HookFailure = 'execution',
  ): void {
    // Never await diagnostic sinks: a failed or stuck sink cannot disable a safety decision.
    const data =
      source === undefined ? { event } : { event, source, message: 'hook execution failed', failure }
    try {
      void Promise.resolve(this.options.diag(name, data)).catch(() => undefined)
    } catch {
      /* contained */
    }
    if (source !== undefined) {
      try {
        void Promise.resolve(
          this.options.onFailure({ event, source, message: 'hook execution failed', failure }),
        ).catch(() => undefined)
      } catch {
        /* contained */
      }
    }
  }

  private async call<T>(
    event: HookEvent,
    entry: DispatchEntry<T>,
    signal: AbortSignal,
    replayed: boolean,
  ): Promise<{ ok: true; value: T } | { ok: false; failure: HookFailure; blocked?: HookBlockedError }> {
    const controller = new AbortController()
    let boundaryFailure: 'timeout' | 'cancelled' | undefined
    const abort = () => {
      boundaryFailure ??= 'cancelled'
      controller.abort()
    }
    const timers = this.options.timers ?? systemTimers
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    try {
      if (controller.signal.aborted) throw new Error('aborted hook')
      const pending = Promise.resolve().then(() => {
        if (controller.signal.aborted) throw new Error('aborted hook')
        return entry.invoke({ signal: controller.signal, replayed })
      })
      return {
        ok: true,
        value: await withTimeout(
          pending,
          entry.timeoutMs ?? HOOK_TABLE[event].timeoutMs,
          event,
          controller.signal,
          {
            setTimeout: (fn, ms) =>
              timers.setTimeout(() => {
                boundaryFailure ??= 'timeout'
                fn()
              }, ms),
            clearTimeout: (handle) => timers.clearTimeout(handle),
          },
        ),
      }
    } catch (error) {
      const failure = boundaryFailure ?? 'execution'
      // Only the bundled prompt adapter may turn a context-first denial into a normal blocked turn.
      // The context adapter can drop failed guidance; a deliberate policy block must survive it.
      if (event === 'context' && entry.contextBlocking && error instanceof HookBlockedError)
        return { ok: false, failure, blocked: error }
      // Error text can contain extension credentials or input; record only trusted attribution.
      this.report('hook-failed', event, entry.source, failure)
      return { ok: false, failure }
    } finally {
      signal.removeEventListener('abort', abort)
      controller.abort()
      await entry.close?.()
    }
  }

  async run<T>(
    event: HookEvent,
    entries: readonly DispatchEntry<T>[],
    signal: AbortSignal,
    options: {
      replayed?: boolean
      commit?: (value: T, source: string, pluginRowId?: string) => void
      terminal?: (value: T) => boolean
    } = {},
  ): Promise<DispatchOutcome<T>> {
    const spec = HOOK_TABLE[event]
    const replayed = options.replayed ?? false
    if (replayed && !spec.replayOnResume) return { kind: 'ok', results: [] }
    if (spec.category === 'observe') {
      if (this.used >= this.limit) {
        if (!this.quotaReported) {
          this.quotaReported = true
          this.report('hook-quota', event)
        }
        return { kind: 'ok', results: [] }
      }
      this.used++
    }
    const snapshot = entries.map((entry) => ({ ...entry }))
    if (spec.mode === 'emit') {
      for (const entry of snapshot) void this.call(event, entry, signal, replayed)
      return { kind: 'ok', results: [] }
    }
    if (spec.mode === 'parallel') {
      const outcomes = await Promise.all(snapshot.map((entry) => this.call(event, entry, signal, replayed)))
      return {
        kind: 'ok',
        results: outcomes.flatMap((outcome, index) => {
          const entry = snapshot[index]
          return outcome.ok && entry ? [{ source: entry.source, value: outcome.value }] : []
        }),
      }
    }
    const results: Array<{ source: string; value: T }> = []
    for (const entry of snapshot) {
      const outcome = await this.call(event, entry, signal, replayed)
      if (!outcome.ok) {
        // An open session still runs the hooks of a plugin the owner switched off, and its model calls
        // are refused. That failure blocks nothing. A failed `context` hook never blocks, and its
        // rejection is what drops the text the hook added earlier.
        const skipped = event !== 'context' && !signal.aborted && entry.withdrawn?.()
        if (spec.failPolicy === 'closed' && !skipped)
          return {
            kind: 'rejected',
            source: entry.source,
            reason: 'hook execution failed',
            failure: outcome.failure,
            ...(outcome.blocked ? { blocked: outcome.blocked } : {}),
          }
        continue
      }
      try {
        // State changes happen after timeout arbitration, never inside an extension promise.
        if (spec.mode === 'waterfall') options.commit?.(outcome.value, entry.source, entry.pluginRowId)
        const terminal = spec.mode === 'serial' && options.terminal?.(outcome.value)
        results.push({ source: entry.source, value: outcome.value })
        if (terminal) break
      } catch {
        this.report('hook-failed', event, entry.source, 'result')
        if (spec.failPolicy === 'closed')
          return {
            kind: 'rejected',
            source: entry.source,
            reason: 'hook execution failed',
            failure: 'result',
          }
      }
    }
    return { kind: 'ok', results }
  }
}
