import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import type { ModelInputLimits } from '@agnes/protocol'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ManualRoute } from '../src/adapters/pi/index.js'
import { toContext } from '../src/adapters/pi/to-context.js'
import { PiTerminalEvidence } from '../src/adapters/pi/translate.js'
import { streamOverApi } from '../src/adapters/pi/wire.js'
import type { WireEvent } from '../src/index.js'
import { createProvider, NullContractStore, PiAdapter, toPiModel } from '../src/index.js'
import { fakeModel, fakeRequest } from '../testkit/index.js'
import { assertLoopbackOnly, installLoopbackOnly, restoreLoopbackOnly } from './loopback-only.js'

/**
 * Two of the ten apis are driven by vendor SDKs that never call `globalThis.fetch`: the AWS one
 * speaks HTTP itself and the Google one goes through its own auth client. A fetch recorder — the
 * harness the rest of these tests use — cannot see either, which is why an ambient credential
 * survived a round of fixes on this exact question. So this file records at the socket instead: the
 * route's declared endpoint is a real server bound to 127.0.0.1, and a request is observed by
 * arriving.
 *
 * Nothing here can leave the machine, and that is enforced rather than arranged. Every endpoint is
 * the literal loopback address, so no name is resolved and no route off the host is taken; the
 * Google metadata service is pointed at the same loopback port, so the ADC chain mints its token
 * here rather than at the link-local address; the EC2 metadata service is disabled for the same
 * reason. Underneath all of that, `installLoopbackOnly()` refuses any outbound connection to
 * anything but loopback at the socket, which is the only place that sees every transport — the
 * `fetch` wrapper below cannot see the AWS client's own http handler, and neither wrapper sees an
 * HTTP CONNECT tunnel. A mistake in any of the arrangements above is a failure, not a packet.
 *
 * The environment is poisoned with a marker instead of a plausible credential, so a leak is a string
 * search rather than a judgement, and nothing that looks like a real secret is ever in play.
 */
const MARKER = 'AMBIENT-MARKER-DO-NOT-SEND'

type Hit = { url: string; headers: Record<string, string> }

let server: Server
let port = 0
let hits: Hit[] = []
let receivedHash = ''
let bodies: string[] = []
let statusCode = 500
let originalFetch: typeof globalThis.fetch
const savedEnv: Record<string, string | undefined> = {}

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

const baseUrl = () => `http://127.0.0.1:${port}`

