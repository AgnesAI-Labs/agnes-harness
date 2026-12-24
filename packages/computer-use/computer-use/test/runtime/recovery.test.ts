import { syntheticCall as call, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it } from 'vitest'
import { createDesktopBindings } from '../../src/runtime/bindings.js'
import { session, signal, window } from '../fixtures/mac-windows.js'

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
