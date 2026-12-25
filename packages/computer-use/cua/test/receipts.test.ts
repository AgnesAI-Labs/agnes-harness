import { createRuntime } from '@agnes/cua'
import type { Connection, Failure, MethodCall } from '@agnes/cua-contract'
import { syntheticCall as call, proof, syntheticDesktop, virtualClock } from '@agnes/cua-testkit'
import { describe, expect, it } from 'vitest'
import { dispatchMethod } from '../src/dispatch.js'
import { trackWrite, type WriteReceipt } from '../src/receipts.js'
import { nativePeer } from './native-peer.js'

const signal = new AbortController().signal
const params = { appHandle: 'a', windowId: 'w', snapshotId: 's', elementId: 'e' }
const binding = { actionRef: 'a'.repeat(64), schemaRevision: 'macos-ax-1' }
const sent = { dispatched: true }
const perform = (action = 'AXPress') => ({ method: 'performAction', params: { ...params, action } }) as const

const windowTarget = { appHandle: 'a', windowId: 'w' }
const writes = [
  { method: 'getApp', params: { selector: 'editor' } },
  { method: 'launchApp', params: { appHandle: 'a' } },
  { method: 'show', params: windowTarget },
  { method: 'invoke', params },
  { method: 'pressKey', params: { ...windowTarget, key: 'Escape' } },
  { method: 'typeText', params: { ...windowTarget, text: 'ab' } },
  { method: 'click', params: { ...windowTarget, x: 4, y: 7, relative: true } },
] as const

const expected = {
  getApp: ['start:editor', 'running'],
  launchApp: ['launch:a', 'new instance'],
  show: ['unhide:a', 'visible:w'],
  invoke: ['press:e', 'activated'],
  pressKey: ['down:Escape', 'up:Escape'],
  typeText: ['a', 'ab'],
  click: ['down:4,7', 'click'],
} as const

// S5. The receiver handles the decoded wire request, independently of what the
// runtime learns from the reply. Keep prefixes observable even if the RPC dies.
function receiver() {
  const events: string[] = []
  const completed: string[] = []
  function receive(op: (typeof writes)[number], partial: boolean) {
    switch (op.method) {
      case 'getApp':
        events.push('start:' + op.params.selector)
        if (!partial) completed.push('running')
        return { appHandle: 'a', name: 'Editor', running: true }
      case 'launchApp':
        events.push('launch:' + op.params.appHandle)
        if (!partial) completed.push('new instance')
        break
      case 'show':
        events.push('unhide:' + op.params.appHandle)
        if (!partial) completed.push('visible:' + op.params.windowId)
        return { ...sent, windowId: op.params.windowId, foregroundChanged: false }
      case 'invoke':
        events.push('press:' + op.params.elementId)
        if (!partial) completed.push('activated')
        break
      case 'pressKey':
        events.push('down:' + op.params.key)
        if (!partial) completed.push('up:' + op.params.key)
        break
      case 'typeText':
        events.push(op.params.text.slice(0, 1))
        if (!partial) completed.push(op.params.text)
        break
      case 'click':
        events.push('down:' + op.params.x + ',' + op.params.y)
        if (!partial) completed.push('click')
        break
    }
    return sent
  }
  return { events, completed, receive }
}