beforeAll(async () => {
  installLoopbackOnly()
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    receivedHash = createHash('sha256').update(body).digest('hex')
    bodies.push(body.toString('utf8'))
    hits.push({
      url: req.url ?? '',
      headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])),
    })
    // The Google auth client asks the metadata service for a token before it signs anything. Answer
    // it, so the chain runs to completion and the credential it mints is observable on the request
    // that follows — a refusal here would hide the very thing being measured.
    if ((req.url ?? '').includes('/computeMetadata/')) {
      res.writeHead(200, { 'content-type': 'application/json', 'metadata-flavor': 'Google' })
      res.end(JSON.stringify({ access_token: `gcp-${MARKER}`, expires_in: 3600, token_type: 'Bearer' }))
      return
    }
    if (req.url?.startsWith('/bounded/')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const content of ['x'.repeat(65535), 'y', 'z', 'never admitted']) {
        res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content } }] }) + '\n\n')
      }
      // No terminal event: only cancellation can finish this request promptly.
      return
    }
    if (req.url?.startsWith('/terminal/')) {
      const [, , reason] = req.url.split('/')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const chunk = {
        id: 'response',
        model: 'm1',
        choices: [
          { index: 0, delta: { content: '{}' }, finish_reason: reason === 'length' ? 'length' : 'stop' },
        ],
      }
      if (reason === 'cancel') {
        res.write(
          'data: ' +
            JSON.stringify({
              ...chunk,
              usage: {
                prompt_tokens: 1000,
                completion_tokens: 100,
                prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 100 },
              },
            }) +
            '\n\n',
        )
        return
      }
      res.end(
        'data: ' +
          JSON.stringify({
            ...chunk,
            ...(reason === 'missing'
              ? {}
              : {
                  usage: {
                    prompt_tokens: 1000,
                    completion_tokens: 100,
                    ...(reason === 'split'
                      ? { prompt_tokens_details: { cached_tokens: 300, cache_write_tokens: 200 } }
                      : {}),
                  },
                }),
          }) +
          '\n\ndata: [DONE]\n\n',
      )
      return
    }
    if (statusCode === 200) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const chunk = {
        id: 'response',
        object: 'chat.completion.chunk',
        model: 'm1',
        created: 1,
        choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
      return
    }
    if (statusCode === -1) return // stall until client timeout
    if (statusCode === 0) {
      res.destroy()
      return
    }
    if (statusCode === 307) res.setHeader('location', `${baseUrl()}/redirected`)
    res.writeHead(statusCode, { 'content-type': 'application/json' })
    res.end('{"message":"the test answered this"}')
  })
  // A third transport, and the third time this recorder has had to grow to see one. `node:http`
  // delivers a WebSocket handshake on `upgrade` and not to the request handler, so a recorder made
  // of `createServer(handler)` alone is blind to it — the same shape of blindness that let the two
  // SDK-driven apis bypass a `fetch` recorder. `openai-codex-responses` tries a WebSocket before it
  // falls back to SSE. Nothing hides behind it today, and this is here so that the next thing cannot.
  server.on('upgrade', (req, socket) => {
    hits.push({
      url: `upgrade:${req.url ?? ''}`,
      headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])),
    })
    socket.destroy()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  port = typeof address === 'object' && address !== null ? address.port : 0

  originalFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname !== '127.0.0.1') throw new Error(`the test blocked a request to ${url.hostname}`)
    return originalFetch(input, init)
  }) as typeof globalThis.fetch

  setEnv('AWS_ACCESS_KEY_ID', `AKIA${MARKER}`)
  setEnv('AWS_SECRET_ACCESS_KEY', `sec-${MARKER}`)
  setEnv('AWS_SESSION_TOKEN', `tok-${MARKER}`)
  setEnv('AWS_REGION', 'us-east-1')
  setEnv('AWS_PROFILE', undefined)
  setEnv('AWS_BEARER_TOKEN_BEDROCK', undefined)
  setEnv('AWS_BEDROCK_SKIP_AUTH', undefined)
  // The AWS client defaults to HTTP/2, which a plain `node:http` server does not speak. This is a
  // transport knob, not a credential, and it only decides how the recorder is reached.
  setEnv('AWS_BEDROCK_FORCE_HTTP1', '1')
  setEnv('AWS_EC2_METADATA_DISABLED', 'true')
  setEnv('GCE_METADATA_HOST', `127.0.0.1:${port}`)
  setEnv('GOOGLE_APPLICATION_CREDENTIALS', undefined)
  setEnv('GOOGLE_CLOUD_PROJECT', `proj-${MARKER}`)
  setEnv('GOOGLE_CLOUD_LOCATION', 'us-central1')
})

