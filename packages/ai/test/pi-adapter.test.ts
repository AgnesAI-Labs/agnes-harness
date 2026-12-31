import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue } from '@agnes/protocol'
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Model,
  ProviderStreamOptions,
  UserMessage,
} from '@earendil-works/pi-ai'
import { Type } from '@sinclair/typebox'
import { describe, expect, it, vi } from 'vitest'
import { redact } from '../src/adapters/pi/errors.js'
import { toContext } from '../src/adapters/pi/to-context.js'
import type { WireEvent } from '../src/index.js'
import { createProvider, NullContractStore, PiAdapter, toPiModel } from '../src/index.js'
import { memoryRetryLedger } from '../src/retry.js'
import { fakeModel, fakeRequest, piHttpError } from '../testkit/index.js'

const route = {
  route: 'gw',
  api: 'openai-completions',
  baseUrl: 'https://gw.invalid/v1',
  credentialRef: 'secret://agnes/gateway',
  models: [
    fakeModel({ id: 'flash', route: 'gw', api: 'openai-completions', baseUrl: 'https://gw.invalid/v1' }),
  ],
}

function assistant(over: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'openai-completions',
    provider: 'gw',
    model: 'flash',
    stopReason: 'stop',
    timestamp: 0,
    usage: {
      input: over.stopReason === 'error' || over.stopReason === 'aborted' ? 0 : 3,
      output: over.stopReason === 'error' || over.stopReason === 'aborted' ? 0 : 2,
      cacheRead: over.stopReason === 'error' || over.stopReason === 'aborted' ? 0 : 1,
      cacheWrite: 0,
      totalTokens: 5,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    ...over,
  }
}

/** A stand-in for pi's stream: plays a script per call and records what it was handed. */
function fakeStream(scripts: AssistantMessageEvent[][]) {
  const seen: Array<{ model: Model<Api>; context: Context; options: ProviderStreamOptions | undefined }> = []
  let n = 0
  const impl = (model: Model<Api>, context: Context, options?: ProviderStreamOptions) => {
    seen.push({ model, context, options })
    const events = scripts[Math.min(n++, scripts.length - 1)] ?? []
    return (async function* () {
      for (const e of events) yield e
    })()
  }
  return { impl, seen }
}

async function collect(it: AsyncIterable<WireEvent>) {
  const out: WireEvent[] = []
  for await (const e of it) out.push(e)
  return out
}
const opts = (signal = new AbortController().signal) => ({
  signal,
  toolNames: ['read'],
  sessionKey: 'k',
  timeoutMs: { firstToken: 1000, total: 5000 },
})
const bound = (cfg: ConstructorParameters<typeof PiAdapter>[0]) => {
  const a = new PiAdapter(cfg)
  a.bindCredential('gw', 'sk-1')
  return a
}
const partial = assistant()

it('resolves request credentials without shared binding races and refreshes on subsequent calls', async () => {
  let count = 0
  const pending: Array<(key: string) => void> = []
  const wire = fakeStream([[{ type: 'done', reason: 'stop', message: assistant() }]])
  const adapter = new PiAdapter({
    manualRoutes: [route],
    streamImpl: wire.impl,
    resolveCredential: () => {
      count++
      return new Promise((resolve) => pending.push(resolve))
    },
  })
  const one = collect(adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
  const two = collect(adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
  expect(pending).toHaveLength(2)
  pending[1]?.('account-b')
  pending[0]?.('account-a')
  await Promise.all([one, two])
  expect(wire.seen.map((s) => s.options?.apiKey)).toEqual(['account-b', 'account-a'])
  expect(count).toBe(2)
  const third = collect(adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
  pending[2]?.('rotated-a')
  await third
  expect(wire.seen[2]?.options?.apiKey).toBe('rotated-a')
})

it.each([true, false])(
  'honors retry=%s for OAuth recovery after an initial AUTH rejection',
  async (retry) => {
    const wire = fakeStream([
      [err('401 Unauthorized')],
      [{ type: 'done', reason: 'stop', message: assistant() }],
    ])
    const resolved = ['expired-access', 'fresh-access']
    const rejected: string[] = []
    const adapter = new PiAdapter({
      manualRoutes: [route],
      streamImpl: wire.impl,
      resolveCredential: async () => ({ apiKey: resolved.shift() ?? 'unexpected' }),
      recoverRejectedAuth: async (_route, auth) => {
        rejected.push(auth.apiKey ?? '')
        return true
      },
      sleep: async () => {},
    })
    const events = await collect(
      adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), {
        ...opts(),
        ...(retry ? {} : { retry: false as const }),
      }),
    )
    expect(events.map((event) => event.type)).toEqual(retry ? ['usage', 'done'] : ['error'])
    expect(rejected).toEqual(retry ? ['expired-access'] : [])
    expect(wire.seen.map((seen) => seen.options?.apiKey)).toEqual(
      retry ? ['expired-access', 'fresh-access'] : ['expired-access'],
    )
  },
)

it('does not loop or recover AUTH after output', async () => {
  const twice = fakeStream([
    [err('401 Unauthorized')],
    [err('401 Unauthorized')],
    [{ type: 'done', reason: 'stop', message: assistant() }],
  ])
  let invalidations = 0
  const adapter = new PiAdapter({
    manualRoutes: [route],
    streamImpl: twice.impl,
    resolveCredential: async () => ({ apiKey: 'access' }),
    recoverRejectedAuth: async () => {
      invalidations++
      return true
    },
    sleep: async () => {},
  })
  const events = await collect(adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
  expect(events).toMatchObject([{ type: 'error', code: 'AUTH', retryable: false }])
  expect(invalidations).toBe(1)
  expect(twice.seen).toHaveLength(2)

  const late = fakeStream([
    [{ type: 'text_delta', contentIndex: 0, delta: 'partial', partial }, err('401 Unauthorized')],
  ])
  const afterOutput = new PiAdapter({
    manualRoutes: [route],
    streamImpl: late.impl,
    resolveCredential: async () => ({ apiKey: 'access' }),
    recoverRejectedAuth: async () => {
      throw new Error('private-refresh-token')
    },
  })
  const lateEvents = await collect(
    afterOutput.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()),
  )
  expect(lateEvents.map((event) => event.type)).toEqual(['text_delta', 'error'])
  expect(JSON.stringify(lateEvents)).not.toContain('private-refresh-token')
  expect(late.seen).toHaveLength(1)
})

it('keeps the sanitized AUTH result when recovery fails', async () => {
  const wire = fakeStream([[err('401 Unauthorized private-refresh-token')]])
  const adapter = new PiAdapter({
    manualRoutes: [route],
    streamImpl: wire.impl,
    resolveCredential: async () => ({ apiKey: 'access' }),
    recoverRejectedAuth: async () => {
      throw new Error('private-refresh-token')
    },
  })
  const events = await collect(adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
  expect(events).toMatchObject([{ type: 'error', code: 'AUTH', message: 'status=401' }])
  expect(JSON.stringify(events)).not.toContain('private-refresh-token')
  expect(wire.seen).toHaveLength(1)
})

it('cancels a hung auth recovery and gives the replacement request a first-token deadline', async () => {
  let entered!: () => void
  const recoveryStarted = new Promise<void>((resolve) => {
    entered = resolve
  })
  const ac = new AbortController()
  const authWire = fakeStream([[err('401 Unauthorized')]])
  let credentialResolutions = 0
  const hungRecovery = new PiAdapter({
    manualRoutes: [route],
    streamImpl: authWire.impl,
    resolveCredential: async () => {
      credentialResolutions++
      return { apiKey: 'access' }
    },
    recoverRejectedAuth: async () => {
      entered()
      return new Promise<boolean>(() => {})
    },
  })
  const cancelled = collect(
    hungRecovery.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts(ac.signal)),
  )
  await recoveryStarted
  ac.abort()
  await expect(cancelled).resolves.toMatchObject([{ type: 'error', code: 'ABORTED' }])
  expect(credentialResolutions).toBe(1)

  let calls = 0
  const hungRetry = new PiAdapter({
    manualRoutes: [route],
    streamImpl: () => {
      calls++
      return (async function* () {
        if (calls === 1) yield err('401 Unauthorized')
        else await new Promise<void>(() => {})
      })()
    },
    resolveCredential: async () => ({ apiKey: calls === 0 ? 'stale' : 'fresh' }),
    recoverRejectedAuth: async () => true,
    sleep: async () => {},
  })
  const timedOut = await collect(
    hungRetry.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), {
      ...opts(),
      timeoutMs: { firstToken: 20, total: 1000 },
    }),
  )
  expect(timedOut).toMatchObject([
    { type: 'error', code: 'TIMEOUT', message: 'first token timeout', retryable: true },
  ])
  expect(calls).toBe(2)
})

