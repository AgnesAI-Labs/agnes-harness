import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  createProvider,
  fileRetryLedger,
  getApiKeyProvider,
  memoryRetryLedger,
  NullContractStore,
  PARSER_VERSION,
  PiAdapter,
} from '@agnes/ai'
import { fakeModel } from '@agnes/ai/testkit'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { presetDefaults } from '@agnes/core-common/step/preset'
import type { ReserveRequest } from '@agnes/extension-api'
import { createProductionImageInputTokenFallback } from '@agnes/host'
import { startWireCapture } from '@agnes/host/testkit'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import type { Provider } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { createSideCallPort } from '../src/loop/side-call.js'
import { sideCallRequests } from '../src/loop/side-call-request.js'
import { createSideCallEffectPort } from '../src/orchestrator/side-call-effect-port.js'
import { executeSideCall } from '../src/orchestrator/side-call-executor.js'
import { CompactionRunner } from '../src/step/compaction-runner.js'
import { fixture as structuredSession } from './helpers/context-pipeline.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession } from './helpers/open-session.js'

async function retryWire(status: number, error: unknown, retryAfter?: string) {
  const received: number[] = []
  const server = createServer((req, res) => {
    req.resume()
    received.push(Date.now())
    if (received.length === 1) {
      res.writeHead(status, {
        'content-type': 'application/json',
        ...(retryAfter ? { 'retry-after': retryAfter } : {}),
      })
      res.end(JSON.stringify(error))
      return
    }
    const chunk = { id: 'answer', object: 'chat.completion.chunk', created: 0, model: 'm' }
    const frames = [
      { ...chunk, choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] },
      {
        ...chunk,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1000, completion_tokens: 1, total_tokens: 1001 },
      },
    ]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no loopback listener')
  const baseUrl = `http://127.0.0.1:${address.port}/v1`
  return {
    received,
    provider(ledger?: ReturnType<typeof fileRetryLedger>) {
      const provider = createProvider({
        adapters: [
          new PiAdapter({
            manualRoutes: [
              {
                route: 'default',
                baseUrl,
                api: 'openai-completions',
                credentialRef: 'secret://fixture/model',
                models: [
                  fakeModel({
                    id: 'm',
                    route: 'default',
                    baseUrl,
                    maxTokens: 100,
                    cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
                  }),
                ],
              },
            ],
            ...(ledger ? { ledger } : {}),
            maxRetries: 2,
          }),
        ],
        routes: { primary: { route: 'default', model: 'm' } },
        contract: new NullContractStore(),
        secrets: () => 'fixture',
        clock: Date.now,
        pricing: { creditsPerUsd: 1 },
      })
      provider.count = async (wire) => ({ source: 'provider', boundHash: wire.derivedHash, tokens: 1000 })
      return provider
    },
    close() {
      server.closeAllConnections()
      return new Promise<void>((done) => server.close(() => done()))
    },
  }
}

function budgetState(file: string) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return {
      ...db.prepare('SELECT settled_micro AS settled, held_micro AS held FROM budget_scopes').get(),
      ...db.prepare('SELECT count(*) AS sends FROM budget_reservation_dispatch WHERE spent = 1').get(),
    }
  } finally {
    db.close()
  }
}

const rateLimit = { error: { type: 'rate_limit_exceeded', message: 'Rate limit exceeded' } }
const unavailable = { error: { type: 'server_error', message: 'Service unavailable' } }
const invalidParameter = {
  error: {
    type: 'invalid_request_error',
    code: 'unknown_parameter',
    param: 'sample',
    message: 'Unknown parameter sample',
  },
}

