import { createProvider, NullContractStore, PiAdapter } from '@agnes/ai'
import { presetDefaults } from '@agnes/core-common/step/preset'
import type { ModelRecord } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import { fakeProvider, type Script, sent, textTurn, toolTurn, usage } from './helpers/fake-provider.js'
import { actor, immediateTimers, openSession, readTool } from './helpers/open-session.js'

const unattendedActor = { ...actor, attrs: { interaction: 'unattended' } }

const bigModel = (route = 'default', id = 'default'): ModelRecord => ({
  id,
  name: id,
  api: 'openai-completions',
  route,
  baseUrl: 'https://example.invalid/v1',
  reasoning: true,
  thinkingLevelMap: { low: 'low', high: 'high', max: 'max' },
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 256_000,
  maxTokens: 131_072,
  toolCallFormats: ['native'],
  thinkingReplay: 'native',
  contract_id: null,
})

const readRegistry = () => {
  const r = new ToolRegistry()
  r.add(readTool(), { source: 'agnes/tools-core', trust: 'builtin' })
  return r
}

describe('timed unattended minimal-code-dv output and step timeout bounds', () => {
  it('preserves model maxTokens without imposing a 32768 cap while bounding request timeoutMs by preset and remaining time for timed unattended minimal-code-dv turns', async () => {
    for (const cfg of [
      {
        presetName: 'minimal-code-dv',
        unattended: true,
        timeLimitMs: 840_000,
        expectMax: undefined,
        expectTimeout: { firstToken: 120_000, total: 600_000 },
      },
      {
        presetName: 'minimal-code-dv',
        unattended: true,
        timeLimitMs: 300_000,
        expectMax: undefined,
        expectTimeout: { firstToken: 120_000, total: 300_000 },
      },
      {
        presetName: 'minimal-code-dv',
        unattended: false,
        timeLimitMs: 840_000,
        expectMax: undefined,
        expectTimeout: undefined,
      },
      {
        presetName: 'minimal-code-dv',
        unattended: true,
        timeLimitMs: undefined,
        expectMax: undefined,
        expectTimeout: undefined,
      },
      {
        presetName: 'minimal-code',
        unattended: true,
        timeLimitMs: 840_000,
        expectMax: undefined,
        expectTimeout: undefined,
      },
    ]) {
      const preset = presetDefaults()
      preset.name = cfg.presetName
      preset.model.timeoutMs = 600_000
      const provider = fakeProvider([textTurn('ok')])
      provider.models = () => [bigModel()]
      const { session } = await openSession({ provider, preset, clock: () => 1_757_203_200_000 })
      try {
        await session.enqueue('next-turn', {
          actor: cfg.unattended ? unattendedActor : actor,
          content: [{ type: 'text', text: 'solve task' }],
          ...(cfg.timeLimitMs ? { timeLimitMs: cfg.timeLimitMs } : {}),
        })
        expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
          'completed',
        )
        const req = provider.requests[0]
        expect(req?.sampling?.maxTokens).toBe(cfg.expectMax)
        expect(req?.timeoutMs).toEqual(cfg.expectTimeout)
      } finally {
        await session.close()
      }
    }
  })

  it('preserves explicit preset maxTokens in timed unattended minimal-code-dv without truncating above 32768', async () => {
    for (const [timeLimitMs, configured, expected] of [
      [840_000, 65_536, 65_536],
      [840_000, 16_384, 16_384],
      [3_540_000, 65_536, 65_536],
      [3_540_000, 8_192, 8_192],
    ] as const) {
      const preset = presetDefaults()
      preset.name = 'minimal-code-dv'
      preset.model.maxTokens = configured
      const provider = fakeProvider([textTurn('ok')])
      provider.models = () => [bigModel()]
      const { session } = await openSession({ provider, preset, clock: () => 1_757_203_200_000 })
      try {
        await session.enqueue('next-turn', {
          actor: unattendedActor,
          content: [{ type: 'text', text: 'solve task' }],
          timeLimitMs,
        })
        expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
          'completed',
        )
        expect(provider.requests[0]?.sampling?.maxTokens).toBe(expected)
      } finally {
        await session.close()
      }
    }
  })

  it('recovers across multiple distinct thinking-only output-limit steps in timed unattended minimal-code-dv without looping back-to-back', async () => {
    const thinkingTruncated: Script = [
      sent(),
      { type: 'thinking_delta', delta: 'deep reasoning step' },
      usage(),
      { type: 'done', reason: 'length' },
    ]
    const preset = presetDefaults()
    preset.name = 'minimal-code-dv'
    preset.model.thinking.primary = 'max'
    const provider = fakeProvider([
      thinkingTruncated,
      toolTurn('read', {}),
      thinkingTruncated,
      toolTurn('read', {}),
      thinkingTruncated,
      thinkingTruncated,
    ])
    provider.models = () => [bigModel()]
    const { session, log } = await openSession({
      provider,
      registry: readRegistry(),
      preset,
      clock: () => 1_757_203_200_000,
    })
    try {
      await session.enqueue('next-turn', {
        actor: unattendedActor,
        content: [{ type: 'text', text: 'solve task' }],
        timeLimitMs: 840_000,
      })
      const out = await session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(out).toMatchObject({ reason: 'error', error: { code: 'OUTPUT_LIMIT' } })
      expect(provider.requests.map((r) => r.sampling?.thinking)).toEqual([
        'max',
        'low',
        'max',
        'low',
        'max',
        'low',
      ])
      expect(await log.scan({ type: 'x/core/output-continuation', limit: 10 })).toHaveLength(3)
    } finally {
      await session.close()
    }
  })

  it('prefers low over off when thinkingLevelMap declares both, and falls back to off when reasoning is undeclared', async () => {
    const thinkingTruncated: Script = [
      sent(),
      { type: 'thinking_delta', delta: 'deep reasoning step' },
      usage(),
      { type: 'done', reason: 'length' },
    ]
    for (const cfg of [
      {
        name: 'always-thinking with off and low',
        model: { ...bigModel(), thinkingLevelMap: { off: 'none', low: 'low', max: 'max' } },
        expectedSecond: 'low',
      },
      {
        name: 'undeclared reasoning custom openai-compatible',
        model: { ...bigModel(), reasoning: false, thinkingLevelMap: undefined },
        expectedSecond: 'off',
      },
    ]) {
      const preset = presetDefaults()
      preset.name = 'minimal-code-dv'
      if (cfg.model.reasoning) preset.model.thinking.primary = 'max'
      const provider = fakeProvider([thinkingTruncated, textTurn('done')])
      provider.models = () => [cfg.model]
      const { session } = await openSession({
        provider,
        registry: readRegistry(),
        preset,
        clock: () => 1_757_203_200_000,
      })
      try {
        await session.enqueue('next-turn', {
          actor: unattendedActor,
          content: [{ type: 'text', text: cfg.name }],
          timeLimitMs: 840_000,
        })
        const out = await session.run({ until: 'turn-end', signal: new AbortController().signal })
        expect(out.reason).toBe('completed')
        expect(provider.requests[1]?.sampling?.thinking).toBe(cfg.expectedSecond)
      } finally {
        await session.close()
      }
    }
  })

  it.each(['continuous-stream', 'silent-mid-stream-hang'] as const)(
    'retries cleanly with interruptedRequestNote when a timed unattended minimal-code-dv step hits its per-step PiAdapter timeout (%s)',
    async (mode) => {
      const model = bigModel('gw', 'm')
      let calls = 0
      const partialMsg = {
        role: 'assistant' as const,
        content: [],
        api: 'openai-completions' as const,
        provider: 'gw',
        model: 'm',
        stopReason: 'stop' as const,
        timestamp: 0,
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      }
      const adapter = new PiAdapter({
        manualRoutes: [
          {
            route: 'gw',
            api: 'openai-completions',
            baseUrl: 'https://gw.invalid/v1',
            credentialRef: 'secret://ai/gw',
            networkTimeouts: { streamIdleMs: 60_000 },
            models: [model],
          },
        ],
        maxRetries: 0,
        streamImpl: (_model, _context, options) => {
          calls++
          if (calls === 1) {
            return (async function* () {
              yield {
                type: 'thinking_delta',
                contentIndex: 0,
                delta: 'partial thought',
                partial: partialMsg,
              } as never
              yield {
                type: 'text_delta',
                contentIndex: 1,
                delta: 'partial text',
                partial: partialMsg,
              } as never
              if (mode === 'silent-mid-stream-hang') {
                await new Promise<void>((resolve) => {
                  options?.signal?.addEventListener('abort', () => resolve(), { once: true })
                })
                yield {
                  type: 'error',
                  reason: 'aborted',
                  error: { ...partialMsg, stopReason: 'aborted', errorMessage: 'Request was aborted' },
                } as never
                return
              }
              while (!options?.signal?.aborted) {
                await new Promise((resolve) => setTimeout(resolve, 25))
                yield {
                  type: 'thinking_delta',
                  contentIndex: 0,
                  delta: ' more',
                  partial: partialMsg,
                } as never
              }
            })()
          }
          return (async function* () {
            yield {
              type: 'text_delta',
              contentIndex: 0,
              delta: 'recovered answer',
              partial: partialMsg,
            } as never
            yield { type: 'done', reason: 'stop', message: partialMsg } as never
          })()
        },
      })
      const provider = createProvider({
        adapters: [adapter],
        routes: { primary: { route: 'gw', model: 'm' } },
        contract: new NullContractStore(),
        secrets: () => 'sk-test',
        parserVersion: '1',
        clock: Date.now,
      })
      const preset = presetDefaults()
      preset.name = 'minimal-code-dv'
      preset.model.route.primary = 'gw'
      preset.model.id.primary = 'm'
      preset.model.timeoutMs = 150
      preset.model.retry.baseDelayMs = 1
      const { session, log } = await openSession({
        provider,
        preset,
        clock: Date.now,
        timers: immediateTimers,
      })
      try {
        await session.enqueue('next-turn', {
          actor: unattendedActor,
          content: [{ type: 'text', text: 'finish cleanly' }],
          timeLimitMs: 10_000,
        })
        const result = await session.run({ until: 'turn-end', signal: new AbortController().signal })
        expect(result).toMatchObject({ reason: 'completed' })
        expect(calls).toBe(2)
        const notes = (await log.scan({ type: 'user/message', limit: 20 }))
          .map((row) => JSON.stringify(row.data))
          .filter((text) => text.includes('The previous model request was interrupted (TIMEOUT)'))
        expect(notes).toHaveLength(1)
        expect(notes[0]).toContain('use smaller steps, and return a visible answer or tool call')
      } finally {
        await session.close()
      }
    },
  )
})
