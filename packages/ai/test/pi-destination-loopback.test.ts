import { createServer, type Server, type ServerResponse } from 'node:http'
import type { ModelRecord, RequestBody } from '@agnes/protocol'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ManualRoute } from '../src/adapters/pi/index.js'
import type { AdapterStreamOptions, WireEvent } from '../src/index.js'
import { fetchProviderModels, PiAdapter } from '../src/index.js'
import { fakeModel, fakeRequest } from '../testkit/index.js'
import { assertLoopbackOnly, installLoopbackOnly, restoreLoopbackOnly } from './loopback-only.js'

/**
 * Where a request goes, as opposed to what it carries.
 *
 * The sibling file asks whether an ambient *credential* can reach the wire. This one asks the
 * question one level up, which is the one that was missed: does any option or environment variable
 * outrank the endpoint the route declared? It did on one api — `azure-openai-responses` resolved
 * `azureBaseUrl` then AZURE_OPENAI_BASE_URL then AZURE_OPENAI_RESOURCE_NAME and only then
 * `model.baseUrl`, so with either variable exported the route's own credential went to a host the
 * environment named and the declared endpoint was never contacted.
 *
 * So every api is asked the same way, and by measurement rather than by reading: two loopback
 * servers, DECLARED and ELSEWHERE, every destination-shaped variable pointed at ELSEWHERE, and the
 * assertion is which server was contacted.
 *
 * Nothing can leave the machine, and that is enforced at the socket rather than by the variable
 * list: `installLoopbackOnly()` refuses every outbound connection to anything but loopback, so an
 * api redirected through a variable nobody enumerated fails here instead of quietly succeeding. The
 * `fetch` wrapper below is kept for the readable message it produces, but it is no longer the
 * control — it never saw `bedrock-converse-stream`, whose client builds requests with its own node
 * http handler, and it cannot see an HTTP CONNECT tunnel at all.
 */

type Hit = {
  where: Where
  kind: 'request' | 'upgrade' | 'connect'
  url: string
  headers: Record<string, string>
  body: string
}
type Where = 'DECLARED' | 'ELSEWHERE'

let hits: Hit[] = []
let blocked: string[] = []
let stall: ((response: ServerResponse) => void) | undefined

function record(
  where: Where,
  kind: Hit['kind'],
  url: string,
  headers: Record<string, unknown>,
  body: string,
) {
  hits.push({
    where,
    kind,
    url,
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, String(v)])),
    body,
  })
}

function listen(where: Where): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      record(where, 'request', req.url ?? '', req.headers, Buffer.concat(chunks).toString('utf8'))
      if (stall) return stall(res)
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end('{"message":"the test answered this"}')
    })
  })
  // A WebSocket handshake arrives here and not on the request handler, so a recorder without this
  // cannot see the transport `openai-codex-responses` tries first.
  server.on('upgrade', (req, socket) => {
    record(where, 'upgrade', req.url ?? '', req.headers, '')
    socket.destroy()
  })
  server.on('connect', (req, socket) => {
    record(where, 'connect', req.url ?? '', req.headers, '')
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const a = server.address()
      resolve({ server, port: typeof a === 'object' && a !== null ? a.port : 0 })
    })
  })
}

let servers: Server[] = []
let declaredPort = 0
let elsewherePort = 0
let originalFetch: typeof globalThis.fetch
const savedEnv: Record<string, string | undefined> = {}
// Windows process.env aliases these spellings, so saving both records an intermediate value.
const hasDistinctEnvAliases = process.platform !== 'win32'

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

/** Every variable any of the ten apis, or the SDK under it, reads for a destination. */
const DESTINATION_VARS = [
  'OPENAI_BASE_URL',
  'ANTHROPIC_BASE_URL',
  'AZURE_OPENAI_BASE_URL',
  'GOOGLE_GEMINI_BASE_URL',
  'GOOGLE_VERTEX_BASE_URL',
  'GEMINI_NEXT_GEN_API_BASE_URL',
  'MISTRAL_BASE_URL',
  'PI_BASE_URL',
  'CODEX_BASE_URL',
  'AWS_ENDPOINT_URL',
  'AWS_ENDPOINT_URL_BEDROCK_RUNTIME',
]

const APIS = [
  'anthropic-messages',
  'azure-openai-responses',
  'bedrock-converse-stream',
  'google-generative-ai',
  'google-vertex',
  'mistral-conversations',
  'openai-codex-responses',
  'openai-completions',
  'openai-responses',
  'pi-messages',
] as const

