import { randomUUID } from 'node:crypto'
import { projectUI, ToolRegistry } from '@agnes/core'
import { actor, fakeProvider, fakeSeams, openSession, textTurn, toolTurn } from '@agnes/core/testkit'
import type { CuaOperation } from '@agnes/cua/protocol'
import { nativePeer } from '@agnes/cua/testkit'
import type { Lease, MethodCall } from '@agnes/cua-contract'
import type { JsonValue } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { createToolDefinition } from '../src/plugin.js'
import { element, session, signal, window } from './fixtures/windows.js'

// No transport or application data may escape the private invocation.
function expectDetails(error: unknown, connection: string, operationId: string, dispatched?: boolean) {
  const details = Object.getOwnPropertyDescriptor(error, 'details')
  expect(details?.enumerable).toBe(false)
  expect(Object.isFrozen(details?.value)).toBe(true)
  expect(details?.value).toStrictEqual({
    connection,
    operationId,
    epoch: 7,
    actionId: expect.any(String),
    effectId: expect.any(String),
    ...(dispatched === undefined ? {} : { dispatched }),
  })
}

async function connected(
  fault?: Parameters<typeof nativePeer>[2],
  receive?: (op: CuaOperation, call: MethodCall) => void,
) {
  const fixture = session('app')
  const { device, probe } = fixture
  const peer = nativePeer(
    device.target,
    ({ payload }, reply) => {
      const call = payload as MethodCall
      receive?.(JSON.parse(call.request), call)
      reply({ result: { dispatched: true } })
    },
    fault,
  )
  const connection = await peer.dial(device.target, signal)
  if (!connection.peer) throw Error('missing authenticated peer')
  const peerId = connection.peer.connection
  probe.change({ connection: peerId })
  const transport = { ...connection, device: probe.device }
  device.connection = transport
  return { ...fixture, peer, connection: transport, peerId }
}

it.each([
  ['show', window, '禁止重新打开', 'STALE_TARGET', 'SHOW_PREFLIGHT_STALE'],
  ['mouseMove', element, '仅后台悬停', 'UNSUPPORTED', 'HOVER_UNAVAILABLE'],
  ['selectText', { ...element, text: 'hello' }, 'inspect', 'AMBIGUOUS', 'TEXT_NOT_FOUND'],
  ['selectText', { ...element, text: 'hello' }, 'inspect', 'AMBIGUOUS', 'AMBIGUOUS_TEXT'],
] as const)(
  'keeps %s preflight feedback bound to the reviewed call (%s)',
  async (method, params, text, code, detail) => {
    const { prepare, review, peer, connection, peerId } = await connected({ code, detail })
    try {
      const request = await prepare(method, params, text)
      if (request.ready.kind !== 'write') throw Error('missing write review')
      const error = await request.run().catch((e) => e)
      expect(error).toMatchObject({ code, detail })
      expectDetails(error, peerId, request.ready.operationId, false)
      expect(peer.seen).toEqual(['open', 'operate'])
      expect(peer.script.dispatches).toEqual([])
    } finally {
      await review.close()
      await connection.dispose()
    }
  },
)

