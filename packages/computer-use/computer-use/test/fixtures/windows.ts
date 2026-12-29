import { randomUUID } from 'node:crypto'
import type { InteractionConstraints } from '@agnes/cua'
import { syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import type { JsonValue } from '@agnes/protocol'
import { vi } from 'vitest'
import { type MethodDevice, methodReview, ReviewScope } from '../../src/runtime/method-review.js'
import { setup } from './desktop.js'

export const window = { appHandle: 'editor', windowId: 'front' }
export const element = { ...window, snapshotId: 'obs', elementId: 'button' }
export const signal = new AbortController().signal
export function session(mode: 'step' | 'app' = 'step', profile?: Parameters<typeof syntheticDesktop>[1]) {
  const { id } = setup()
  const live = { revision: 1, current: true, constraints: {} as InteractionConstraints }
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
    resolveAction: async () => ({ actionRef: 'a'.repeat(64), schemaRevision: 'macos-ax-1' }),
    async invoke(op, id, operationId, abort, send) {
      return send ? send() : invoke(op, id, operationId, abort)
    },
  }
  const review = methodReview(
    { instanceId: 'instance', generation: id.generation, integrity: 'trusted' },
    new ReviewScope(),
    async () => device,
    () => live.current,
    device.target.platform,
    undefined,
    () => live.constraints,
  )
  const prepare = async (
    method: string,
    params: Record<string, JsonValue>,
    text = 'inspect',
    seq = 1,
    draft?: { seq: number; text: string },
  ) => {
    const call = { ...id, toolUseId: randomUUID(), imageInput: true }
    const op = { method, params }
    const ready = await review.prepare(call, op, signal, { seq, text, ...(draft && { draft }) })
    const decisionId = randomUUID()
    const present = async (expires?: number) => {
      if (ready.kind !== 'write' || !ready.localPreview || !review.present) throw Error('not a local review')
      const ticket = { id: decisionId, revision: 1, expires: expires ?? Date.parse(ready.expiresAt) }
      let clicked = false
      let displayed: unknown
      device.presentEdit = (owner, outbox, port, current) => async (id, plan, decision) => {
        if (plan.kind !== 'write' || !port.commitCheck(id, plan)) throw Error('STALE_REVIEW')
        displayed = outbox.preview(owner, plan, decision).fields
        return async () => clicked && current()
      }
      const verify = await review.present(call, ready, ticket, signal)
      return {
        displayed,
        verify,
        click() {
          clicked = true
        },
      }
    }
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
          ...(ready.kind === 'write' && ready.approval !== 'covered' && { decisionId }),
          ...change,
        },
        signal,
      )
    }
    const run = async (input: JsonValue = op, abort = signal) => {
      const token = await issue()
      return review.invocation(token).invoke(call.toolUseId, input, abort)
    }
    return { call, op, ready, issue, run, present }
  }
  return { live, device, review, prepare, invoke, probe }
}
