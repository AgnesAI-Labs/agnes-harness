import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProvider, NullContractStore, PiAdapter } from '@agnes/ai'
import {
  assertLoopbackOnly,
  fakeModel,
  fakeRequest,
  installLoopbackOnly,
  restoreLoopbackOnly,
} from '@agnes/ai/testkit'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { actor, openSession } from '../../../packages/core/test/helpers/open-session.js'
import { faults, startMock, validateExchange } from './mock-llm-server.js'

const home = mkdtempSync(join(tmpdir(), 'agnes-stability-'))
beforeAll(() => {
  installLoopbackOnly()
  for (const name of ['HOME', 'USERPROFILE', 'AGH_HOME']) vi.stubEnv(name, home)
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'])
    vi.stubEnv(name, '')
  vi.stubEnv('NO_PROXY', '127.0.0.1')
})
afterEach(() => {
  assertLoopbackOnly()
  expect(readdirSync(home)).toEqual([])
})
afterAll(() => {
  restoreLoopbackOnly()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

it.each([1, 22, 932])(
  '[SIMULATED] wire faults with and without adapter retries, seed %i',
  async (seed) => {
    for (const fault of faults)
      for (const retry of [false, true]) {
        const mock = await startMock({ fault, randomSeed: seed, oneshot: true })
        try {
          const model = fakeModel({ id: 'local', route: 'local', baseUrl: mock.url })
          const adapter = new PiAdapter({
            manualRoutes: [
              {
                route: 'local',
                api: 'openai-completions',
                baseUrl: mock.url,
                credentialRef: 'secret://test/local',
                models: [model],
                networkTimeouts: { streamIdleMs: 90 },
              },
            ],
            maxRetries: retry ? 1 : 0,
            sleep: async () => {},
          })
          adapter.bindCredential('local', 'fixture')
          const request = fakeRequest({ route: 'local', model: 'local' })
          const stream = () =>
            adapter.stream('local', request, {
              signal: AbortSignal.timeout(4000),
              sessionKey: 'local',
              toolNames: [],
              timeoutMs: { firstToken: 2000, total: 4000 },
            })
          const received = new Map<string, number>()
          const read = ReadableStreamDefaultReader.prototype.read
          const observer =
            fault === 'slow-drip'
              ? vi.spyOn(ReadableStreamDefaultReader.prototype, 'read').mockImplementation(async function (
                  this: ReadableStreamDefaultReader,
                ) {
                  const result = await read.call(this)
                  if (result.value instanceof Uint8Array)
                    for (const match of new TextDecoder().decode(result.value).matchAll(/: heartbeat (\d+)/g))
                      received.set(match[1]!, performance.now())
                  return result
                })
              : undefined
          const events = await Array.fromAsync(stream()).finally(() => observer?.mockRestore())
          const last = events.at(-1)
          const recovered =
            retry && ['503', '429', '408', 'malformed', 'reset', 'pre-content-drop', 'empty'].includes(fault)
          if (fault === 'length') expect(last, fault).toMatchObject({ type: 'done', reason: 'length' })
          else if (fault === 'missing-done' || recovered)
            expect(last, fault).toMatchObject({ type: 'done', reason: 'stop' })
          else expect(last, fault).toMatchObject({ type: 'error' })
          if (fault === '408-refused') {
            expect(last).toMatchObject({ code: 'TIMEOUT', retryable: false })
            expect(mock.requests).toBe(1)
          }
          if (fault === 'slow-drip') {
            expect(last).toMatchObject({ code: 'TIMEOUT' })
            expect(received.size).toBeGreaterThan(1)
            expect(Math.max(...received.values()) - Math.min(...received.values())).toBeGreaterThanOrEqual(40)
          }
          if (fault === 'mid-stream-drop' || fault === 'truncated-json') {
            expect(last).toMatchObject({ type: 'error', retryable: true })
            expect(events.filter((event) => event.type === 'text_delta')).toHaveLength(1)
            expect(mock.requests).toBe(1)
          }
          if (recovered) expect(mock.requests).toBe(2)
          // Exercise the wire's serialization of call IDs and the cached history on an appended round.
          request.messages.push(
            {
              role: 'assistant',
              content: [],
              toolCalls: [{ toolUseId: 'call-id', name: 'read', args: {}, ordinal: 0 }],
            },
            {
              role: 'tool_result',
              toolUseId: 'call-id',
              content: [{ type: 'text', text: 'ok' }],
              isError: false,
            },
          )
          expect((await Array.fromAsync(stream())).at(-1), fault).toMatchObject({ type: 'done' })
          expect(
            mock.messages.flatMap((message) => message.tool_calls ?? []).map((call) => call.id),
          ).toContain('call-id')
          expect(mock.messages.map((message) => message.tool_call_id)).toContain('call-id')
          expect(mock.violations).toEqual([])
        } finally {
          await mock.close()
        }
      }
  },
  30_000,
)

it.each([undefined, 400])(
  'accounts for usage on an open terminal stream with trailer delay %s',
  async (delay) => {
    const mock = await startMock({
      fault: 'missing-done',
      randomSeed: 22,
      oneshot: true,
      ...(delay === undefined ? {} : { usageDelayMs: delay }),
    })
    try {
      const model = fakeModel({ id: 'local', route: 'local', baseUrl: mock.url })
      const adapter = new PiAdapter({
        manualRoutes: [
          {
            route: 'local',
            api: 'openai-completions',
            baseUrl: mock.url,
            credentialRef: 'secret://test/local',
            models: [model],
            networkTimeouts: { streamIdleMs: 800 },
          },
        ],
        maxRetries: 0,
      })
      adapter.bindCredential('local', 'fixture')
      const events = await Array.fromAsync(
        adapter.stream('local', fakeRequest({ route: 'local', model: 'local' }), {
          signal: AbortSignal.timeout(5000),
          sessionKey: 'local',
          toolNames: [],
          timeoutMs: { firstToken: 2000, total: 4000 },
        }),
      )
      expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'stop' })
      const usage = events.find((event) => event.type === 'usage')
      if (delay === undefined) {
        expect(usage?.tokens.input).toBeGreaterThan(0)
        expect(usage?.tokens.output).toBeGreaterThan(0)
        expect(usage?.creditSource).toBe('estimated')
      } else expect(usage?.tokens).toMatchObject({ input: 42, output: 7 })
    } finally {
      await mock.close()
    }
  },
)

