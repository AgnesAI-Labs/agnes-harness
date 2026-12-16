import type { CallContext } from '@agnes/daemon-foundation/local/endpoint'
import { rpcError } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'

const ask = vi.hoisted(() => vi.fn())
vi.mock('@agnes/host', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agnes/host')>()),
  askSideQuestion: ask,
}))
const { createSessionBtw, registerSessionBtw } = await import('../src/local/methods/session-btw.js')

function setup(sessions: string[]) {
  let handler!: (params: unknown, c: CallContext) => Promise<unknown>
  const ep = { register: (_name: string, fn: typeof handler) => (handler = fn) }
  const owner = vi.fn((_m: string, id: string) => {
    if (id === 'foreign') throw rpcError('CAPABILITY_DENIED', {})
  })
  registerSessionBtw(
    ep as never,
    { registry: { get: (id) => (sessions.includes(id) ? ({ session: {} } as never) : undefined) } },
    owner,
  )
  const call = (sessionId: string) =>
    handler({ sessionId, question: 'q' }, { signal: new AbortController().signal } as CallContext)
  return { call, owner }
}

describe('_agnes/v1/session.btw', () => {
  it('refuses a non-owner and an unknown session before asking the model', async () => {
    const { call } = setup(['mine', 'foreign'])
    await expect(call('foreign')).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    await expect(call('gone')).rejects.toMatchObject({ data: { code: 'SESSION_NOT_FOUND' } })
    expect(ask).not.toHaveBeenCalled()
  })

  it('allows one side question per session at a time and frees the slot afterwards', async () => {
    const { call } = setup(['mine'])
    let release!: () => void
    ask.mockImplementationOnce(() => new Promise((r) => (release = () => r({ text: 'a', model: 'm' }))))
    const first = call('mine')
    await expect(call('mine')).rejects.toMatchObject({ data: { code: 'SESSION_BUSY' } })
    release()
    await expect(first).resolves.toMatchObject({ text: 'a' })
    ask.mockResolvedValueOnce({ text: 'b', model: 'm' })
    await expect(call('mine')).resolves.toMatchObject({ text: 'b' })
  })

  // ACP's `_agnes/session/btw` and the local method share one slot, so a client cannot run two
  // side questions against the same conversation by alternating wires.
  it('shares the in-flight slot between the local method and the ACP entry point', async () => {
    const owner = vi.fn()
    const registry = { get: () => ({ session: {} }) as never }
    const btw = createSessionBtw({ registry }, owner)
    const local = createSessionBtw({ registry }, owner)
    let release!: () => void
    ask.mockImplementationOnce(() => new Promise((r) => (release = () => r({ text: 'a', model: 'm' }))))
    const signal = new AbortController().signal
    const first = btw({ sessionId: 'mine', question: 'q' }, { signal } as CallContext, 'session/btw')
    await expect(
      local({ sessionId: 'mine', question: 'q' }, { signal } as CallContext),
    ).rejects.toMatchObject({ data: { code: 'SESSION_BUSY' } })
    release()
    await expect(first).resolves.toMatchObject({ text: 'a' })
    expect(owner).toHaveBeenNthCalledWith(1, 'session/btw', 'mine', expect.anything())
  })
  it('forwards cancellation to the worker, frees the slot and rechecks ownership before responding', async () => {
    const sideQuestion = vi
      .fn()
      .mockRejectedValueOnce(rpcError('REQUEST_TIMEOUT'))
      .mockResolvedValueOnce({ text: 'ok', model: 'm' })
    const entry = { session: { sideQuestion } }
    const owner = vi.fn()
    const btw = createSessionBtw({ registry: { get: () => entry as never } }, owner)
    const signal = new AbortController().signal
    let verify: undefined | (() => void)
    const ctx = {
      signal,
      beforeRespond: (check: () => void) => {
        verify = check
      },
    } as CallContext
    const call = () => btw({ sessionId: 'mine', question: 'q' }, ctx, 'session/btw')
    await expect(call()).rejects.toMatchObject({ data: { code: 'REQUEST_TIMEOUT' } })
    await expect(call()).resolves.toEqual({ text: 'ok', model: 'm' })
    expect(sideQuestion).toHaveBeenCalledWith('q', signal)
    owner.mockImplementation(() => {
      throw rpcError('CAPABILITY_DENIED', {})
    })
    expect(verify).toThrow()
  })
})