it('keeps app commands free of element selectors and pins app key up to the original scope', async () => {
  // The receiving app has an internal window, no button and no focused editor.
  const documents = ['original']
  const keys: string[] = []
  const { prepare, review, peer, connection, invoke } = await connected(undefined, (op) => {
    if (op.method === 'pressKey' && op.params.key === 'n' && op.params.modifiers?.join() === 'command')
      documents.push('')
    if (op.method === 'sendKeyEvent') keys.push(op.params.direction)
  })
  const app = { appHandle: window.appHandle }
  const chord = { ...app, key: 'n', modifiers: ['command'] }
  const down = { ...app, key: 'shift', direction: 'down' }
  const up = { ...down, direction: 'up' }
  try {
    await expect(prepare('pressKey', { ...chord, elementId: 'button' })).rejects.toThrow('INVALID_REQUEST')
    await expect(prepare('pressKey', { ...chord, useSystemInput: true })).rejects.toThrow('INVALID_REQUEST')
    const command = await prepare('pressKey', chord, '新建空白文档')
    expect(command.ready).toMatchObject({
      kind: 'write',
      approval: 'covered',
      summary: expect.stringContaining('L4'),
    })
    await expect(command.run()).resolves.toEqual({ dispatched: true })
    await expect(command.run()).rejects.toThrow()
    await expect((await prepare('sendKeyEvent', down)).run()).resolves.toEqual({ dispatched: true })
    await expect((await prepare('sendKeyEvent', down)).run()).rejects.toThrow('RESOURCE_BUSY')
    await expect((await prepare('sendKeyEvent', { ...up, ...window })).run()).rejects.toThrow('DENIED')
    await expect((await prepare('sendKeyEvent', up)).run()).resolves.toEqual({ dispatched: true })
    expect(
      peer.requests
        .filter((r) => r.header.method === 'operate')
        .map((r) => JSON.parse((r.payload as MethodCall).request)),
    ).toEqual([
      { method: 'pressKey', params: chord },
      { method: 'sendKeyEvent', params: down },
      { method: 'sendKeyEvent', params: up },
    ])
    expect(documents).toEqual(['original', ''])
    expect(keys).toEqual(['down', 'up'])
    expect(invoke).not.toHaveBeenCalled()
    expect(peer.script.dispatches).toHaveLength(3)
    expect(connection.peer?.inputIsolation?.aborted).toBe(false)
  } finally {
    await review.close()
    await connection.dispose()
  }
})

it.each<[string, Record<string, JsonValue>, string, 'UNSUPPORTED' | 'STALE_TARGET']>([
  [
    'pressKey',
    { appHandle: window.appHandle, key: 'n', modifiers: ['command'] },
    '新建空白文档',
    'UNSUPPORTED',
  ],
  ['typeText', { ...window, text: 'hello' }, 'type "hello"', 'STALE_TARGET'],
  ['typeText', { ...window, text: 'hello' }, 'type "hello"', 'UNSUPPORTED'],
  ['click', { ...window, x: 25, y: 40, relative: true }, '仅后台操作', 'STALE_TARGET'],
])('never substitutes input after %s refusal (%j, %s, %s)', async (method, params, text, code) => {
  const received: CuaOperation[] = []
  const { prepare, review, peer, connection, peerId, invoke } = await connected({ code }, (op) =>
    received.push(op),
  )
  try {
    if (method === 'click') {
      await expect(prepare(method, { ...params, x: 1000 }, text)).rejects.toThrow('INVALID_REQUEST')
      expect(peer.seen).toEqual([])
    }
    const request = await prepare(method, params, text)
    if (request.ready.kind !== 'write') throw Error('missing write review')
    if (method === 'typeText') {
      expect(request.ready.approval).toBe('human_once')
      const preview = await request.present()
      preview.click()
      expect(await preview.verify()).toBe(true)
    } else expect(request.ready.approval).toBe('covered')
    // A bare native error carries no proof of non-delivery, even with a silent receiver.
    const error = await request.run().catch((e) => e)
    expect(error).toMatchObject({ code })
    expectDetails(error, peerId, request.ready.operationId)
    await expect(request.run()).rejects.toThrow()
    expect(peer.seen).toEqual(['open', 'operate'])
    const call = peer.requests[1]?.payload as MethodCall
    expect(call.operationId).toBe(request.ready.operationId)
    expect(JSON.parse(call.request)).toEqual({ method, params })
    expect(peer.script.dispatches).toEqual([])
    expect(received).toEqual([])
    expect(invoke).not.toHaveBeenCalled()
  } finally {
    await review.close()
    await connection.dispose()
  }
})