it.each(['responses', 'responses-no-usage', 'responses-zero', 'reset', 'empty-length'] as const)(
  'settles the terminal %s stream',
  async (terminal) => {
    const mock = await startMock({ fault: 'missing-done', randomSeed: 22, oneshot: true, terminal })
    try {
      const api = terminal.startsWith('responses') ? 'openai-responses' : 'openai-completions'
      const model = fakeModel({ id: 'local', route: 'local', api, baseUrl: mock.url })
      const adapter = new PiAdapter({
        maxRetries: 0,
        manualRoutes: [
          {
            route: 'local',
            api,
            baseUrl: mock.url,
            credentialRef: 'secret://test/local',
            models: [model],
            networkTimeouts: { streamIdleMs: 800 },
          },
        ],
      })
      adapter.bindCredential('local', 'fixture')
      const events = await Array.fromAsync(
        adapter.stream('local', fakeRequest({ route: 'local', model: 'local' }), {
          signal: AbortSignal.timeout(5000),
          sessionKey: 'local',
          toolNames: [],
          timeoutMs: { firstToken: terminal === 'empty-length' ? 160 : 2000, total: 4000 },
        }),
      )
      expect(events.at(-1), JSON.stringify({ events, violations: mock.violations })).toMatchObject({
        type: 'done',
        reason: terminal === 'empty-length' ? 'length' : 'stop',
      })
      const usage = events.find((e) => e.type === 'usage')
      if (terminal === 'responses-no-usage') {
        expect(usage?.tokens.input).toBeGreaterThan(0)
        expect(usage?.tokens.output).toBeGreaterThan(0)
      } else
        expect(usage?.tokens).toMatchObject({
          input: terminal === 'reset' ? 12 : terminal === 'responses-zero' ? 0 : 11,
          output: terminal === 'empty-length' ? 500 : terminal === 'responses-zero' ? 0 : 2,
        })
    } finally {
      await mock.close()
    }
  },
)

