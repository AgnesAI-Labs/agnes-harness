import { expect, it, vi } from 'vitest'
import { createVision } from '../../src/runtime/vision.js'
import { png } from '../fixtures/history.js'
import { session, signal, window } from '../fixtures/windows.js'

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
  'expired',
])('requires a delivered, live frame for pixel authority (%s)', async (scenario) => {
  let current = true,
    revision = 1
  const confirm = vi.fn(async () => true)
  const vision = createVision(
    { confirm } as never,
    () => true,
    () => current,
    () => revision,
  )
  const controller = new AbortController()
  const stage = Object.assign(
    vi.fn(async (frame) => {
      expect(vision.delivered('front')).toBe(false)
      if (scenario === 'expired') vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 10000)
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
    if (['cancelled', 'oversize', 'expired', 'denied'].includes(scenario))
      await expect(publish).rejects.toThrow()
    else await publish
  } finally {
    if (scenario === 'expired') vi.restoreAllMocks()
  }
  if (scenario === 'retire') vision.retire()
  if (scenario === 'revision') revision++
  if (scenario === 'unreadable') current = false
  if (scenario === 'replaced') await vision.allowImage('next', signal)
  expect(vision.delivered('back')).toBe(false)
  expect(vision.delivered('front')).toBe(scenario === 'settled')
})
