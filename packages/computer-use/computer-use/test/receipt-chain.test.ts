import { randomUUID } from 'node:crypto'
import { projectUI, ToolRegistry } from '@agnes/core'
import { actor, fakeProvider, fakeSeams, openSession, textTurn, toolTurn } from '@agnes/core/testkit'
import { nativePeer } from '@agnes/cua/testkit'
import type { Lease, MethodCall } from '@agnes/cua-contract'
import { expect, it } from 'vitest'
import { createToolDefinition } from '../src/plugin.js'
import { element, session, signal, window } from './fixtures/windows.js'

async function connected(fault?: Parameters<typeof nativePeer>[2]) {
  const fixture = session('app')
  const { device, probe } = fixture
  const peer = nativePeer(device.target, (_, reply) => reply({ result: { dispatched: true } }), fault)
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
    const { prepare, review, peer, connection } = await connected({ code, detail })
    try {
      const request = await prepare(method, params, text)
      if (request.ready.kind !== 'write') throw Error('missing write review')
      await expect(request.run()).rejects.toMatchObject({
        code,
        details: {
          operationId: request.ready.operationId,
          dispatch: 'not_sent',
          effect: 'not_attempted',
          cleanup: 'clear',
          detail,
        },
      })
      expect(peer.seen).toEqual(['open', 'operate'])
      expect(peer.script.dispatches).toEqual([])
    } finally {
      await review.close()
      await connection.dispose()
    }
  },
)

it('keeps app commands free of element selectors and pins app key up to the original scope', async () => {
  const { prepare, review, peer, connection } = await connected()
  const app = { appHandle: window.appHandle }
  const chord = { ...app, key: 'n', modifiers: ['command'] }
  const down = { ...app, key: 'shift', direction: 'down' }
  const up = { ...down, direction: 'up' }
  try {
    const command = await prepare('pressKey', chord, '新建空白文档')
    await expect(command.run()).resolves.toEqual({ dispatched: true })
    await expect(command.run()).rejects.toThrow()
    await expect((await prepare('sendKeyEvent', down)).run()).resolves.toEqual({ dispatched: true })
    await expect((await prepare('sendKeyEvent', down)).run()).rejects.toThrow('RESOURCE_BUSY')
    await expect((await prepare('sendKeyEvent', { ...up, ...window })).run()).rejects.toThrow('DENIED')
    await expect((await prepare('sendKeyEvent', up)).run()).resolves.toEqual({ dispatched: true })
    expect(
      peer.requests
        .filter((r) => r.header.method === 'operate')
        .map((r) => JSON.parse((r.payload as MethodCall).request).params),
    ).toEqual([chord, down, up])
    expect(peer.script.dispatches).toHaveLength(3)
    expect(connection.peer?.inputIsolation?.aborted).toBe(false)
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
    const { prepare, review, peer, connection } = await connected()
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
        await expect(release.run()).rejects.toMatchObject({
          code: 'UNKNOWN_OUTCOME',
          details: { dispatch: 'may_have_sent', effect: 'effect_unconfirmed', cleanup: 'unknown' },
        })
        expect((await request('up')).ready).toMatchObject({ kind: 'deny', code: 'VERIFY_REQUIRED' })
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
      expect(connection.peer?.inputIsolation?.aborted).toBe(!['cancel', 'revoke'].includes(mode))
    } finally {
      if (mode === 'cancel' || mode === 'revoke') await review.close()
      else await expect(review.close()).rejects.toThrow('CLEANUP_FAILED')
      await connection.dispose()
    }
  },
)