it('retains the provider cooldown across slow observation, cancellation and a new adapter', async () => {
  const { memoryRetryLedger } = await import('../../../packages/ai/src/retry.js')
  const mock = await startMock({ fault: '429', randomSeed: 1, oneshot: false, retryAfter: '2' })
  const ledger = memoryRetryLedger()
  const model = fakeModel({ id: 'local', route: 'gw', baseUrl: mock.url })
  const create = () => {
    const a = new PiAdapter({
      manualRoutes: [
        { route: 'gw', api: 'openai-completions', baseUrl: mock.url, credentialRef: 'test', models: [model] },
      ],
      ledger,
      maxRetries: 1,
    })
    a.bindCredential('gw', 'fixture')
    return a
  }
  const req = fakeRequest({ route: 'gw', model: 'local' })
  const controller = new AbortController()
  const opts = {
    toolNames: [],
    sessionKey: 'session',
    timeoutMs: { firstToken: 160, total: 4000 },
    signal: controller.signal,
  }
  let notify!: () => void
  const failed = new Promise<void>((resolve) => {
    notify = resolve
  })
  try {
    const running = Array.fromAsync(
      create().stream('gw', req, {
        ...opts,
        reportAttempt: async (e) => {
          if (e.status === 'failed') {
            notify()
            await new Promise<void>(() => {})
          }
        },
      }),
    )
    await failed
    controller.abort()
    await running
    const key = ['session', 'gw', 'local'].join(String.fromCharCode(0))
    const prior = ledger.read(key)
    const resumeAt = prior?.resumeAt ?? 0
    const cooldown = { count: 1, code: 'RATE_LIMIT', resumeAt }
    expect(prior).toMatchObject(cooldown)
    expect(resumeAt).toBeGreaterThan(Date.now() + 1000)
    const started = Date.now()
    const terminal = await Array.fromAsync(
      create().stream('gw', req, {
        ...opts,
        signal: new AbortController().signal,
        timeoutMs: { firstToken: 160, total: 300 },
      }),
    )
    const finished = Date.now()
    expect(terminal).toMatchObject([
      { type: 'error', code: 'RATE_LIMIT', retryable: true, dispatched: false },
    ])
    const retryAfterMs = terminal.find((event) => event.type === 'error')?.retryAfterMs
    expect(retryAfterMs).toBeGreaterThan(0)
    expect(retryAfterMs).toBeGreaterThanOrEqual(resumeAt - finished)
    expect(retryAfterMs).toBeLessThanOrEqual(resumeAt - started)
    expect(ledger.read(key)).toMatchObject(cooldown)
    expect(mock.requests).toBe(1)
  } finally {
    await mock.close()
  }
})

