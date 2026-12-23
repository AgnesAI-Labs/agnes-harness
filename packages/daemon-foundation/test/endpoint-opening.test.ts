import { rpcError, UI_PROJECTION_RESYNC_REQUIRED } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { LocalEndpoint } from '../src/local/endpoint.js'
import type { JsonRpcMessage, JsonRpcRequest } from '../src/rpc.js'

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
const patchMethod = '_agnes/v1/session.projectUIPatch'
const patchRequest = {
  ...request,
  method: patchMethod,
  params: { ...opening.params, after: result.timeline.upto },
} satisfies JsonRpcRequest & { method: typeof patchMethod }
const patchResult = {
  kind: 'patch',
  patch: {
    sessionId: opening.params.sessionId,
    generation: 1,
    from: result.timeline.upto,
    upto: result.timeline.upto + 1,
    opState: null,
    changes: [],
    turnChanges: [],
  },
}
const cancelled = rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' })
const denied = rpcError('CAPABILITY_DENIED')
const resync = rpcError('INTERNAL_ERROR', { code: UI_PROJECTION_RESYNC_REQUIRED })

function initialized(): LocalEndpoint {
  const ep = new LocalEndpoint({ clock: () => 0, principalId: 'synthetic-owner' })
  ep.conn.initialized = true
  return ep
}

function expectError(message: JsonRpcMessage | undefined, error: ReturnType<typeof rpcError>): void {
  expect(message).toMatchObject({ id: request.id, error })
}

