import { expect, it, vi } from 'vitest'
import { createVision } from '../../src/runtime/vision.js'
import { png } from '../fixtures/history.js'
import { session, signal, window } from '../fixtures/windows.js'

it('keeps screenshot review live for slow inference without extending writes', async () => {
  const { prepare } = session('app')
  const now = Date.now()
  const shot = (await prepare('screenshot', window)).ready
  const click = (await prepare('click', { ...window, x: 1, y: 2 })).ready
  if (shot.kind !== 'read' || click.kind !== 'write') throw Error('expected reviewed actions')
  expect(Date.parse(shot.expiresAt) - now).toBeGreaterThan(85_000)
  expect(Date.parse(click.expiresAt) - now).toBeLessThan(15_000)
})

it.each(['app', 'step'] as const)('checks system input and activation in %s mode', async (mode) => {
  const { device, prepare, live } = session(mode)
  const params = { ...window, x: 40, y: 60, useSystemInput: true }
  const approval = mode === 'app' ? 'covered' : 'human_once'
  await expect(prepare('mouseMove', params)).rejects.toThrow('INVALID_REQUEST')
  expect((await prepare('activate', { appHandle: window.appHandle })).ready).toMatchObject({
    kind: 'write',
    approval,
  })
  device.systemInput = () => true
  const move = await prepare('mouseMove', params)
  expect(move.ready).toMatchObject({ kind: 'write', approval })
  device.systemInput = () => false
  await expect(move.run()).rejects.toThrow()
  device.systemInput = () => true
  live.constraints = { maxWay: 'background' }
  await expect(prepare('mouseMove', params)).rejects.toThrow('INVALID_REQUEST')
})

it.each([
  ['click', { ...window, x: 1, y: 2 }],
  ['mouseMove', { ...window, x: 1, y: 2 }],
  ['toggleMouse', { ...window, mouseButton: 'right', direction: 'down' }],
  ['drag', { ...window, fromX: 1, fromY: 2, toX: 3, toY: 4 }],
  ['scroll', { ...window, x: 1, y: 2, deltaLinesX: 0, deltaLinesY: 1 }],
] as const)('never transfers a reviewed %s to a sibling window', async (method, params) => {
  const { prepare, invoke } = session()
  const gesture = await prepare(method, params)
  expect(gesture.ready).toMatchObject({ kind: 'write', approval: 'human_once' })
  await expect(gesture.run({ method, params: { ...params, windowId: 'back' } })).rejects.toThrow()
  expect(invoke).not.toHaveBeenCalled()
})
it.each([
  'settled',
  'denied',
  'retire',
  'revision',
  'replaced',
  'unreadable',
  'cancelled',
  'oversize',
  'validation',
  'delivery',
  'expired',
  'deliveredAfterInference',
  'lateReceipt',
  'listed',
])('requires a delivered, live frame for pixel authority (%s)', async (scenario) => {
  let current = true,
    revision = 1
  const confirm = vi.fn(async () => true)
  const vision = createVision(
    { confirm } as never,
    () => true,
    () => current,
    () => revision,
    'darwin',
  )
  const controller = new AbortController()
  const stage = Object.assign(
    vi.fn(async (frame) => {
      expect(vision.delivered('front')).toBe(false)
      if (scenario === 'expired') vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 10000)
      if (scenario === 'validation') throw Object.assign(Error('private detail'), { name: 'SafeImageError' })
      if (scenario === 'delivery') throw Error('private detail')
      if (scenario !== 'deliveredAfterInference' && scenario !== 'lateReceipt')
        frame.settle(scenario !== 'denied')
      if (scenario === 'cancelled') controller.abort()
    }),
    { maxEdge: 100, maxBytes: scenario === 'oversize' ? 10 : 8192 },
  )
  const result = {
    windowId: 'front',
    data: png().toString('base64'),
    bounds: { x: 1, y: 2, width: 2, height: 2 },
    pixelWidth: 1,
    pixelHeight: 1,
    coordinateSpace: 'screenshot-pixels',
    mimeType: 'image/png',
  } as const
  expect(await vision.allowImage('tool', signal)).toBe(true)
  const publish = vision.publish(result, stage, revision, performance.now(), controller.signal)
  try {
    if (scenario === 'oversize' || scenario === 'validation')
      await expect(publish).rejects.toThrow(/^IMAGE_VALIDATION_FAILED$/)
    else if (scenario === 'delivery') await expect(publish).rejects.toThrow(/^IMAGE_DELIVERY_FAILED$/)
    else if (['cancelled', 'expired', 'denied'].includes(scenario)) await expect(publish).rejects.toThrow()
    else await publish
  } finally {
    if (scenario === 'expired') vi.restoreAllMocks()
  }
  if (scenario === 'deliveredAfterInference' || scenario === 'lateReceipt') {
    const now = performance.now()
    const clock = vi.spyOn(performance, 'now')
    try {
      const elapsed = scenario === 'lateReceipt' ? 91_000 : 34_000
      clock.mockReturnValue(now + elapsed)
      const frame = stage.mock.calls[0]?.[0]
      if (!frame) throw Error('missing screenshot')
      expect(frame.until).toBeLessThan(performance.now())
      expect(vision.delivered('front')).toBe(false)
      frame.settle(true)
      expect(vision.delivered('front')).toBe(scenario === 'deliveredAfterInference')
      clock.mockReturnValue(now + elapsed + 29_000)
      expect(vision.delivered('front')).toBe(scenario === 'deliveredAfterInference')
      frame.settle(true)
      clock.mockReturnValue(now + elapsed + 31_000)
      expect(vision.delivered('front')).toBe(false)
    } finally {
      clock.mockRestore()
    }
    return
  }
  if (scenario === 'listed') {
    const row = {
      windowId: 'front',
      bounds: result.bounds,
      title: 'Editor',
      appName: 'Editor',
      isOnScreen: true,
      onCurrentSpace: true,
    }
    vision.reconcile([row])
    expect(vision.delivered('front')).toBe(true)
    vision.reconcile([{ ...row, bounds: { ...row.bounds, x: 4 } }])
  }
  if (scenario === 'retire') vision.retire()
  if (scenario === 'revision') revision++
  if (scenario === 'unreadable') current = false
  if (scenario === 'replaced') await vision.allowImage('next', signal)
  expect(vision.delivered('back')).toBe(false)
  expect(vision.delivered('front')).toBe(scenario === 'settled')
})