describe.each(writes)('S5 reviewed $method', (request) => {
  // A running process alone cannot attest that getApp started it.
  const acknowledged = request.method === 'getApp' ? 'may_have_sent' : 'sent'
  const observerFailure = request.method === 'getApp' ? 'UNKNOWN_OUTCOME' : 'READBACK_FAILED'
  it.each([
    // stage, failure, delivery, cleanup, receiver events, completed effects
    ['before queue', 'TIMEOUT', 'not_sent', 'clear', 0, 0],
    ['queue', 'DESKTOP_QUEUE_TIMEOUT', 'not_sent', 'clear', 0, 0],
    ['before native call', 'UNKNOWN_OUTCOME', 'may_have_sent', 'clear', 0, 0],
    ['during native call', 'UNKNOWN_OUTCOME', 'may_have_sent', 'clear', 0, 0],
    ['after effect', 'UNKNOWN_OUTCOME', 'may_have_sent', 'clear', 1, 1],
    ['prefix', 'PARTIAL', 'partial', 'clear', 1, 0],
    ['readback', 'READBACK_FAILED', 'sent', 'clear', 1, 1],
    ['after reply', observerFailure, acknowledged, 'clear', 1, 1],
    ['cleanup', 'CLEANUP_FAILED', acknowledged, 'unknown', 1, 1],
    ['lost', 'UNKNOWN_OUTCOME', 'may_have_sent', 'unknown', 1, 1],
    ['late', 'UNKNOWN_OUTCOME', 'may_have_sent', 'unknown', 1, 1],
  ] as const)('%s', async (stage, code, dispatch, cleanup, events, completed) => {
    const { ports, probe, state, clock } = syntheticDesktop(call)
    state.subject.effects = [request.method]
    const target = receiver()
    const controller = new AbortController()
    const peer = nativePeer(
      probe.peer.spec,
      ({ payload }, reply) => {
        const op = JSON.parse((payload as MethodCall).request)
        const result = stage === 'during native call' ? undefined : target.receive(op, stage === 'prefix')
        reply({ result })
        if (stage === 'late') controller.abort()
      },
      stage === 'before native call' ? { code: 'TIMEOUT' } : '',
    )
    const conn = await peer.dial(probe.peer.spec, signal)
    if (!conn.peer) throw Error('missing authenticated peer')
    probe.change({ connection: conn.peer.connection })
    const receipts: unknown[] = []
    const runtime = createRuntime(
      {
        ...ports,
        async around(_owner, _op, _id, _signal, send) {
          if (stage === 'before queue') throw Error('TIMEOUT')
          const value = await send()
          if (stage === 'after reply') throw Error('TIMEOUT')
          if (stage === 'cleanup') throw Error('CLEANUP_FAILED')
          return value
        },
        recordReceipt: (_, receipt, failure) => receipts.push({ receipt, failure }),
      },
      { ...conn, device: probe.device },
      undefined,
      clock.now,
    )
    try {
      const ready = await runtime.prepare(call, request, signal)
      if (ready.kind !== 'write') throw Error(JSON.stringify(ready))
      expect(ready).toMatchObject({
        method: request.method,
        approval: 'human_once',
        subject: { effects: [request.method] },
      })
      const { operationId } = ready
      const commit = proof(ready, call)
      const late = stage === 'late'
      const release = late ? peer.hold('operate') : undefined
      const drain = late ? peer.hold('cancel') : undefined
      if (stage === 'queue') peer.script.inject(operationId, 'DESKTOP_QUEUE_TIMEOUT')
      if (stage === 'prefix') peer.script.inject(operationId, 'PARTIAL')
      if (stage === 'readback') peer.script.inject(operationId, 'READBACK_FAILED')
      if (stage === 'during native call' || stage === 'after effect')
        peer.script.inject(operationId, 'TIMEOUT')
      if (stage === 'lost') peer.script.inject(operationId, 'lost-receipt')
      const receipt = {
        operationId,
        connection: conn.peer.connection,
        epoch: call.cancelEpoch,
        dispatch,
        effect: dispatch === 'not_sent' ? 'not_attempted' : 'effect_unconfirmed',
        cleanup,
      }
      const result = await runtime
        .invokeOnce(call, commit, controller.signal)
        .catch((error: unknown) => error)
      drain?.()
      expect(result).toMatchObject({
        code,
        details: { ...receipt, actionId: commit.actionId, effectId: commit.effectId },
      })
      await expect(runtime.invokeOnce(call, commit, signal)).rejects.toThrow()
      if (stage === 'cleanup') {
        const fresh = { ...call, toolUseId: 'fresh' }
        await expect(runtime.prepare(fresh, request, signal)).resolves.toEqual({
          kind: 'deny',
          code: 'STALE_REVIEW',
        })
      }
      if (late) {
        await expect(runtime.control(call.session, 'stop', signal)).resolves.toMatchObject({
          cleanup: 'clear',
          inFlight: [],
        })
        release?.()
        // A sibling open on the work lane proves that the late frame was drained.
        const sibling = await conn.open({ ...call, session: 'sibling' }, signal)
        await conn.close(sibling, signal)
      }
      expect(receipts).toEqual([{ receipt, failure: code }])
      const work = peer.requests.filter((r) => r.header.method === 'operate')
      expect(work).toHaveLength(stage === 'before queue' ? 0 : 1)
      for (const row of work) {
        expect(row.payload).toMatchObject({
          operationId,
          toolUseId: call.toolUseId,
          grantRevision: state.grant.revision,
          cancelEpoch: call.cancelEpoch,
          permit: commit.permit,
        })
        expect(JSON.parse((row.payload as MethodCall).request)).toEqual(request)
      }
      const called = stage === 'during native call' || events > 0
      expect(peer.script.dispatches).toEqual(called ? [operationId] : [])
      const [event, effect] = expected[request.method]
      expect(target.events).toEqual(events ? [event] : [])
      expect(target.completed).toEqual(completed ? [effect] : [])
    } finally {
      if (stage === 'lost' || stage === 'cleanup')
        await expect(runtime.close()).rejects.toThrow('CLEANUP_FAILED')
      else await runtime.close()
    }
    const controls = peer.requests.filter((r) => ['cancel', 'close'].includes(r.header.method))
    expect(controls.map((r) => [r.header.method, r.header.leaseId])).toEqual(
      stage === 'lost'
        ? []
        : [
            ['cancel', 'lease'],
            ['close', 'lease'],
            ...(stage === 'late' ? [['close', 'lease-2']] : []),
          ],
    )
  })
})

