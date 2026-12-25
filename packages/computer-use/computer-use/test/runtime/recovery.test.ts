import { randomUUID } from 'node:crypto'
import { syntheticCall as call, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it } from 'vitest'
import { createDesktopBindings } from '../../src/runtime/bindings.js'
import { methodReview, ReviewScope } from '../../src/runtime/method-review.js'
import { setup } from '../fixtures/desktop.js'
import { session, signal, window } from '../fixtures/windows.js'

it.each(['identity', 'targetDigest', 'revision', 'current', 'interrupted'])(
  'refuses a stale authority after %s',
  async (reason) => {
    const { state } = syntheticDesktop()
    let current = true,
      revision = 1
    const abort = new AbortController()
    const binding = createDesktopBindings({
      current: () => current,
      revision: () => revision,
      async resolve() {
        return state.facts
      },
    })
    const resolve = () =>
      binding.resolveTarget({ ...call }, { method: 'getState', params: { ...window } }, abort.signal)
    expect(await resolve()).toEqual(state.facts)
    if (reason === 'revision') revision++
    if (reason === 'identity' || reason === 'targetDigest') state.facts[reason] = 'other'
    if (reason === 'current') current = false
    if (reason === 'interrupted') abort.abort()
    await expect(resolve()).rejects.toThrow()
    binding.clear()
  },
)
it.each(['moveWindow', 'resizeWindow', 'restoreWindow', 'minimizeWindow', 'closeWindow'])(
  'refuses a contradictory %s receipt and fences repeat writes',
  async (method) => {
    const { invoke, prepare } = session('app')
    const params =
      method === 'moveWindow'
        ? { ...window, x: 3, y: 4 }
        : method === 'resizeWindow'
          ? { ...window, width: 500, height: 300 }
          : window
    const op = await prepare(method, params)
    if (method === 'closeWindow') expect(op.ready).toMatchObject({ approval: 'human_once' })
    const result = {
      windowId: 'other',
      dispatched: true,
      onCurrentSpace: true,
      ...(['closeWindow', 'minimizeWindow'].includes(method)
        ? {}
        : { bounds: { x: 0, y: 0, width: 500, height: 300 } }),
    }
    invoke.mockResolvedValue(result)
    await expect(op.run(undefined, signal)).rejects.toThrow('UNKNOWN_OUTCOME')
    expect((await prepare(method, params)).ready).toMatchObject({ code: 'VERIFY_REQUIRED' })
    expect((await prepare('listWindows', { appHandle: window.appHandle })).ready).toMatchObject({
      kind: 'read',
    })
  },
)

it.each([
  'independent',
  'unknown cleanup',
  'changed desktop',
  'unbound',
  'weak original',
  'weak next',
] as const)('checks whether another app can move a window after a lost move (%s)', async (scenario) => {
  const { id } = setup()
  const scope = new ReviewScope()
  function row(app: string, appHandle: string) {
    const { device, invoke } = session()
    device.identity = app
    device.selected = true
    device.strongIdentity =
      !(scenario === 'weak original' && appHandle === 'editor') &&
      !(scenario === 'weak next' && appHandle === 'other')
    device.signedLaunch = scenario !== 'unbound' || appHandle !== 'other'
    const review = methodReview(
      { instanceId: 'mount', integrity: 'verified', generation: id.generation },
      scope,
      async () => device,
      () => true,
      device.target.platform,
    )
    const move = async (seq: number) => {
      const call = { ...id, toolUseId: randomUUID() }
      const op = { method: 'moveWindow', params: { appHandle, windowId: appHandle, x: 1, y: 2 } }
      const ready = await review.prepare(call, op, signal, { seq, text: 'move the window' })
      const run = async () => {
        if (ready.kind !== 'write') throw Error('expected a reviewed move')
        const token = await review.issuePermit(
          call,
          {
            ...ready,
            generation: id.generation,
            authorizationId: randomUUID(),
            effectId: randomUUID(),
            decisionId: randomUUID(),
            attempt: 1,
            intentSeq: String(seq),
          },
          signal,
        )
        return review.invocation(token).invoke(call.toolUseId, op, signal)
      }
      return { ready, run }
    }
    return { review, move, invoke, device }
  }
  const editor = row('a'.repeat(64), 'editor')
  const other = row('b'.repeat(64), 'other')
  const reopened = row('a'.repeat(64), 'replacement')
  try {
    const isolated = scenario === 'unknown cleanup'
    const code = isolated ? 'CLEANUP_FAILED' : 'UNKNOWN_OUTCOME'
    const attempt = await editor.move(1)
    if (attempt.ready.kind !== 'write') throw Error('missing approval')
    const started = Promise.withResolvers<void>()
    const response = Promise.withResolvers<never>()
    editor.invoke.mockImplementationOnce(() => {
      started.resolve()
      return response.promise
    })
    const competing = await other.move(1)
    const failure = attempt.run().catch((error) => error)
    await started.promise
    try {
      await expect(competing.run()).rejects.toThrow('RESOURCE_BUSY')
      expect((await other.move(1)).ready).toEqual({ kind: 'deny', code: 'RESOURCE_BUSY' })
      expect(other.invoke).not.toHaveBeenCalled()
    } finally {
      response.reject(Error(code))
    }
    const error = await failure
    expect(error.code).toBe(code)
    expect(Object.isFrozen(error.details)).toBe(true)
    expect(error.details).toStrictEqual({
      operationId: attempt.ready.operationId,
      actionId: attempt.ready.actionId,
      epoch: attempt.ready.cancelEpoch,
      effectId: expect.any(String),
      connection: expect.any(String),
    })
    await expect(attempt.run()).rejects.toThrow()
    expect(editor.invoke).toHaveBeenCalledTimes(1)
    if (scenario === 'changed desktop') other.device.target = { ...other.device.target, desktop: 'other' }
    const independent = await other.move(1)
    if (scenario !== 'independent') {
      expect(independent.ready).toEqual({
        kind: 'deny',
        code: isolated ? 'INPUT_ISOLATED' : 'VERIFY_REQUIRED',
      })
      expect(other.invoke).not.toHaveBeenCalled()
      return
    }
    expect(independent.ready).toMatchObject({ kind: 'write', approval: 'human_once' })
    other.invoke.mockResolvedValueOnce({
      dispatched: true,
      windowId: 'other',
      onCurrentSpace: true,
      bounds: { x: 1, y: 2, width: 500, height: 300 },
    })
    await expect(independent.run()).resolves.toMatchObject({ dispatched: true })
    expect((await reopened.move(2)).ready).toMatchObject({ kind: 'deny', code: 'VERIFY_REQUIRED' })
    expect(reopened.invoke).not.toHaveBeenCalled()
  } finally {
    await Promise.all([other.review.close(), reopened.review.close()])
    if (scenario === 'unknown cleanup') await expect(editor.review.close()).rejects.toThrow('CLEANUP_FAILED')
    else await editor.review.close()
  }
})
