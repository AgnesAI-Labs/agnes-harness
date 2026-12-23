import { rpcError } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { LocalEndpoint } from '../src/local/endpoint.js'
import type { JsonRpcMessage } from '../src/rpc.js'

const method = '_agnes/v1/session.projectUIOpening'
const opening = {
  jsonrpc: '2.0',
  method,
  params: { sessionId: 'synthetic-session', surface: 'web' },
} as const
const request = { ...opening, id: 'opening' }
const result = {
  timeline: {
    sessionId: opening.params.sessionId,
    generation: 1,
    upto: 10,
    opState: null,
    nodes: [],
    turns: [],
  },
  history: { hasEarlier: false, startIndex: 0, totalNodes: 0 },
}
const cancelled = rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' })
const denied = rpcError('CAPABILITY_DENIED')

function initialized(): LocalEndpoint {
  const ep = new LocalEndpoint({ clock: () => 0, principalId: 'synthetic-owner' })
  ep.conn.initialized = true
  return ep
}

function expectError(message: JsonRpcMessage | undefined, error: ReturnType<typeof rpcError>): void {
  expect(message).toMatchObject({ id: request.id, error })
}

describe('LocalEndpoint opening response lifecycle', () => {
  it('publishes a direct opening before the caller can read its baseline', async () => {
    const ep = initialized()
    let cut: number | undefined
    const release = vi.fn()
    ep.register(method, async (_p, cx) => {
      cx.openingResponse?.({
        verify: () => undefined,
        commit: () => {
          cut = result.timeline.upto
        },
        release,
      })
      return result
    })
    ep.register('_agnes/v1/session.projectUIPatch', async () => {
      if (cut === undefined) throw denied
      return {
        kind: 'patch',
        patch: {
          sessionId: opening.params.sessionId,
          generation: 1,
          from: cut,
          upto: cut + 1,
          opState: null,
          changes: [],
          turnChanges: [],
        },
      }
    })

    const response = await ep.handle(request)
    expect(response).toMatchObject({ result })
    await expect(
      ep.handle({
        jsonrpc: '2.0',
        id: 'patch',
        method: '_agnes/v1/session.projectUIPatch',
        params: { ...opening.params, after: result.timeline.upto },
      }),
    ).resolves.toMatchObject({ result: { kind: 'patch', patch: { from: result.timeline.upto } } })
    expect(release).toHaveBeenCalledOnce()
    await ep.close()
    expect(release).toHaveBeenCalledOnce()
  })

  it('publishes a transport opening only when the original response is handed off', async () => {
    const ep = initialized()
    const commit = vi.fn()
    const release = vi.fn()
    ep.register(method, async (_p, cx) => {
      cx.openingResponse?.({ verify: () => undefined, commit, release })
      return result
    })

    const response = await ep.handleForSend(request)
    expect(response).toMatchObject({ result })
    if (!response) throw new Error('expected a response')
    expect(commit).not.toHaveBeenCalled()
    expect(ep.beforeSend(response)).toBe(response)
    expect(ep.beforeSend(response)).toBe(response)
    expect(commit).not.toHaveBeenCalled()
    expect(release).not.toHaveBeenCalled()
    ep.finishSend(response, true)
    ep.finishSend(response, false)
    ep.finishSend(response, true)
    expect(ep.beforeSend(response)).toBe(response)
    expect(commit).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
    await ep.close()
    expect(release).toHaveBeenCalledOnce()
  })

  it.each([
    ['explicit cancellation', cancelled, cancelled],
    ['permission revocation', denied, denied],
    ['unrelated error with a matching data code', rpcError('INTERNAL_ERROR', cancelled.data), denied],
  ])('makes %s terminal during final verification', async (_label, rejection, error) => {
    const ep = initialized()
    const commit = vi.fn()
    const release = vi.fn()
    let verifyError: typeof rejection | undefined
    ep.register(method, async (_p, cx) => {
      cx.openingResponse?.({
        verify: () => {
          if (verifyError) throw verifyError
        },
        commit,
        release,
      })
      return result
    })

    const response = await ep.handleForSend(request)
    if (!response) throw new Error('expected a response')
    expect(ep.beforeSend(response)).toBe(response)
    verifyError = rejection
    const replacement = ep.beforeSend(response)
    expectError(replacement, error)
    verifyError = undefined
    expect(ep.beforeSend(response)).toBe(replacement)
    ep.finishSend(replacement, true)
    ep.finishSend(response, true)
    expect(commit).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledOnce()
    await ep.close()
  })

  it.each(['notification', 'handler rejection', 'invalid result', 'preparation rejection'] as const)(
    'releases a registered %s without handing off a success',
    async (scenario) => {
      const ep = initialized()
      const commit = vi.fn()
      const release = vi.fn()
      ep.register(method, async (_p, cx) => {
        cx.openingResponse?.({
          verify: () => {
            if (scenario === 'preparation rejection') throw cancelled
          },
          commit,
          release,
        })
        if (scenario === 'handler rejection') throw rpcError('SESSION_NOT_FOUND')
        return scenario === 'invalid result' ? {} : result
      })

      const response = await ep.handleForSend(scenario === 'notification' ? opening : request)
      switch (scenario) {
        case 'notification':
          expect(response).toBeUndefined()
          break
        case 'handler rejection':
          expectError(response, rpcError('SESSION_NOT_FOUND'))
          break
        case 'invalid result':
          expectError(response, rpcError('INTERNAL_ERROR', { code: 'RESULT_INVALID' }))
          break
        case 'preparation rejection':
          expectError(response, cancelled)
          break
      }
      if (response) ep.finishSend(response, true)
      await ep.close()
      expect(commit).not.toHaveBeenCalled()
      expect(release).toHaveBeenCalledOnce()
    },
  )

  it.each(['discard before verification', 'write failure', 'close', 'unverified success'] as const)(
    'discards an unsent opening after %s with its identity intact',
    async (scenario) => {
      const ep = initialized()
      const published: number[] = []
      const released: number[] = []
      let next = 0
      ep.register(method, async (_p, cx) => {
        const version = ++next
        cx.openingResponse?.({
          verify: () => undefined,
          commit: () => {
            published.push(version)
          },
          release: () => {
            released.push(version)
          },
        })
        return result
      })

      const old = await ep.handleForSend(request)
      const latest = await ep.handleForSend(request)
      if (!old || !latest) throw new Error('expected both responses')
      expect(ep.beforeSend(latest)).toBe(latest)
      ep.finishSend(latest, true)
      if (scenario === 'write failure') {
        expect(ep.beforeSend(old)).toBe(old)
        ep.finishSend(old, false)
      } else if (scenario === 'close') {
        await ep.close()
      } else {
        ep.finishSend(old, scenario === 'unverified success')
      }
      expectError(ep.beforeSend(old), denied)
      ep.finishSend(old, true)
      await ep.close()
      expect(published).toEqual([2])
      expect(released).toEqual([2, 1])
    },
  )

  it('releases a running opening on close before the handler returns', async () => {
    const ep = initialized()
    const commit = vi.fn()
    const release = vi.fn()
    let complete!: () => void
    const gate = new Promise<void>((resolve) => {
      complete = resolve
    })
    ep.register(method, async (_p, cx) => {
      cx.openingResponse?.({ verify: () => undefined, commit, release })
      await gate
      return result
    })

    const pending = ep.handleForSend(request)
    await ep.close()
    expect(release).toHaveBeenCalledOnce()
    complete()
    expectError(await pending, denied)
    expect(commit).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledOnce()
  })

  it.each([true, false])(
    'retains the history registration until handoff (registered=%s)',
    async (registered) => {
      const ep = initialized()
      const method = '_agnes/v1/session.projectUIHistory'
      const sessionId = opening.params.sessionId
      const history = {
        sessionId,
        generation: 1,
        cut: 10,
        nodes: [],
        turns: [],
        hasEarlier: false,
        startIndex: 0,
        totalNodes: 0,
      }
      const version = { ...request, method, params: { sessionId, cursor: 'synthetic' } }
      let refused = false
      const release = vi.fn()
      const commit = vi.fn()
      const verify = () => {
        if (refused) throw cancelled
      }
      ep.register(method, async (_p, cx) => {
        if (registered) cx.openingResponse?.({ verify, commit, release })
        else cx.beforeRespond?.(verify)
        return history
      })
      const response = await ep.handleForSend(version)
      if (!response) throw new Error('missing history response')
      expect(response).toHaveProperty('result', history)
      expect(release).not.toHaveBeenCalled()
      refused = true
      expectError(ep.beforeSend(response), registered ? cancelled : denied)
      ep.finishSend(response, false)
      expect(commit).not.toHaveBeenCalled()
      expect(release).toHaveBeenCalledTimes(registered ? 1 : 0)
      await ep.close()
    },
  )

  it('keeps legacy response checks and cancellation mapping for other methods', async () => {
    const ep = initialized()
    const legacy = {
      ...request,
      method: '_agnes/v1/session.read.cancel',
      params: { sessionId: opening.params.sessionId, requestId: 'synthetic-read' },
    }
    let allowed = true
    ep.register('_agnes/v1/session.read.cancel', async (_p, cx) => {
      expect(cx.openingResponse).toBeUndefined()
      cx.beforeRespond?.(() => {
        if (!allowed) throw cancelled
      })
      return {}
    })

    const response = await ep.handleForSend(legacy)
    expect(response).toMatchObject({ result: {} })
    if (!response) throw new Error('expected a response')
    allowed = false
    expectError(ep.beforeSend(response), denied)
    ep.finishSend(response, false)
    allowed = true
    expect(ep.beforeSend(response)).toBe(response)
    await ep.close()
  })
})
