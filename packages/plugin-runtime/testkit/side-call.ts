import { createHash } from 'node:crypto'
import type { PreparedSideCall, SideCallOptions, SideCallPort, SideCallResult } from '@agnes/extension-api'

/** What the model answers: its text, or any other outcome a test wants the plugin to handle. */
export type SideCallReply = string | SideCallResult
export type FakeSideCall = SideCallPort & {
  /** The options of every call that was sent, in order. */
  readonly calls: readonly SideCallOptions[]
}

/**
 * A `ctx.sideCall` for unit tests: `reply` plays the model. It does not check option ranges, prices
 * or budgets; run the plugin in a real session for those.
 */
export function fakeSideCall(
  reply: (options: SideCallOptions) => SideCallReply | Promise<SideCallReply>,
): FakeSideCall {
  const calls: SideCallOptions[] = []
  const prepared = new WeakMap<PreparedSideCall, SideCallOptions>()
  const finished = new Map<string, { label: string; requestHash: string; result: SideCallResult }>()
  let next = 0
  return {
    calls,
    async prepare(options) {
      const { invocationId = `fake-${++next}`, ...content } = options
      const call = Object.freeze({
        invocationId,
        label: options.label,
        target: Object.freeze({ ...options.target }),
        adapter: null,
        deadlineMs: options.deadlineMs ?? 10_000,
        requestHash: createHash('sha256').update(JSON.stringify(content)).digest('hex'),
        estimate: Object.freeze({
          inputTokens: 1,
          source: 'estimate',
          projectedCredits: null,
          contextWindow: null,
        }),
      }) as PreparedSideCall
      prepared.set(call, structuredClone(options))
      return call
    },
    async invoke(call, signal) {
      const options = prepared.get(call)
      if (!options) throw new Error('This call was prepared by another port')
      const { invocationId, label, requestHash } = call
      const before = finished.get(invocationId)
      if (before) return before.result
      const ended = { invocationId, latencyMs: 0, replayed: false }
      // As in a session, a repeated id reads the record back, which does not hold the finish reason.
      const settle = (result: SideCallResult) => {
        const { finishReason: _, ...recorded } = result as SideCallResult & { finishReason?: unknown }
        const replay = ('replayed' in recorded ? { ...recorded, replayed: true } : recorded) as SideCallResult
        finished.set(invocationId, { label, requestHash, result: replay })
        return result
      }
      if (signal.aborted)
        return settle({
          ...ended,
          status: 'failed',
          reason: 'cancelled',
          retryable: false,
          dispatch: 'not-sent',
        })
      calls.push(options)
      const answer = await reply(options)
      if (typeof answer !== 'string') return settle(answer)
      const usage = {
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        credits: 0,
        creditSource: 'estimated' as const,
      }
      const ok = { ...ended, status: 'ok' as const, text: answer, finishReason: 'stop' as const, usage }
      if (options.output !== 'json') return settle(ok)
      try {
        return settle({ ...ok, json: JSON.parse(answer) })
      } catch {
        return settle({
          ...ok,
          status: 'failed',
          reason: 'invalid-output',
          retryable: false,
          dispatch: 'may-have-sent',
        })
      }
    },
    async status(invocationId) {
      const record = finished.get(invocationId)
      return record ? { status: 'finished', invocationId, ...record } : { status: 'absent', invocationId }
    },
  }
}