it('applies OAuth headers and dynamic base URL to one request without mutating the shared route', async () => {
  const wire = fakeStream([[{ type: 'done', reason: 'stop', message: assistant() }]])
  const adapter = new PiAdapter({
    manualRoutes: [route],
    streamImpl: wire.impl,
    resolveCredential: async () => ({
      apiKey: 'request-token',
      baseUrl: 'https://request.invalid/v1',
      headers: { Authorization: 'Bearer request-token', 'X-Null': null },
    }),
  })
  await collect(adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
  expect(wire.seen[0]?.options?.apiKey).toBe('request-token')
  expect(wire.seen[0]?.options?.headers).toEqual({ Authorization: 'Bearer request-token', 'X-Null': null })
  expect(wire.seen[0]?.model.baseUrl).toBe('https://request.invalid/v1')
  expect(wire.seen[0]?.model.headers).toEqual({ Authorization: 'Bearer request-token' })
  expect(adapter.routes()[0]?.baseUrl).toBe('https://gw.invalid/v1')
})

it('fails closed without leaking refresh errors and cancels hung authentication before network I/O', async () => {
  const wire = fakeStream([])
  const adapter = new PiAdapter({
    manualRoutes: [route],
    streamImpl: wire.impl,
    resolveCredential: async () => {
      throw new Error('private-refresh-token')
    },
  })
  const events = await collect(adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
  expect(events).toMatchObject([{ type: 'error', code: 'AUTH', retryable: false }])
  expect(JSON.stringify(events)).not.toContain('private-refresh-token')
  const ac = new AbortController()
  const hung = new PiAdapter({
    manualRoutes: [route],
    streamImpl: wire.impl,
    resolveCredential: () => new Promise(() => {}),
  })
  const result = collect(hung.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts(ac.signal)))
  ac.abort()
  expect(await result).toMatchObject([{ type: 'error', code: 'ABORTED' }])
  expect(wire.seen).toEqual([])
})
const err = (m: string): AssistantMessageEvent => ({
  type: 'error',
  reason: 'error',
  error: assistant({
    stopReason: 'error',
    errorMessage: m,
    usage: { ...assistant().usage, input: 0, output: 0, cacheRead: 0, totalTokens: 0 },
  }),
})

describe('toContext', () => {
  it('inlines third-party Module.Import roots without losing nested definitions or mutating the request', () => {
    const imported = Type.Module({
      Params: Type.Object({ item: Type.Ref('Item') }, { additionalProperties: false }),
      Item: Type.Object({ label: Type.String() }),
    }).Import('Params')
    for (const parameters of [imported, { ...imported, $ref: '#/$defs/Params' }]) {
      const req = fakeRequest({
        tools: [
          { name: 'community_widget', description: 'Widget', parameters: parameters as unknown as JsonValue },
        ],
      })
      const { tools } = toContext(req)
      expect(tools[0]?.parameters).toMatchObject({
        type: 'object',
        properties: imported.$defs.Params.properties,
        $defs: imported.$defs,
      })
      expect(tools[0]?.parameters).not.toHaveProperty('$ref')
      expect(req.tools[0]?.parameters).toBe(parameters)
      expect(parameters.$ref).toBeDefined()
    }
  })
  it('refuses incompatible tool roots locally with the tool name', () => {
    for (const parameters of [
      { type: 'string' },
      { $ref: '#/$defs/Missing', $defs: {} },
      { $ref: '#/$defs/A', $defs: { A: { $ref: '#/$defs/A' } } },
    ]) {
      expect(() =>
        toContext(fakeRequest({ tools: [{ name: 'community_widget', description: 'Widget', parameters }] })),
      ).toThrow(/Tool community_widget: parameters root must resolve to type "object"/)
    }
  })
  it('maps system, three message roles and tools one-to-one', () => {
    const req = fakeRequest({
      tools: [
        {
          name: 'read',
          description: 'r',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      ],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'hi' },
            { type: 'image', data: 'AAA', mimeType: 'image/png' },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', text: 't' },
            { type: 'text', text: 'call' },
          ],
          toolCalls: [{ toolUseId: 'c1', name: 'read', args: { path: 'a' }, ordinal: 0 }],
        },
        {
          role: 'tool_result',
          toolUseId: 'c1',
          content: [{ type: 'text', text: 'file body' }],
          isError: false,
        },
      ],
    })
    const { context, tools } = toContext(req)
    expect(context.systemPrompt).toBe('sys')
    expect(context.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult'])
    const user = context.messages[0] as UserMessage
    expect(user.content).toEqual([
      { type: 'text', text: 'hi' },
      { type: 'image', data: 'AAA', mimeType: 'image/png' },
    ])
    const asst = context.messages[1] as AssistantMessage
    expect(asst.content.map((c) => c.type)).toEqual(['thinking', 'text', 'toolCall'])
    expect(asst.content[2]).toEqual({ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a' } })
    expect(context.messages[2]).toMatchObject({
      role: 'toolResult',
      toolCallId: 'c1',
      toolName: 'read',
      isError: false,
    })
    expect(tools[0]).toMatchObject({ name: 'read', description: 'r' })
    expect(tools[0]?.parameters).toEqual({ type: 'object', properties: { path: { type: 'string' } } })
    expect(context.tools).toBe(tools)
  })

  // A tool result names the call it answers, not the tool; the name is recovered from the call that
  // asked, so a provider that requires the name on the result gets the right one.
  it('recovers the tool name from the call the result answers', () => {
    const req = fakeRequest({
      messages: [
        {
          role: 'assistant',
          content: [],
          toolCalls: [
            { toolUseId: 'c1', name: 'read', args: {}, ordinal: 0 },
            { toolUseId: 'c2', name: 'shell', args: {}, ordinal: 1 },
          ],
        },
        { role: 'tool_result', toolUseId: 'c2', content: [], isError: true },
        { role: 'tool_result', toolUseId: 'gone', content: [], isError: false },
      ],
    })
    const { context } = toContext(req)
    expect(context.messages[1]).toMatchObject({ toolCallId: 'c2', toolName: 'shell', isError: true })
    expect(context.messages[2]).toMatchObject({ toolCallId: 'gone', toolName: 'unknown' })
  })

  // A link is not something every wire protocol can carry, so it goes over as the text it names
  // rather than being dropped, which would silently shorten the prompt.
  it('carries a resource link across as text', () => {
    const req = fakeRequest({
      messages: [{ role: 'user', content: [{ type: 'resource_link', uri: 'file:///a.txt', name: 'a.txt' }] }],
    })
    const user = toContext(req).context.messages[0] as UserMessage
    expect(user.content).toEqual([{ type: 'text', text: 'a.txt file:///a.txt' }])
  })

  it('replays a signed thinking block', () => {
    const req = fakeRequest({
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'thinking', text: 'why', signature: 'reasoning_content' }],
        },
      ],
    })
    const asst = toContext(req, { replaySignature: true }).context.messages[0] as AssistantMessage
    expect(asst.content).toEqual([
      { type: 'thinking', thinking: 'why', thinkingSignature: 'reasoning_content' },
    ])
  })

  it('replays a mixed history: an unsigned old thinking block stays unsigned', () => {
    const req = fakeRequest({
      messages: [
        { role: 'assistant', content: [{ type: 'thinking', text: 'old' }] },
        { role: 'user', content: [{ type: 'text', text: 'next' }] },
        {
          role: 'assistant',
          content: [{ type: 'thinking', text: 'new', signature: 'reasoning_content' }],
        },
      ],
    })
    const { context } = toContext(req, { replaySignature: true })
    expect((context.messages[0] as AssistantMessage).content).toEqual([{ type: 'thinking', thinking: 'old' }])
    expect((context.messages[0] as AssistantMessage).content[0]).not.toHaveProperty('thinkingSignature')
    expect((context.messages[2] as AssistantMessage).content).toEqual([
      { type: 'thinking', thinking: 'new', thinkingSignature: 'reasoning_content' },
    ])
  })

  it('writes no signature unless asked to', () => {
    const req = fakeRequest({
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'thinking', text: 'why', signature: 'reasoning_content' }],
        },
      ],
    })
    const asst = toContext(req).context.messages[0] as AssistantMessage
    expect(asst.content).toEqual([{ type: 'thinking', thinking: 'why' }])
  })

  it('labels replayed messages with the given provider, else the route', () => {
    const req = fakeRequest({
      route: 'gw',
      messages: [{ role: 'assistant', content: [{ type: 'text', text: 'a' }] }],
    })
    expect((toContext(req).context.messages[0] as AssistantMessage).provider).toBe('gw')
    expect((toContext(req, { provider: 'agnes-ai' }).context.messages[0] as AssistantMessage).provider).toBe(
      'agnes-ai',
    )
  })

  it('marks an assistant turn that asked for tools as having stopped for tool use', () => {
    const withCalls = fakeRequest({
      messages: [
        {
          role: 'assistant',
          content: [],
          toolCalls: [{ toolUseId: 'c1', name: 'read', args: {}, ordinal: 0 }],
        },
      ],
    })
    const without = fakeRequest({
      messages: [{ role: 'assistant', content: [{ type: 'text', text: 'done' }] }],
    })
    expect((toContext(withCalls).context.messages[0] as AssistantMessage).stopReason).toBe('toolUse')
    expect((toContext(without).context.messages[0] as AssistantMessage).stopReason).toBe('stop')
  })
})