// Exercise the authenticated work lane and the normal reviewed invocation. Only
// the peer supplies synthetic AX observations. The public result has no such field.
async function reviewed(
  payload: unknown,
  fault?: { code: Failure; axCode?: unknown },
  wrap?: (operate: Connection['operate']) => Connection['operate'],
  action: string | null = 'AXPress',
  respond: Parameters<typeof nativePeer>[1] = (_, reply) => reply(payload),
) {
  const { ports, probe, state } = syntheticDesktop(call)
  const peer = nativePeer(probe.peer.spec, respond, fault)
  const conn = await peer.dial(probe.peer.spec, signal)
  if (!conn.peer) throw Error('missing authenticated peer')
  probe.change({ connection: conn.peer.connection })
  const receipts: WriteReceipt[] = []
  const visible: unknown[] = []
  const runtime = createRuntime(
    {
      ...ports,
      verifySubject: async () => ({
        kind: 'matched',
        subject: action === null ? state.subject : { ...state.subject, actionBinding: binding },
      }),
      recordReceipt: (_, receipt) => receipts.push(receipt),
      async around(_owner, _op, _id, _signal, send) {
        try {
          visible.push(await send())
        } catch (error) {
          visible.push(error)
          throw error
        }
      },
    },
    { ...conn, device: probe.device, operate: wrap ? wrap(conn.operate) : conn.operate },
  )
  try {
    const ready = await runtime.prepare(
      call,
      action === null ? { method: 'invoke', params } : perform(action),
      signal,
    )
    if (ready.kind !== 'write') throw Error(JSON.stringify(ready))
    const commit = proof(ready, call)
    const result = await runtime.invokeOnce(call, commit, signal).catch((error: unknown) => error)
    await expect(runtime.invokeOnce(call, commit, signal)).rejects.toThrow()
    expect(receipts).toHaveLength(1)
    const receipt = receipts[0]
    if (!receipt) throw Error('missing receipt')
    expect(receipt).toMatchObject({
      operationId: ready.operationId,
      connection: conn.peer.connection,
      epoch: call.cancelEpoch,
    })
    expect(Object.isFrozen(receipt)).toBe(true)
    for (const value of [...visible, result]) {
      expect(value).not.toHaveProperty('axCode')
      expect(value).not.toHaveProperty('details.axCode')
    }
    if (result instanceof Error) expect(result.message).not.toContain('252')
    return { receipt, result, seen: peer.seen }
  } finally {
    await conn.dispose()
  }
}