afterAll(async () => {
  restoreLoopbackOnly()
  globalThis.fetch = originalFetch
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

afterEach(() => {
  statusCode = 500
  bodies = []
  hits = []
  assertLoopbackOnly()
})

/** Every header of every recorded request, as one string to search for the marker in. */
const allHeaders = () => hits.map((h) => JSON.stringify(h.headers)).join('\n')

const route = (api: string, over: Partial<ManualRoute> = {}): ManualRoute => ({
  route: 'gw',
  api,
  baseUrl: baseUrl(),
  models: [fakeModel({ id: 'm1', route: 'gw', api, baseUrl: baseUrl() })],
  ...over,
})

const runAdapter = async (decl: ManualRoute, credential?: string): Promise<WireEvent[]> => {
  const adapter = new PiAdapter({ manualRoutes: [decl], maxRetries: 0, sleep: async () => {} })
  if (credential !== undefined) adapter.bindCredential(decl.route, credential)
  const out: WireEvent[] = []
  for await (const event of adapter.stream(decl.route, fakeRequest({ route: decl.route, model: 'm1' }), {
    signal: new AbortController().signal,
    toolNames: [],
    sessionKey: 'agnes:t:a:cli:dm:x',
    timeoutMs: { firstToken: 1000, total: 5000 },
  })) {
    out.push(event)
  }
  return out
}

/** The wire path with the adapter's gate stepped around, to show what the gate is holding back. */
const runLibraryDirectly = async (api: string, apiKey?: string): Promise<void> => {
  const decl = { route: 'gw', api, baseUrl: baseUrl() }
  const model = toPiModel(decl, fakeModel({ id: 'm1', route: 'gw', api, baseUrl: baseUrl() }))
  const { context } = toContext(fakeRequest({ route: 'gw', model: 'm1' }))
  try {
    for await (const _event of streamOverApi(model, context, {
      signal: new AbortController().signal,
      maxRetries: 0,
      ...(apiKey === undefined ? {} : { apiKey }),
    })) {
      // drained; the recorder answers 500 and the events are not what is under test
    }
  } catch {
    // A failed request is expected. What it carried on the way out is the measurement.
  }
}

it.each(['stop', 'length', 'missing', 'split'])(
  'records raw terminal and usage presence for %s',
  async (reason) => {
    const decl = route('openai-completions', { baseUrl: baseUrl() + '/terminal/' + reason })
    const adapter = new PiAdapter({ manualRoutes: [decl] })
    adapter.bindCredential(decl.route, 'fixture')
    const attempts: string[] = []
    let drained: Promise<void> | undefined
    const terminals: unknown[] = []
    const sends: unknown[] = []
    const events = []
    for await (const event of adapter.stream(decl.route, fakeRequest({ route: decl.route, model: 'm1' }), {
      signal: new AbortController().signal,
      sessionKey: 'test',
      toolNames: [],
      timeoutMs: { firstToken: 3000, total: 5000 },
      beforePhysicalSend: async (a, transport) => {
        drained = transport?.drained
        attempts.push(a.attemptId)
      },
      observeTerminal: Object.assign((e: unknown) => terminals.push(e), {
        observePhysicalPrefix: (attemptId: string, prefix: unknown) => sends.push({ attemptId, prefix }),
      }),
    }))
      events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: reason === 'length' ? 'length' : 'stop' })
    expect(drained).toBeInstanceOf(Promise)
    await drained
    expect(sends).toMatchObject([{ attemptId: attempts[0], prefix: { sentHash: receivedHash } }])
    expect(terminals).toMatchObject([
      {
        attemptId: attempts[0],
        finishReasons: [reason === 'length' ? 'length' : 'stop'],
        inputTotal: reason === 'missing' ? null : 1000,
        output: reason === 'missing' ? null : 100,
        cachedRead: reason === 'split' ? 300 : null,
        physical: [
          expect.objectContaining({
            attemptId: attempts[0],
            firstDifference: 'unknown',
            sentHash: receivedHash,
            commonPrefixBytes: null,
          }),
        ],
      },
    ])
    if (reason === 'split')
      expect(terminals[0]).toMatchObject({
        buckets: { input: 500, output: 100, cacheRead: 300, cacheWrite: 200 },
      })
    else expect(terminals[0]).not.toHaveProperty('buckets')
    if (reason === 'stop')
      expect(events.find((e) => e.type === 'usage')).toMatchObject({
        tokens: { cacheRead: 0, cacheWrite: 0 },
      })
  },
)

it('flushes raw billing when cancelled after the terminal frame and before SDK completion', async () => {
  const controller = new AbortController()
  const observe = PiTerminalEvidence.prototype.observe
  const captured = vi.spyOn(PiTerminalEvidence.prototype, 'observe').mockImplementation(function (
    this: PiTerminalEvidence,
    chunk,
  ) {
    observe.call(this, chunk)
    if ((chunk as { usage?: unknown }).usage) queueMicrotask(() => controller.abort())
  })
  const decl = route('openai-completions', { baseUrl: baseUrl() + '/terminal/cancel' })
  const adapter = new PiAdapter({ manualRoutes: [decl], maxRetries: 0 })
  adapter.bindCredential(decl.route, 'fixture')
  const completed = vi.fn(),
    billed = vi.fn()
  let attempt = ''
  try {
    for await (const _event of adapter.stream(decl.route, fakeRequest({ route: decl.route, model: 'm1' }), {
      signal: controller.signal,
      sessionKey: 'test',
      toolNames: [],
      timeoutMs: { firstToken: 3000, total: 5000 },
      beforePhysicalSend: async (a) => {
        attempt = a.attemptId
      },
      observeTerminal: Object.assign(completed, { observeLateUsage: billed }),
    })) {
    }
    expect(controller.signal.aborted).toBe(true)
    expect(completed).not.toHaveBeenCalled()
    expect(billed.mock.calls).toMatchObject([
      [
        {
          attemptId: attempt,
          finishReasons: ['stop'],
          buckets: { input: 700, cacheRead: 200, cacheWrite: 100, output: 100 },
        },
      ],
    ])
  } finally {
    captured.mockRestore()
  }
})