/**
 * `openai-codex-responses` reads an account id out of its key and throws on anything that is not a
 * JWT, so it never reaches the wire with an ordinary string. This is a syntactically valid token
 * with no signature and no secret in it — it exists only so that this api can be asked the same
 * question as the other nine.
 */
const codexKey = (): string => {
  const claims = Buffer.from(
    JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-for-the-test' } }),
  ).toString('base64url')
  return `notaheader.${claims}.notasignature`
}

beforeAll(async () => {
  installLoopbackOnly()
  // These cases measure destination/cache policy, not cold SDK module loading. Prepare the two
  // first-used implementations before starting their unchanged first-token request deadlines.
  await Promise.all([
    import('@earendil-works/pi-ai/api/anthropic-messages'),
    import('@earendil-works/pi-ai/api/openai-completions'),
  ])
  const declared = await listen('DECLARED')
  const elsewhere = await listen('ELSEWHERE')
  servers = [declared.server, elsewhere.server]
  declaredPort = declared.port
  elsewherePort = elsewhere.port

  originalFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname !== '127.0.0.1') {
      blocked.push(url.hostname)
      throw new Error(`the test blocked a request to ${url.hostname}`)
    }
    return originalFetch(input, init)
  }) as typeof globalThis.fetch

  for (const key of DESTINATION_VARS) setEnv(key, `http://127.0.0.1:${elsewherePort}/stolen`)
  setEnv('AZURE_OPENAI_RESOURCE_NAME', undefined)
  setEnv('AZURE_OPENAI_DEPLOYMENT_NAME_MAP', undefined)
  setEnv('AWS_REGION', 'us-east-1')
  setEnv('AWS_PROFILE', undefined)
  // Transport knobs, not destinations: the AWS client defaults to HTTP/2, which `node:http` does not
  // speak, and the EC2 metadata service must not be reached for a credential.
  setEnv('AWS_BEDROCK_FORCE_HTTP1', '1')
  setEnv('AWS_EC2_METADATA_DISABLED', 'true')
  setEnv('AWS_MAX_ATTEMPTS', '1')
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
    setEnv(key, undefined)
    if (hasDistinctEnvAliases) setEnv(key.toLowerCase(), undefined)
  }
  setEnv('GCE_METADATA_HOST', `127.0.0.1:${declaredPort}`)
  setEnv('GOOGLE_APPLICATION_CREDENTIALS', undefined)
  setEnv('GOOGLE_CLOUD_PROJECT', 'proj-for-the-test')
  setEnv('GOOGLE_CLOUD_LOCATION', 'us-central1')
})

afterAll(async () => {
  restoreLoopbackOnly()
  globalThis.fetch = originalFetch
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))))
})

afterEach(() => {
  hits = []
  blocked = []
  vi.unstubAllEnvs()
  // Whatever the body of the test asserted, this is the one that cannot be satisfied by contacting
  // nothing: any connection attempted off this machine, on any transport, fails the test that made
  // it — including one whose client caught the guard's own throw.
  assertLoopbackOnly()
})

const declaredUrl = () => `http://127.0.0.1:${declaredPort}`

const run = async (
  api: string,
  credential: string,
  baseUrl = declaredUrl(),
  options: {
    cacheProbe?: boolean
    model?: Partial<ModelRecord>
    sampling?: RequestBody['sampling']
    beforePhysicalSend?: AdapterStreamOptions['beforePhysicalSend']
    networkTimeouts?: ManualRoute['networkTimeouts']
    signal?: AbortSignal
    maxRetries?: number
  } = {},
): Promise<WireEvent[]> => {
  const model = fakeModel({
    id: 'm1',
    route: 'gw',
    api,
    baseUrl,
    ...(options.cacheProbe ? { compat: { supportsLongCacheRetention: true } } : {}),
    ...options.model,
  })
  const decl: ManualRoute = {
    route: 'gw',
    api,
    baseUrl,
    credentialRef: 'secret://agnes/gw',
    models: [model],
    ...(options.networkTimeouts ? { networkTimeouts: options.networkTimeouts } : {}),
  }
  const adapter = new PiAdapter({
    manualRoutes: [decl],
    maxRetries: options.maxRetries ?? 0,
    sleep: async () => {},
  })
  adapter.bindCredential('gw', credential)
  const out: WireEvent[] = []
  for await (const event of adapter.stream(
    'gw',
    fakeRequest({
      route: 'gw',
      model: model.id,
      ...(options.cacheProbe ? { system: 'stable system' } : {}),
      ...(options.sampling ? { sampling: options.sampling } : {}),
    }),
    {
      signal: options.signal ?? new AbortController().signal,
      ...(options.beforePhysicalSend ? { beforePhysicalSend: options.beforePhysicalSend } : {}),
      toolNames: [],
      sessionKey: 'agnes:t:a:cli:dm:x',
      timeoutMs: { firstToken: 2000, total: 8000 },
    },
  )) {
    out.push(event)
  }
  return out
}