it.each([
  { status: 429, seconds: 20, code: 'RATE_LIMIT', body: rateLimit },
  { status: 503, seconds: 20, code: 'TRANSPORT', body: unavailable },
  { status: 429, seconds: 86_400, code: 'RATE_LIMIT', body: rateLimit },
])('honors a persisted HTTP $status cooldown after reopening ($seconds seconds)', async (test) => {
  const { seconds, code } = test
  const wire = await retryWire(test.status, test.body, String(seconds))
  const dir = mkdtempSync(join(tmpdir(), 'agnes-model-cooldown-'))
  const file = join(dir, 'sessions.db')
  const retryDir = join(dir, 'retry')
  let storage = createSqliteStorage({ file })
  let now = Date.now()
  const wallClock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  const preset = presetDefaults()
  preset.model.timeoutMs = 5000
  const open = (writerRunId: string) =>
    openSession({
      provider: wire.provider(fileRetryLedger(retryDir)),
      tracked: { storage },
      preset,
      writerRunId,
      clock: () => now,
      contract: { contract_id: null, parser_version: PARSER_VERSION },
    })
  let current: Awaited<ReturnType<typeof open>>['session'] | undefined
  const signal = new AbortController().signal
  const enqueue = async (session: NonNullable<typeof current>) => {
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
    await session.acceptInput()
  }
  try {
    const first = (await open('first')).session
    current = first
    await enqueue(first)
    const firstResult = await first.runInference()
    const key = `${first.key}\0default\0m`
    const record = fileRetryLedger(retryDir).read(key)
    const earliest = record?.resumeAt ?? 0
    expect(record?.code).toBe(code)
    expect(earliest).toBe(now + seconds * 1000)
    if (seconds === 20) {
      expect(firstResult.phase).toBe('inference')
      await first.abort(actor)
      expect((await first.run({ until: 'turn-end', signal })).reason).toBe('aborted')
    } else {
      expect(firstResult.phase).toBe('failure_drain')
      expect(await first.run({ until: 'turn-end', signal })).toMatchObject({ error: { code } })
    }
    await first.close()
    current = undefined
    await storage.close()
    storage = createSqliteStorage({ file })

    const { session, log } = await open('replacement')
    current = session
    await session.resume()
    await enqueue(session)
    const next = await session.runInference()
    expect(wire.received).toHaveLength(1)
    expect(fileRetryLedger(retryDir).read(key)?.resumeAt).toBe(earliest)
    if (seconds !== 20) {
      expect(next.phase).toBe('failure_drain')
      expect(await session.run({ until: 'turn-end', signal })).toMatchObject({
        error: { code },
      })
      now = earliest
      await enqueue(session)
      expect(await session.runInference()).toEqual({ phase: 'checkpoint' })
      expect(wire.received).toEqual([earliest - seconds * 1000, earliest])
      return
    }
    expect(next.phase).toBe('inference')
    const phase = session.op()?.phase
    if (phase?.kind !== 'inference' || phase.gen.status !== 'retry_wait')
      throw new Error('expected a cooldown wait')
    expect(phase.gen.code).toBe(code)
    now = Date.parse(phase.gen.notBefore) - 1
    await session.runInference()
    expect(wire.received).toHaveLength(1)
    now++
    expect(await session.runInference()).toEqual({ phase: 'checkpoint' })
    expect(wire.received[1]).toBeGreaterThanOrEqual(earliest)
    expect((await log.scan({ type: 'request/sent', limit: 10 })).length).toBe(2)
  } finally {
    wallClock.mockRestore()
    await current?.close()
    await storage.close()
    await wire.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each<{ status: number; body: unknown; cap: number | null; zero: boolean; requests: number }>([
  { status: 429, body: rateLimit, cap: 0.0011, zero: true, requests: 2 },
  { status: 429, body: { ...rateLimit, usage: {} }, cap: 0.0011, zero: false, requests: 1 },
  { status: 503, body: unavailable, cap: 0.003, zero: false, requests: 2 },
  { status: 503, body: unavailable, cap: 0.0011, zero: false, requests: 1 },
  { status: 400, body: invalidParameter, cap: 0.0011, zero: true, requests: 1 },
  {
    status: 400,
    body: { error: { ...invalidParameter.error, code: 'invalid_value' } },
    cap: 0.0011,
    zero: false,
    requests: 1,
  },
  { status: 400, body: { error: { message: 'Bad request' } }, cap: 0.0011, zero: false, requests: 1 },
  { status: 429, body: rateLimit, cap: null, zero: false, requests: 2 },
  { status: 503, body: unavailable, cap: null, zero: false, requests: 2 },
])('settles primary HTTP $status with cap $cap and $requests physical requests', async (test) => {
  const wire = await retryWire(test.status, test.body, test.status === 400 ? undefined : '1')
  const dir = mkdtempSync(join(tmpdir(), 'agnes-model-retry-'))
  const file = join(dir, 'sessions.db')
  const storage = createSqliteStorage({ file })
  const preset = presetDefaults()
  preset.treeBudgetCredits = test.cap
  preset.model.timeoutMs = 5000
  preset.model.maxTokens = 100
  const { session, log } = await openSession({
    provider: wire.provider(),
    tracked: { storage },
    preset,
    clock: Date.now,
    timers: { setTimeout, clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>) },
    contract: { contract_id: null, parser_version: PARSER_VERSION },
  })
  vi.spyOn(session.d.runtime, 'billingProjected').mockResolvedValue({ credits: 0, creditSource: 'estimated' })
  try {
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
    const result = await session.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(wire.received).toHaveLength(test.requests)
    if (test.requests === 2) {
      expect(result.reason).toBe('completed')
      const [first, retry] = wire.received
      expect(retry).toBeGreaterThanOrEqual((first ?? NaN) + 1000)
    } else {
      expect(result.reason).toBe(test.status === 400 ? 'error' : 'budget')
      if (test.status === 400) expect(result.error?.code).toBe('FORMAT')
    }
    const costs = await log.scan({ type: 'cost/ledger', limit: 5 })
    if (test.cap === null) expect(costs).toHaveLength(1)
    else {
      expect(costs).toHaveLength(test.requests)
      expect(costs[0]?.data).toMatchObject({ response: { status: test.status } })
      if (test.zero) expect(costs[0]?.data).toMatchObject({ credits: 0, tokens: { input: 0, output: 0 } })
      else expect(costs[0]?.data).not.toHaveProperty('credits')
      await session.close()
      expect(budgetState(file)).toEqual({
        settled: test.requests === 2 ? '1001' : '0',
        held: test.zero ? '0' : '1100',
        sends: test.requests,
      })
    }
  } finally {
    await session.close()
    await storage.close()
    await wire.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('can cancel a primary rate-limit wait beyond the request timeout without clearing the Pi cooldown', async () => {
  const requests: string[] = []
  const server = createServer((req, res) => {
    req.resume()
    requests.push(req.url ?? '')
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '20' })
    res.end(JSON.stringify({ error: { message: 'Rate limit exceeded', type: 'rate_limit_exceeded' } }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no loopback listener')
    const baseUrl = `http://127.0.0.1:${address.port}/v1`
    const ledger = memoryRetryLedger()
    const physical = createProvider({
      adapters: [
        new PiAdapter({
          manualRoutes: [
            {
              route: 'default',
              api: 'openai-completions',
              baseUrl,
              credentialRef: 'secret://fixture/model',
              models: [fakeModel({ id: 'm', route: 'default', baseUrl })],
            },
          ],
          ledger,
          // Leave the retry decision to Core while keeping the HTTP adapter's cooldown.
          maxRetries: 0,
        }),
      ],
      routes: { primary: { route: 'default', model: 'm' } },
      contract: new NullContractStore(),
      secrets: () => 'fixture',
      clock: Date.now,
    })
    const preset = presetDefaults()
    preset.model.timeoutMs = 5000
    const billed = vi.fn(async () => undefined)
    const { session, log } = await openSession({
      provider: physical,
      preset,
      clock: Date.now,
      contract: { contract_id: null, parser_version: PARSER_VERSION },
      seams: fakeSeams({ billing: { record: billed } }),
    })
    try {
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
      await session.acceptInput()
      const started = Date.now()
      expect(await session.runInference()).toEqual({ phase: 'inference' })
      const phase = session.op()?.phase
      if (phase?.kind !== 'inference' || phase.gen.status !== 'retry_wait')
        throw new Error('expected a persisted rate-limit wait')
      expect(phase.gen).toMatchObject({ attempt: 1, code: 'RATE_LIMIT' })
      expect(Date.parse(phase.gen.notBefore)).toBeGreaterThanOrEqual(started + 20_000)
      await session.abort(actor)
      const signal = new AbortController().signal
      expect(await session.run({ until: 'turn-end', signal })).toMatchObject({ reason: 'aborted' })
      expect(requests).toEqual(['/v1/chat/completions'])
      expect(ledger.read(`${session.key}\0default\0m`)?.resumeAt).toBeGreaterThanOrEqual(started + 20_000)
      expect(billed).toHaveBeenCalledTimes(1)
      const costs = await log.scan({ type: 'cost/ledger', limit: 5 })
      expect(costs).toHaveLength(1)
      expect(costs[0]?.data).toMatchObject({
        interrupted: true,
        response: { status: 429, headers: { 'retry-after': '20' } },
      })
      expect(await log.scan({ type: 'effect/settled', limit: 5 })).toHaveLength(1)
      expect(session.pendingEffects()).toEqual([])
    } finally {
      await session.close()
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

const png = {
  type: 'image' as const,
  data: 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg==',
  mimeType: 'image/png',
}
function latch() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { resolve, promise }
}
const cases = [
  'side price change',
  'side output clamp',
  'side serializer override',
  'side final serializer override',
  'side responses minimum',
  'side responses unbounded',
  'primary uncapped responses bounded',
  'primary uncapped responses unbounded',
  'side image',
  'side image instructions',
  'side legacy replay',
  'side explicit replay',
  'side multiple choices',
  'side final multiple choices',
  'side image template',
  'priced image template',
  'side image byte limit',
  'priced image byte limit',
  'side image bytes exceeded',
  'priced image bytes exceeded',
  'primary uncapped listed implicit',
  'primary uncapped listed explicit',
  'primary uncapped clipped explicit',
  'primary uncapped google',
  'primary uncapped unguarded',
  'side ownerless capped siblings',
  'side ownerless shared siblings',
  'side shared siblings',
  'side scoped siblings',
  'priced image instructions',
  'unlisted remint headroom',
  'side contract prefix',
  'priced text instructions',
  'priced text byte limit',
  'priced text bytes exceeded',
  'primary dropped response',
  'primary reserve crash',
  'side reserve crash',
  'priced image',
  'priced image with contract',
  'unlisted window overflow',
  'unlisted window fits',
  'unlisted window implicit output',
  'unlisted serialized ASCII fits',
  'unlisted serialized UTF-8 overflows',
] as const

it.each(cases)('funds the physical request across %s', async (mode) => {
  const bodies: Array<{ max_tokens?: number; max_completion_tokens?: number; max_output_tokens?: number }> =
    []
  const received = latch()
  const reply = latch()
  const siblings = mode.endsWith('siblings')
  const responses = mode.includes('responses') || mode.includes('instructions')
  const server = createServer(async (req, res) => {
    const bytes = []
    for await (const chunk of req) bytes.push(Buffer.from(chunk))
    bodies.push(JSON.parse(Buffer.concat(bytes).toString()))
    received.resolve()
    if (siblings) await reply.promise
    if (mode === 'primary dropped response') return req.socket.destroy()
    const chunk = {
      id: 'answer',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'm',
      choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }],
    }
    if (mode === 'primary uncapped google') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":1}}\n\n',
      )
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (responses) {
      const frames = [
        { type: 'response.created', response: { id: 'resp' } },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { type: 'message', id: 'msg', role: 'assistant', content: [] },
        },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ok' },
        {
          type: 'response.completed',
          response: {
            id: 'resp',
            status: 'completed',
            output: [],
            usage: { input_tokens: 1000, output_tokens: 1, total_tokens: 1001 },
          },
        },
      ]
      res.end(frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join(''))
      return
    }
    res.write('data: ' + JSON.stringify(chunk) + '\n\n')
    res.end(
      'data: ' +
        JSON.stringify({
          ...chunk,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1000, completion_tokens: 1, total_tokens: 1001 },
        }) +
        '\n\ndata: [DONE]\n\n',
    )
  })
  const dir = mkdtempSync(join(tmpdir(), 'agnes-model-reservation-'))
  const storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
  let current: Awaited<ReturnType<typeof openSession>>['session'] | undefined
  try {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('no loopback listener')
    const baseUrl = 'http://127.0.0.1:' + address.port + '/v1'
    const contractId = mode.includes('contract') ? 'model:contract' : null
    const unlisted = mode.startsWith('unlisted')
    const serializedBound = mode.startsWith('unlisted serialized ')
    const rates = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }
    const model = fakeModel({
      id: 'm',
      route: 'default',
      baseUrl,
      input: ['text', 'image'],
      cost: rates,
      contextWindow: (mode.includes('listed ') && !unlisted) || mode.includes('clipped') ? 8192 : 128000,
      maxTokens:
        (mode.includes('listed ') && !unlisted) ||
        mode === 'unlisted window implicit output' ||
        mode === 'unlisted remint headroom'
          ? 8192
          : 100,
      ...(mode.includes('multiple choices') ? { samplingParams: { n: 2 } } : {}),
      ...(mode.includes('template')
        ? { compat: { chatTemplateKwargs: { instruction: 'long prompt' } } }
        : {}),
      ...(mode.includes('byte limit') || mode.includes('bytes exceeded')
        ? {
            inputLimits: { maxRequestBytes: mode.includes('bytes exceeded') ? 128 : 1_048_576 },
          }
        : {}),
      contract_id: contractId,
      ...(mode.includes('instructions') ? { samplingParams: { instructions: 'p'.repeat(63000) } } : {}),
      ...(mode.endsWith('serializer override') ? { samplingParams: { max_completion_tokens: 2000 } } : {}),
      ...(mode.endsWith('responses unbounded') ? { compat: { supportsMaxOutputTokens: false } } : {}),
    })
    const adapter = new PiAdapter({
      manualRoutes: [
        {
          route: 'default',
          api: mode.endsWith('google')
            ? 'google-generative-ai'
            : mode.endsWith('unguarded')
              ? 'bedrock-converse-stream'
              : responses
                ? 'openai-responses'
                : 'openai-completions',
          credentialRef: 'secret://fixture/model',
          baseUrl,
          models: [model],
        },
      ],
      maxRetries: 1,
    })
    const prefix = 'policy'.repeat(5000)
    const pricing = { creditsPerUsd: 1 }
    const physical = createProvider({
      adapters: [adapter],
      routes: { primary: { route: 'default', model: 'm' } },
      contract: contractId
        ? {
            prefixHash: () => sha256Hex(prefix),
            prefixBytes: () => new TextEncoder().encode(prefix),
            tools: () => [],
            syntax: () => ({ toolCallFormats: ['native'] }),
          }
        : new NullContractStore(),
      secrets: () => 'fixture',
      clock: Date.now,
      pricing,
    })
    const image = mode.includes('image')
    const measured = new Map<number | undefined, number>()
    const provider: Provider = unlisted
      ? {
          models: () => [],
          infer: physical.infer.bind(physical),
          ...(mode === 'unlisted remint headroom'
            ? {
                localBounds(wire: Parameters<NonNullable<Provider['localBounds']>>[0]) {
                  const bounds = physical.localBounds!(wire)
                  if (bounds) measured.set(wire.sampling?.maxTokens, bounds.inputTokens)
                  return bounds
                },
              }
            : {}),
        }
      : physical
    if (
      !image &&
      !serializedBound &&
      !mode.startsWith('priced text') &&
      mode !== 'side contract prefix' &&
      mode !== 'unlisted remint headroom'
    )
      provider.count = async (wire) => ({
        source: 'provider',
        boundHash: wire.derivedHash,
        tokens: unlisted ? 3000 : 1000,
      })
    if (mode.startsWith('side final ')) {
      const measure = provider.localBounds!.bind(provider)
      provider.localBounds = (wire) => {
        const bounds = measure(wire)
        return bounds && { ...bounds, outputTokens: 100 }
      }
    }
    const preset = presetDefaults()
    preset.treeBudgetCredits = image || unlisted ? 1 : mode === 'side price change' ? 0.01 : 0.0012
    if (mode.startsWith('side image') || siblings || mode.startsWith('primary uncapped'))
      preset.treeBudgetCredits = null
    if (mode.startsWith('primary uncapped')) delete preset.model.maxTokens
    if (mode.endsWith(' explicit')) preset.model.maxTokens = 8192
    preset.model.id.primary = 'm'
    if (mode.startsWith('priced text')) {
      if (mode !== 'priced text instructions') preset.treeBudgetCredits = 1
      preset.model.contextWindow = { primary: 2048 }
      preset.model.maxTokens = 100
    }
    if (unlisted) {
      preset.model.contextWindow = { primary: mode === 'unlisted remint headroom' ? 8192 : 4096 }
      if (
        mode === 'unlisted window implicit output' ||
        mode === 'unlisted remint headroom' ||
        serializedBound
      )
        delete preset.model.maxTokens
      else preset.model.maxTokens = mode === 'unlisted window fits' ? 100 : 4096
    }
    const open = async (writerRunId: string, key = 'root') => {
      const { session } = await openSession({
        provider,
        tracked: { storage },
        key,
        preset,
        writerRunId,
        contract: { contract_id: contractId, parser_version: PARSER_VERSION },
        imageInputTokenFallback: createProductionImageInputTokenFallback(),
      })
      vi.spyOn(session.d.runtime, 'billingProjected').mockResolvedValue({
        credits: unlisted ? 0.01 : 0,
        creditSource: 'estimated',
      })
      current = session
      return session
    }
    let session = await open('first')
    const text = serializedBound ? (mode.endsWith('overflows') ? '界' : 'a').repeat(1400) : 'Hello'
    await session.enqueue('next-turn', { actor, content: image ? [png] : [{ type: 'text', text }] })
    await session.acceptInput()
    const held: ReserveRequest[] = []
    const reserve = storage.reserve.bind(storage)
    let crash = mode.endsWith('reserve crash')
    vi.spyOn(storage, 'reserve').mockImplementation(async (q) => {
      const result = await reserve(q)
      if (result.ok) {
        held.push(q)
        if (mode === 'side price change') pricing.creditsPerUsd = 100
        if (crash) throw Error('writer lost after sqlite commit')
      }
      return result
    })
    const firstWriter = session
    const explicitReplay = mode === 'side explicit replay'
    const invoke = async (
      id: string,
      owner = session,
      message = 'hello',
      deadlineMs = 10000,
      explicit = explicitReplay,
    ) => {
      if (!mode.startsWith('side')) return session.runInference()
      const port = createSideCallPort(owner)
      const maxTokens = mode.endsWith('replay') ? (explicit ? 100 : undefined) : responses ? 1 : 2000
      const options = {
        invocationId: id,
        label: 'lookup',
        deadlineMs,
        target: { route: 'default', model: 'm' },
        messages: [
          { role: 'user' as const, content: image ? [png] : [{ type: 'text' as const, text: message }] },
        ],
        ...(maxTokens === undefined ? {} : { sampling: { maxTokens } }),
      }
      if (mode.endsWith('replay') && owner === firstWriter) {
        const requests = sideCallRequests(owner)
        const plan = requests.resolve(await requests.prepare(options))
        const { requestHashVersion: _version, ...audit } = plan.audit
        // Published bb4b55ad6 receipts bind exactly the caller's sampling.
        const hash = sha256Hex(
          canonicalJson({
            label: options.label,
            target: options.target,
            system: '',
            messages: options.messages,
            payload: undefined,
            sampling: options.sampling,
            output: 'text',
            deadlineMs,
          }),
        )
        return executeSideCall(
          owner,
          createSideCallEffectPort(owner),
          {
            ...plan,
            prepared: { ...plan.prepared, requestHash: hash },
            audit,
            binding: { ...plan.binding, auditBindingHash: hash },
          },
          owner.ac.signal,
        )
      }
      const call = await port.prepare(options)
      return port.invoke(call, owner.ac.signal)
    }
    const permit = (q: ReserveRequest) =>
      storage.lookupReservationByIdentity!(q.rootTaskId, q.effectId, q.requestHash)
    if (siblings) {
      const rootCap = mode === 'side shared siblings' ? 1200n : 10000n
      const ownerless = mode.includes('ownerless')
      const rootTaskId = ownerless ? 'root:main:5' : 'shared'
      await storage.ensureRootScope(rootTaskId, rootCap)
      const child = async (key: string) => {
        const admitted = await storage.createDelegatedChild({
          fresh: true,
          parentKey: 'root',
          childKey: key,
          rootTaskId,
          runtimeOwnerSessionKey: 'root',
          treeCapMicro: rootCap,
          childCapMicro: mode.includes('capped') || mode === 'side scoped siblings' ? 5000n : null,
          kind: 'spawn',
          boundarySeq: 1,
          creationId: key,
          generationDepth: 1,
          generationLimit: 2,
          maxFanOut: 4,
          inputHash: sha256Hex(key),
          inputText: 'fixture',
          cwd: '/w',
          actorId: 'u',
          isolation: 'shared',
          workspaceId: key,
          writerRunId: key,
        })
        expect(admitted.status).toBe('created')
        const childSession = await open(key, key)
        await childSession.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'lookup' }] })
        await childSession.acceptInput()
        return childSession
      }
      if (ownerless) {
        const a = await child('sibling-a')
        const record = (await storage.lookupByKey(a.key))!
        const q = {
          rootTaskId,
          scopeIds: record.ancestorScopeIds,
          effectId: 'side:old',
          requestHash: sha256Hex('old'),
          writerGeneration: 1,
          qMicro: 100n,
        }
        expect((await reserve(q)).ok).toBe(true)
        await session.append([
          session.ev(
            'x/core/model-reservation',
            {
              rootTaskId,
              effectId: q.effectId,
              requestHash: q.requestHash,
              writerGeneration: 1,
              qMicro: '100',
              ...(session.d.log.contextIdentity
                ? { incarnation: session.d.log.contextIdentity.incarnation }
                : {}),
              writerEpoch: session.contextWriter.writerEpoch,
            },
            { ignorable: true },
          ),
        ])
        await a.close()
        await session.close()
        session = await open('reopen-parent')
        expect(await permit(q)).toMatchObject({ status: 'held', scopeIds: q.scopeIds })
        return
      }
      const a = await child('sibling-a'),
        b = await child('sibling-b')
      const pending = invoke('lookup-1', a)
      try {
        await Promise.race([
          received.promise,
          pending.then(() => {
            throw Error('sibling failed before dispatch')
          }),
        ])
        expect(await invoke('lookup-1', b)).toMatchObject({ status: 'refused' })
        await b.close()
        const reopened = await open('b-again', b.key)
        await reopened.close()
        expect(await permit(held[0]!)).toMatchObject({ status: 'held', qMicro: 1100n })
        reply.resolve()
        expect(await pending).toMatchObject({ status: 'ok' })
        expect(await permit(held[0]!)).toMatchObject({ status: 'settled' })
        expect(bodies).toHaveLength(1)
      } finally {
        reply.resolve()
        await pending
        await a.close()
        await b.close()
        await session.close()
      }
      return
    }
    if (crash) {
      await expect(invoke('first')).rejects.toThrow('writer lost')
      expect(held).toHaveLength(1)
      expect(await permit(held[0]!)).toMatchObject({ status: 'held', qMicro: 1100n })
      expect(bodies).toHaveLength(0)
      await session.close()
      crash = false
      session = await open('second')
      expect(await permit(held[0]!)).toMatchObject({ status: 'released' })
      if (session.op() && !session.turn) await session.rehydrateTurn(session.op()!)
      await invoke('fresh')
      expect(bodies).toHaveLength(1)
      return
    }
    if (mode === 'priced image bytes exceeded') {
      await expect(invoke('first')).rejects.toMatchObject({ code: 'E_ENVELOPE' })
      expect(bodies).toHaveLength(0)
      return
    }
    const outcome = await invoke('first')
    if (mode.endsWith('replay')) {
      await session.close()
      session = await open('upgraded')
      expect(await invoke('first')).toMatchObject({ status: 'ok', replayed: true })
      await expect(invoke('first', session, 'hello', 10000, !explicitReplay)).rejects.toMatchObject({
        code: 'E_RELATION',
      })
      await expect(invoke('first', session, 'different')).rejects.toMatchObject({ code: 'E_RELATION' })
      await expect(invoke('first', session, 'hello', 9000)).rejects.toMatchObject({ code: 'E_RELATION' })
      expect(bodies).toHaveLength(1)
    } else if (mode === 'side price change' || mode.startsWith('side final ')) {
      expect(bodies).toHaveLength(0)
      expect(await permit(held[0]!)).toMatchObject({ status: 'released', qMicro: 1100n })
    } else if (
      mode.includes('template') ||
      mode.includes('bytes exceeded') ||
      mode === 'side multiple choices' ||
      mode.endsWith('unguarded') ||
      mode.endsWith(' explicit') ||
      mode.includes('instructions') ||
      mode === 'side serializer override' ||
      mode.endsWith('responses unbounded') ||
      mode === 'side contract prefix' ||
      mode === 'priced image with contract' ||
      mode === 'unlisted window overflow' ||
      mode === 'unlisted serialized UTF-8 overflows'
    ) {
      expect(bodies).toHaveLength(0)
      expect(held).toHaveLength(0)
      if (serializedBound) expect(outcome).toMatchObject({ phase: 'terminal', reason: 'budget' })
    } else {
      expect(bodies).toHaveLength(1)
      if (mode === 'priced text byte limit')
        expect(await permit(held[0]!)).toMatchObject({ status: 'settled' })
      if (mode === 'primary uncapped responses bounded') expect(bodies[0]?.max_output_tokens).toBe(100)
      if (mode === 'side responses minimum') {
        expect(outcome).toMatchObject({ status: 'ok' })
        expect(bodies[0]?.max_output_tokens).toBe(16)
        expect(await permit(held[0]!)).toMatchObject({ qMicro: 1016n })
      }
      if (mode.endsWith('listed implicit')) {
        expect(bodies[0]?.max_completion_tokens ?? bodies[0]?.max_tokens).toBe(7192)
        expect(outcome).toMatchObject({ phase: 'checkpoint' })
      }
      if (mode.endsWith('google'))
        expect(bodies[0]).toMatchObject({ generationConfig: { maxOutputTokens: 100 } })
      if (mode === 'side image' || mode === 'side image byte limit') {
        expect(outcome).toMatchObject({ status: 'ok' })
        expect(JSON.stringify(bodies[0])).toContain(png.data)
      }
      if (mode === 'unlisted remint headroom') {
        const sentCap = bodies[0]?.max_tokens ?? bodies[0]?.max_completion_tokens
        expect(sentCap).toBeGreaterThan(0)
        const firstCap = 8192 - measured.get(undefined)!
        expect(measured.get(firstCap)! + firstCap).toBeGreaterThan(8192)
        expect(measured.get(sentCap)! + sentCap!).toBeLessThanOrEqual(8192)
      }
      if (mode === 'side output clamp') {
        expect(outcome).toMatchObject({ status: 'ok' })
        expect(bodies[0]?.max_tokens ?? bodies[0]?.max_completion_tokens).toBe(100)
        expect(await permit(held[0]!)).toMatchObject({ qMicro: 1100n })
      }
      if (mode === 'unlisted window implicit output')
        expect(bodies[0]?.max_tokens ?? bodies[0]?.max_completion_tokens).toBe(1096)
      if (serializedBound) {
        const cap = bodies[0]?.max_tokens ?? bodies[0]?.max_completion_tokens
        expect(cap).toBeGreaterThan(0)
        expect(cap).toBeLessThan(4096 - text.length)
      }
      if (mode === 'primary dropped response') expect(held).toHaveLength(1)
      if (mode.startsWith('priced image')) expect(JSON.stringify(bodies[0])).toContain(png.data)
    }
  } finally {
    await current?.close()
    await storage.close()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each(['structured-sync', 'structured-async'] as const)(
  'commits %s with a real Pi count in a 2048-token window',
  async (summary) => {
    const api = summary === 'structured-sync' ? 'openai-responses' : 'openai-completions'
    const doc = '这批设备已经完成巡检。'.repeat(620)
    const replies = ['已收到。', '巡检已经完成。[2]', '已完成巡检。']
    const server = await startWireCapture(() => ({ text: replies.shift() ?? 'unexpected' }))
    try {
      const route = 'default'
      const baseUrl = server.baseUrl(api)
      const model = fakeModel({ id: 'm', route, api, baseUrl, maxTokens: 512, contextWindow: 32000 })
      const provider = createProvider({
        adapters: [
          new PiAdapter({
            manualRoutes: [{ route, api, baseUrl, models: [model], credentialRef: 'secret://fixture/model' }],
            maxRetries: 0,
          }),
        ],
        routes: { primary: { route, model: 'm' }, compaction: { route, model: 'm' } },
        contract: new NullContractStore(),
        clock: Date.now,
        secrets: () => 'loopback',
        pricing: { creditsPerUsd: 1 },
      })
      const { session, log } = await structuredSession([], {
        summary,
        deps: {
          provider,
          contract: { contract_id: null, parser_version: PARSER_VERSION },
          compaction: new CompactionRunner({
            async plan(payload) {
              const nodes = payload.getSurface()
              return {
                keepFromSeq: nodes.at(-1)!.seq,
                summarizeRange: [nodes[0]!.seq, nodes.at(-2)!.seq],
                maxTokens: 300,
                prompts: { system: '写中文摘要并引用来源。', history: '总结巡检记录。' },
                details: { readFiles: [], modifiedFiles: [] },
              }
            },
            onCompact: async () => {},
          }),
        },
      })
      const run = () => session.run({ until: 'turn-end', signal: new AbortController().signal })
      session.preset.model.maxTokens = 256
      await session.enqueue('next-turn', {
        actor,
        content: [
          { type: 'text', text: '请阅读巡检记录。' },
          {
            type: 'text',
            text: doc,
            reference: {
              source: 'session',
              id: 'inspection',
              label: '巡检记录',
              hash: sha256Hex(doc),
              truncated: false,
            },
          },
        ],
      })
      const seed = await run()
      expect(seed, JSON.stringify(seed)).toMatchObject({ reason: 'completed' })
      session.preset.model.contextWindow = { primary: 2048, compaction: 32000 }
      session.preset.compaction.reserveTokens = 512
      session.preset.compaction.keepRecentTokens = 1
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: '巡检结果是什么？' }] })
      const outcome = await run()
      const failures = await log.scan({ type: 'x/core/compaction-failed', limit: 10 })
      expect(failures.map((e) => e.data)).toEqual([])
      expect(outcome).toMatchObject({ reason: 'completed' })
      const [commit] = await log.scan({ type: 'x/core/context-summary', limit: 1 })
      expect(commit?.data).toMatchObject({
        summary: { schema: 'agh.summary/1' },
        primaryProjection: { modelSnapshot: expect.stringMatching(/^pi-local-v1:/) },
      })
      expect(server.requests).toHaveLength(3)
      expect(server.requests[1]!.raw).toContain(doc)
      expect(server.requests[2]!.raw).toContain('巡检已经完成')
      expect(server.requests[2]!.raw).not.toContain(doc)
    } finally {
      await server.close()
    }
  },
)

