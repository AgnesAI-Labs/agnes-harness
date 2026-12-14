import { createServer } from 'node:http'
import { zstdDecompressSync } from 'node:zlib'
import { estimateTokens } from '@agnes/extension-api'
import type { InferenceEvent } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { physicalOutput, piOutputBounds } from '../src/adapters/pi/request-output.js'
import { PiTerminalEvidence } from '../src/adapters/pi/translate.js'
import { sha256Hex } from '../src/hash.js'
import { createProvider, NullContractStore, PiAdapter } from '../src/index.js'
import { fakeModel, fakeRequest } from '../testkit/index.js'
import { assertLoopbackOnly, installLoopbackOnly, restoreLoopbackOnly } from './loopback-only.js'

// Models in known-models on openai-completions; the last names its own token field.
const apis = [
  'openai-completions',
  'openai-responses',
  'azure-openai-responses',
  'openai-codex-responses',
  'google-generative-ai',
  'google-vertex',
  'anthropic-messages',
  'mistral-conversations',
  'pi-messages',
] as const
// A local proxy's own header, a request id and a cookie: only the id's value may be recorded.
const responseHeaders = {
  'x-request-id': 'req-loopback',
  'x-litellm-call-id': 'proxy-call-loopback',
  'set-cookie': 'sid=cookie-value-never-recorded',
}
const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}
function reply(api: string): string {
  let events: Array<Record<string, unknown>>
  if (api.startsWith('google-')) {
    events = [
      {
        candidates: [{ content: { parts: [{ text: 'matrix-ok' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
      },
    ]
  } else if (api.endsWith('responses')) {
    events = [
      { type: 'response.created', response: { id: 'resp-loopback' } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg', role: 'assistant', content: [] },
      },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'matrix-ok' },
      {
        type: 'response.completed',
        response: {
          id: 'resp-loopback',
          status: 'completed',
          output: [],
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            total_tokens: 15,
            input_tokens_details: { cached_tokens: 4 },
            output_tokens_details: { reasoning_tokens: 2 },
          },
        },
      },
    ]
  } else if (api === 'anthropic-messages') {
    events = [
      {
        type: 'message_start',
        message: {
          id: 'msg',
          type: 'message',
          role: 'assistant',
          content: [],
          model: 'm',
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'matrix-ok' } },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ]
  } else if (api === 'openai-completions') {
    // The served model differs from the requested one, as a gateway that remaps a model name does.
    events = [
      {
        id: 'chatcmpl-loopback',
        model: 'served-model',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'matrix-ok' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
          prompt_cache_hit_tokens: 4,
          prompt_cache_miss_tokens: 6,
          completion_tokens_details: { reasoning_tokens: 2 },
        },
      },
    ]
  } else if (api === 'mistral-conversations') {
    events = [
      {
        choices: [{ index: 0, delta: { role: 'assistant', content: 'matrix-ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
    ]
  } else {
    events = [
      { type: 'start' },
      { type: 'text_start', contentIndex: 0 },
      { type: 'text_delta', contentIndex: 0, delta: 'matrix-ok' },
      { type: 'text_end', contentIndex: 0, content: 'matrix-ok' },
      { type: 'done', reason: 'stop', usage },
    ]
  }
  return events
    .map((event) => `${event.type ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`)
    .join('')
}

it.each(apis)('%s reports final real HTTP bodies on defaults, errors and recovery', async (api) => {
  installLoopbackOnly()
  const bodies: Buffer[] = []
  const paths: string[] = []
  let fail = false
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    bodies.push(Buffer.concat(chunks))
    paths.push(req.url ?? '')
    if (fail) {
      res.writeHead(503, { ...responseHeaders, 'content-type': 'application/json' })
      res.end('{"error":{"message":"temporary loopback failure"}}')
    } else {
      res.writeHead(200, { ...responseHeaders, 'content-type': 'text/event-stream' })
      res.end(reply(api))
    }
  })
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('missing loopback port')
    const baseUrl = `http://127.0.0.1:${addr.port}`
    const adapter = new PiAdapter({
      manualRoutes: [
        {
          route: 'matrix',
          api,
          baseUrl,
          credentialRef: 'fixture-marker',
          models: [
            fakeModel({ id: 'm', route: 'matrix', api, baseUrl, reasoning: true, input: ['text', 'image'] }),
            fakeModel({
              id: 'compat',
              route: 'matrix',
              api,
              baseUrl,
              reasoning: true,
              input: ['text', 'image'],
              compat: { supportsDeveloperRole: false },
            }),
            ...(api === 'openai-completions'
              ? [
                  fakeModel({
                    id: 'deepseek-v4.1-flash-1017',
                    route: 'matrix',
                    api,
                    baseUrl,
                    contextWindow: 1_000_000,
                    input: ['text', 'image'],
                    maxTokens: 256000,
                  }),
                  fakeModel({
                    id: 'deepseek-v4-pro',
                    route: 'matrix',
                    api,
                    baseUrl,
                    maxTokens: 65536,
                    input: ['text', 'image'],
                  }),
                  fakeModel({
                    id: 'deepseek-v4-flash',
                    route: 'matrix',
                    api,
                    baseUrl,
                    contextWindow: 1_000_000,
                    input: ['text', 'image'],
                    maxTokens: 256000,
                    compat: { maxTokensField: 'max_completion_tokens' },
                  }),
                ]
              : []),
          ],
        },
      ],
      maxRetries: 0,
    })
    const provider = createProvider({
      adapters: [adapter],
      routes: { primary: { route: 'matrix', model: 'm' } },
      contract: new NullContractStore(),
      secrets: () =>
        api === 'openai-codex-responses'
          ? 'fixture.' +
            Buffer.from(
              JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'loopback' } }),
            ).toString('base64url') +
            '.fixture'
          : 'fixture-secret-never-in-stamp',
      clock: () => 0,
    })
    const execute = async (model = 'm', system = 'matrix system é', maxTokens?: number) => {
      const image = {
        type: 'image' as const,
        mimeType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg==',
      }
      const request = fakeRequest({
        route: 'matrix',
        model,
        system,
        ...(maxTokens === undefined ? {} : { sampling: { maxTokens } }),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello é' }, image] }],
      })
      const start = bodies.length
      const events: InferenceEvent[] = []
      for await (const event of provider.infer(request, {
        signal: new AbortController().signal,
        toolNames: [],
        ...(maxTokens === undefined
          ? {}
          : {
              beforePhysicalSend: async (attempt) => {
                expect(attempt.outputTokens).toBe(maxTokens)
              },
            }),
      }))
        events.push(event)
      expect(bodies).toHaveLength(start + 1)
      const body = bodies[start]
      if (!body) throw new Error('missing actual body')
      expect(events[0]).toMatchObject({
        type: 'sent',
        stamp: {
          sent_hash: sha256Hex(body),
          derived_hash: request.derivedHash,
          transforms:
            model === 'compat' || api === 'openai-completions' ? [{ event: 'compat', ext: 'pi' }] : [],
        },
      })
      expect(JSON.stringify(events[0])).not.toContain('fixture-secret')
      expect(JSON.stringify(events)).not.toContain('cookie-value-never-recorded')
      if (!fail && (api.endsWith('responses') || api === 'openai-completions'))
        expect(events.find((e) => e.type === 'usage')).toMatchObject({
          tokens: { input: 6, output: 5, cacheRead: 4, cacheWrite: 0, reasoning: 2 },
        })
      const response = events.flatMap((e) => (e.type === 'usage' || e.type === 'error' ? [e.response] : []))
      expect(response).toHaveLength(1)
      expect(response[0]?.headers).toEqual({ 'x-request-id': 'req-loopback' })
      expect(response[0]?.headerNames).toEqual(expect.arrayContaining(['set-cookie', 'x-litellm-call-id']))
      const json = api === 'openai-codex-responses' ? zstdDecompressSync(body).toString() : body.toString()
      expect(json).toContain(system)
      expect(json).toContain('hello é')
      const payload = JSON.parse(json)
      const bounds = provider.localBounds?.(request)
      expect(await provider.count?.(request, { signal: new AbortController().signal })).toEqual({
        source: 'unsupported',
      })
      expect(json).toContain(image.data)
      expect(bounds?.requestBytes).toBeGreaterThanOrEqual(body.byteLength)
      expect(bounds?.requestBytes).toBeLessThan(1_048_576)
      expect(bounds?.inputTokens).toBe(Infinity)
      const limit =
        api === 'pi-messages'
          ? payload.options.maxTokens
          : (payload.generationConfig?.maxOutputTokens ??
            payload.max_output_tokens ??
            payload.max_tokens ??
            payload.max_completion_tokens)
      expect(provider.localBounds?.(request)?.outputTokens).toBe(limit ?? null)
      return { events, body: payload as Record<string, unknown> }
    }
    const first = await execute()
    expect(first.events.at(-1)).toMatchObject({ type: 'done', reason: 'stop' })
    expect(first.events.find((e) => e.type === 'usage')).toMatchObject({ response: { status: 200 } })
    if (api === 'openai-completions')
      expect(first.events.find((e) => e.type === 'usage')).toMatchObject({
        response: { id: 'chatcmpl-loopback', model: 'served-model' },
      })
    expect(first.events.flatMap((e) => (e.type === 'text_delta' ? [e.delta] : [])).join('')).toBe('matrix-ok')
    fail = true
    const failed = await execute('m', 'failing system')
    expect(failed.events.at(-1)).toMatchObject({ type: 'error', response: { status: 503 } })
    fail = false
    const recovered = await execute('m', 'recovered system')
    expect(recovered.events.at(-1)).toMatchObject({ type: 'done', reason: 'stop' })
    const bounded = await execute('m', 'bounded system', 100)
    expect(bounded.events.at(-1)).toMatchObject({ type: 'done', reason: 'stop' })
    if (api.endsWith('responses') && api !== 'openai-codex-responses') {
      const compatible = await execute('compat')
      expect(compatible.events.at(-1)).toMatchObject({ type: 'done', reason: 'stop' })
      expect(first.body.input).toEqual(
        expect.arrayContaining([expect.objectContaining({ role: 'developer' })]),
      )
      expect(compatible.body.input).toEqual(
        expect.arrayContaining([expect.objectContaining({ role: 'system' })]),
      )
    }
    if (api === 'openai-completions') {
      // A gateway sent no cap applies its own (one cut DeepSeek V4.1 flash at 65,536 tokens), and may
      // ignore max_completion_tokens; DeepSeek Harness sends its output cap as max_tokens.
      expect(first.body).toHaveProperty('max_tokens', 8192)
      expect(first.body).not.toHaveProperty('max_completion_tokens')
      const limit = await execute('deepseek-v4.1-flash-1017')
      expect(limit.body).toHaveProperty('max_tokens', 256000)
      expect(limit.body).not.toHaveProperty('max_completion_tokens')
      expect((await execute('deepseek-v4-pro')).body).toHaveProperty('max_tokens', 65536)
      const capped = await execute('deepseek-v4.1-flash-1017', 'capped system', 64)
      expect(capped.body).toHaveProperty('max_tokens', 64)
      expect(capped.body).not.toHaveProperty('max_completion_tokens')
      const named = await execute('deepseek-v4-flash')
      expect(named.body).toHaveProperty('max_completion_tokens', 256000)
      expect(named.body).not.toHaveProperty('max_tokens')
    }
    if (api === 'mistral-conversations') {
      expect(first.body).not.toHaveProperty('max_tokens')
      const sampled = await execute('m', 'sampled system', 64)
      expect(sampled.events.at(-1)).toMatchObject({ type: 'done', reason: 'stop' })
      expect(sampled.body).toHaveProperty('max_tokens', 64)
      expect(sampled.body).not.toHaveProperty('maxTokens')
    }
    expect(
      paths.every((path) =>
        path.includes(
          api.endsWith('responses')
            ? 'responses'
            : api.startsWith('google-')
              ? 'streamGenerateContent'
              : api === 'mistral-conversations' || api === 'openai-completions'
                ? 'chat/completions'
                : 'messages',
        ),
      ),
    ).toBe(true)
    assertLoopbackOnly()
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    restoreLoopbackOnly()
  }
})