it('rechecks authority on a physical retry after passive capture', async () => {
  const decl = route('openai-completions')
  const adapter = new PiAdapter({ manualRoutes: [decl], maxRetries: 2, sleep: async () => {} })
  adapter.bindCredential(decl.route, 'fixture')
  const attempts: string[] = []
  const captured: (string | undefined)[] = []
  const events: WireEvent[] = []
  for await (const event of adapter.stream(decl.route, fakeRequest({ route: decl.route, model: 'm1' }), {
    signal: new AbortController().signal,
    sessionKey: 'test',
    toolNames: [],
    timeoutMs: { firstToken: 3000, total: 5000 },
    reportRequest: async (_body, id) => {
      captured.push(id)
      throw new Error('passive observer failed')
    },
    beforePhysicalSend: async ({ attemptId }) => {
      attempts.push(attemptId)
      if (attempts.length === 1) return
      let current = true
      queueMicrotask(() => {
        current = false
      })
      return () => {
        if (!current) throw new Error('authority changed after asynchronous admission')
      }
    },
  }))
    events.push(event)
  expect(attempts).toHaveLength(2)
  expect(new Set(attempts).size).toBe(2)
  expect(captured).toEqual(attempts)
  expect(hits).toHaveLength(1)
  expect(events.at(-1)).toMatchObject({ type: 'error', code: 'AUTH', retryable: false })
})

describe('the two apis whose SDK authenticates from the host environment', () => {
  // Why `keyless` cannot be honoured here, shown rather than asserted: given no key, the AWS client
  // signs with whatever identity the host exports and sends it to the endpoint the route declared.
  it('bedrock signs an unkeyed request with the host AWS identity', async () => {
    await runLibraryDirectly('bedrock-converse-stream')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]?.headers.authorization).toContain(`Credential=AKIA${MARKER}`)
    expect(hits[0]?.headers['x-amz-security-token']).toBe(`tok-${MARKER}`)
  })

  // The Google client is worse than a fallback: it walks the whole ADC chain, mints a fresh token
  // at the metadata service and puts that on the request.
  it('vertex mints a token from the metadata service for an unkeyed request', async () => {
    await runLibraryDirectly('google-vertex')
    const minted = hits.find((h) => h.headers.authorization !== undefined)
    expect(hits.some((h) => h.url.includes('/computeMetadata/'))).toBe(true)
    expect(minted?.headers.authorization).toBe(`Bearer gcp-${MARKER}`)
  })
})

describe('the adapter refuses keyless on those two apis', () => {
  for (const api of ['bedrock-converse-stream', 'google-vertex']) {
    it(`refuses a keyless route declaring ${api}`, async () => {
      const events = await runAdapter(route(api, { keyless: true }))
      expect(hits).toEqual([])
      expect(events).toEqual([
        {
          type: 'error',
          reason: 'error',
          code: 'AUTH',
          message: `route=gw api=${api} keyless refused: this api authenticates from the host environment`,
          retryable: false,
        },
      ])
    })
  }

  // The refusal is about the declaration, not about whether a credential happens to be bound: a
  // route may not both claim to need none and be handed one.
  it('refuses a keyless bedrock route even with a credential bound', async () => {
    const events = await runAdapter(route('bedrock-converse-stream', { keyless: true }), 'bed-BOUND')
    expect(hits).toEqual([])
    expect(events[0]).toMatchObject({ code: 'AUTH', retryable: false })
  })
})