it.each(['immediate', 'delayed', 'ignored'] as const)(
  'retains an unconfirmed receipt when the button effect is %s',
  async (mode) => {
    const clock = virtualClock()
    const received: unknown[] = []
    let changesAt = Infinity
    const readButton = () => clock.now() >= changesAt
    const respond: Parameters<typeof nativePeer>[1] = (row, reply) => {
      received.push(JSON.parse((row.payload as MethodCall).request))
      if (mode !== 'ignored') changesAt = clock.now() + (mode === 'delayed' ? 50 : 0)
      reply({ result: sent, axCode: 0 })
    }
    const { receipt, result, seen } = await reviewed(undefined, undefined, undefined, null, respond)
    expect(result).toEqual(sent)
    expect(receipt).toHaveProperty('axCode', 0)
    expect(receipt).toMatchObject({ dispatch: 'sent', effect: 'effect_unconfirmed', cleanup: 'clear' })
    expect(readButton()).toBe(mode === 'immediate')
    clock.advance(50)
    expect(readButton()).toBe(mode !== 'ignored')
    expect(receipt.effect).toBe('effect_unconfirmed')
    expect(received).toEqual([{ method: 'invoke', params }])
    expect(seen).toEqual(['open', 'operate'])
  },
)

it.each([
  [0, 'READBACK_FAILED'],
  [-25204, 'UNKNOWN_OUTCOME'],
  [-25200, 'CLEANUP_FAILED'],
] as const)('binds an invoke AX return %i to the original operation on %s', async (axCode, code) => {
  const { result, receipt, seen } = await reviewed(undefined, { code, axCode }, undefined, null)
  expect(result).toMatchObject({ code })
  expect(receipt).toHaveProperty('axCode', axCode)
  expect(receipt).toMatchObject({
    dispatch: 'sent',
    effect: 'effect_unconfirmed',
    cleanup: code === 'CLEANUP_FAILED' ? 'failed' : 'clear',
  })
  expect(seen).toEqual(['open', 'operate'])
})

it.each([
  ['AXPress', 0],
  ['AXZoomWindow', -25205],
] as const)('keeps the %s return code private and its effect independent', async (action, axCode) => {
  const { receipt, result, seen } = await reviewed({ result: sent, axCode }, undefined, undefined, action)
  expect(result).toEqual(sent)
  expect(receipt).toMatchObject({ dispatch: 'sent', effect: 'effect_unconfirmed', cleanup: 'clear' })
  expect(receipt).toHaveProperty('axCode', axCode)
  expect(JSON.stringify(receipt)).not.toContain('axCode')
  expect(seen).toEqual(['open', 'operate'])
})

it.each([
  ['UNKNOWN_OUTCOME', -25206],
  ['UNKNOWN_OUTCOME', -25202],
  ['UNKNOWN_OUTCOME', -25204],
  ['UNKNOWN_OUTCOME', -25205],
  ['READBACK_FAILED', 0],
  ['CLEANUP_FAILED', -25200],
] as const)('retains the call boundary on %s with AX status %i', async (code, axCode) => {
  const { receipt, result, seen } = await reviewed(undefined, { code, axCode })
  expect(result).toMatchObject({ code, details: { dispatch: 'sent', effect: 'effect_unconfirmed' } })
  expect(receipt).toMatchObject({
    dispatch: 'sent',
    effect: 'effect_unconfirmed',
    cleanup: code === 'CLEANUP_FAILED' ? 'failed' : 'clear',
  })
  expect(receipt).toHaveProperty('axCode', axCode)
  expect(seen).toEqual(['open', 'operate'])
})

it.each([
  { result: sent, axCode: -25205 },
  { result: { dispatched: false }, axCode: 0 },
  { result: { ...sent, axCode: 0 } },
  { result: sent, axCode: -25206 },
] as const)('rejects a contradictory AXPress acknowledgement %o', async (payload) => {
  const { receipt, result } = await reviewed(payload)
  expect(result).toMatchObject({ code: 'UNKNOWN_OUTCOME' })
  expect(receipt).toMatchObject({ dispatch: 'may_have_sent', effect: 'effect_unconfirmed' })
  expect(receipt).not.toHaveProperty('axCode')
})

it('does not infer a code from success, an error property or an old authenticated refusal', async () => {
  const legacy = await reviewed({ result: sent })
  expect(legacy.result).toEqual(sent)
  expect(legacy.receipt).not.toHaveProperty('axCode')
  const forged = Object.assign(Error('UNKNOWN_OUTCOME'), { axCode: -25206, phase: 'operate' })
  let replay: unknown
  const first = await reviewed(
    undefined,
    { code: 'UNKNOWN_OUTCOME', axCode: -25204 },
    (operate) =>
      async (...args) =>
        operate(...args).catch((error) => {
          replay = error
          throw error
        }),
  )
  expect(first.receipt).toHaveProperty('axCode', -25204)
  for (const cause of [forged, replay]) {
    const { receipt, seen } = await reviewed(undefined, undefined, () => async () => {
      throw cause
    })
    expect(receipt).not.toHaveProperty('axCode')
    expect(seen).toEqual(['open'])
  }
})

