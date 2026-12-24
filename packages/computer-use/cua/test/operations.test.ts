import { expect, it } from 'vitest'
import { createCuaApi } from '../src/index.js'
import type { CuaOperation } from '../src/protocol.js'

it('snapshots parameters before handing a method to the invocation port', async () => {
  const seen: CuaOperation[] = []
  const api = createCuaApi(async (op) => {
    await Promise.resolve()
    seen.push(op)
    return { dispatched: true }
  })
  const params = { appHandle: 'editor', key: 'a', modifiers: ['command'] }
  const pending = api.pressKey(params)
  params.modifiers.push('shift')
  params.appHandle = 'other'
  await expect(pending).resolves.toEqual({ dispatched: true })
  expect(seen).toEqual([
    { method: 'pressKey', params: { appHandle: 'editor', key: 'a', modifiers: ['command'] } },
  ])
  expect(Object.isFrozen(api)).toBe(true)
  expect(Object.isFrozen(seen[0]?.params)).toBe(true)
  expect(Object.keys(api)).toHaveLength(32)
  expect(() => createCuaApi({} as never)).toThrow('INVALID_REQUEST')
})

it('checks the current scope on every invocation and refuses visual requests in text mode', async () => {
  let current = 'original'
  const api = createCuaApi(async (op) => {
    if (op.method !== 'invoke' || op.params.snapshotId !== current) throw Error('STALE_TARGET')
    return { dispatched: true }
  }, 'text')
  const window = { appHandle: 'editor', windowId: 'window' }
  const element = { ...window, snapshotId: current, elementId: 'button' }
  await expect(api.invoke(element)).resolves.toEqual({ dispatched: true })
  current = 'replacement'
  await expect(api.invoke(element)).rejects.toThrow('STALE_TARGET')
  await expect(api.screenshot(window)).rejects.toThrow('INVALID_REQUEST')
  await expect(api.wait({ ...window, after: 'shot', condition: 'pixels', timeoutMs: 10 })).rejects.toThrow(
    'INVALID_REQUEST',
  )
  await expect(api.invoke({ ...element, method: 'getState' } as never)).rejects.toThrow('INVALID_REQUEST')
})