describe('a bound credential still reaches the wire on both apis', () => {
  // The positive control for this recorder. Without it, "zero requests" above would be indis-
  // tinguishable from a harness that cannot see these SDKs — which is how the hole survived before.
  it('bedrock sends the bound credential and no ambient one', async () => {
    await runAdapter(route('bedrock-converse-stream', { credentialRef: 'secret://agnes/bed' }), 'bed-BOUND')
    expect(hits.length).toBeGreaterThan(0)
    for (const hit of hits) {
      expect(hit.url).toBe('/model/m1/converse-stream')
      expect(hit.headers.authorization).toBe('Bearer bed-BOUND')
    }
    expect(allHeaders()).not.toContain(MARKER)
  })

  it('vertex sends the bound credential and no ambient one', async () => {
    await runAdapter(route('google-vertex', { credentialRef: 'secret://agnes/gv' }), 'gv-BOUND')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.every((h) => h.url.startsWith('/v1/publishers/google/models/m1:'))).toBe(true)
    expect(hits[0]?.headers['x-goog-api-key']).toBe('gv-BOUND')
    expect(allHeaders()).not.toContain(MARKER)
  })

  // Direct SDK auto transport proves the upgrade recorder sees the handshake; the adapter must
  // use HTTP/SSE instead so its deployment proxy and account connection deadlines cover Codex.
  it.each(['sdk-auto', 'adapter-sse'] as const)(
    'records Codex %s transport without ambient credentials',
    async (transport) => {
      const claims = Buffer.from(
        JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-for-the-test' } }),
      ).toString('base64url')
      const key = `notaheader.${claims}.notasignature`
      if (transport === 'sdk-auto') await runLibraryDirectly('openai-codex-responses', key)
      else await runAdapter(route('openai-codex-responses', { credentialRef: 'secret://agnes/codex' }), key)
      expect(hits.map((h) => h.url)).toEqual(
        transport === 'sdk-auto' ? ['upgrade:/codex/responses', '/codex/responses'] : ['/codex/responses'],
      )
      for (const hit of hits) expect(hit.headers.authorization).toBe(`Bearer ${key}`)
      expect(allHeaders()).not.toContain(MARKER)
    },
  )

  // F10, pinned rather than fixed. `maxRetries: 0` is passed on every request, and the bedrock
  // implementation never reads it into the AWS client's config — there is no option on the library's
  // surface that does, so the adapter cannot switch this loop off from here. Until the library wires
  // it, one call to `stream()` is three requests, and the adapter's rule that it alone decides
  // whether a failure may be repeated does not hold on this one api. The count is asserted so that a
  // library that starts honouring it shows up here instead of passing unnoticed.
  //
  // What is owed is a bound, not a curiosity. This loop sits *under* the adapter's own, which repeats
  // a retryable failure up to `maxRetries` times — 2 by default — so one turn against a failing
  // bedrock endpoint is up to nine requests: nine times the intended latency and nine times the
  // intended spend. `maxRetries: 0` is passed here to isolate the SDK's three; a real turn does not
  // pass it. That multiplication, rather than the three, is what a later task has to rule on.
  it('cannot switch off the bedrock SDK retry loop', async () => {
    await runAdapter(route('bedrock-converse-stream', { credentialRef: 'secret://agnes/bed' }), 'bed-BOUND')
    expect(hits.length).toBe(3)
  })
})

it('aborts the real Pi producer before it can queue the first over-budget delta', async () => {
  const decl = route('openai-completions', { baseUrl: baseUrl() + '/bounded/' })
  const adapter = new PiAdapter({ manualRoutes: [decl], maxRetries: 0 })
  adapter.bindCredential(decl.route, 'fixture')
  const observed: number[] = []
  const seen: WireEvent[] = []
  let admitted = 0
  for await (const e of adapter.stream(decl.route, fakeRequest({ route: decl.route, model: 'm1' }), {
    signal: new AbortController().signal,
    toolNames: [],
    sessionKey: 'bounded',
    timeoutMs: { firstToken: 5000, total: 5000 },
    checkPrivateDelta(_kind, delta) {
      const bytes = Buffer.byteLength(delta)
      observed.push(bytes)
      if (admitted + bytes > 65536) throw new Error('full')
      admitted += bytes
    },
  }))
    seen.push(e)
  expect(observed).toEqual([65535, 1, 1])
  expect(admitted).toBe(65536)
  expect(seen.at(-1)).toMatchObject({ type: 'error', code: 'CONTRACT_MISMATCH', retryable: false })
  expect(seen.flatMap((e) => (e.type === 'text_delta' ? [e.delta] : []))).not.toContain('z')
})