it('keeps a menu paste pending after clipboard takeover without retrying or sending keys', async () => {
  const publications: string[] = []
  const { prepare, review, peer, connection, peerId, invoke } = await connected(undefined, (op, call) => {
    if (op.method === 'paste' && call.menuPaste) publications.push(op.params.text)
  })
  try {
    const request = await prepare('paste', { ...window, text: 'hello' }, '请粘贴「hello」')
    if (request.ready.kind !== 'write') throw Error('missing paste review')
    expect(request.ready.approval).toBe('human_once')
    const local = await request.present()
    expect(local.displayed).toMatchObject({ action: 'paste', content: 'hello', source: 'user' })
    local.click()
    expect(await local.verify()).toBe(true)
    const id = request.ready.operationId
    peer.script.inject(id, { afterDispatch: 'CONTROL_LOST' })
    const error = await request.run().catch((e) => e)
    expect(error).toMatchObject({ code: 'UNKNOWN_OUTCOME' })
    expectDetails(error, peerId, id)
    expect((await prepare('typeText', request.op.params, 'type "hello"', 2)).ready).toMatchObject({
      kind: 'deny',
      code: 'VERIFY_REQUIRED',
    })
    expect(peer.seen).toEqual(['open', 'operate'])
    expect(peer.script.dispatches).toEqual([id])
    expect(publications).toEqual(['hello'])
    expect(invoke).not.toHaveBeenCalled()
  } finally {
    await review.close()
    await connection.dispose()
  }
})

it.each([
  ['sendKeyEvent', { key: 'shift' }],
  ['toggleMouse', { mouseButton: 'left' }],
] as const)('keeps the original %s release admissible after a duplicate down', async (method, input) => {
  const { prepare, review, peer, connection, peerId } = await connected()
  const request = (direction: 'down' | 'up', windowId = window.windowId) =>
    prepare(method, { ...window, ...input, windowId, direction })
  try {
    await expect((await request('down')).run()).resolves.toEqual({ dispatched: true })
    const duplicate = await request('down')
    const sibling = session('app')
    const foreign = { ...duplicate.call, session: 'other-session', toolUseId: randomUUID() }
    sibling.device.owner = { ...sibling.device.owner, session: foreign.session }
    sibling.probe.change({ connection: peerId })
    // Both sessions share the authenticated transport. Only the owner disposes it.
    sibling.device.connection = { ...connection, device: sibling.probe.device, async dispose() {} }
    try {
      const op = { method, params: { ...window, ...input, direction: 'up' } }
      const ready = await sibling.review.prepare(foreign, op, signal, { text: 'release', seq: 1 })
      if (ready.kind !== 'write') throw Error('missing release review')
      const token = await sibling.review.issuePermit(
        foreign,
        {
          ...ready,
          attempt: 1,
          generation: foreign.generation,
          authorizationId: randomUUID(),
          effectId: randomUUID(),
          intentSeq: '1',
          decisionId: randomUUID(),
        },
        signal,
      )
      await expect(sibling.review.invocation(token).invoke(foreign.toolUseId, op, signal)).rejects.toThrow(
        'DENIED',
      )
    } finally {
      await sibling.review.close()
    }
    const once = review.invocation(await duplicate.issue())
    await expect(once.invoke(duplicate.call.toolUseId, duplicate.op, signal)).rejects.toThrow('RESOURCE_BUSY')
    await expect(once.invoke(duplicate.call.toolUseId, duplicate.op, signal)).rejects.toThrow()
    await expect((await request('up', 'other')).run()).rejects.toThrow('DENIED')
    await expect(
      prepare(method, { ...window, ...input, direction: 'up', useSystemInput: true }),
    ).rejects.toThrow('INVALID_REQUEST')
    const release = await request('up')
    expect(release.ready).toMatchObject({ kind: 'write', approval: 'covered' })
    await expect(release.run()).resolves.toEqual({ dispatched: true })
    await expect((await request('up')).run()).rejects.toThrow('INVALID_REQUEST')
    expect(
      peer.requests
        .filter((r) => r.header.method === 'operate')
        .map((r) => JSON.parse((r.payload as MethodCall).request).params.direction),
    ).toEqual(['down', 'up'])
    expect(peer.script.dispatches).toHaveLength(2)
    expect(connection.peer?.inputIsolation?.aborted).toBe(false)
  } finally {
    await review.close()
    await connection.dispose()
  }
})

