import { createRuntime } from '@agnes/cua'
import { syntheticCall as call, proof, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it } from 'vitest'

it.each(['disconnect', 'malformed', 'cancel', 'cleanup'])(
  'never replays an uncertain write (%s)',
  async (mode) => {
    const { ports, helper, state } = syntheticDesktop()
    const service = createRuntime(ports, helper)
    const controller = new AbortController()
    const { signal } = controller
    const write = { method: 'typeText', params: { appHandle: 'app', windowId: 'window', text: 'body' } }
    const ready = await service.prepare(call, write, signal)
    if (ready.kind !== 'write') throw Error('not prepared')
    const { operate } = helper
    helper.operate = async (...args) => {
      const value = await operate(...args)
      if (mode === 'cancel') controller.abort()
      if (mode === 'cleanup') throw Error('CLEANUP_FAILED')
      if (mode === 'malformed') return { ok: true }
      if (mode === 'disconnect') throw Error('CONTROL_LOST')
      signal.throwIfAborted()
      return value
    }
    const invoke = () => service.invokeOnce(call, proof(ready), signal)
    await expect(invoke()).rejects.toMatchObject(
      mode === 'cleanup' ? { code: 'CLEANUP_FAILED' } : { code: 'UNKNOWN_OUTCOME', next: 'verify' },
    )
    await expect(invoke()).rejects.toThrow()
    expect(state.operations).toEqual([write])
    if (mode === 'cleanup') await expect(service.close()).rejects.toThrow('CLEANUP_FAILED')
    else await service.close()
    expect(state.stopped).toBe(true)
  },
)