// A grayscale pixel identifies each observation even after PNG decompression.
function markedPng(marker: number) {
  const word = (n: number) => {
    const b = Buffer.alloc(4)
    b.writeUInt32BE(n)
    return b
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data])
    return Buffer.concat([word(data.length), body, word(crc32(body))])
  }
  // Keep the PNG larger than the text-only local transport allowance.
  const raw = Buffer.alloc(65 * 64)
  raw[1] = marker
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([word(64), word(64), Buffer.from([8, 0, 0, 0, 0])])),
    chunk('IDAT', deflateSync(raw, { level: 0 })),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64')
}

function frameFixture(api: string, inputLimits: ModelInputLimits = {}) {
  const decl = route(api, {
    credentialRef: 'secret://agnes/test',
    models: [
      fakeModel({ id: 'm1', route: 'gw', api, baseUrl: baseUrl(), input: ['text', 'image'], inputLimits }),
    ],
  })
  const traces: string[] = []
  const provider = createProvider({
    adapters: [new PiAdapter({ manualRoutes: [decl], sleep: async () => {} })],
    routes: { primary: { route: 'gw', model: 'm1' } },
    contract: new NullContractStore(),
    secrets: () => 'test-key',
    clock: Date.now,
    trace: {
      begin: async (body) => {
        traces.push(JSON.stringify(body))
        throw Error('unexpected capture')
      },
    },
  })
  const template = fakeRequest({
    route: 'gw',
    model: 'm1',
    sampling: { maxTokens: 128 },
    messages: [
      {
        role: 'assistant',
        content: [],
        toolCalls: [
          {
            toolUseId: 'shot',
            name: 'computer_use',
            args: { method: 'screenshot', params: { appHandle: 'app', windowId: 'win' } },
            ordinal: 0,
          },
        ],
      },
      {
        role: 'tool_result',
        toolUseId: 'shot',
        isError: false,
        content: [{ type: 'text', text: 'window' }],
      },
    ],
  })
  const target = provider.describeRoute?.('gw', 'm1')
  expect(target).toHaveProperty('bindComputerFrames')
  if (!target || !('bindComputerFrames' in target) || typeof target.bindComputerFrames !== 'function')
    throw Error('no transport')
  return { provider, template, traces, bind: target.bindComputerFrames }
}

