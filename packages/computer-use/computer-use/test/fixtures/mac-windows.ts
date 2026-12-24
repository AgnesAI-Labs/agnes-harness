import { randomUUID } from 'node:crypto'
import { syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import type { JsonValue } from '@agnes/protocol'
import { vi } from 'vitest'
import { writeGuard } from '../../src/runtime/input.js'
import { type MethodDevice, methodReview } from '../../src/runtime/method-review.js'
import { setup } from './desktop.js'

export const window = { appHandle: 'editor', windowId: 'front' }
export const element = { ...window, snapshotId: 'obs', elementId: 'button' }
export const signal = new AbortController().signal
export function session(mode: 'step' | 'app' = 'step', profile?: Parameters<typeof syntheticDesktop>[1]) {
  const { id } = setup()
  const live = { revision: 1, current: true }
  const owner = {
    ...syntheticCall,
    actor: id.actor,
    session: id.session,
    lane: id.lane,
    generation: id.generation,
    definitionFingerprint: id.definitionFingerprint,
    cancelEpoch: 7,
    permissionMode: mode,
  }
  const { connection, probe } = syntheticDesktop(owner, profile)
  const invoke = vi.fn<MethodDevice['invoke']>(async () => ({ dispatched: true }))
  connection.operate = async (_, method, abort) =>
    invoke(JSON.parse(method.request), id, method.operationId, abort)
  const device: MethodDevice = {
    owner,
    target: probe.peer.spec,
    identity: owner.rootId,
    connection,
    mode,
    epoch: 7,
    label: 'Editor',
    clipboard: () => true,
    revision: () => live.revision,
    current: () => live.current,
    authorize: async () => {},
    async invoke(op, id, operationId, abort, send) {
      return send ? send() : invoke(op, id, operationId, abort)
    },
  }
  const review = methodReview(
    { instanceId: 'instance', generation: id.generation, integrity: 'trusted' },
    writeGuard(),
    async () => device,
    () => live.current,
  )
  const prepare = async (method: string, params: Record<string, JsonValue>, text = 'inspect', seq = 1) => {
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
    const run = async (input: JsonValue = op, abort = signal) => {
      const token = await issue()
      return review.invocation(token).invoke(call.toolUseId, input, abort)
    }
    return { call, op, ready, issue, run }
  }
  return { live, device, review, prepare, invoke, probe }
}