it('binds rendered text counts to the route and model settings while measuring content independently', async () => {
  const route = 'local'
  const baseUrl = 'http://127.0.0.1'
  const api = 'openai-responses'
  const instructions = 'x'.repeat(63000)
  const models = ['plain', 'configured'].map((id) =>
    fakeModel({
      id,
      route,
      baseUrl,
      api,
      ...(id === 'configured' ? { samplingParams: { instructions } } : {}),
    }),
  )
  const adapter = new PiAdapter({
    manualRoutes: [
      { route, baseUrl, api, models },
      { route: 'bedrock', baseUrl, api: 'bedrock-converse-stream', models },
    ],
  })
  const options = { signal: new AbortController().signal }
  const text = '好的 OK'
  const request = fakeRequest({
    route,
    model: 'plain',
    system: '',
    messages: [{ role: 'assistant', content: [{ type: 'text', text }] }],
  })
  const short = await adapter.count(route, request, options)
  expect(short).toMatchObject({
    source: 'local-tokenizer',
    boundHash: request.derivedHash,
    contentTokens: { input: estimateTokens(text), output: estimateTokens(text) },
  })
  expect(await adapter.count(route, request, options)).toEqual(short)
  const long = await adapter.count(
    route,
    { ...request, model: 'configured', system: 'c'.repeat(30000) },
    options,
  )
  if (long.source === 'unsupported' || short.source === 'unsupported') throw new Error('missing text count')
  expect(long.tokens - short.tokens).toBeGreaterThanOrEqual(estimateTokens(instructions) + 7500)
  expect(short.tokens).toBeLessThan(128)
  expect(long.modelSnapshot).not.toEqual(short.modelSnapshot)
  expect(long.contentTokens).toEqual(short.contentTokens)
  expect(await adapter.count('bedrock', request, options)).toEqual({ source: 'unsupported' })
  expect(
    await adapter.count(
      route,
      {
        ...request,
        messages: [
          { role: 'user', content: [{ type: 'file', name: 'note', mimeType: 'text/plain', data: 'eA==' }] },
        ],
      },
      options,
    ),
  ).toEqual({ source: 'unsupported' })
  await expect(adapter.count(route, request, { signal: AbortSignal.abort() })).rejects.toThrow()
})