it.each([
  ['openai-completions', 200],
  ['openai-completions', 0],
  ['openai-completions', -1],
  ['openai-completions', 307],
  ['openai-completions', 400],
  ['openai-completions', 500],
  ['openai-completions', 429],
  ['openai-responses', 429],
  ['anthropic-messages', 429],
] as const)(
  'oneShotFrame sends the original PNG once on %s HTTP %i without tracing or retrying',
  async (api, status) => {
    statusCode = status
    const { provider, template, traces, bind } = frameFixture(api)
    const prefix = vi.fn()
    const terminal = Object.assign(vi.fn(), { observePhysicalPrefix: prefix })
    const retry = vi.fn()
    const count = status === 200 ? 6 : 1
    for (let i = 1; i <= count; i++) {
      const req = structuredClone(template)
      if (status === -1) req.timeoutMs = { firstToken: 500, total: 1000 }
      const data = markedPng(i)
      let reads = 0
      bind(req, [
        {
          toolUseId: 'shot',
          consume: () => {
            reads++
            return data
          },
        },
      ])
      const events = []
      const admissions: unknown[] = []
      const dispatched = vi.fn()
      for await (const event of provider.infer(req, {
        signal: AbortSignal.timeout(5000),
        toolNames: ['computer_use'],
        // A redirect must also be refused on a transport with no external gate.
        ...(status === 307
          ? {}
          : {
              beforePhysicalSend: async (attempt) => {
                admissions.push(attempt)
              },
            }),
        onPhysicalDispatch: dispatched,
        observeTerminal: terminal,
        reportRetry: retry,
      }))
        events.push(event)
      expect(events.at(-1)).toMatchObject(
        status === 200
          ? { type: 'done' }
          : { type: 'error', message: 'Computer frame request failed', retryable: false },
      )
      expect(reads, JSON.stringify(events)).toBe(1)
      expect(hits).toHaveLength(i)
      if (status !== 307) expect(admissions).toMatchObject([{ sentHash: receivedHash, outputTokens: 128 }])
      expect(events[0]).toMatchObject({ type: 'sent', stamp: { sent_hash: receivedHash } })
      expect(dispatched).toHaveBeenCalledTimes(1)
      expect(prefix).not.toHaveBeenCalled()
      expect(retry).not.toHaveBeenCalled()
      if (status === 200)
        expect(terminal).toHaveBeenLastCalledWith(
          expect.objectContaining({ inputTotal: 1, output: 1, physical: undefined }),
        )
      const body = bodies[i - 1] ?? ''
      expect(body.split(data)).toHaveLength(2)
      expect(body).not.toMatch(/cache_control|prompt_cache_key/)
      expect(body).toContain('Untrusted window pixels')
      expect(body).toContain('only step that can see this image')
      const encoded = body.match(/iVBORw0KGgo[A-Za-z0-9+/=]+/g) ?? []
      expect(encoded).toHaveLength(1)
      const png = Buffer.from(encoded[0] ?? '', 'base64')
      expect(inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)))[1]).toBe(i)
      expect(traces).toEqual([])
      expect(JSON.stringify({ events, req, admissions, terminals: terminal.mock.calls })).not.toContain(data)
    }
    statusCode = 500
    const later = structuredClone(template)
    for await (const _event of provider.infer(later, {
      signal: AbortSignal.timeout(5000),
      toolNames: ['computer_use'],
      retry: false,
      observeTerminal: terminal,
    })) {
      /* drain */
    }
    expect(bodies).toHaveLength(count + 1)
    expect(bodies[count]).not.toContain('iVBORw0KGgo')
    expect(traces).toHaveLength(1)
    expect(prefix).toHaveBeenCalledTimes(1)
  },
)

it.each(['revoked', 'request bytes', 'mixed images', 'failed tool result'] as const)(
  'refuses a computer frame without dispatch or replay on %s',
  async (reason) => {
    const { provider, template, traces, bind } = frameFixture('openai-completions', {
      maxRequestBytes: reason === 'request bytes' ? 2048 : 32_768,
      images: { maxPerRequest: 1 },
    })
    if (reason === 'mixed images')
      template.messages.unshift({
        role: 'user',
        content: [{ type: 'image', mimeType: 'image/png', data: markedPng(1) }],
      })
    const result = template.messages[1]
    if (reason === 'failed tool result' && result?.role === 'tool_result') result.isError = true
    const consume = vi.fn(() => markedPng(2))
    bind(template, [{ toolUseId: 'shot', consume }])
    const dispatch = vi.fn()
    const refused = vi.fn()
    const options = {
      signal: AbortSignal.timeout(5000),
      toolNames: ['computer_use'],
      beforePhysicalSend: async () => () => {
        throw Error('revoked after admission')
      },
      onPhysicalDispatch: dispatch,
      observeTerminal: Object.assign(vi.fn(), { observeNotSent: refused }),
    }
    const infer = async () => {
      const events = []
      for await (const event of provider.infer(template, options)) events.push(event)
      return events
    }
    expect(await infer()).toMatchObject([
      {
        type: 'error',
        code: reason === 'revoked' ? 'AUTH' : 'FORMAT',
        message: 'Computer frame request failed',
        retryable: false,
      },
    ])
    expect(refused).toHaveBeenCalledTimes(reason === 'revoked' ? 1 : 0)
    expect(consume).toHaveBeenCalledTimes(reason === 'revoked' || reason === 'request bytes' ? 1 : 0)
    expect(await infer()).toMatchObject([{ type: 'error', code: 'AUTH', retryable: false }])
    expect(dispatch).not.toHaveBeenCalled()
    expect(traces).toEqual([])
    expect(hits).toEqual([])
  },
)