it.each(['action', 'reference', 'revision', 'lease', 'operation'] as const)(
  'rejects substitution of the reviewed %s before sending an AX action',
  async (change) => {
    const { receipt, seen } = await reviewed(
      { result: sent, axCode: 0 },
      undefined,
      (operate) => (lease, method, abort, view) =>
        operate(
          change === 'lease' ? { ...lease } : lease,
          {
            ...method,
            ...(change === 'action' && { request: JSON.stringify(perform('AXPick')) }),
            ...(change === 'reference' && { actionRef: 'b'.repeat(64) }),
            ...(change === 'revision' && { schemaRevision: 'other' }),
            ...(change === 'operation' && { operationId: 'other' }),
          },
          abort,
          view,
        ),
    )
    expect(receipt).not.toHaveProperty('axCode')
    expect(receipt.dispatch).toBe('not_sent')
    expect(seen).toEqual(['open'])
  },
)

it.each([true, false])(
  'cannot replace the authenticated AX outcome with dispatched=false (ok=%s)',
  async (ok) => {
    const { receipt, result } = await reviewed(
      { result: sent, axCode: 0 },
      ok ? undefined : { code: 'UNKNOWN_OUTCOME', axCode: -25204 },
      (operate) =>
        async (...args) => {
          await operate(...args).catch(() => undefined)
          return { dispatched: false }
        },
    )
    expect(result).toMatchObject({ code: 'UNKNOWN_OUTCOME' })
    expect(receipt).toHaveProperty('axCode', ok ? 0 : -25204)
    expect(receipt.dispatch).toBe('sent')
  },
)

it.each(['wrong action', 'attribute', 'sample', 'other platform', 'other method', 'revoked'] as const)(
  'rejects unrelated or expired AX facts on both reply paths (%s)',
  async (mode) => {
    const { probe } = syntheticDesktop(call)
    const spec =
      mode === 'other platform' ? { ...probe.peer.spec, platform: 'win32' as const } : probe.peer.spec
    const op =
      mode === 'other method'
        ? { method: 'invoke' as const, params }
        : mode === 'attribute'
          ? {
              method: 'performAction' as const,
              params: { ...params, action: 'AXCheckBox.AXValue.Set', argument: true },
            }
          : perform()
    for (const ok of [true, false]) {
      const peer = nativePeer(
        spec,
        (_, reply) => reply({ result: sent, axCode: mode === 'wrong action' ? -25205 : 0 }),
        ok ? '' : { code: 'READBACK_FAILED', axCode: -25205 },
      )
      const conn = await peer.dial(spec, signal)
      try {
        const lease = await conn.open(call, signal)
        const trace = trackWrite(lease, 'operation')
        const release = peer.hold('operate')
        const attempt = dispatchMethod(
          conn,
          lease,
          op,
          {
            operationId: 'operation',
            toolUseId: call.toolUseId,
            cancelEpoch: lease.epoch,
            grantRevision: 1,
            permit: 'signed',
            ...(mode === 'sample'
              ? { destination: 'sample' as const }
              : spec.platform === 'darwin' && op.method === 'performAction'
                ? binding
                : {}),
          },
          signal,
          undefined,
          trace,
        )
        if (mode === 'revoked') peer.transport.grantCurrent = () => false
        release()
        if (!ok && mode === 'wrong action') {
          // attributeUnsupported is valid as a failure on any native action.
          await expect(attempt).rejects.toMatchObject({ code: 'READBACK_FAILED' })
          expect(trace.finish(false)).toHaveProperty('axCode', -25205)
        } else {
          await expect(attempt).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' })
          const receipt = trace.finish(false)
          expect(receipt.dispatch).toBe('may_have_sent')
          expect(receipt).not.toHaveProperty('axCode')
        }
      } finally {
        await conn.dispose()
      }
    }
  },
)
