import { readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { actionResults, validateOperation } from '@agnes/cua/protocol'
import type { Connection, LaunchSpec } from '@agnes/cua-contract/ports'
import { expect, it, vi } from 'vitest'
import { macDevice } from '../src/capabilities.js'
import { createProvider } from '../src/index.js'
import { confirmPairing } from '../src/pairing.js'

const spec: LaunchSpec = {
  platform: 'darwin',
  arch: 'x64',
  device: 'dev',
  desktop: 'seat',
  helperBuild: '1.2.0+debug',
  manifestDigest: 'a'.repeat(64),
  protocol: 2,
}
it('refuses malformed or wrong-target specs before opening a channel', async () => {
  const signal = new AbortController().signal
  const provider = createProvider(async () => {
    throw new Error('unexpected dial')
  })
  for (const patch of [
    { platform: 'linux' },
    { arch: 'ia32' },
    { protocol: 1 },
    { protocol: 3 },
    { helperBuild: '../x' },
    { desktop: '' },
    { device: 3 },
    { manifestDigest: 'x'.repeat(64) },
    { path: 'other' },
  ]) {
    await expect(provider.connect({ ...spec, ...patch } as LaunchSpec, signal)).rejects.toThrow(
      /INVALID_LAUNCH_SPEC|UNSUPPORTED_PLATFORM/,
    )
  }
  await expect(createProvider().connect(spec, signal)).rejects.toThrow('UNVERIFIED_HELPER')
})

it('only advertises scoped AX menu reads for the desktop execution mode', () => {
  const peer = { spec, connection: 'test', closed: new AbortController().signal }
  const stamp = { instance: '1.2.3.4', controlEpoch: 1 }
  const verify = () => {
    throw Error('declarations must not start a helper')
  }
  expect(createProvider().capabilities.features).toContain('menus')
  for (const mode of ['desktop', 'sample', 'model', 'local-user'] as const) {
    const { capabilities } = macDevice(peer, verify, spec.manifestDigest, stamp, mode)
    expect(capabilities.features.includes('menus')).toBe(mode === 'desktop')
    expect(capabilities.keyboard).toEqual(mode === 'desktop' ? ['app'] : [])
    expect(capabilities.features).not.toContain('backgroundKeyboard')
    expect(capabilities.appLevelAccessibility).toBe(true)
  }
})

it('pins the launch snapshot and disposes a late connection after cancellation', async () => {
  let disposed = false
  const connection = {
    async dispose() {
      disposed = true
    },
  } as Connection
  const abort = new AbortController()
  const provider = createProvider(async (snapshot, signal) => {
    expect(snapshot).toEqual(spec)
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(signal).toBe(abort.signal)
    return connection
  })
  expect(await provider.connect(spec, abort.signal)).toBe(connection)
  const pending = provider.connect(spec, abort.signal)
  abort.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(disposed).toBe(true)
})

it('only a native resume notification can wait beyond ordinary pairing, never beyond Core expiry', async () => {
  vi.useFakeTimers()
  try {
    const start = (ttl?: number) => {
      const ready = new PassThrough()
      const stop = new AbortController()
      let committed = false
      let waiting = stop.signal
      const pending = confirmPairing(
        ready,
        stop.signal,
        ttl === undefined ? undefined : Date.now() + ttl,
        async (signal) => {
          waiting = signal
          return async () => {
            committed = true
          }
        },
      )
      return { ready, stop, pending, committed: () => committed, waiting: () => waiting }
    }
    const resumed = start(180_000)
    const normal = start(180_000)
    const timedOut = expect(normal.pending).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(3000)
    resumed.ready.write(Buffer.of(2))
    await vi.advanceTimersByTimeAsync(121_000)
    await timedOut
    expect(normal.waiting().aborted).toBe(true)
    expect(resumed.waiting().aborted).toBe(false)
    expect(resumed.committed()).toBe(false)
    resumed.ready.end(Buffer.of(1))
    await resumed.pending
    expect(resumed.committed()).toBe(true)

    const late = start(150_000)
    const expired = expect(late.pending).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(4000)
    late.ready.write(Buffer.of(2))
    await vi.advanceTimersByTimeAsync(146_000)
    await expired
    expect(late.waiting().aborted).toBe(true)
    expect(late.committed()).toBe(false)

    const cancelled = start(150_000)
    cancelled.ready.write(Buffer.of(2))
    cancelled.stop.abort()
    await expect(cancelled.pending).rejects.toThrow()
    expect(cancelled.waiting().aborted).toBe(true)
    for (const [ttl, bytes] of [
      [undefined, [2]],
      [150_000, [2, 2]],
      [150_000, [3]],
      [-1, [1]],
    ] as const) {
      const invalid = start(ttl)
      invalid.ready.end(Buffer.from(bytes))
      await expect(invalid.pending).rejects.toThrow()
      expect(invalid.committed()).toBe(false)
    }
    const coalesced = start(150_000)
    coalesced.ready.end(Buffer.of(2, 1))
    await coalesced.pending
    expect(coalesced.committed()).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('covers the full method contract and rejects malformed requests before native dispatch', () => {
  const { capabilities } = createProvider()
  expect(capabilities.systemInput).toEqual(['mouseMove', 'pressKey'])
  const directed = ['toggleMouse', 'mouseMove', 'click', 'pressKey', 'sendKeyEvent', 'drag', 'scroll']
  expect(capabilities.methods).toEqual(expect.arrayContaining(directed))
  const vectors: ['allow' | 'deny', { method: string; params: object }][] = JSON.parse(
    readFileSync(new URL('../../cua-testkit/vectors/methods.json', import.meta.url), 'utf8'),
  )
  const methods = new Set<string>()
  for (const [outcome, request] of vectors) {
    if (outcome === 'deny') {
      expect(() => validateOperation(request), JSON.stringify(request)).toThrow('INVALID_REQUEST')
      continue
    }
    expect(outcome).toBe('allow')
    const op = validateOperation(request)
    expect(op).toEqual(request)
    methods.add(op.method)
    expect(() => validateOperation({ ...request, permit: 'injected' })).toThrow('INVALID_REQUEST')
    expect(() =>
      validateOperation({ ...request, params: { ...request.params, permit: 'injected' } }),
    ).toThrow('INVALID_REQUEST')
    if (
      op.method === 'screenshot' ||
      (('x' in op.params || 'fromX' in op.params) && op.method !== 'moveWindow' && !op.params.relative) ||
      (op.method === 'wait' &&
        (op.params.condition === 'pixels' ||
          (op.params.condition === 'stable' && op.params.source === 'pixels')))
    )
      expect(() => validateOperation(request, 'text')).toThrow('INVALID_REQUEST')
    else expect(validateOperation(request, 'text')).toEqual(op)
  }
  expect(methods).toEqual(new Set(Object.keys(actionResults)))
})
