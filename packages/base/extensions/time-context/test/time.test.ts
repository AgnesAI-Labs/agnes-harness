import type { ExtensionAPI } from '@agnes/extension-api/host'
import { extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import { describe, expect, it, vi } from 'vitest'
import * as context from '../../context-rules/src/config.js'
import plugin, { createTimeContextExtension, renderTimeContext, timeProjection } from '../src/index.js'

describe('default time context', () => {
  it('renders the configured zone and preceding-turn elapsed, including first turn and backward clocks', () => {
    expect(renderTimeContext(1700000000000, 'Asia/Shanghai', 1699999940000)).toContain('60 seconds')
    expect(renderTimeContext(1700000000000, 'Asia/Shanghai', null)).toContain('first turn')
    expect(renderTimeContext(1700000000000, 'UTC', 1700000000001)).toContain('0 seconds')
    expect(renderTimeContext(1700000000000, 'Asia/Shanghai', null)).toContain('Time zone: Asia/Shanghai')
  })
  it('reconstructs the reading and elapsed anchor from durable events', () => {
    const apply = (state: ReturnType<typeof timeProjection.init>, type: string, ts: string, data: object) =>
      timeProjection.apply(state, { type, ts, data } as unknown as Parameters<typeof timeProjection.apply>[1])
    const first = apply(timeProjection.init(), 'turn/start', '2023-11-14T22:13:20.000Z', { turn: 1 })
    expect(first).toMatchObject({ sampledAt: 1700000000000, precedingTurnAt: null })
    const parked = apply(first, 'turn/end', '2023-11-14T22:14:00.000Z', { reason: 'parked' })
    expect(parked).toEqual(first)
    const continued = apply(parked, 'turn/start', '2023-11-14T22:14:05.000Z', {
      turn: 2,
      continues: { turn: 1 },
    })
    expect(continued).toEqual({ ...first, turn: 2 })
    const ended = apply(continued, 'turn/end', '2023-11-14T22:14:20.000Z', { reason: 'completed' })
    expect(ended.endedAt).toBe(1700000060000)
    // A projection must reuse its previous state for an unchanged reading.
    const instant = '2023-11-14T22:14:20.000Z'
    const short = apply(ended, 'turn/start', instant, { turn: 3 })
    expect(apply(short, 'turn/end', instant, { reason: 'completed' })).toBe(short)
    expect(apply(ended, 'turn/start', '2023-11-14T22:15:20.000Z', { turn: 3 })).toMatchObject({
      sampledAt: 1700000120000,
      precedingTurnAt: 1700000060000,
    })
  })
  it('keeps the display-zone rule stable while each clock reading retains its local date and gap', async () => {
    const config = vi
      .spyOn(context, 'readContextConfig')
      .mockReturnValue(context.parseContextConfig({ timeZone: 'Asia/Shanghai' }))
    try {
      const registerHook = vi.fn(
        (
          _event: string,
          _fn: (p: unknown, ctx: unknown) => Promise<{ sections?: unknown[]; additionalContext?: string }>,
        ) =>
          () => {},
      )
      extensionFactoryOf(plugin)({
        ctx: { signal: new AbortController().signal },
        registerHook,
        registerProjection: () => () => {},
      } as unknown as ExtensionAPI)
      const hook = registerHook.mock.calls.find(([name]) => name === 'context')?.[1]
      if (!hook) throw new Error('Missing clock context hook')
      const now = Date.UTC(2025, 7, 31, 15, 59)
      const read = (at: number) =>
        hook(
          {},
          {
            projections: {
              readOwn: async () => ({
                status: 'available',
                value: { sampledAt: at, precedingTurnAt: at - 15000 },
              }),
            },
          },
        )
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
      const first = await read(now)
      clock.mockReturnValue(now + 120000)
      const next = await read(now + 120000)
      expect(first.sections).toEqual(next.sections)
      expect(JSON.stringify(first.sections)).toMatch(/display zone.*user/i)
      expect(first.additionalContext).toMatch(/August 31.*2025/)
      expect(next.additionalContext).toMatch(/September 1.*2025/)
      for (const message of [first, next]) {
        expect(message.additionalContext).toContain('Time zone: Asia/Shanghai')
        expect(message.additionalContext).toContain('15 seconds')
        expect(message.additionalContext).not.toContain('display zone')
      }
      config.mockReturnValue(context.parseContextConfig({ timeEnabled: false }))
      const off = await read(now)
      expect(off.additionalContext).toBeUndefined()
      expect(off.sections).toBeUndefined()
    } finally {
      vi.restoreAllMocks()
    }
  })
})

describe('time context under the minimal-harness switch', () => {
  it('states nothing: the date is a session-context entry Core writes', async () => {
    const registerHook = vi.fn(
      (_event: string, _fn: (p: unknown, ctx: unknown) => Promise<Record<string, unknown>>) => () => {},
    )
    extensionFactoryOf(createTimeContextExtension({ tools: { eval_tweaks: ['minimal-harness'] } }))({
      ctx: { signal: new AbortController().signal },
      registerHook,
      registerProjection: () => () => {},
    } as unknown as ExtensionAPI)
    const hook = registerHook.mock.calls.find(([name]) => name === 'context')?.[1]
    if (!hook) throw new Error('Missing clock context hook')
    expect(await hook({}, { projections: { readOwn: async () => ({ status: 'unavailable' }) } })).toEqual({
      refreshOnRequest: true,
    })
  })
})
