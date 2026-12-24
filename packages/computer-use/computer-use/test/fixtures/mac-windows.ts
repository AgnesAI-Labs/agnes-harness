import { randomUUID } from 'node:crypto'
import { vi } from 'vitest'
import { macWriteGuard } from '../../src/runtime/mac-input.js'
import { type MethodDevice, methodReview } from '../../src/runtime/mac-method-review.js'
import { setup } from './desktop.js'

export const window = { appHandle: 'editor', windowId: 'front' }
export const element = { ...window, snapshotId: 'obs', elementId: 'button' }
export const signal = new AbortController().signal
export function session(mode: 'step' | 'app' = 'step') {
  const { id } = setup()
  const live = { revision: 1, current: true }
  const invoke = vi.fn<MethodDevice['invoke']>(async () => ({ dispatched: true }))
  const device: MethodDevice = {
    mode,
    epoch: 7,
    label: 'Editor',
    revision: () => live.revision,
    current: () => live.current,
    authorize: async () => {},
    invoke,
  }
  const review = methodReview(
    { instanceId: 'instance', generation: id.generation, integrity: 'trusted' },
    macWriteGuard(),
    async () => device,
    () => live.current,
  )
  const prepare = async (method: string, params: object, text = 'inspect', seq = 1) => {
    const call = { ...id, toolUseId: randomUUID(), imageInput: true }
    const op = { method, params }
    const ready = await review.prepare(call, op, signal, { seq, text })
    const issue = (change: object = {}) => {
      if (!('reviewId' in ready)) throw Error('not approved')
      return review.issuePermit(
        call,
        {
          ...ready,
          generation: call.generation,
          attempt: 1,
          authorizationId: randomUUID(),
          effectId: randomUUID(),
          intentSeq: '1',
          decisionId: randomUUID(),
          ...change,
        },
        signal,
      )
    }
    const run = async (input: unknown = op, abort = signal) => {
      const token = await issue()
      return review.invocation(token).invoke(call.toolUseId, input, abort)
    }
    return { call, op, ready, issue, run }
  }
  return { live, device, review, prepare, invoke }
}
