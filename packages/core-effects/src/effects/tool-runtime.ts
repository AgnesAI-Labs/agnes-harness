import type {
  ToolRuntime,
  ToolRuntimeCall,
  ToolRuntimeExecution,
  ToolRuntimeProvider,
  ToolSchedulingPolicy,
} from '@agnes/extension-api'
import { scheduleBatch } from './scheduler.js'

const skipped = () => ({
  content: [{ type: 'text' as const, text: 'aborted before dispatch' }],
  isError: true,
})

/** Existing safe-run/exclusive-barrier scheduling, now usable by every loop. */
export const defaultToolRuntimeProvider = {
  id: 'default',
  version: '1.0.0',
  create(options: ToolSchedulingPolicy & { childParallel?: number }): ToolRuntime {
    if (!Number.isSafeInteger(options.maxParallel) || options.maxParallel < 1)
      throw new Error('tools.max_parallel must be a positive integer')
    let lifetime = new AbortController()
    let disposed = false
    const active = new Set<Promise<unknown>>()
    const run = <T>(signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      if (disposed) return Promise.reject(new Error('Tool runtime is disposed'))
      // A later turn gets a fresh cancellation scope after the previous calls have drained.
      if (lifetime.signal.aborted && active.size === 0) lifetime = new AbortController()
      const combined = AbortSignal.any([signal, lifetime.signal])
      const promise = work(combined)
      active.add(promise)
      return promise.finally(() => active.delete(promise))
    }
    const cancel = async () => {
      lifetime.abort()
      await Promise.allSettled([...active])
    }
    return {
      execute(call: ToolRuntimeCall, execution: ToolRuntimeExecution, signal: AbortSignal) {
        return run(signal, async (combined) =>
          combined.aborted ? skipped() : execution.dispatch(call, combined),
        )
      },
      batch(calls, execution, signal) {
        return run(signal, async (combined) => {
          const stopped = new AbortController()
          const batchSignal = AbortSignal.any([combined, stopped.signal])
          let failed = false
          let failure: unknown
          // An awaited child occupies a tool slot until it finishes. Pure delegation batches
          // may use the child limit; ordinary calls and exclusive barriers retain their policy.
          const childBatch = calls.every(
            (call) => call.name === 'subagent_spawn' || call.name === 'subagent_fork',
          )
          const maxParallel = (childBatch ? options.childParallel : undefined) ?? options.maxParallel
          const results = await scheduleBatch(
            calls.map((call, ordinal) => ({
              ordinal,
              concurrencySafe: call.concurrencySafe,
              run: async () => {
                try {
                  return await execution.dispatch(call, batchSignal)
                } catch (error) {
                  if (!failed) {
                    failed = true
                    failure = error
                  }
                  stopped.abort()
                  return skipped()
                }
              },
            })),
            { maxParallel, signal: batchSignal, onSkipped: skipped },
          )
          if (failed) throw failure
          return results
        })
      },
      cancel,
      async dispose() {
        disposed = true
        await cancel()
      },
    }
  },
} satisfies ToolRuntimeProvider

export type CachedToolRuntime = {
  provider: ToolRuntimeProvider
  maxParallel: number
  childParallel: number
  runtime: ToolRuntime
}

/** Retain each session-owned runtime through close so preset switches can drain existing batches. */
export async function sessionToolRuntime(
  instances: CachedToolRuntime[],
  provider: ToolRuntimeProvider,
  configuredParallel: number | undefined,
  maxFanOut: number,
  signal: AbortSignal,
): Promise<ToolRuntime> {
  const maxParallel = configuredParallel ?? 4
  const childParallel = configuredParallel ?? Math.max(1, maxFanOut)
  const cached = instances.find(
    (entry) =>
      entry.provider === provider &&
      entry.maxParallel === maxParallel &&
      entry.childParallel === childParallel,
  )
  if (cached) return cached.runtime
  const policy = provider.id === 'default' ? { maxParallel, childParallel } : { maxParallel }
  const runtime = await provider.create(policy, signal)
  instances.push({ provider, maxParallel, childParallel, runtime })
  if (signal.aborted) {
    await runtime.cancel()
    signal.throwIfAborted()
  }
  return runtime
}