it.each(['implicit', 'explicit', 'image', 'image reserved', 'image contract', 'image prompt default'])(
  'admits the exact final wire on a structured primary (%s)',
  async (mode) => {
    const server = await startWireCapture(() => ({ text: 'ok' }))
    try {
      const api = 'openai-completions',
        baseUrl = server.baseUrl(api),
        route = 'default'
      const image = mode.startsWith('image')
      const huggingface = getApiKeyProvider('huggingface')!
      const record = image
        ? fakeModel({
            id: 'vision',
            route,
            input: ['text', 'image'],
            contextWindow: 8192,
            maxTokens: 8192,
            cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
            inputLimits: { maxRequestBytes: 1_048_576 },
            ...(mode === 'image contract' ? { contract_id: 'fixture@1' } : {}),
            ...(mode === 'image prompt default'
              ? { compat: { chatTemplateKwargs: { instruction: 'extra prompt' } } }
              : {}),
          })
        : (await huggingface.createAdapter({ modelIds: ['meta-llama/Llama-3.2-3B-Instruct'] })).models(
            'huggingface',
          )[0]!
      if (!image) expect(record).toMatchObject({ contextWindow: 131072, maxTokens: 131072 })
      const model = { ...record, route, baseUrl }
      const provider = createProvider({
        adapters: [
          new PiAdapter({
            manualRoutes: [{ route, api, baseUrl, models: [model], credentialRef: 'secret://test/key' }],
            maxRetries: 0,
          }),
        ],
        routes: { primary: { route, model: model.id } },
        contract: model.contract_id
          ? {
              prefixHash: () => sha256Hex('image policy'),
              prefixBytes: () => Buffer.from('image policy'),
              tools: () => [],
              syntax: () => ({ toolCallFormats: ['native'] }),
            }
          : new NullContractStore(),
        clock: Date.now,
        secrets: () => 'loopback',
        ...(mode === 'image reserved' ? { pricing: { creditsPerUsd: 1 } } : {}),
      })
      const preset = presetDefaults()
      preset.model.id.primary = model.id
      if (mode === 'image reserved') preset.treeBudgetCredits = 1
      if (image || mode === 'explicit') preset.model.maxTokens = image ? 128 : 131072
      const { session } = await structuredSession([], {
        deps: {
          provider,
          preset,
          imageInputTokenFallback: createProductionImageInputTokenFallback(),
          contract: { contract_id: model.contract_id, parser_version: PARSER_VERSION },
        },
      })
      await session.enqueue('next-turn', {
        actor,
        content: image ? [png] : [{ type: 'text', text: 'Hello' }],
      })
      await session.acceptInput()
      const allowed = mode === 'implicit' || mode === 'image' || mode === 'image reserved'
      expect(await session.runInference()).toMatchObject(
        allowed ? { phase: 'checkpoint' } : { phase: 'terminal', reason: 'budget' },
      )
      expect(server.requests).toHaveLength(allowed ? 1 : 0)
      if (allowed) {
        const body = server.requests[0]!.body as { max_tokens?: number; max_completion_tokens?: number }
        const cap = body.max_tokens ?? body.max_completion_tokens
        if (image) {
          expect(cap).toBe(128)
          expect(server.requests[0]!.raw).toContain(png.data)
        } else {
          expect(cap).toBeGreaterThan(0)
          expect(cap).toBeLessThan(131072)
        }
      }
    } finally {
      await server.close()
    }
  },
)