describe('LocalEndpoint opening response lifecycle', () => {
  it('publishes a direct opening and patch before the caller can read their baselines', async () => {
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
    ep.register(patchMethod, async (_p, cx) => {
      if (cut !== patchRequest.params.after) throw denied
      cx.openingResponse?.({
        verify: () => undefined,
        commit: () => {
          cut = patchResult.patch.upto
        },
        release,
      })
      return patchResult
    })

    const response = await ep.handle(request)
    expect(response).toMatchObject({ result })
    expect(release).toHaveBeenCalledOnce()
    await expect(ep.handle(patchRequest)).resolves.toMatchObject({ result: patchResult })
    expect(cut).toBe(patchResult.patch.upto)
    await ep.close()
    expect(release).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['an opening', request, result],
    ['a patch', patchRequest, patchResult],
  ])('publishes %s only when the original response is handed off', async (_label, request, result) => {
    const ep = initialized()
    const commit = vi.fn()
    const release = vi.fn()
    ep.register(request.method, async (_p, cx) => {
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
    ['projection resync on an opening', resync, denied],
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

  it.each([
    ['permission revoked after preparation', denied, resync, denied],
    ['patch cancelled after preparation', undefined, cancelled, cancelled],
    ['resync from the authorization check', resync, undefined, denied],
    [
      'unexpected error with the same data code',
      undefined,
      rpcError('SEMANTIC_REJECTED', resync.data),
      denied,
    ],
    ['incorrect error message', undefined, { ...resync, message: 'synthetic-error' }, denied],
    ['extra error field', undefined, { ...resync, detail: 'synthetic-detail' }, denied],
    [
      'extra data field',
      undefined,
      { ...resync, data: { ...resync.data, detail: 'synthetic-detail' } },
      denied,
    ],
    [
      'hidden extra field',
      undefined,
      Object.defineProperty({ ...resync }, 'detail', { value: true }),
      denied,
    ],
    [
      'accessor data',
      undefined,
      {
        ...resync,
        get data() {
          return resync.data
        },
      },
      denied,
    ],
    ['non-RPC error', undefined, Object.assign(new Error(resync.message), resync), denied],
  ])(
    'rechecks a prepared patch at handoff for %s',
    async (_label, authorizationError, verifyError, error) => {
      const ep = initialized()
      const commit = vi.fn()
      const release = vi.fn()
      let prepared = false
      ep.register(patchMethod, async (_p, cx) => {
        cx.beforeRespond?.(() => {
          if (prepared && authorizationError) throw authorizationError
        })
        cx.openingResponse?.({
          verify: () => {
            if (prepared && verifyError) throw verifyError
          },
          commit,
          release,
        })
        return patchResult
      })

      const response = await ep.handleForSend(patchRequest)
      if (!response) throw new Error('expected a patch response')
      expect(response).toHaveProperty('result', patchResult)
      prepared = true
      const refusal = ep.beforeSend(response)
      expectError(refusal, error)
      expect(refusal).not.toHaveProperty('result')
      prepared = false
      expect(ep.beforeSend(response)).toBe(refusal)
      ep.finishSend(refusal, true)
      ep.finishSend(response, true)
      await ep.close()
      expect(commit).not.toHaveBeenCalled()
      expect(release).toHaveBeenCalledOnce()
    },
  )

  it('returns a patch resync during direct preparation and releases its registration', async () => {
    const ep = initialized()
    const commit = vi.fn()
    const release = vi.fn()
    ep.register(patchMethod, async (_p, cx) => {
      cx.openingResponse?.({
        verify: () => {
          throw resync
        },
        commit,
        release,
      })
      return patchResult
    })

    expectError(await ep.handle(patchRequest), resync)
    expect(release).toHaveBeenCalledOnce()
    await ep.close()
    expect(commit).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledOnce()
  })

  it('rejects a prepared patch after a new opening and accepts a patch from the new baseline', async () => {
    const ep = initialized()
    let cut = patchRequest.params.after
    const newCut = cut + 5
    const release = vi.fn()
    ep.register(method, async (_p, cx) => {
      cx.openingResponse?.({
        verify: () => undefined,
        commit: () => {
          cut = newCut
        },
        release: () => undefined,
      })
      return { ...result, timeline: { ...result.timeline, upto: newCut } }
    })
    ep.register(patchMethod, async (p, cx) => {
      const { after } = p as typeof patchRequest.params
      const upto = after + 1
      cx.openingResponse?.({
        verify: () => {
          if (after !== cut) throw resync
        },
        commit: () => {
          cut = upto
        },
        release,
      })
      return { ...patchResult, patch: { ...patchResult.patch, from: after, upto } }
    })

    const old = await ep.handleForSend(patchRequest)
    if (!old) throw new Error('expected a prepared patch')
    expect(old).toHaveProperty('result', patchResult)
    await expect(ep.handle(request)).resolves.toHaveProperty('result.timeline.upto', newCut)
    const refusal = ep.beforeSend(old)
    expectError(refusal, resync)
    expect(refusal).not.toHaveProperty('result')
    ep.finishSend(refusal, true)
    ep.finishSend(old, true)
    expect(cut).toBe(newCut)
    expect(release).toHaveBeenCalledOnce()

    const latest = { ...patchRequest, params: { ...patchRequest.params, after: newCut } }
    await expect(ep.handle(latest)).resolves.toHaveProperty('result.patch.from', newCut)
    expect(cut).toBe(newCut + 1)
    await ep.close()
    expect(release).toHaveBeenCalledTimes(2)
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

  it.each([
    ['opening', 'discard before verification', request, result],
    ['opening', 'write failure', request, result],
    ['opening', 'close', request, result],
    ['opening', 'unverified success', request, result],
    ['patch', 'close', patchRequest, patchResult],
  ] as const)(
    'discards an unsent %s after %s with its identity intact',
    async (_label, scenario, request, result) => {
      const ep = initialized()
      const published: number[] = []
      const released: number[] = []
      let next = 0
      ep.register(request.method, async (_p, cx) => {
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

  it.each([
    ['opening', request, result],
    ['patch', patchRequest, patchResult],
  ])('releases a running %s on close before the handler returns', async (_label, request, result) => {
    const ep = initialized()
    const commit = vi.fn()
    const release = vi.fn()
    let complete!: () => void
    const gate = new Promise<void>((resolve) => {
      complete = resolve
    })
    ep.register(request.method, async (_p, cx) => {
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

  it.each([
    [true, cancelled, cancelled],
    [true, resync, denied],
    [false, cancelled, denied],
  ])(
    'retains the history registration until handoff (registered=%s, failure=%j)',
    async (registered, failure, error) => {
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
        if (refused) throw failure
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
      expectError(ep.beforeSend(response), error)
      ep.finishSend(response, false)
      expect(commit).not.toHaveBeenCalled()
      expect(release).toHaveBeenCalledTimes(registered ? 1 : 0)
      await ep.close()
    },
  )

  it.each([
    [
      'a cancellation request',
      {
        ...request,
        method: '_agnes/v1/session.read.cancel',
        params: { sessionId: opening.params.sessionId, requestId: 'synthetic-read' },
      },
      {},
      cancelled,
    ],
    ['a patch without a registered lifecycle', patchRequest, patchResult, resync],
  ] as const)('keeps legacy response checks for %s', async (_label, request, result, failure) => {
    const ep = initialized()
    let allowed = true
    ep.register(request.method, async (_p, cx) => {
      if (request.method !== patchMethod) expect(cx.openingResponse).toBeUndefined()
      cx.beforeRespond?.(() => {
        if (!allowed) throw failure
      })
      return result
    })

    const response = await ep.handleForSend(request)
    expect(response).toMatchObject({ result })
    if (!response) throw new Error('expected a response')
    allowed = false
    expectError(ep.beforeSend(response), denied)
    ep.finishSend(response, false)
    allowed = true
    expect(ep.beforeSend(response)).toBe(response)
    await ep.close()
  })
})