it.each([
  [undefined, 'sent', 'clear', 1],
  ['DESKTOP_QUEUE_TIMEOUT', 'not_sent', 'clear', 0],
  ['before-busy', 'not_sent', 'clear', 0],
  ['before-denied', 'not_sent', 'clear', 0],
  ['USER_BUSY', 'may_have_sent', 'clear', 0],
  ['after-busy', 'may_have_sent', 'clear', 1],
  ['cleanup', 'sent', 'unknown', 1],
  ['failed-drain', 'partial', 'failed', 1],
  ['TIMEOUT', 'may_have_sent', 'clear', 1],
  ['lost-receipt', 'may_have_sent', 'unknown', 1],
  ['malformed-receipt', 'may_have_sent', 'clear', 1],
  ['PARTIAL', 'partial', 'clear', 1],
  ['READBACK_FAILED', 'sent', 'clear', 1],
] as const)(
  'carries %s from the authenticated peer through the reviewed tool to Core',
  async (fault, dispatch, cleanup, count) => {
    const { review, device, peer, connection, peerId } = await connected()
    const args =
      fault === 'failed-drain'
        ? { method: 'sendKeyEvent', params: { ...window, key: 'shift', direction: 'down' } }
        : { method: 'pressKey', params: { ...window, key: 'Escape' } }
    let recheck: (() => ReturnType<typeof review.prepare>) | undefined
    const registry = new ToolRegistry()
    let operationId: string | undefined
    registry.add(createToolDefinition('vision'), {
      source: 'test/official',
      trust: 'trusted',
      packageIdentity: '@agnes/computer-use',
      packageVersion: '1',
      executionDomain: 'host-native-action',
      actionReview: {
        ...review,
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
            } else if (fault)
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
          ask: async (request) =>
            request.kind === 'unknown-outcome' && fault === 'PARTIAL'
              ? { ticket: 'pending', expiresAt: new Date(Date.now() + 60000).toISOString() }
              : { verdict: 'allowed-once', answeredBy: actor },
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
      const pending = !!fault && dispatch !== 'not_sent'
      const diagnostic = { dispatch, effect: pending ? 'effect_unconfirmed' : 'not_attempted', cleanup }
      expect(result).toMatchObject({ isError: !!fault })
      if (!operationId || !recheck) throw Error('missing reviewed operation')
      expect(peer.script.dispatches).toEqual(count ? [operationId] : [])
      expect(tool?.kind === 'tool' && tool.computerAction).toMatchObject({
        phase: 'settled',
        outcome: pending ? 'unknown' : dispatch,
      })
      expect(rows.filter((r) => r.type === 'x/core/unknown-outcome')).toHaveLength(pending ? 1 : 0)
      if (fault === 'PARTIAL') {
        const pendingDecision = (await core.decisions.list()).find(
          (d) => d.request.spec.purpose === 'unknown-outcome',
        )
        if (!pendingDecision) throw Error('missing reconciliation decision')
        expect(provider.requests).toHaveLength(1)
        await core.decisions.answer(
          {
            handle: pendingDecision.handle,
            revision: pendingDecision.revision,
            commandId: 'resolve',
            response: { option: 'allowed-once', value: null },
          },
          { actor, category: 'human', authorize: () => {} },
        )
      }
      if (fault)
        expect(result).toMatchObject({
          code: pending ? 'TOOL_OUTCOME_UNKNOWN' : 'TOOL_REJECTED_BEFORE_EFFECT',
          structured: diagnostic,
        })
      expect(rows.find((e) => e.type === 'x/core/tool-dispatch')?.data).toMatchObject({
        phase: pending ? 'may_have_sent' : fault ? 'not_sent' : 'responded',
      })
      if (fault === 'PARTIAL') await core.run({ until: 'turn-end', signal })
      else await core.runInference()
      const next = JSON.stringify(provider.requests[1])
      expect(next).toContain(fault ? diagnostic.effect : 'dispatched')
      expect(next).not.toContain(operationId)
      expect(next).not.toContain(peerId)
      if (!pending) expect(next).not.toContain('TOOL_OUTCOME_UNKNOWN')
      if (pending || fault === 'before-denied')
        expect(await recheck()).toMatchObject({ kind: 'deny', code: 'VERIFY_REQUIRED' })
      else if (fault) expect(await recheck()).toMatchObject({ kind: 'write' })
      expect(peer.script.dispatches).toHaveLength(count)
    } finally {
      await core.close()
      if (cleanup !== 'clear') await expect(review.close()).rejects.toThrow('CLEANUP_FAILED')
      else await review.close()
      await connection.dispose()
    }
  },
)