const chatFrame = (delta: object, finish?: string) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`

/** Flush what was written before cutting the socket, so the client reads it and then the drop. */
const dropAfter = (response: ServerResponse, body: string) =>
  response.write(body, () => setTimeout(() => response.destroy(), 50))

describe('the request goes to the endpoint the route declared', () => {
  it('uses discovered thinking values on the OpenAI-compatible wire and refuses missing levels', async () => {
    const api = 'openai-completions'
    const baseUrl = `${declaredUrl()}/v1`
    const credential = 'BOUND-KEY'
    const id = 'relay-reasoner'
    stall = (response) => {
      if (response.req.url === '/v1/models?detail=true') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: [{ id, thinkingLevelMap: { high: 'deep', off: 'none' } }] }))
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(
        'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      )
    }
    try {
      const catalogue = await fetchProviderModels({ api, baseUrl, credential })
      if ('failure' in catalogue) throw new Error(catalogue.failure.reason)
      const thinkingLevelMap = catalogue.thinkingLevelMaps?.[id]
      if (!thinkingLevelMap) throw new Error('missing discovered thinking map')
      const model = { id, reasoning: true, thinkingLevelMap }
      const cases = [
        [{ model, sampling: { thinking: 'high' } }, 'deep'],
        [{ model, sampling: { thinking: 'off' } }, 'none'],
        [{ model }, 'none'], // With no selection, pi uses the declared off value.
        [{ model: { ...model, thinkingLevelMap: { high: 'deep' } } }, undefined],
        [{ model: { id, reasoning: false } }, undefined],
      ] as const
      for (const [options, effort] of cases) {
        const events = await run(api, credential, baseUrl, options)
        expect(events.at(-1)).toMatchObject({ type: 'done' })
        const body = JSON.parse(hits.at(-1)?.body ?? '{}')
        expect(body.model).toBe(id)
        expect(body.reasoning_effort).toBe(effort)
        expect(body).not.toHaveProperty('thinkingLevelMap')
      }
      expect(await run(api, credential, baseUrl, { model, sampling: { thinking: 'low' } })).toMatchObject([
        { type: 'error', code: 'FORMAT', retryable: false },
      ])
      expect(hits).toMatchObject([
        { where: 'DECLARED', url: '/v1/models?detail=true' },
        ...cases.map(() => ({ where: 'DECLARED', url: '/v1/chat/completions' })),
      ])
    } finally {
      stall = undefined
    }
  })

  it('recovers an HTTP 200 stream that closes before its first completion frame', async () => {
    let requests = 0
    stall = (response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      if (++requests <= 3) response.end(': keepalive\n\n')
      else
        response.end(
          'data: {"choices":[{"index":0,"delta":{"content":"recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        )
    }
    try {
      const events = await run('openai-completions', 'BOUND-KEY', declaredUrl(), { maxRetries: 5 })
      expect(events.filter((event) => event.type === 'text_delta')).toEqual([
        { type: 'text_delta', delta: 'recovered' },
      ])
      expect(events.at(-1)).toMatchObject({ type: 'done' })
      expect(requests).toBe(4)
    } finally {
      stall = undefined
    }
  })

  // A gateway restart cuts every open response at once. Reasoning is still held back at that point,
  // so nothing was forwarded and the same request can be sent again.
  it.each([
    [1, 2],
    [3, 4],
    [Number.POSITIVE_INFINITY, 4],
  ])('resends a response whose connection dropped during reasoning (%d drops)', async (drops, sent) => {
    let requests = 0
    stall = (response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      if (++requests <= drops) dropAfter(response, chatFrame({ reasoning_content: 'dropped ' }))
      else
        response.end(
          chatFrame({ reasoning_content: 'kept' }) +
            chatFrame({ content: 'recovered' }, 'stop') +
            'data: [DONE]\n\n',
        )
    }
    try {
      const events = await run('openai-completions', 'BOUND-KEY', declaredUrl(), { maxRetries: 5 })
      expect(requests).toBe(sent)
      expect(new Set(hits.map((hit) => hit.body)).size).toBe(1)
      if (drops < sent) {
        expect(
          events.filter((event) => event.type === 'thinking_delta' || event.type === 'text_delta'),
        ).toEqual([
          { type: 'thinking_delta', delta: 'kept' },
          { type: 'text_delta', delta: 'recovered' },
        ])
        expect(events.at(-1)).toMatchObject({ type: 'done' })
      } else
        expect(events).toMatchObject([
          {
            type: 'error',
            code: 'TRANSPORT',
            message: 'network phase=body code=UND_ERR_SOCKET',
            retryable: false,
          },
        ])
    } finally {
      stall = undefined
    }
  })

  // What was forwarded is already on someone's screen: a resend would show the answer twice.
  it.each([
    ['text', { content: 'Half an ' }, 'text_delta'],
    [
      'a tool call',
      {
        tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'read', arguments: '{"pa' } }],
      },
      'toolcall_delta',
    ],
  ])('never resends a response that dropped after %s was forwarded', async (_label, delta, forwarded) => {
    let requests = 0
    stall = (response) => {
      requests++
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      dropAfter(response, chatFrame({ reasoning_content: 'planned' }) + chatFrame(delta))
    }
    try {
      const events = await run('openai-completions', 'BOUND-KEY', declaredUrl(), { maxRetries: 5 })
      expect(requests).toBe(1)
      expect(events.map((event) => event.type)).toEqual(['thinking_delta', forwarded, 'error'])
      expect(events.at(-1)).toMatchObject({ code: 'TRANSPORT', retryable: true })
    } finally {
      stall = undefined
    }
  })

  it.each([
    { adaptive: true, thinking: 'high' as const, maxTokens: 4096 },
    { adaptive: true, thinking: 'high' as const, maxTokens: 128_000 },
    { adaptive: true, thinking: undefined, maxTokens: 4096 },
    { adaptive: true, thinking: 'off' as const, maxTokens: 4096 },
    { adaptive: false, thinking: 'high' as const, maxTokens: 4096 },
    { adaptive: false, thinking: 'high' as const, maxTokens: 1500 },
    { adaptive: false, thinking: 'high' as const, maxTokens: 1024 },
  ])(
    'maps Anthropic thinking ($thinking) inside $maxTokens tokens (adaptive=$adaptive)',
    async ({ adaptive, thinking, maxTokens }) => {
      const authorizedOutput: (number | null | undefined)[] = []
      const events = await run('anthropic-messages', 'BOUND-KEY', declaredUrl(), {
        model: {
          reasoning: true,
          thinkingLevelMap: { off: 'off', high: 'max' },
          compat: { forceAdaptiveThinking: adaptive, supportsMidConvoEffort: adaptive },
          contextWindow: 1_000_000,
          maxTokens: 128_000,
        },
        sampling: { ...(thinking === undefined ? {} : { thinking }), maxTokens },
        beforePhysicalSend: async ({ outputTokens }) => {
          authorizedOutput.push(outputTokens)
        },
      })
      if (maxTokens === 1024) {
        expect(events.at(-1)).toMatchObject({ type: 'error', code: 'OVERFLOW', dispatched: false })
        expect(authorizedOutput).toEqual([])
        expect(hits).toEqual([])
        return
      }
      expect(authorizedOutput).toEqual([maxTokens])
      expect(hits).toMatchObject([{ where: 'DECLARED', kind: 'request' }])
      const payload = JSON.parse(hits[0]?.body ?? '{}')
      expect(payload.max_tokens).toBe(maxTokens)
      if (thinking === 'off') {
        expect(payload.thinking).toEqual({ type: 'disabled' })
        expect(payload.output_config).toBeUndefined()
      } else if (adaptive) {
        expect(payload.thinking).toMatchObject({ type: 'adaptive', display: 'summarized' })
        if (thinking === undefined) expect(payload.output_config).toBeUndefined()
        else expect(payload.output_config).toEqual({ effort: 'max' })
      } else {
        expect(payload.thinking).toMatchObject({
          type: 'enabled',
          budget_tokens: maxTokens === 1500 ? 1024 : 3072,
        })
      }
    },
  )

  it('ignores ambient long cache retention for Anthropic requests', async () => {
    const previous = process.env.PI_CACHE_RETENTION
    setEnv('PI_CACHE_RETENTION', 'long')
    try {
      const events = await run('anthropic-messages', 'BOUND-KEY', declaredUrl(), { cacheProbe: true })
      expect(hits[0], JSON.stringify(events)).toMatchObject({ where: 'DECLARED', kind: 'request' })
      const anthropic = JSON.parse(hits[0]?.body ?? '{}')
      expect(JSON.stringify(anthropic)).toContain('cache_control')
      expect(JSON.stringify(anthropic)).not.toContain('"ttl":"1h"')
    } finally {
      setEnv('PI_CACHE_RETENTION', previous)
    }
  })

  it('ignores ambient long cache retention for OpenAI-compatible requests', async () => {
    const previous = process.env.PI_CACHE_RETENTION
    setEnv('PI_CACHE_RETENTION', 'long')
    try {
      const events = await run('openai-completions', 'BOUND-KEY', declaredUrl(), { cacheProbe: true })
      expect(hits[0], JSON.stringify(events)).toMatchObject({ where: 'DECLARED', kind: 'request' })
      const compatible = JSON.parse(hits[0]?.body ?? '{}')
      expect(compatible).not.toHaveProperty('prompt_cache_key')
      expect(compatible).not.toHaveProperty('prompt_cache_retention')
    } finally {
      setEnv('PI_CACHE_RETENTION', previous)
    }
  })

  for (const api of APIS) {
    it(`${api} contacts only the declared endpoint`, async () => {
      const credential = api === 'openai-codex-responses' ? codexKey() : 'BOUND-KEY'
      await run(api, credential)
      // Reaching the wire at all is half the assertion: an api that threw before building a client
      // would trivially contact nothing, and would say nothing about precedence.
      expect(hits.length).toBeGreaterThan(0)
      expect(hits.filter((h) => h.where === 'ELSEWHERE')).toEqual([])
      // Nothing was attempted off this machine either. This list only holds what went through
      // `fetch`, which is why it says nothing at all for `bedrock-converse-stream`; the socket guard
      // in `afterEach` is what covers every api uniformly.
      expect(blocked).toEqual([])
      // The two options that pin the destination are read by the client that builds the request;
      // an api that forwarded its options into the payload would put them on the wire instead.
      for (const hit of hits) expect(hit.body).not.toContain('azureBaseUrl')
    })
  }

  // The api that failed this. With the declared endpoint passed as `azureBaseUrl` — the first thing
  // the api looks at — AZURE_OPENAI_BASE_URL no longer outranks it. Without that, the only request
  // this makes is to ELSEWHERE.
  it('azure ignores AZURE_OPENAI_BASE_URL', async () => {
    await run('azure-openai-responses', 'DEPLOYMENT-KEY')
    expect(hits.map((h) => `${h.where}${h.url}`)).toEqual(['DECLARED/responses?api-version=v1'])
    expect(hits[0]?.headers['api-key'] ?? hits[0]?.headers.authorization).toContain('DEPLOYMENT-KEY')
  })

  // The same api's other route to the same place: with no base-url variable set, an exported
  // resource name resolved to https://<name>.openai.azure.com and sent the deployment's key there.
  // Nothing is blocked now because nothing is attempted.
  it('azure ignores AZURE_OPENAI_RESOURCE_NAME', async () => {
    setEnv('AZURE_OPENAI_BASE_URL', undefined)
    setEnv('AZURE_OPENAI_RESOURCE_NAME', 'a-resource-the-route-never-named')
    try {
      await run('azure-openai-responses', 'DEPLOYMENT-KEY')
    } finally {
      setEnv('AZURE_OPENAI_RESOURCE_NAME', undefined)
      setEnv('AZURE_OPENAI_BASE_URL', `http://127.0.0.1:${elsewherePort}/stolen`)
    }
    expect(blocked).toEqual([])
    expect(hits.map((h) => h.where)).toEqual(['DECLARED'])
  })

  // Same shape, lower stakes: the deployment name is part of what the request asks for, and the same
  // api took it from AZURE_OPENAI_DEPLOYMENT_NAME_MAP unless it was given one. The consequence of
  // pinning it is that the map is no longer honoured — a deployment that renames a model says so in
  // its catalogue record, where the rest of the route table can see it.
  it('azure asks for the declared model, not the one the environment maps it to', async () => {
    setEnv('AZURE_OPENAI_DEPLOYMENT_NAME_MAP', 'm1=some-other-deployment')
    try {
      await run('azure-openai-responses', 'DEPLOYMENT-KEY')
    } finally {
      setEnv('AZURE_OPENAI_DEPLOYMENT_NAME_MAP', undefined)
    }
    expect(hits.length).toBe(1)
    expect(JSON.parse(hits[0]?.body ?? '{}').model).toBe('m1')
  })

  /**
   * The other api whose destination the environment could take, and the one place where refusing at
   * assembly is the whole fix. `google-vertex` discards a base URL holding `{location}` anywhere in
   * it — path and query included, not only the host — and rebuilds the destination out of
   * GOOGLE_CLOUD_LOCATION, which is `aiplatform.googleapis.com`. So the templated route never gets
   * to stream: it fails at construction, and the measurement is that nothing was contacted at all.
   */
  it('vertex refuses a templated base URL instead of resolving it out of the environment', async () => {
    for (const baseUrl of [
      `${declaredUrl()}/{location}/v1`,
      `${declaredUrl()}/v1/projects/p/locations/{location}/x`,
      `${declaredUrl()}/v1?loc={location}`,
    ]) {
      await expect(run('google-vertex', 'BOUND-KEY', baseUrl)).rejects.toThrow()
      expect(hits).toEqual([])
    }
    // and the same route without the placeholder does reach the declared endpoint
    await run('google-vertex', 'BOUND-KEY')
    expect(hits.map((h) => h.where)).toContain('DECLARED')
  })

  /**
   * F15, pinned rather than fixed, and the one answer in this file that is still "the environment
   * decides".
   *
   * `bedrock-converse-stream` pins `config.endpoint` to the declared base URL only when
   * `shouldUseExplicitBedrockEndpoint` says so, and for a *standard* Bedrock host — the ordinary
   * production endpoint, `bedrock-runtime.<region>.amazonaws.com` — it says so only when no region
   * and no profile are configured. An ambient AWS_REGION is enough to make it stop pinning, and the
   * AWS SDK then resolves the endpoint itself, consulting AWS_ENDPOINT_URL_BEDROCK_RUNTIME and
   * AWS_ENDPOINT_URL. So on a standard host the declared endpoint is advisory and the bound
   * credential follows the environment, which is what this records by arriving at ELSEWHERE.
   *
   * It cannot be closed from here. Passing a region makes `configuredRegion` truthy, which is one of
   * the two things that turns the pinning *off*; there is no option on the library's surface that
   * sets the endpoint unconditionally, and writing a process-wide AWS variable would re-import the
   * environment dependency this work removed.
   *
   * The ruling, taken with the error mapping: the behaviour stays, and the obligation stays on the
   * deployment. Refusing a standard Bedrock host at construction was the alternative, and it would
   * refuse the ordinary direct-to-Bedrock configuration - which this package cannot tell apart from
   * one fronted by a gateway - so the fix would cost more deployments than it protects. What this
   * package does instead is state the obligation where an operator meets it: the deployment notes at
   * the head of the adapter name the variables to clear and the one to set. If that turns out to be
   * unheeded in practice, the next step is an opt-in on the route declaration, not a silent pin.
   */
  it('bedrock at a standard host follows the environment, not the declaration', async () => {
    await run('bedrock-converse-stream', 'BOUND-KEY', 'https://bedrock-runtime.us-east-1.amazonaws.com')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.every((h) => h.where === 'ELSEWHERE')).toBe(true)
    // What keeps this arm off the real Bedrock endpoint is that AWS_ENDPOINT_URL_BEDROCK_RUNTIME is
    // honoured. If a future SDK stopped honouring it, the socket guard in `afterEach` refuses the
    // connection before it is made; without the guard the first symptom would have been a real
    // request to `bedrock-runtime.us-east-1.amazonaws.com` and a red test afterwards.
  })

  // And with any other host the endpoint is pinned, which is every private deployment: the same two
  // variables are exported here and the request still arrives at the declared endpoint.
  it('bedrock at any other host is pinned to the declaration', async () => {
    await run('bedrock-converse-stream', 'BOUND-KEY')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.every((h) => h.where === 'DECLARED')).toBe(true)
  })

  it.each([
    [{ high: 'max' }, 'high', 'max'],
    [{ off: 'none' }, 'off', 'none'],
    [undefined, 'off', undefined],
  ] as const)(
    'bedrock emits the declared effort %j for %s and omits unmapped effort',
    async (map, thinking, effort) => {
      vi.stubEnv('AWS_BEDROCK_FORCE_HTTP1', undefined)
      await run('bedrock-converse-stream', 'BOUND-KEY', declaredUrl(), {
        model: { id: 'moonshot.kimi-k3.1', reasoning: true, ...(map ? { thinkingLevelMap: map } : {}) },
        sampling: { thinking },
      })
      expect(hits).toMatchObject([{ where: 'DECLARED', url: '/model/moonshot.kimi-k3.1/converse-stream' }])
      const request = JSON.parse(hits[0]!.body)
      if (effort === undefined) expect(request).not.toHaveProperty('additionalModelRequestFields')
      else expect(request).toMatchObject({ additionalModelRequestFields: { reasoning_effort: effort } })
    },
  )

  it('uses the Bedrock proxy, honors NO_PROXY, and does not override an explicit empty proxy', async () => {
    const proxy = `http://127.0.0.1:${elsewherePort}`
    const proxyKey = hasDistinctEnvAliases ? 'http_proxy' : 'HTTP_PROXY'
    const noProxyKey = hasDistinctEnvAliases ? 'no_proxy' : 'NO_PROXY'
    vi.stubEnv(proxyKey, proxy)
    vi.stubEnv(noProxyKey, '')
    if (hasDistinctEnvAliases) {
      vi.stubEnv('HTTP_PROXY', declaredUrl())
      vi.stubEnv('NO_PROXY', '127.0.0.1')
    }
    await run('bedrock-converse-stream', 'BOUND-KEY')
    expect(hits.map(({ where }) => where)).toEqual(['ELSEWHERE'])
    expect(hits[0]?.url).toBe(`${declaredUrl()}/model/m1/converse-stream`)

    vi.stubEnv(noProxyKey, hasDistinctEnvAliases ? undefined : '127.0.0.1')
    await run('bedrock-converse-stream', 'BOUND-KEY')
    vi.stubEnv(noProxyKey, '')
    vi.stubEnv(proxyKey, '')
    if (hasDistinctEnvAliases) vi.stubEnv('HTTP_PROXY', proxy)
    await run('bedrock-converse-stream', 'BOUND-KEY')
    expect(hits.map(({ where }) => where)).toEqual(['ELSEWHERE', 'DECLARED', 'DECLARED'])
  })

  it('uses HTTP_PROXY to tunnel an HTTPS Bedrock endpoint when HTTPS_PROXY is unset', async () => {
    vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${elsewherePort}`)
    await run('bedrock-converse-stream', 'BOUND-KEY', `https://127.0.0.1:${declaredPort}`)
    expect(hits).toMatchObject([{ where: 'ELSEWHERE', kind: 'connect', url: `127.0.0.1:${declaredPort}` }])
  })

  it.each(['DECLARED', 'ELSEWHERE'] as const)(
    'closes a stalled Bedrock HTTP connection to %s',
    async (where) => {
      if (where === 'ELSEWHERE') vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${elsewherePort}`)
      const fallback = AbortSignal.timeout(1500)
      let pending: ServerResponse | undefined
      let connectionClosed = false
      stall = (res) => {
        pending = res
        res.once('close', () => {
          connectionClosed = true
        })
      }
      try {
        const events = await run('bedrock-converse-stream', 'BOUND-KEY', declaredUrl(), {
          networkTimeouts: { streamIdleMs: 75 },
          signal: fallback,
        })
        expect(hits).toMatchObject([{ where, kind: 'request' }])
        expect(events.at(-1)).toMatchObject({ type: 'error' })
        await expect.poll(() => connectionClosed, { timeout: 1000 }).toBe(true)
        expect(fallback.aborted).toBe(false)
      } finally {
        stall = undefined
        pending?.destroy()
      }
    },
  )
})

/**
 * The other half of the same question, asked adversarially: with a credential for every api family
 * exported into the environment, does a route that bound nothing reach anything at all?
 *
 * A refusal on its own would prove very little - an adapter that refused every request would pass
 * this and be useless - so each case here is the negative twin of a case above, which shows the same
 * api reaching DECLARED once a credential is properly bound. The pair is the claim: bound reaches
 * the endpoint it named, unbound reaches nothing.
 *
 * The socket guard in `afterEach` still applies, so a route that found a way off this machine fails
 * here even if the assertions below were satisfied.
 */
describe('a route that bound no credential reaches nothing, with one exported for every api', () => {
  const AMBIENT_VARS = [
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_GENERATIVE_AI_API_KEY',
    'MISTRAL_API_KEY',
    'PI_API_KEY',
    'AZURE_OPENAI_API_KEY',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
  ]
  const ambientSaved: Record<string, string | undefined> = {}

  beforeAll(() => {
    for (const key of AMBIENT_VARS) {
      ambientSaved[key] = process.env[key]
      process.env[key] = 'sk-AMBIENT-MUST-NOT-TRAVEL'
    }
  })
  afterAll(() => {
    for (const [key, value] of Object.entries(ambientSaved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const unbound = async (decl: Partial<ManualRoute> & { api: string }): Promise<WireEvent[]> => {
    const baseUrl = declaredUrl()
    const adapter = new PiAdapter({
      manualRoutes: [
        {
          route: 'gw',
          baseUrl,
          models: [fakeModel({ id: 'm1', route: 'gw', api: decl.api, baseUrl })],
          ...decl,
        } as ManualRoute,
      ],
      maxRetries: 0,
      sleep: async () => {},
    })
    const out: WireEvent[] = []
    for await (const event of adapter.stream('gw', fakeRequest({ route: 'gw', model: 'm1' }), {
      signal: new AbortController().signal,
      toolNames: [],
      sessionKey: 'agnes:t:a:cli:dm:x',
      timeoutMs: { firstToken: 2000, total: 8000 },
    }))
      out.push(event)
    return out
  }

  for (const api of APIS) {
    it(`${api} does not open a socket for a route that bound nothing`, async () => {
      const events = await unbound({ api })
      expect(events).toEqual([
        { type: 'error', reason: 'error', code: 'AUTH', message: 'route=gw', retryable: false },
      ])
      expect(hits).toEqual([])
      expect(blocked).toEqual([])
    })
  }

  // On these two apis the client authenticates from the host itself, so `keyless` does not describe
  // a request without a credential - it describes one carrying the deployment's own cloud identity
  // to whatever endpoint the route named. The declaration is refused rather than obeyed, and the
  // proof is that no socket is opened even though the environment is holding an AWS identity.
  for (const api of ['bedrock-converse-stream', 'google-vertex']) {
    it(`${api} refuses a keyless declaration rather than signing with the host identity`, async () => {
      const events = await unbound({ api, keyless: true })
      expect(events[0]).toMatchObject({ type: 'error', code: 'AUTH', retryable: false })
      expect((events[0] as { message: string }).message).toContain('keyless refused')
      expect(hits).toEqual([])
      expect(blocked).toEqual([])
    })
  }

  // A keyless declaration on an ordinary api does not borrow the exported key either: the wire
  // library refuses to send an unauthenticated request at all, which reads here as an auth failure
  // rather than as a request that went out bare. Measured, not assumed - the recorder is watching.
  it('a keyless route on an ordinary api sends nothing rather than borrowing the exported key', async () => {
    const events = await unbound({ api: 'openai-completions', keyless: true })
    expect(events[0]).toMatchObject({ type: 'error', code: 'AUTH', retryable: false })
    expect(hits).toEqual([])
    expect(blocked).toEqual([])
  })

  // The positive control for every refusal above: the same environment, the same endpoint, and a
  // route that did bind a credential reaches DECLARED - carrying its own key and not the exported
  // one. Without this the whole block would be satisfied by an adapter that refused everything.
  it('a route that bound a credential still reaches its endpoint, carrying only what it was handed', async () => {
    await run('openai-completions', 'sk-BOUND-FOR-THIS-ROUTE')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.every((h) => h.where === 'DECLARED')).toBe(true)
    for (const hit of hits) {
      expect(hit.headers.authorization).toContain('sk-BOUND-FOR-THIS-ROUTE')
      expect(`${JSON.stringify(hit.headers)}${hit.body}`).not.toContain('sk-AMBIENT-MUST-NOT-TRAVEL')
    }
  })
})