it.each([2, 0, -1, 1.5, '1', null])('refuses a bounded multi-result request with count %s', (count) => {
  for (const [api, key] of [
    ['openai-completions', 'n'],
    ['openai-completions', 'best_of'],
    ['google-generative-ai', 'candidateCount'],
    ['google-vertex', 'candidateCount'],
  ] as const) {
    const defaults = { [key]: count }
    const record = fakeModel({ route: 'matrix', id: 'm', samplingParams: defaults })
    expect(piOutputBounds(api, record, 100).outputTokens).toBeNull()
    const body =
      api === 'openai-completions'
        ? { max_tokens: 100, ...defaults }
        : { generationConfig: { maxOutputTokens: 100, ...defaults } }
    expect(physicalOutput(api, Buffer.from(JSON.stringify(body)), 100, true)).toEqual({
      outputTokens: null,
      uncovered: true,
    })
  }
})

it.each([
  ['response.completed', { status: 'completed', output: [{ type: 'message' }] }, true],
  ['response.incomplete', { status: 'completed', output: [] }, false],
  ['response.failed', { status: 'completed', output: [] }, false],
  [
    'response.completed',
    { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
    false,
  ],
  [
    'response.completed',
    { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal' }] }] },
    false,
  ],
] as const)(
  'recognizes the Responses terminal from its event and status (%s, %j)',
  (type, response, accepted) => {
    const terminal = new PiTerminalEvidence('openai-responses')
    terminal.observe({ type, response })
    expect(terminal.finish('attempt', 'provider', 'account').finishReasons.includes('stop')).toBe(accepted)
  },
)

it.each([
  [0, 12, { input: 19, cacheRead: 12, cacheWrite: 0, output: 4 }],
  [3, 12, undefined],
  [0, 32, undefined],
])(
  'derives missing inclusive cache writes only at zero cost with valid read counts',
  (price, cached, expected) => {
    const terminal = new PiTerminalEvidence('openai-completions', Number(price))
    terminal.observe({
      choices: [{ finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 31,
        prompt_tokens_details: { cached_tokens: cached },
        completion_tokens: 4,
      },
    })
    expect(terminal.finish('attempt', 'provider', 'account').buckets).toEqual(expected)
  },
)

it.each(['max_output_tokens', 'length'])(
  'translates incomplete Responses %s with its physical usage',
  (reason) => {
    const terminal = new PiTerminalEvidence('openai-responses', 0)
    terminal.observe({
      type: 'response.incomplete',
      response: {
        status: 'incomplete',
        incomplete_details: { reason },
        usage: {
          input_tokens: 31,
          input_tokens_details: { cached_tokens: 12 },
          output_tokens: 4,
          output_tokens_details: { reasoning_tokens: 2 },
        },
      },
    })
    const failed = { type: 'error', reason: 'error', error: { usage: {} } } as Parameters<
      typeof terminal.normalize
    >[0]
    expect(terminal.normalize(failed, false)).toMatchObject({
      type: 'done',
      reason: 'length',
      message: {
        stopReason: 'length',
        usage: { input: 19, cacheRead: 12, cacheWrite: 0, output: 4, reasoning: 2, totalTokens: 35 },
      },
    })
    expect(terminal.normalize(failed, true)).toBe(failed)
  },
)

it.each(['matching', 'conflicting', 'other response', 'missing id', 'second stop', 'extra trailer'] as const)(
  'checks a completion usage trailer against its terminal frame (%s)',
  (mode) => {
    const observer = new PiTerminalEvidence('openai-completions')
    const usage = { prompt_tokens: 31, completion_tokens: 4, total_tokens: 35 }
    const id = mode === 'missing id' ? undefined : 'completion-1'
    observer.observe({ id, model: 'fixture', choices: [{ index: 0, finish_reason: 'stop' }], usage })
    const trailer = {
      id: mode === 'other response' ? 'completion-2' : id,
      model: 'fixture',
      choices: mode === 'second stop' ? [{ index: 0, finish_reason: 'stop' }] : [],
      usage: mode === 'conflicting' ? { ...usage, prompt_tokens: 32 } : usage,
    }
    observer.observe(trailer)
    if (mode === 'extra trailer') observer.observe(trailer)
    const result = observer.finish('attempt', 'provider', 'account')
    expect(result.inputTotal).toBe(mode === 'matching' ? 31 : null)
    expect(result.output).toBe(mode === 'matching' ? 4 : null)
  },
)