it.each(['truncated-json', 'mid-stream-drop'] as const)(
  'recovers %s through Core after an adapter timeout retry',
  async (fault) => {
    const mock = await startMock({ firstFault: '408', fault, randomSeed: 22, oneshot: true })
    const model = fakeModel({ id: 'local', route: 'default', baseUrl: mock.url })
    const adapter = new PiAdapter({
      manualRoutes: [
        {
          route: 'default',
          api: 'openai-completions',
          baseUrl: mock.url,
          credentialRef: 'fixture',
          models: [model],
        },
      ],
      maxRetries: 1,
      sleep: async () => {},
    })
    const provider = createProvider({
      adapters: [adapter],
      routes: { primary: { route: 'default', model: 'local' } },
      contract: new NullContractStore(),
      parserVersion: '1',
      secrets: () => 'fixture',
      clock: performance.now.bind(performance),
    })
    const { session, log } = await openSession({ provider })
    try {
      session.preset.model.retry.baseDelayMs = 0
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
      const result = await session.run({ until: 'turn-end', signal: AbortSignal.timeout(5000) })
      expect(result, JSON.stringify(mock.violations)).toMatchObject({ reason: 'completed' })
      expect(mock.requests).toBe(3)
      const finalRequest = JSON.stringify(mock.messages)
      expect(finalRequest).toContain('previous model request was interrupted')
      expect(finalRequest).not.toContain('discarded mock prefix')
      expect(await log.scan({ type: 'request/header', limit: 5 })).toHaveLength(2)
      expect(mock.violations).toEqual([])
    } finally {
      await session.close()
      await mock.close()
    }
  },
)

it('honors Retry-After through Core without resetting the adapter wire budget', async () => {
  const mock = await startMock({ fault: '429', randomSeed: 1, oneshot: false, retryAfter: '1' })
  let observing!: () => void
  const observed = new Promise<void>((resolve) => {
    observing = resolve
  })
  let delayed = false
  let waiting!: (ms: number) => void
  const backoff = new Promise<number>((resolve) => {
    waiting = resolve
  })
  const model = fakeModel({ id: 'local', route: 'default', baseUrl: mock.url })
  const adapter = new PiAdapter({
    manualRoutes: [
      {
        route: 'default',
        api: 'openai-completions',
        baseUrl: mock.url,
        credentialRef: 'secret://test/local',
        models: [model],
      },
    ],
    maxRetries: 1,
    sleep: (ms) => {
      waiting(ms)
      return new Promise((resolve) => setTimeout(resolve, ms))
    },
  })
  const provider = createProvider({
    adapters: [adapter],
    routes: { primary: { route: 'default', model: 'local' } },
    contract: new NullContractStore(),
    parserVersion: '1',
    secrets: () => 'fixture',
    trace: {
      begin: async () => ({
        id: '00000000-0000-4000-8000-000000000001',
        event() {},
        wire: async () => {},
        finish: async () => {},
        attempt: async (entry) => {
          if (entry.status !== 'failed' || delayed) return
          delayed = true
          observing()
          await new Promise<void>((resolve) => setTimeout(resolve, 175))
        },
      }),
    },
    clock: performance.now.bind(performance),
  })
  const { session } = await openSession({
    provider: {
      ...provider,
      infer: (req, opts) => provider.infer({ ...req, timeoutMs: { firstToken: 50, total: 5000 } }, opts),
    },
  })
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] })
  try {
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
    const running = session.run({ until: 'turn-end', signal: new AbortController().signal })
    await observed
    await vi.advanceTimersByTimeAsync(175)
    expect(mock.requests).toBe(1)
    const wait = await backoff
    expect(wait).toBe(825)
    await vi.advanceTimersByTimeAsync(wait - 1)
    expect(mock.requests).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await running).toMatchObject({ reason: 'error', error: { code: 'RATE_LIMIT' } })
    expect(mock.requests).toBe(2)
  } finally {
    vi.useRealTimers()
    await session.close()
    await mock.close()
  }
}, 20_000)

it('rejects orphan, missing and duplicate call IDs and changed cache bytes', () => {
  const assistant = { role: 'assistant', tool_calls: [{ id: 'a' }] }
  const result = { role: 'tool', tool_call_id: 'a' }
  for (const messages of [[assistant], [result], [assistant, result, result]]) {
    expect(() => validateExchange(JSON.stringify({ messages }))).toThrow()
  }
  const original = validateExchange('{"messages":[{"role":"user","content":"hi"}]}')
  expect(() => validateExchange('{"messages":[{"role":"user", "content":"hi"}]}', original)).toThrow()
})
