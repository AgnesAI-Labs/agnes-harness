import { createRuntime } from '@agnes/cua'
import type { Connection, Failure } from '@agnes/cua-contract'
import { syntheticCall as call, proof, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it } from 'vitest'
import { dispatchMethod } from '../src/dispatch.js'
import { trackWrite, type WriteReceipt } from '../src/receipts.js'
import { nativePeer } from './native-peer.js'

const signal = new AbortController().signal
const params = { appHandle: 'a', windowId: 'w', snapshotId: 's', elementId: 'e' }
const binding = { actionRef: 'a'.repeat(64), schemaRevision: 'macos-ax-1' }
const sent = { dispatched: true }
const perform = (action = 'AXPress') => ({ method: 'performAction', params: { ...params, action } }) as const

// Exercise the authenticated work lane and the normal reviewed invocation. Only
// the peer supplies synthetic AX observations. The public result has no such field.
async function reviewed(
  payload: unknown,
  fault?: { code: Failure; axCode?: unknown },
  wrap?: (operate: Connection['operate']) => Connection['operate'],
  action: string | null = 'AXPress',
) {
  const { ports, probe, state } = syntheticDesktop(call)
  const peer = nativePeer(probe.peer.spec, (_, reply) => reply(payload), fault)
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

it.each([
  [0, undefined],
  [0, 'READBACK_FAILED'],
  [-25204, 'UNKNOWN_OUTCOME'],
  [-25200, 'CLEANUP_FAILED'],
] as const)('binds an invoke AX return %i to the original operation on %s', async (axCode, code) => {
  const { result, receipt, seen } = await reviewed(
    code ? undefined : { result: sent, axCode },
    code && { code, axCode },
    undefined,
    null,
  )
  expect(result).toMatchObject(code ? { code } : sent)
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