it.each(['lost-receipt', 'cancel', 'revoke', 'disconnect', 'unclean'] as const)(
  'keeps the original input isolated or independently drained after %s',
  async (mode) => {
    const received: CuaOperation[] = []
    const { prepare, review, peer, connection, peerId, invoke } = await connected(undefined, (op) =>
      received.push(op),
    )
    const opening = connection.open
    let lease: Lease | undefined
    connection.open = async (...args) => {
      lease = await opening(...args)
      return lease
    }
    const request = (direction: 'down' | 'up') =>
      prepare('sendKeyEvent', { ...window, key: 'shift', direction })
    try {
      await (await request('down')).run()
      if (mode === 'lost-receipt') {
        const release = await request('up')
        if (release.ready.kind !== 'write') throw Error('missing release review')
        peer.script.inject(release.ready.operationId, mode)
        const error = await release.run().catch((e) => e)
        expect(error).toMatchObject({ code: 'UNKNOWN_OUTCOME' })
        expectDetails(error, peerId, release.ready.operationId)
        expect(connection.peer?.inputIsolation?.aborted).toBe(true)
        expect((await request('down')).ready).toMatchObject({ kind: 'deny', code: 'INPUT_ISOLATED' })
      } else if (mode === 'disconnect') {
        await connection.dispose()
      } else {
        if (!lease) throw Error('missing held lease')
        if (mode === 'unclean') peer.script.failCleanup(lease)
        if (mode === 'revoke') peer.script.revoke(lease)
        const reason = mode === 'revoke' ? 'revoke' : 'cancel'
        const stop = await connection.interrupt({ leaseId: lease.id, epoch: lease.epoch + 1 }, reason, signal)
        expect(stop.cleanup).toBe(mode === 'unclean' ? 'failed' : 'clear')
        expect(peer.seen).toEqual(['open', 'operate', reason])
      }
      expect(peer.script.dispatches).toHaveLength(mode === 'lost-receipt' ? 2 : 1)
      expect(received).toEqual(
        (mode === 'lost-receipt' ? ['down', 'up'] : ['down']).map((direction) => ({
          method: 'sendKeyEvent',
          params: { ...window, key: 'shift', direction },
        })),
      )
      expect(invoke).not.toHaveBeenCalled()
      expect(connection.peer?.inputIsolation?.aborted).toBe(!['cancel', 'revoke'].includes(mode))
    } finally {
      if (mode === 'cancel' || mode === 'revoke') await review.close()
      else await expect(review.close()).rejects.toThrow('CLEANUP_FAILED')
      await connection.dispose()
    }
  },
)