describe('PiAdapter', () => {
  it.each(['openai-completions', 'azure-openai-responses'] as const)(
    'delivers a redacted structured refusal through the installed %s SDK',
    async (api) => {
      const error = {
        code: 'BadRequest',
        message: 'private prompt',
        innererror: { code: 'ResponsibleAIPolicyViolation' },
      }
      const refused = await piHttpError(api, error)
      expect(refused).toMatchObject({
        code: 'FORMAT',
        message: 'status=400 content_refusal',
        retryable: false,
        response: { status: 400 },
      })
      const conflict = await piHttpError(api, error, 400, {
        details: [{ message: 'Invalid API key' }],
        private: 'private diagnostic',
      })
      expect(conflict).toMatchObject({
        code: 'FORMAT',
        message: 'status=400',
        retryable: false,
        response: { status: 400 },
      })
      expect(JSON.stringify([refused, conflict])).not.toMatch(
        /private (?:diagnostic|prompt)|content_filter|ResponsibleAIPolicyViolation/u,
      )
    },
  )

  it('reports incompatible tool schemas before invoking the provider', async () => {
    const wire = fakeStream([[{ type: 'done', reason: 'stop', message: assistant() }]])
    const adapter = bound({ manualRoutes: [route], streamImpl: wire.impl })
    const result = await collect(
      adapter.stream(
        'gw',
        fakeRequest({
          route: 'gw',
          model: 'flash',
          tools: [{ name: 'community_bad', description: 'Bad schema', parameters: { type: 'array' } }],
        }),
        opts(),
      ),
    )
    expect(result).toMatchObject([
      { type: 'error', code: 'FORMAT', retryable: false, message: expect.stringContaining('community_bad') },
    ])
    expect(wire.seen).toEqual([])
  })
  it('declares the manual route without its catalogue, and the catalogue separately', () => {
    const a = new PiAdapter({ manualRoutes: [route] })
    expect(a.routes()).toEqual([
      {
        route: 'gw',
        api: 'openai-completions',
        baseUrl: 'https://gw.invalid/v1',
        credentialRef: 'secret://agnes/gateway',
      },
    ])
    expect(a.models('gw').map((m) => m.id)).toEqual(['flash'])
    expect(a.models('unknown')).toEqual([])
    expect(a.id).toBe('pi')
    expect(new PiAdapter({ id: 'other', manualRoutes: [] }).id).toBe('other')
  })

  it.each(['openai-completions', 'openai-responses'] as const)(
    'bounds unknown reasoning output by the prompt on %s',
    async (api) => {
      const wire = fakeStream([[{ type: 'done', reason: 'stop', message: assistant() }]])
      const model = fakeModel({
        id: 'flash',
        route: 'gw',
        api,
        reasoning: true,
        contextWindow: 20_000,
        maxTokens: 18_000,
      })
      const adapter = bound({ manualRoutes: [{ ...route, api, models: [model] }], streamImpl: wire.impl })
      for (const size of [1, 78_000, 80_000]) {
        const events = await collect(
          adapter.stream(
            'gw',
            fakeRequest({ route: 'gw', model: 'flash', system: 'a'.repeat(size) }),
            opts(),
          ),
        )
        if (size === 80_000) {
          expect(events.at(-1)).toMatchObject({ type: 'error', code: 'OVERFLOW' })
          expect(wire.seen).toHaveLength(2)
        } else if (size === 1) expect(wire.seen.at(-1)?.options?.maxTokens).toBe(18_000)
        else {
          expect(wire.seen.at(-1)?.options?.maxTokens).toBeGreaterThan(0)
          expect(wire.seen.at(-1)?.options?.maxTokens).toBeLessThan(500)
        }
      }
    },
  )

  it.each(['https://api.deepseek.com/v1', route.baseUrl])(
    'serializes the default output cap for each model class at %s',
    async (baseUrl) => {
      const bodies: Record<string, unknown>[] = []
      const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const request = new Request(input, init)
        expect(request.url).toBe(baseUrl + '/chat/completions')
        bodies.push((await request.json()) as Record<string, unknown>)
        return new Response('{"error":{"message":"fixture"}}', { status: 400 })
      })
      try {
        for (const [id, reasoning, gatewayCap] of [
          ['deepseek-v4-flash', true, 256_000],
          ['reasoner', true, 65_536],
          ['glm-5.3', false, 131_072],
          ['flash', false, undefined],
        ] as const) {
          const model = fakeModel({
            id,
            reasoning,
            route: 'gw',
            baseUrl,
            contextWindow: 1_000_000,
            maxTokens: 384_000,
          })
          const adapter = bound({ manualRoutes: [{ ...route, baseUrl, models: [model] }], maxRetries: 0 })
          await collect(adapter.stream('gw', fakeRequest({ route: 'gw', model: id }), opts()))
          const body = bodies.at(-1)!
          expect(body.model).toBe(id)
          expect(body.max_completion_tokens).toBeUndefined()
          expect(body.max_tokens).toBe(baseUrl === route.baseUrl ? gatewayCap : 32_768)
        }
      } finally {
        send.mockRestore()
      }
    },
  )

  it.each([
    ['https://api.openai.com/v1', 'o3-mini', 'max_completion_tokens'],
    ['https://api.openai.com/v1', 'gpt-6.2-astra', 'max_completion_tokens'],
    ['https://api.openai.com/v1', 'gpt-4o', 'max_tokens'],
    ['https://api.openai.com.example/v1', 'gpt-5', 'max_tokens'],
  ])('chooses the cap field for route %s and %s', async (baseUrl, id, field) => {
    const wire = fakeStream([[{ type: 'done', reason: 'stop', message: assistant() }]])
    const model = fakeModel({ id, route: 'gw', baseUrl: 'https://catalogue.invalid/v1' })
    const adapter = bound({ manualRoutes: [{ ...route, baseUrl, models: [model] }], streamImpl: wire.impl })
    await collect(adapter.stream('gw', fakeRequest({ route: 'gw', model: id }), opts()))
    expect(wire.seen[0]?.model.compat).toMatchObject({ maxTokensField: field })
  })

  it.each([
    ['anthropic/claude-opus-5-5', 'max', undefined, undefined],
    ['claude-sonnet-4-6', 'off', 0.3, undefined],
    ['other-reasoner', 'max', 0.3, false],
  ] as const)(
    'sends compatible sampling and storage fields for %s',
    async (id, thinking, temperature, store) => {
      const model = fakeModel({
        id,
        route: 'gw',
        reasoning: true,
        thinkingLevelMap: { off: 'none', max: 'maximum' },
      })
      const adapter = bound({ manualRoutes: [{ ...route, models: [model] }], maxRetries: 0 })
      let body: Record<string, unknown> = {}
      const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        body = await new Request(input, init).json()
        return new Response('{}', { status: 400 })
      })
      try {
        await collect(
          adapter.stream(
            'gw',
            fakeRequest({ route: 'gw', model: id, sampling: { thinking, temperature: 0.3 } }),
            opts(),
          ),
        )
        expect(body.model).toBe(id)
        expect(body.temperature).toBe(temperature)
        expect(body.store).toBe(store)
        if (thinking === 'max') expect(body.reasoning_effort).toBe('maximum')
      } finally {
        send.mockRestore()
      }
    },
  )

  it('hands pi the bound credential and the declared endpoint', async () => {
    const { impl, seen } = fakeStream([[{ type: 'done', reason: 'stop', message: assistant() }]])
    const a = bound({ manualRoutes: [route], streamImpl: impl })
    await collect(
      a.stream('gw', fakeRequest({ route: 'gw', model: 'flash', sessionKey: 'agnes:t:a:cli:dm:s7' }), opts()),
    )
    expect(seen[0]?.options?.apiKey).toBe('sk-1')
    expect(seen[0]?.model.baseUrl).toBe('https://gw.invalid/v1')
    expect(seen[0]?.model.id).toBe('flash')
    expect(seen[0]?.options?.maxTokens).toBeUndefined()
    for (const baseUrl of [
      'https://api.deepseek.com',
      'https://api.deepseek.com/v1/',
      'https://api.deepseek.com/beta',
    ]) {
      for (const capacity of [384000, 2048]) {
        const wire = fakeStream([[{ type: 'done', reason: 'stop', message: assistant() }]])
        const record = fakeModel({ id: 'flash', route: 'gw', baseUrl, maxTokens: capacity })
        const direct = bound({
          manualRoutes: [{ ...route, baseUrl, models: [record] }],
          streamImpl: wire.impl,
        })
        for (const maxTokens of [undefined, 512, ...(capacity > 65536 ? [65536] : [])]) {
          const request = fakeRequest({
            route: 'gw',
            model: 'flash',
            ...(maxTokens === undefined ? {} : { sampling: { maxTokens } }),
          })
          await collect(direct.stream('gw', request, opts()))
          expect(wire.seen.at(-1)?.options?.maxTokens).toBe(maxTokens ?? Math.min(32768, capacity))
          expect(direct.models('gw')[0]?.maxTokens).toBe(capacity)
          expect(request.sampling?.maxTokens).toBe(maxTokens)
        }
      }
    }
    // the session key travels from the request, which is what the stamp committed to
    expect(seen[0]?.options?.sessionId).toBe('agnes:t:a:cli:dm:s7')
    // pi's own retry loop stays off: retrying is this adapter's decision, and it only retries
    // before the first event has been forwarded.
    expect(seen[0]?.options?.maxRetries).toBe(0)
  })

  // Falling back to whatever the environment happens to hold is exactly what a private deployment
  // forbids, so a route that declared a credential and did not get one does not reach the wire.
  it('refuses to stream a declared-credential route with nothing bound', async () => {
    const { impl, seen } = fakeStream([[{ type: 'done', reason: 'stop', message: assistant() }]])
    const a = new PiAdapter({ manualRoutes: [route], streamImpl: impl })
    const events = await collect(a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
    expect(events).toEqual([
      { type: 'error', reason: 'error', code: 'AUTH', message: 'route=gw', retryable: false },
    ])
    expect(seen).toHaveLength(0)
  })

  it('reports an unknown route or model as NO_MODEL without calling pi', async () => {
    const { impl, seen } = fakeStream([[{ type: 'done', reason: 'stop', message: assistant() }]])
    const a = bound({ manualRoutes: [route], streamImpl: impl })
    const unknownModel = await collect(a.stream('gw', fakeRequest({ route: 'gw', model: 'ghost' }), opts()))
    const unknownRoute = await collect(
      a.stream('nope', fakeRequest({ route: 'nope', model: 'flash' }), opts()),
    )
    expect(unknownModel[0]).toMatchObject({ type: 'error', code: 'NO_MODEL', retryable: false })
    expect(unknownRoute[0]).toMatchObject({ type: 'error', code: 'NO_MODEL', retryable: false })
    const generation = ['agnes-image-2.5-flash', 'agnes-video-1.0', 'relay/agnes-image-2.5-flash']
    const legacy = bound({
      manualRoutes: [
        { ...route, models: [...route.models, ...generation.map((id) => fakeModel({ id, route: 'gw' }))] },
      ],
      streamImpl: impl,
    })
    expect(legacy.models('gw').map((model) => model.id)).toEqual(['flash'])
    for (const model of generation) {
      expect(await collect(legacy.stream('gw', fakeRequest({ route: 'gw', model }), opts()))).toEqual([
        expect.objectContaining({ type: 'error', code: 'NO_MODEL', retryable: false }),
      ])
    }
    expect(seen).toHaveLength(0)
  })

  it('translates pi events into deltas, a native tool call, then usage and done', async () => {
    const msg = assistant({ stopReason: 'toolUse' })
    const { impl } = fakeStream([
      [
        { type: 'start', partial: msg },
        { type: 'text_start', contentIndex: 0, partial: msg },
        { type: 'text_delta', contentIndex: 0, delta: 'he', partial: msg },
        { type: 'text_end', contentIndex: 0, content: 'he', partial: msg },
        { type: 'thinking_start', contentIndex: 1, partial: msg },
        { type: 'thinking_delta', contentIndex: 1, delta: 'mm', partial: msg },
        { type: 'thinking_end', contentIndex: 1, content: 'mm', partial: msg },
        { type: 'toolcall_start', contentIndex: 2, partial: msg },
        { type: 'toolcall_delta', contentIndex: 2, delta: '{"path"', partial: msg },
        {
          type: 'toolcall_end',
          contentIndex: 2,
          toolCall: { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a' } },
          partial: msg,
        },
        { type: 'done', reason: 'toolUse', message: msg },
      ],
    ])
    const a = bound({ manualRoutes: [route], streamImpl: impl })
    const events = await collect(a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
    expect(events.map((e) => e.type)).toEqual([
      'text_delta',
      'thinking_delta',
      'toolcall_delta',
      'toolcall_end',
      'usage',
      'done',
    ])
    expect(events[3]).toEqual({
      type: 'toolcall_end',
      call: { toolUseId: 'c1', name: 'read', args: { path: 'a' }, ordinal: 0 },
    })
    expect(events[4]).toMatchObject({
      type: 'usage',
      tokens: { input: 3, output: 2, cacheRead: 1, cacheWrite: 0 },
      creditSource: 'estimated',
    })
    expect(events[5]).toEqual({ type: 'done', reason: 'toolUse' })
  })

  it('marks a truncated terminal-only tool block without producing a complete call', async () => {
    const message = assistant({
      stopReason: 'length',
      content: [{ type: 'toolCall', id: 'partial', name: 'read', arguments: {} }],
    })
    const wire = fakeStream([[{ type: 'done', reason: 'length', message }]])
    const adapter = bound({ manualRoutes: [route], streamImpl: wire.impl })
    const events = await collect(adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
    expect(events.map((e) => e.type)).toEqual(['toolcall_delta', 'usage', 'done'])
  })

  it('done carries the first thinking block signature', async () => {
    const signed = assistant({
      content: [
        { type: 'thinking', thinking: 'a', thinkingSignature: 'reasoning_content' },
        { type: 'text', text: 'b' },
      ],
    })
    const run = async (msg: ReturnType<typeof assistant>) => {
      const { impl } = fakeStream([[{ type: 'done', reason: 'stop', message: msg }]])
      const a = bound({ manualRoutes: [route], streamImpl: impl })
      return (await collect(a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))).at(-1)
    }
    expect(await run(signed)).toEqual({
      type: 'done',
      reason: 'stop',
      thinkingSignature: 'reasoning_content',
    })
    // The first block that has one, not a later one; an empty signature is no signature.
    const later = assistant({
      content: [
        { type: 'thinking', thinking: 'a', thinkingSignature: '' },
        { type: 'thinking', thinking: 'b', thinkingSignature: 'second' },
      ],
    })
    expect(await run(later)).toEqual({ type: 'done', reason: 'stop', thinkingSignature: 'second' })
    const bare = assistant({
      content: [
        { type: 'thinking', thinking: 'a' },
        { type: 'text', text: 'b' },
      ],
    })
    expect(await run(bare)).toEqual({ type: 'done', reason: 'stop' })
    expect(await run(assistant())).toEqual({ type: 'done', reason: 'stop' })
  })

  // Only an openai-completions request ever writes a signature back, so only its stream records one:
  // what the other wire protocols put there (a whole encrypted reasoning item, a redacted block's
  // payload) would be stored and counted on every step and never sent.
  it.each(['anthropic-messages', 'openai-responses'] as const)(
    'done from a %s route carries no signature',
    async (api) => {
      const other = {
        ...route,
        api,
        models: [fakeModel({ id: 'flash', route: 'gw', api, baseUrl: 'https://gw.invalid/v1' })],
      }
      const message = assistant({
        api,
        content: [
          {
            type: 'thinking',
            thinking: 'a',
            thinkingSignature: '{"type":"reasoning","encrypted_content":"x"}',
          },
          { type: 'text', text: 'b' },
        ],
      })
      const { impl } = fakeStream([[{ type: 'done', reason: 'stop', message }]])
      const a = bound({ manualRoutes: [other], streamImpl: impl })
      const events = await collect(a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
      expect(events.at(-1)).toEqual({ type: 'done', reason: 'stop' })
    },
  )

  it('maps each stop reason pi reports and carries reasoning tokens when it reports them', async () => {
    const reasons = ['stop', 'length', 'toolUse', 'deferred'] as const
    for (const reason of reasons) {
      const msg = assistant({ usage: { ...assistant().usage, output: 9, reasoning: 7 } })
      const { impl } = fakeStream([[{ type: 'done', reason, message: msg }]])
      const a = bound({ manualRoutes: [route], streamImpl: impl })
      const events = await collect(a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
      // pi's `deferred` has no outward counterpart yet, so it lands on the closest honest reading
      expect(events.at(-1)).toEqual({ type: 'done', reason: reason === 'deferred' ? 'stop' : reason })
      expect(events[0]).toMatchObject({
        tokens: { input: 3, output: 9, cacheRead: 1, cacheWrite: 0, reasoning: 7 },
      })
    }
  })

  // An adapter reports what the turn consumed and not what it cost. Pricing moved up to the provider
  // facade, which is the only layer that knows the deployment's credit rate - an adapter pricing
  // from the catalogue alone would put a dollar figure in a column that may be denominated in
  // something else. `estimated` still travels, because it says no gateway billed this request.
  it('reports tokens and leaves pricing to the layer that knows the rate', async () => {
    const priced = {
      ...route,
      models: [
        fakeModel({
          id: 'flash',
          route: 'gw',
          cost: { input: 1000, output: 2000, cacheRead: 0, cacheWrite: 0 },
        }),
      ],
    }
    const { impl } = fakeStream([[{ type: 'done', reason: 'stop', message: assistant() }]])
    const a = bound({ manualRoutes: [priced], streamImpl: impl })
    const events = await collect(a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
    const usage = events[0] as Extract<WireEvent, { type: 'usage' }>
    expect(usage.tokens).toEqual({ input: 3, output: 2, cacheRead: 1, cacheWrite: 0 })
    expect(usage.creditSource).toBe('estimated')
    // Even at a price high enough that the old catalogue estimate was non-zero, nothing is claimed
    // here - so a caller cannot read an adapter's guess as an authoritative figure.
    expect(usage).not.toHaveProperty('credits')
  })

  // Ordinals number the calls within one stream. They are per-stream state: two runs in flight at
  // once must not consume each other's numbers, which a module-level counter would let them do.
  it('numbers tool calls per stream, from zero, even with two streams interleaved', async () => {
    const call = (id: string): AssistantMessageEvent => ({
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: { type: 'toolCall', id, name: 'read', arguments: {} },
      partial,
    })
    const script = [call('c1'), call('c2'), { type: 'done', reason: 'stop', message: assistant() } as const]
    const a = bound({
      manualRoutes: [route],
      streamImpl: fakeStream([script as AssistantMessageEvent[]]).impl,
    })
    const first = a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts())[Symbol.asyncIterator]()
    const second = a
      .stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts())
      [Symbol.asyncIterator]()
    const ordinals = []
    for (const it of [first, second, first, second]) {
      const { value } = await it.next()
      ordinals.push((value as Extract<WireEvent, { type: 'toolcall_end' }>).call.ordinal)
    }
    expect(ordinals).toEqual([0, 0, 1, 1])
  })

  it.each(['resume', 'cancel', 'deadline'] as const)(
    'honors a persisted retry wait on %s before sending',
    async (outcome) => {
      vi.useFakeTimers()
      try {
        const ledger = memoryRetryLedger()
        const key = 'k\0gw\0flash'
        ledger.commit(key, 2, Date.now() + 1500)
        const ac = new AbortController()
        const wire = fakeStream([[{ type: 'done', reason: 'stop', message: assistant() }]])
        const a = bound({ manualRoutes: [route], streamImpl: wire.impl, ledger })
        const run = collect(
          a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), {
            ...opts(ac.signal),
            timeoutMs: { firstToken: 1000, total: outcome === 'deadline' ? 1000 : 5000 },
          }),
        )
        await vi.advanceTimersByTimeAsync(1499)
        expect(wire.seen).toHaveLength(0)
        if (outcome === 'cancel') ac.abort()
        await vi.advanceTimersByTimeAsync(1)
        const events = await run
        if (outcome === 'resume') {
          expect(wire.seen).toHaveLength(1)
          expect(events.map((event) => event.type)).toEqual(['usage', 'done'])
          expect(ledger.read(key)).toBeUndefined()
        } else {
          expect(wire.seen).toHaveLength(0)
          expect(events).toMatchObject([
            {
              type: 'error',
              code: outcome === 'cancel' ? 'ABORTED' : 'TRANSPORT',
              retryable: outcome === 'deadline',
              dispatched: false,
            },
          ])
          expect(ledger.read(key)?.count).toBe(2)
        }
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it.each([
    '503 upstream',
    '429 Too Many Requests, retry-after: 0',
    'terminated',
    'unexpected EOF',
    'socket closed',
    'TRANSPORT',
  ])('commits retries before output for %s but never retries after a delta', async (failure) => {
    const { impl, seen } = fakeStream([
      [err(failure)],
      [{ type: 'done', reason: 'stop', message: assistant() }],
    ])
    const ledger = memoryRetryLedger()
    const a = bound({
      manualRoutes: [route],
      streamImpl: impl,
      maxRetries: 2,
      ledger,
      sleep: async (ms) => {
        expect(ledger.read('k\0gw\0flash')?.count).toBe(1)
        if (failure.startsWith('429')) expect(ms).toBe(0)
      },
    })
    const events = await collect(a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
    expect(events.map((e) => e.type)).toEqual(['usage', 'done'])
    expect(seen).toHaveLength(2)

    const late = fakeStream([
      [{ type: 'text_delta', contentIndex: 0, delta: 'a', partial }, err(failure)],
      [{ type: 'done', reason: 'stop', message: assistant() }],
    ])
    const b = bound({ manualRoutes: [route], streamImpl: late.impl, maxRetries: 2, sleep: async () => {} })
    const ev2 = await collect(b.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
    expect(ev2.map((e) => e.type)).toEqual(['text_delta', 'error'])
    expect(late.seen).toHaveLength(1)
  })

  it('discards whitespace when retrying a stream before its first visible text', async () => {
    const wire = fakeStream([
      [{ type: 'text_delta', contentIndex: 0, delta: ' ', partial }, err('503 upstream')],
      [
        { type: 'text_delta', contentIndex: 0, delta: 'ready', partial },
        { type: 'done', reason: 'stop', message: assistant() },
      ],
    ])
    const adapter = bound({ manualRoutes: [route], streamImpl: wire.impl, sleep: async () => {} })
    const events = await collect(adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
    expect(events.filter((e) => e.type === 'text_delta')).toEqual([{ type: 'text_delta', delta: 'ready' }])
    expect(wire.seen).toHaveLength(2)
  })

  it('counts billed incomplete attempts without forwarding their provisional thinking', async () => {
    const billed: AssistantMessageEvent = {
      type: 'error',
      reason: 'error',
      error: assistant({ stopReason: 'error', errorMessage: 'unexpected EOF', usage: assistant().usage }),
    }
    const wire = fakeStream([
      [{ type: 'thinking_delta', contentIndex: 0, delta: 'draft', partial }, billed],
      [billed],
      [{ type: 'done', reason: 'stop', message: assistant() }],
    ])
    const adapter = bound({ manualRoutes: [route], streamImpl: wire.impl, sleep: async () => {} })
    const events = await collect(adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
    expect(events).toMatchObject([
      { type: 'usage', tokens: { input: 6, output: 4, cacheRead: 2, cacheWrite: 0 } },
      { type: 'error', code: 'TRANSPORT', retryable: false },
    ])
    expect(wire.seen).toHaveLength(2)
  })

  it.each(['503 upstream', '429 Too Many Requests', 'unexpected EOF'])(
    'backs off until the retry budget for %s is spent',
    async (failure) => {
      const waits: number[] = []
      const { impl, seen } = fakeStream([[err(failure)]])
      const a = bound({
        manualRoutes: [route],
        streamImpl: impl,
        maxRetries: 2,
        sleep: async (ms) => {
          waits.push(ms)
        },
      })
      const retries: unknown[] = []
      const events = await collect(
        a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), {
          ...opts(),
          reportRetry: (retry) => retries.push(retry),
        }),
      )
      expect(seen).toHaveLength(3)
      expect(waits).toHaveLength(2)
      expect(retries).toEqual(
        waits.map((delayMs, index) => ({
          attempt: index + 1,
          maxRetries: 2,
          delayMs,
          ...(/^[45]/.test(failure) ? { status: Number(failure.slice(0, 3)) } : {}),
          code: failure.startsWith('429') ? 'RATE_LIMIT' : 'TRANSPORT',
        })),
      )
      for (const [index, base] of [500, 1000].entries()) {
        expect(waits[index]).toBeGreaterThanOrEqual(base * 0.9)
        expect(waits[index]).toBeLessThanOrEqual(base * 1.1)
      }
      expect(events).toHaveLength(1)
      // Its own retries are spent, so the failure is final: a caller asking again gets the same answer after
      // the same waits.
      expect(events[0]).toMatchObject({
        type: 'error',
        code: failure.startsWith('429') ? 'RATE_LIMIT' : 'TRANSPORT',
        retryable: false,
      })
    },
  )

  it('reports stream failures without using the successful handshake as the error status', async () => {
    const sse = (data: string) =>
      new Response(`data: ${data}\n\n`, {
        headers: { 'content-type': 'text/event-stream', 'x-request-id': 'header_1' },
      })
    const send = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        sse(
          '{"error":{"message":"429 Too Many Requests (request id: body12345)","type":"rate_limit_exceeded"}}',
        ),
      )
      .mockResolvedValueOnce(sse('[DONE]'))
      .mockImplementation(async () => new Response('Bad request', { status: 400 }))
    try {
      const adapter = bound({ manualRoutes: [route], sleep: async () => {} })
      const retries: unknown[] = []
      await collect(
        adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), {
          ...opts(),
          reportRetry: (retry) => retries.push(retry),
        }),
      )
      expect(retries).toMatchObject([
        { code: 'RATE_LIMIT', status: 429, requestId: 'header_1' },
        { code: 'TRANSPORT' },
      ])
      expect(retries[1]).not.toHaveProperty('status')
    } finally {
      send.mockRestore()
    }
  })

  it('preserves the gateway JSON for retries and omits sensitive response data', async () => {
    const localized =
      '您已达到免费用户的 API 速率限制。升级 Agent Plan 即可解锁更高限额，继续不间断使用 API。'
    const json = `{"code":"", "message":"${localized} (request id: 20261129test003)", "type":"AgnesAI_error"}`
    const message =
      'You’ve reached the API rate limit for free users. Upgrade to an Agent Plan to unlock higher limits and continue using the API without interruption.'
    const { impl } = fakeStream([
      [
        err(
          `429 ${JSON.stringify({ error: { message: `${message} (request id: 20261129test001)`, debug: 'private prompt' } })}`,
        ),
      ],
      [err(`429: ${json}`)],
      [err('429: {"message":"Rate limit exceeded for sk-live123456789 (request id: 20261129test002)"}')],
      [err('429 Too many requests at https://example.com/?token=private')],
      [err('503: {"error":{"type":"server_error","message":"Service busy"}}')],
      [
        err(
          '429: {"error":{"message":"Please try later","metadata":{"input_text":"private","client_secret":"private"}}}',
        ),
      ],
      [err('429: {"message":"Rate limit exceeded, client_secret=private"}')],
      [err('429: {"message":"Rate limit exceeded for demo@example.invalid"}')],
      [err('429: {"message":"private","message":"Too many requests"}')],
      [err('429: {"message":"Too many requests","code":{"value":"private"}}')],
      [{ type: 'done', reason: 'stop', message: assistant() }],
    ])
    const adapter = bound({ manualRoutes: [route], streamImpl: impl, maxRetries: 10, sleep: async () => {} })
    const retries: unknown[] = []
    await collect(
      adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), {
        ...opts(),
        timeoutMs: { firstToken: 30_000, total: 30_000 },
        reportRetry: (retry) => retries.push(retry),
      }),
    )
    expect(retries).toMatchObject([
      { code: 'RATE_LIMIT', message, requestId: '20261129test001' },
      { code: 'RATE_LIMIT', status: 429, message: json, requestId: '20261129test003' },
      { code: 'RATE_LIMIT', requestId: '20261129test002' },
      { code: 'RATE_LIMIT' },
      {
        code: 'TRANSPORT',
        status: 503,
        message: '{"error":{"type":"server_error","message":"Service busy"}}',
      },
      ...Array.from({ length: 5 }, () => ({ code: 'RATE_LIMIT' })),
    ])
    expect(JSON.stringify(retries)).not.toMatch(/private|sk-live|https:|debug|example\.invalid/)
  })

  it.each(['503 upstream', '429 Too Many Requests, retry-after: 0'])(
    'stops when the attempt ledger cannot commit for %s',
    async (failure) => {
      const { impl, seen } = fakeStream([
        [err(failure)],
        [{ type: 'done', reason: 'stop', message: assistant() }],
      ])
      const a = bound({
        manualRoutes: [route],
        streamImpl: impl,
        maxRetries: 2,
        sleep: async () => {},
        ledger: {
          read: () => undefined,
          commit() {
            throw new Error('disk full')
          },
          clear() {},
        },
      })
      const events = await collect(a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
      expect(seen).toHaveLength(1)
      expect(events).toMatchObject([
        {
          type: 'error',
          code: failure.startsWith('429') ? 'RATE_LIMIT' : 'TRANSPORT',
          message: `status=${failure.slice(0, 3)} (retry ledger commit failed: disk full)`,
        },
      ])
    },
  )

  it('keeps a successful result when clearing the retry ledger fails', async () => {
    const { impl } = fakeStream([[{ type: 'done', reason: 'stop', message: assistant() }]])
    const warnings: unknown[] = []
    const spy = vi.spyOn(process, 'emitWarning').mockImplementation((warning, options) => {
      warnings.push(typeof options === 'object' ? options : warning)
    })
    try {
      const a = bound({
        manualRoutes: [route],
        streamImpl: impl,
        ledger: {
          read: () => undefined,
          commit() {},
          clear() {
            throw new Error('clear failed')
          },
        },
      })
      const events = await collect(a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
      expect(events.map((event) => event.type)).toEqual(['usage', 'done'])
      expect(warnings).toContainEqual(expect.objectContaining({ code: 'AGH_RETRY_LEDGER_CLEAR' }))
    } finally {
      spy.mockRestore()
    }
  })

  it('stops when retry-after exceeds the remaining deadline and still waits when it fits', async () => {
    const over = fakeStream([
      [err('429 Too Many Requests, retry-after: 30')],
      [{ type: 'done', reason: 'stop', message: assistant() }],
    ])
    const stopped = bound({
      manualRoutes: [route],
      streamImpl: over.impl,
      maxRetries: 2,
      sleep: async () => {},
    })
    const refused = await collect(
      stopped.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), {
        ...opts(),
        timeoutMs: { firstToken: 1000, total: 1000 },
      }),
    )
    expect(over.seen).toHaveLength(1)
    expect(refused).toMatchObject([
      { type: 'error', code: 'RATE_LIMIT', retryable: true, retryAfterMs: 30_000 },
    ])

    const waits: number[] = []
    const within = fakeStream([
      [err('429 Too Many Requests, retry-after: 1')],
      [{ type: 'done', reason: 'stop', message: assistant() }],
    ])
    const continued = bound({
      manualRoutes: [route],
      streamImpl: within.impl,
      maxRetries: 2,
      sleep: async (ms) => {
        waits.push(ms)
      },
    })
    const events = await collect(continued.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
    expect(within.seen).toHaveLength(2)
    expect(waits).toEqual([1000])
    expect(events.map((event) => event.type)).toEqual(['usage', 'done'])
  })

  it('waits the full live Retry-After before dispatching with a fresh first-token timer', async () => {
    vi.useFakeTimers()
    try {
      const wire = fakeStream([[err('429 Too Many Requests, retry-after: 1')], [err('503 upstream')]])
      const adapter = bound({ manualRoutes: [route], streamImpl: wire.impl, maxRetries: 1 })
      const pending = collect(
        adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), {
          ...opts(),
          timeoutMs: { firstToken: 20, total: 5000 },
        }),
      )
      await vi.advanceTimersByTimeAsync(999)
      expect(wire.seen).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(wire.seen).toHaveLength(2)
      expect((await pending).at(-1)).toMatchObject({ type: 'error', retryable: false })
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps an out-of-request server minimum across an early invocation', async () => {
    vi.useFakeTimers()
    try {
      const wire = fakeStream([
        [err('429 Too Many Requests, retry-after: 30')],
        [{ type: 'done', reason: 'stop', message: assistant() }],
      ])
      const adapter = bound({ manualRoutes: [route], streamImpl: wire.impl, maxRetries: 2 })
      const request = fakeRequest({ route: 'gw', model: 'flash' })
      const options = { ...opts(), timeoutMs: { firstToken: 100, total: 1000 } }
      await expect(collect(adapter.stream('gw', request, options))).resolves.toMatchObject([
        { code: 'RATE_LIMIT', retryable: true, retryAfterMs: 30_000 },
      ])
      await expect(collect(adapter.stream('gw', request, options))).resolves.toMatchObject([
        { code: 'RATE_LIMIT', retryable: true, retryAfterMs: 30_000, dispatched: false },
      ])
      await vi.advanceTimersByTimeAsync(29_999)
      const pending = collect(adapter.stream('gw', request, options))
      expect(wire.seen).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect((await pending).at(-1)).toMatchObject({ type: 'done' })
      expect(wire.seen).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('writes retry state under the injected directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agh-home-'))
    const dir = join(root, 'model-retry')
    try {
      const { impl } = fakeStream([
        [err('503 upstream')],
        [{ type: 'done', reason: 'stop', message: assistant() }],
      ])
      const a = bound({
        manualRoutes: [route],
        streamImpl: impl,
        maxRetries: 1,
        sleep: async () => {},
        retryDirectory: dir,
      })
      const events = await collect(a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
      expect(events.map((event) => event.type)).toEqual(['usage', 'done'])
      const stat = statSync(dir)
      expect(stat.isDirectory()).toBe(true)
      if (process.platform !== 'win32') expect(stat.mode & 0o777).toBe(0o700)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.each(['429 Too Many Requests', '503 upstream'])(
    'disables retries per inference through the facade: %s',
    async (message) => {
      const { impl, seen } = fakeStream([[err(message)]])
      const waits: number[] = []
      const adapter = bound({
        maxRetries: 2,
        manualRoutes: [route],
        streamImpl: impl,
        sleep: async (ms) => {
          waits.push(ms)
        },
      })
      const provider = createProvider({
        adapters: [adapter],
        routes: { primary: { route: 'gw', model: 'flash' } },
        contract: new NullContractStore(),
        secrets: () => 'sk-1',
        clock: () => 0,
      })
      const request = fakeRequest({ route: 'gw', model: 'flash' })
      const results = []
      const delays: number[] = []
      const options = { ...opts(), reportRetry: ({ delayMs }: { delayMs: number }) => delays.push(delayMs) }
      for await (const event of provider.infer(request, { ...options, retry: false })) results.push(event)
      expect(delays).toEqual([])
      expect(results.at(-1)).toMatchObject({ type: 'error', retryable: true })
      expect(seen).toHaveLength(1)
      expect(waits).toEqual([])
      // A request override must not mutate the shared adapter's defaults.
      for await (const event of provider.infer(request, options)) results.push(event)
      expect(delays).toEqual(waits)
      expect(seen).toHaveLength(4)
      expect(waits).toHaveLength(2)
    },
  )

  // A cancelled run stops asking. Retrying after an abort would keep a route busy on work the
  // caller has already walked away from.
  it.each(['before dispatch', 'during transport backoff'])(
    'stops when the caller aborts %s',
    async (when) => {
      const ac = new AbortController()
      const { impl, seen } = fakeStream([[err('terminated')]])
      const a = bound({
        manualRoutes: [route],
        streamImpl: impl,
        sleep: async () => {
          ac.abort()
        },
      })
      if (when === 'before dispatch') ac.abort()
      const events = await collect(
        a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts(ac.signal)),
      )
      expect(events).toMatchObject([{ type: 'error', code: 'ABORTED', retryable: false }])
      expect(seen).toHaveLength(when === 'before dispatch' ? 0 : 1)
    },
  )

  it('reports an abort as ABORTED and does not offer a retry', async () => {
    const { impl } = fakeStream([
      [
        {
          type: 'error',
          reason: 'aborted',
          error: assistant({ stopReason: 'aborted', usage: assistant().usage }),
        },
      ],
    ])
    const a = bound({ manualRoutes: [route], streamImpl: impl, maxRetries: 2, sleep: async () => {} })
    const events = await collect(a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
    expect(events).toEqual([
      expect.objectContaining({
        type: 'usage',
        tokens: { input: 3, output: 2, cacheRead: 1, cacheWrite: 0 },
      }),
      { type: 'error', reason: 'aborted', code: 'ABORTED', message: 'aborted', retryable: false },
    ])
  })

  it('reports a stream that ended without saying anything as a retryable transport failure', async () => {
    const { impl } = fakeStream([[]])
    const a = bound({ manualRoutes: [route], streamImpl: impl, maxRetries: 0 })
    const events = await collect(a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', code: 'TRANSPORT', retryable: true })
  })

  it.each(['EOF', 'exception'])('reports %s without resending after a text delta', async (end) => {
    const wire = fakeStream([
      [{ type: 'text_delta', contentIndex: 0, delta: 'prefix', partial }],
      [{ type: 'done', reason: 'stop', message: assistant() }],
    ])
    const adapter = bound({
      manualRoutes: [route],
      async *streamImpl(...args) {
        yield* wire.impl(...args)
        if (end === 'exception') throw new Error('unexpected EOF')
      },
      sleep: async () => {},
    })
    const events = await collect(adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
    expect(events).toMatchObject([
      { type: 'text_delta', delta: 'prefix' },
      { type: 'error', code: 'TRANSPORT', retryable: true },
    ])
    expect(wire.seen).toHaveLength(1)
  })

  // Provider error text quotes request material and sometimes credentials, so what reaches an event
  // is a status code and a request id, and nothing else.
  it('reports the request id and keeps provider error text out of the event', async () => {
    const { impl } = fakeStream([
      [
        {
          type: 'error',
          reason: 'error',
          error: assistant({
            stopReason: 'error',
            errorMessage: 'HTTP 429 for key sk-live-secret at /v1/chat',
            responseId: 'resp_42',
          }),
        },
      ],
    ])
    const a = bound({ manualRoutes: [route], streamImpl: impl, maxRetries: 0 })
    const events = await collect(a.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), opts()))
    expect(events.at(-1)).toMatchObject({ type: 'error', requestId: 'resp_42' })
    expect(JSON.stringify(events)).not.toContain('sk-live-secret')
    expect(JSON.stringify(events)).not.toContain('/v1/chat')
  })
})

describe('redact', () => {
  it('keeps a status code and a request id and drops everything else', () => {
    expect(redact('HTTP 503 upstream from sk-live-abc')).toBe('status=503')
    expect(redact('429 rate limited req_abc123def')).toBe('status=429 requestId=req_abc123def')
    expect(redact('429 Rate limit exceeded, requested 20 per minute')).toBe('status=429')
    expect(redact('429 requested 20 (request id: 20261215test_001)')).toBe(
      'status=429 requestId=20261215test_001',
    )
    expect(redact('429 req_synthetic_123456789ABCDEF')).toBe(
      'status=429 requestId=req_synthetic_123456789ABCDEF',
    )
    expect(redact('429 {"error":{"message":"requested 20","request_id":"server_id-001"}}')).toBe(
      'status=429 requestId=server_id-001',
    )
    expect(redact('connection reset by peer')).toBe('status=?')
    expect(redact('failed 4f8c2b1a-1111-2222-3333-444455556666')).toBe(
      'status=? requestId=4f8c2b1a-1111-2222-3333-444455556666',
    )
  })
})

describe('toPiModel', () => {
  it('carries the declared endpoint, api and route into the model pi is given', () => {
    const model = toPiModel(route, route.models[0] as ReturnType<typeof fakeModel>, { 'x-a': '1' })
    expect(model).toMatchObject({
      id: 'flash',
      api: 'openai-completions',
      provider: 'gw',
      baseUrl: 'https://gw.invalid/v1',
      contextWindow: 128000,
      maxTokens: 8192,
    })
    expect(model.headers).toEqual({ 'x-a': '1' })
  })

  it('merges per-request headers over the ones the catalogue declared', () => {
    const record = fakeModel({
      id: 'flash',
      route: 'gw',
      headers: { 'x-a': 'from-catalogue', 'x-b': 'kept' },
    })
    expect(toPiModel(route, record, { 'x-a': 'from-request' }).headers).toEqual({
      'x-a': 'from-request',
      'x-b': 'kept',
    })
  })
})

it('admits larger tool pixels only for the exact Core-approved block and declared model size', async () => {
  const { markHighResolutionToolImage } = await import('@agnes/protocol/input-author')
  const record = fakeModel({
    id: 'flash',
    route: 'gw',
    input: ['image'],
    inputLimits: {
      images: { resize: { maxWidth: 1600, maxHeight: 128 } },
    },
  })
  const wire = fakeStream([[{ type: 'done', reason: 'stop', message: assistant() }]])
  const adapter = bound({ manualRoutes: [{ ...route, models: [record] }], streamImpl: wire.impl })
  // Solid 1600 x 16 grayscale PNG
  const image = {
    type: 'image' as const,
    mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAABkAAAAAQCAAAAABrOey2AAAAMElEQVR4nO3BMQEAAADCoPVPbQlPoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAICXAWQQAAF+ODumAAAAAElFTkSuQmCC',
  }
  const send = (block: typeof image) =>
    collect(
      adapter.stream(
        'gw',
        fakeRequest({
          route: 'gw',
          model: 'flash',
          messages: [{ role: 'tool_result', toolUseId: 't', isError: false, content: [block] }],
        }),
        opts(),
      ),
    )
  markHighResolutionToolImage(image)
  expect(await send({ ...image })).toMatchObject([{ type: 'error', code: 'FORMAT' }])
  await send(image)
  expect(wire.seen).toHaveLength(1)
})

const tinyPng =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg=='
const pngBlock = { type: 'image' as const, data: tinyPng, mimeType: 'image/png' }
it.each([
  ['text-only', { input: ['text'] }, [{ role: 'user', content: [pngBlock] }]],
  [
    'per-message count',
    { inputLimits: { images: { maxPerMessage: 1 } } },
    [{ role: 'user', content: [pngBlock, pngBlock] }],
  ],
  [
    'history and tool count',
    { inputLimits: { images: { maxPerRequest: 1 } } },
    [
      { role: 'user', content: [pngBlock] },
      { role: 'tool_result', toolUseId: 't', content: [pngBlock] },
    ],
  ],
  [
    'four-image request cap includes history and tool results',
    { inputLimits: { images: { maxPerRequest: 4 } } },
    [
      { role: 'user', content: [pngBlock, pngBlock, pngBlock] },
      { role: 'tool_result', toolUseId: 't', content: [pngBlock] },
      { role: 'user', content: [pngBlock] },
    ],
  ],
  [
    'Base64 bytes',
    { inputLimits: { images: { resize: { maxBytes: tinyPng.length - 1 } } } },
    [{ role: 'user', content: [pngBlock] }],
  ],
] as const)('refuses %s before sending images to pi', async (_label, overrides, messages) => {
  const record = fakeModel({
    id: 'flash',
    route: 'gw',
    input: ['text', 'image'],
    ...structuredClone(overrides),
  } as Parameters<typeof fakeModel>[0])
  const wire = fakeStream([[{ type: 'done', reason: 'stop', message: assistant() }]])
  const adapter = bound({ manualRoutes: [{ ...route, models: [record] }], streamImpl: wire.impl })
  const result = await collect(
    adapter.stream(
      'gw',
      fakeRequest({ route: 'gw', model: 'flash', messages: structuredClone(messages) as never }),
      opts(),
    ),
  )
  expect(result).toMatchObject([{ type: 'error', code: 'FORMAT', retryable: false }])
  expect(wire.seen).toEqual([])
})
it.each([1, 6])('passes %s supported images and catalogue limits unchanged to pi', async (count) => {
  const inputLimits = {
    images: {
      maxPerMessage: count,
      maxPerRequest: count,
      resize: { maxWidth: 16, maxHeight: 16, maxBytes: tinyPng.length },
    },
  }
  const content = Array.from({ length: count }, () => pngBlock)
  const record = fakeModel({ id: 'flash', route: 'gw', input: ['text', 'image'], inputLimits })
  const wire = fakeStream([[{ type: 'done', reason: 'stop', message: assistant() }]])
  const adapter = bound({ manualRoutes: [{ ...route, models: [record] }], streamImpl: wire.impl })
  await collect(
    adapter.stream(
      'gw',
      fakeRequest({ route: 'gw', model: 'flash', messages: [{ role: 'user', content }] }),
      opts(),
    ),
  )
  expect(wire.seen[0]?.model.inputLimits).toEqual(inputLimits)
  expect(wire.seen[0]?.context.messages[0]).toMatchObject({ content })
})

it('checks tool images again after pi combines them into one provider message', async () => {
  const record = fakeModel({
    id: 'flash',
    route: 'gw',
    input: ['image'],
    inputLimits: { images: { maxPerMessage: 1 } },
  })
  const adapter = bound({
    manualRoutes: [{ ...route, models: [record] }],
    streamImpl: (model, _context, options) =>
      (async function* () {
        await options?.onPayload?.(
          {
            messages: [
              {
                role: 'user',
                content: [
                  {
                    toolResult: {
                      content: [{ image: { format: 'png', source: { bytes: new Uint8Array([1]) } } }],
                    },
                  },
                  {
                    toolResult: {
                      content: [{ image: { format: 'png', source: { bytes: new Uint8Array([1]) } } }],
                    },
                  },
                ],
              },
            ],
          },
          model,
        )
        yield { type: 'done' as const, reason: 'stop' as const, message: assistant() }
      })(),
  })
  const result = await collect(
    adapter.stream(
      'gw',
      fakeRequest({
        route: 'gw',
        model: 'flash',
        messages: [
          { role: 'tool_result', toolUseId: 'one', isError: false, content: [pngBlock] },
          { role: 'tool_result', toolUseId: 'two', isError: false, content: [pngBlock] },
        ],
      }),
      opts(),
    ),
  )
  expect(result).toMatchObject([
    {
      type: 'error',
      code: 'FORMAT',
      message: expect.stringContaining('serialized provider message'),
      retryable: false,
    },
  ])
})

describe('replayed history as pi sees it', () => {
  const history = [
    { role: 'user' as const, content: [{ type: 'text' as const, text: 'q' }] },
    {
      role: 'assistant' as const,
      content: [
        { type: 'thinking' as const, text: 'why', signature: 'reasoning_content' },
        { type: 'text' as const, text: 'a' },
      ],
    },
    { role: 'user' as const, content: [{ type: 'text' as const, text: 'q2' }] },
  ]
  const done = [{ type: 'done' as const, reason: 'stop' as const, message: assistant() }]

  it('providerId route: the replayed message carries the request model provider', async () => {
    const wire = fakeStream([done])
    const adapter = new PiAdapter({
      manualRoutes: [route],
      streamImpl: wire.impl,
      providerId: 'agnes-ai',
    })
    adapter.bindCredential('gw', 'sk-1')
    await collect(
      adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash', messages: history }), opts()),
    )
    const seen = wire.seen[0]
    const replayed = seen?.context.messages[1] as AssistantMessage
    expect(replayed.provider).toBe('agnes-ai')
    // The whole triple the wire library compares before it keeps replayed thinking. It always
    // matches here, which is why Core, not this check, keeps one model's signature from another.
    expect({ provider: replayed.provider, api: replayed.api, model: replayed.model }).toEqual({
      provider: seen?.model.provider,
      api: seen?.model.api,
      model: seen?.model.id,
    })
    expect(replayed.content[0]).toEqual({
      type: 'thinking',
      thinking: 'why',
      thinkingSignature: 'reasoning_content',
    })
  })

  it('without providerId the replayed provider is the route, as the request model has it', async () => {
    const wire = fakeStream([done])
    const adapter = bound({ manualRoutes: [route], streamImpl: wire.impl })
    await collect(
      adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash', messages: history }), opts()),
    )
    const replayed = wire.seen[0]?.context.messages[1] as AssistantMessage
    expect(replayed.provider).toBe('gw')
    expect(replayed.provider).toBe(wire.seen[0]?.model.provider)
  })

  it.each(['anthropic-messages', 'pi-messages'] as const)(
    '%s route unchanged: a signed history reaches pi exactly as an unsigned one did before',
    async (api) => {
      const other = {
        route: 'gw',
        api,
        baseUrl: 'https://gw.invalid/v1',
        credentialRef: 'secret://agnes/gateway',
        models: [fakeModel({ id: 'flash', route: 'gw', api, baseUrl: 'https://gw.invalid/v1' })],
      }
      const wire = fakeStream([done])
      const adapter = bound({ manualRoutes: [other], streamImpl: wire.impl })
      await collect(
        adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash', messages: history }), opts()),
      )
      expect(wire.seen[0]?.model.api).toBe(api)
      expect(wire.seen[0]?.context.messages[1]).toEqual({
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'why' },
          { type: 'text', text: 'a' },
        ],
        api: 'openai-completions',
        provider: 'gw',
        model: 'flash',
        stopReason: 'stop',
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        timestamp: 0,
      })
    },
  )
})

// A request is bounded until it starts answering, and after that only by silence: a long answer that
// keeps arriving is healthy however long it takes, and one that stops is cut.
describe('request deadlines', () => {
  // What a main-turn request gets: it sets no timeoutMs, so the provider default applies.
  const mainTurn = { firstToken: 300_000, total: 600_000 }
  const agnes = { ...route, baseUrl: 'https://apihub.agnes-ai.com/v1' }
  const text = (delta: string): AssistantMessageEvent => ({
    type: 'text_delta',
    contentIndex: 0,
    delta,
    partial,
  })
  const finished: AssistantMessageEvent = { type: 'done', reason: 'stop', message: assistant() }
  type Step = readonly [waitMs: number, event: AssistantMessageEvent | Error]
  /** One script per attempt. Each step follows its wait; a script that runs out goes silent. */
  const timed =
    (...attempts: Step[][]) =>
    () => {
      const steps = attempts.shift() ?? []
      return (async function* () {
        for (const [ms, step] of steps) {
          await new Promise((resolve) => setTimeout(resolve, ms))
          if (step instanceof Error) throw step
          yield step
        }
        await new Promise<never>(() => {})
      })()
    }
  const every = (gapMs: number, untilMs: number): Step[] =>
    Array.from({ length: untilMs / gapMs }, (_, i) => [gapMs, text(`${i}`)] as const)
  /** Runs one request on a fake clock: still open at `openAt`, if given, and over by `overBy`. */
  async function play(adapter: PiAdapter, at: { openAt?: number; overBy: number }) {
    vi.useFakeTimers()
    try {
      let over = false
      const run = collect(
        adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash' }), {
          ...opts(),
          timeoutMs: mainTurn,
        }),
      ).finally(() => {
        over = true
      })
      if (at.openAt !== undefined) {
        await vi.advanceTimersByTimeAsync(at.openAt)
        expect(over, `still answering at ${at.openAt} ms`).toBe(false)
      }
      await vi.advanceTimersByTimeAsync(at.overBy - (at.openAt ?? 0))
      expect(over, `over by ${at.overBy} ms`).toBe(true)
      return await run
    } finally {
      vi.useRealTimers()
    }
  }
  const idleTimeout = {
    type: 'error',
    reason: 'error',
    code: 'TIMEOUT',
    message: 'stream idle timeout',
    retryable: true,
  }

  it.each([undefined, 3_600_000])(
    'keeps a stream that is still producing past the old total (requestMs %s)',
    async (requestMs) => {
      const adapter = bound({
        manualRoutes: [{ ...agnes, ...(requestMs === undefined ? {} : { networkTimeouts: { requestMs } }) }],
        streamImpl: timed([...every(10_000, 700_000), [0, finished]]),
      })
      const events = await play(adapter, { openAt: 699_999, overBy: 700_001 })
      expect(events.filter((event) => event.type === 'text_delta')).toHaveLength(70)
      expect(events.at(-1)).toEqual({ type: 'done', reason: 'stop' })
    },
  )

  it('bounds a continuously producing stream by its lifetime', async () => {
    const adapter = bound({ manualRoutes: [route], streamLifetimeMs: 100, streamImpl: timed(every(10, 200)) })
    const events = await play(adapter, { openAt: 99, overBy: 101 })
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'TIMEOUT' })
  })

  it('buffered route: 600 s of silence after content is a stream-idle TIMEOUT', async () => {
    const adapter = bound({
      manualRoutes: [agnes],
      streamImpl: timed([
        [0, text('a')],
        [590_000, text('b')],
      ]),
    })
    const events = await play(adapter, { openAt: 1_189_999, overBy: 1_190_000 })
    expect(events).toEqual([
      { type: 'text_delta', delta: 'a' },
      { type: 'text_delta', delta: 'b' },
      idleTimeout,
    ])
  })

  it('buffered route: a request deadline above 600 s is the longer silence it allows', async () => {
    const adapter = bound({
      manualRoutes: [{ ...agnes, networkTimeouts: { requestMs: 900_000 } }],
      streamImpl: timed([
        [0, text('a')],
        [590_000, text('b')],
      ]),
    })
    // Past the 600 s the route would otherwise allow, and cut at 900 s of silence.
    const events = await play(adapter, { openAt: 1_489_999, overBy: 1_490_000 })
    expect(events).toEqual([
      { type: 'text_delta', delta: 'a' },
      { type: 'text_delta', delta: 'b' },
      idleTimeout,
    ])
  })

  it('buffered route: the stream idle setting does not shorten its silence', async () => {
    const adapter = bound({
      manualRoutes: [{ ...agnes, networkTimeouts: { streamIdleMs: 30_000 } }],
      streamImpl: timed([
        [0, text('a')],
        [590_000, text('b')],
      ]),
    })
    const events = await play(adapter, { openAt: 1_189_999, overBy: 1_190_000 })
    expect(events).toEqual([
      { type: 'text_delta', delta: 'a' },
      { type: 'text_delta', delta: 'b' },
      idleTimeout,
    ])
  })

  // A compatible endpoint may hold a large tool call back until it is complete, so the default
  // allows minutes of silence inside an answer.
  it('non-buffered route: 600 s of silence after content is TIMEOUT', async () => {
    const adapter = bound({
      manualRoutes: [route],
      streamImpl: timed([
        [0, text('a')],
        [590_000, text('b')],
      ]),
    })
    const events = await play(adapter, { openAt: 1_189_999, overBy: 1_190_000 })
    expect(events).toEqual([
      { type: 'text_delta', delta: 'a' },
      { type: 'text_delta', delta: 'b' },
      idleTimeout,
    ])
  })

  // The caller owns the retry of an answer that started and then went silent, whatever it had sent.
  it.each([
    ['a compatible endpoint', route, 600_000],
    ['the Agnes gateway', agnes, 600_000],
    ['a shorter idle setting', { ...route, networkTimeouts: { streamIdleMs: 60_000 } }, 60_000],
  ])('silence after a little reasoning is one retryable TIMEOUT: %s', async (_label, manual, silence) => {
    let requests = 0
    const stream = timed([[0, { type: 'thinking_delta', contentIndex: 0, delta: 'plan', partial }]])
    const adapter = bound({
      manualRoutes: [manual],
      maxRetries: 5,
      streamImpl: () => {
        requests++
        return stream()
      },
    })
    // The caller asks for smaller steps only when it saw that the answer had started.
    expect(await play(adapter, { openAt: silence - 1, overBy: silence })).toEqual([
      { type: 'thinking_delta', delta: 'plan' },
      idleTimeout,
    ])
    expect(requests).toBe(1)
  })

  it('no content before firstContentMs is TIMEOUT', async () => {
    const adapter = bound({
      manualRoutes: [agnes],
      streamImpl: timed([[0, { type: 'start', partial }]]),
    })
    expect(await play(adapter, { openAt: 299_999, overBy: 300_000 })).toEqual([
      { type: 'error', reason: 'error', code: 'TIMEOUT', message: 'total timeout', retryable: true },
    ])
  })

  it('retries before any content share one first-content window', async () => {
    const dropped = () =>
      Object.assign(new Error('socket closed'), {
        cause: Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }),
      })
    const adapter = bound({
      manualRoutes: [agnes],
      maxRetries: 2,
      streamImpl: timed(
        [
          [0, { type: 'start', partial }],
          [100_000, dropped()],
        ],
        [
          [0, { type: 'start', partial }],
          [100_000, dropped()],
        ],
        // The third attempt starts about 201.5 s in and would answer at about 351.5 s, after the
        // window armed when the call began has closed.
        [
          [150_000, text('a')],
          [0, finished],
        ],
      ),
    })
    expect(await play(adapter, { openAt: 299_999, overBy: 300_000 })).toEqual([
      { type: 'error', reason: 'error', code: 'TIMEOUT', message: 'total timeout', retryable: false },
    ])
  })
})