it.each([
  [undefined, true, undefined, 1],
  ['DESKTOP_QUEUE_TIMEOUT', false, 'DESKTOP_QUEUE_TIMEOUT', 0],
  ['before-busy', false, 'USER_BUSY', 0],
  ['locked', false, 'SESSION_LOCKED', 0],
  ['isolated', false, 'INPUT_ISOLATED', 0],
  ['before-denied', false, 'DENIED', 0],
  ['USER_BUSY', undefined, 'USER_BUSY', 0],
  ['after-busy', undefined, 'UNKNOWN_OUTCOME', 1],
  ['cleanup', true, 'CLEANUP_FAILED', 1],
  ['failed-drain', true, 'PARTIAL', 1],
  ['TIMEOUT', undefined, 'TIMEOUT', 1],
  ['UNSUPPORTED', undefined, 'UNSUPPORTED', 0],
  ['STALE_TARGET', undefined, 'STALE_TARGET', 0],
  ['RESOURCE_BUSY', undefined, 'RESOURCE_BUSY', 0],
  ['PERMISSION_REQUIRED', undefined, 'PERMISSION_REQUIRED', 0],
  ['lost-receipt', undefined, 'UNKNOWN_OUTCOME', 1],
  ['malformed-receipt', undefined, 'UNKNOWN_OUTCOME', 1],
  ['PARTIAL', true, 'PARTIAL', 1],
  ['READBACK_FAILED', true, 'READBACK_FAILED', 1],
] as const)(
  'carries %s from the authenticated peer through the reviewed tool to Core',
  async (fault, dispatched, code, count) => {
    const refusal =
      fault === 'UNSUPPORTED' || fault === 'RESOURCE_BUSY' || fault === 'PERMISSION_REQUIRED'
        ? { code: fault }
        : undefined
    const { review, device, peer, connection, peerId, probe } = await connected(refusal)
    if (fault === 'locked') probe.change({ sessionLocked: true })
    if (fault === 'isolated') probe.change({ inputIsolated: true })
    const args =
      fault === 'failed-drain'
        ? { method: 'sendKeyEvent', params: { ...window, key: 'shift', direction: 'down' } }
        : { method: 'pressKey', params: { ...window, key: 'Escape' } }
    let recheck: (() => ReturnType<typeof review.prepare>) | undefined
    const asks: string[] = []
    const registry = new ToolRegistry()
    let operationId: string | undefined
    let ids: { actionId: string; effectId: string } | undefined
    let failure: unknown
    registry.add(createToolDefinition('vision'), {
      source: 'test/official',
      trust: 'trusted',
      packageIdentity: '@agnes/computer-use',
      packageVersion: '1',
      executionDomain: 'host-native-action',
      actionReview: {
        ...review,
        issuePermit(call, proof, signal) {
          ids = { actionId: proof.actionId, effectId: proof.effectId }
          return review.issuePermit(call, proof, signal)
        },
        invocation(token) {
          const operation = review.invocation(token)
          return {
            async invoke(...args) {
              try {
                return await operation.invoke(...args)
              } catch (error) {
                failure = error
                throw error
              }
            },
          }
        },
        async prepare(id, ...rest) {
          const { session, actor, lane, definitionFingerprint } = id
          Object.assign(device.owner, { session, actor, lane, definitionFingerprint })
          recheck = () => review.prepare({ ...id, toolUseId: randomUUID() }, ...rest)
          const ready = await review.prepare(id, ...rest)
          if (ready.kind === 'write') {
            operationId = ready.operationId
            if (fault === 'before-busy' || fault === 'before-denied' || fault === 'cleanup') {
              device.invoke = async (_op, _id, _operationId, _signal, send) => {
                if (fault === 'before-busy') throw Error('USER_BUSY')
                if (fault === 'before-denied') throw Error('DENIED')
                if (!send) throw Error('missing reviewed dispatch')
                await send()
                throw Error('CLEANUP_FAILED')
              }
            } else if (fault === 'failed-drain') {
              const open = connection.open
              connection.open = async (...args) => {
                const lease = await open(...args)
                peer.script.failCleanup(lease)
                return lease
              }
              peer.script.inject(operationId, 'PARTIAL')
            } else if (
              fault &&
              fault !== 'UNSUPPORTED' &&
              fault !== 'RESOURCE_BUSY' &&
              fault !== 'PERMISSION_REQUIRED'
            )
              peer.script.inject(operationId, fault === 'after-busy' ? { afterDispatch: 'USER_BUSY' } : fault)
          }
          return ready
        },
      },
    })
    const provider = fakeProvider([toolTurn('computer_use', args), textTurn('done')])
    const { session: core, log } = await openSession({
      clock: Date.now,
      provider,
      registry,
      hostToolDispatch: {
        dispatch: async ({ invoke }) => ({ phase: 'responded', result: await invoke() }),
      },
      seams: fakeSeams({
        approval: {
          async ask(request) {
            asks.push(request.kind)
            return { verdict: 'allowed-once', answeredBy: actor }
          },
        },
      }),
    })
    try {
      await core.enqueue('next-turn', {
        actor,
        content: [{ type: 'text', text: fault === 'failed-drain' ? 'Hold Shift' : 'Press Escape' }],
      })
      await core.acceptInput()
      await core.runInference()
      await core.runToolsPhase()
      const rows = await log.scan({ fromSeq: 1, toSeq: log.lastSeq })
      const tool = (await projectUI(rows, { sessionKey: core.key })).nodes.find((n) => n.kind === 'tool')
      const result = rows.find((e) => e.type === 'tool/result')?.data
      const pending = !!fault && dispatched !== false
      expect(result).toMatchObject({ isError: !!fault })
      if (fault === 'locked' || fault === 'isolated') {
        expect(result).toMatchObject({ code: 'ACTION_PREPARE_FAILED', structured: { code } })
        expect(tool).toMatchObject({
          computerAction: { phase: 'settled', outcome: 'not_sent', errorCode: code },
        })
        expect(peer.script.dispatches).toEqual([])
        expect(ids).toBeUndefined()
        expect(asks).toEqual([])
        await core.runInference()
        expect(JSON.stringify(provider.requests[1])).toContain(code)
        expect(await core.decisions.list()).toEqual([])
        return
      }
      if (!operationId || !recheck || !ids) throw Error('missing reviewed operation')
      if (fault) {
        expectDetails(failure, peerId, operationId, dispatched)
        expect(failure).toMatchObject({ code, details: ids })
      } else expect(failure).toBeUndefined()
      expect(peer.script.dispatches).toEqual(count ? [operationId] : [])
      expect(tool?.kind === 'tool' && tool.computerAction).toMatchObject({
        phase: 'settled',
        outcome: dispatched === undefined ? 'unknown' : dispatched ? 'sent' : 'not_sent',
        ...(code &&
          code !== 'UNSUPPORTED' &&
          code !== 'TIMEOUT' && { errorCode: code === 'DENIED' ? 'ACCESS_CANCELLED' : code }),
      })
      if (code === 'UNSUPPORTED' || code === 'TIMEOUT') expect(tool).toMatchObject({ resultPreview: code })
      expect(rows.filter((r) => r.type === 'tool/result')).toHaveLength(1)
      expect(rows.filter((r) => r.type === 'x/core/unknown-outcome')).toHaveLength(0)
      expect(asks).not.toContain('unknown-outcome')
      expect(await core.decisions.list()).toHaveLength(0)
      if (fault) {
        expect(result).toMatchObject({
          code: pending ? 'TOOL_OUTCOME_UNKNOWN' : 'TOOL_REJECTED_BEFORE_EFFECT',
        })
        expect(result?.structured).toStrictEqual({
          code,
          ...(dispatched === undefined ? {} : { dispatched }),
        })
      }
      expect(rows.find((e) => e.type === 'x/core/tool-dispatch')?.data).toMatchObject({
        phase: pending ? 'may_have_sent' : fault ? 'not_sent' : 'responded',
      })
      await core.runInference()
      expect(provider.requests).toHaveLength(2)
      const next = JSON.stringify(provider.requests[1])
      expect(next).toContain(code ?? 'dispatched')
      expect(next).not.toContain(operationId)
      expect(next).not.toContain(peerId)
      expect(next).not.toMatch(/effect_unconfirmed|not_attempted|unknown-outcome/)
      if (!pending) expect(next).not.toContain('TOOL_OUTCOME_UNKNOWN')
      if (fault === 'cleanup' || fault === 'failed-drain')
        expect(await recheck()).toMatchObject({ kind: 'deny', code: 'INPUT_ISOLATED' })
      else if (pending || fault === 'before-denied')
        expect(await recheck()).toMatchObject({ kind: 'deny', code: 'VERIFY_REQUIRED' })
      else if (fault) expect(await recheck()).toMatchObject({ kind: 'write' })
      expect(peer.script.dispatches).toHaveLength(count)
    } finally {
      await core.close()
      if (fault === 'cleanup' || fault === 'failed-drain' || fault === 'lost-receipt')
        await expect(review.close()).rejects.toThrow('CLEANUP_FAILED')
      else await review.close()
      await connection.dispose()
    }
  },
)
