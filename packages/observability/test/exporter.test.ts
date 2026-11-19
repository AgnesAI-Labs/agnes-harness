import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type { EventEnvelope, ObserverCallView } from '@agnes/protocol'
import { deploymentFetch } from '@agnes/system-node/deployment-network'
import { expect, it, vi } from 'vitest'
import type { ObservabilityExportScope } from '../src/contract.js'
import * as observability from '../src/index.js'
import { mapGenAiAttributes, observabilityDestinationKey } from '../src/index.js'
import * as providerModule from '../src/provider.js'
import { createObservability } from '../src/provider.js'
import { createCanonicalTelemetry } from '../src/provider-canonical.js'
import { acquireObservability } from '../src/runtime.js'
import { OtlpTransport } from '../src/transport.js'
import { memoryCollector } from '../testkit/index.js'
import { privateTempRoot, replaceWithOrdinaryFileSync } from './fixtures/private-temp.js'

const event = (seq: number, type: string, data = {}): EventEnvelope =>
  ({ seq, type, data, ts: new Date().toISOString() }) as EventEnvelope
/** Pure fixed-response mock only: no upload/socket callbacks exist. Transport still joins its
 * own original body/send finally. This does not advertise native HTTP cleanup support. */
function mockScopeExecution(fetch: typeof globalThis.fetch) {
  return vi.spyOn(deploymentFetch, 'execute').mockImplementation((...args) => {
    const result = fetch(...args)
    return {
      result,
      drained: result.then(
        () => {},
        () => {},
      ),
    }
  })
}
type WireRecord = { name?: string; spanId: string; parentSpanId?: string; traceId: string }
type WireScope = { spans?: WireRecord[]; logRecords?: WireRecord[] }
// Collector assertions inspect wire contracts, including OTLP log/span correlation.
const records = (collector: Awaited<ReturnType<typeof memoryCollector>>, signal: 'Spans' | 'Logs') =>
  collector.requests.flatMap((request) =>
    (
      (request.body[`resource${signal}`] as Array<{
        resource: unknown
        scopeSpans?: WireScope[]
        scopeLogs?: WireScope[]
      }>) ?? []
    ).flatMap((resource) =>
      (resource.scopeSpans ?? resource.scopeLogs ?? []).flatMap(
        (scope) => scope.spans ?? scope.logRecords ?? [],
      ),
    ),
  )

it('exports the session turn step model/tool tree and correlated metadata logs', async () => {
  const collector = await memoryCollector()
  const provider = createObservability({ enabled: true, endpoint: collector.endpoint })
  const release = provider.bindSession('session', {
    workspace: '/synthetic/workspace',
    generation: 'generation-2',
    pin: 'pin-2',
  })
  try {
    const events = [
      event(1, 'turn/start', { turn: 1 }),
      event(2, 'step/start', { turn: 1, step: 1 }),
      event(3, 'user/message', { content: 'private-prompt' }),
      event(4, 'request/header', { model: 'local' }),
      event(5, 'assistant/message', { content: 'private-output' }),
      event(6, 'tool/call', { name: 'test', toolUseId: 'call', args: { text: 'private-args' } }),
      event(7, 'tool/result', { toolUseId: 'call', content: 'private-result' }),
      event(8, 'step/end', { turn: 1, step: 1 }),
      event(9, 'turn/end', { reason: 'completed' }),
    ]
    for (const row of events) provider.observe('session', row)
    release()
    await provider.dispose()
    const spans = records(collector, 'Spans'),
      logs = records(collector, 'Logs')
    const span = (name: string) => spans.find((row) => row.name === name)!
    expect(span('turn').parentSpanId).toBe(span('session').spanId)
    expect(span('step').parentSpanId).toBe(span('turn').spanId)
    for (const name of ['model', 'tool']) expect(span(name).parentSpanId).toBe(span('step').spanId)
    expect(logs).toHaveLength(events.length)
    expect(logs.every((row) => row.traceId === span('session').traceId)).toBe(true)
    const wire = JSON.stringify(collector.requests)
    for (const secret of [
      'private-prompt',
      'private-output',
      'private-result',
      'private-args',
      '/synthetic/workspace',
    ])
      expect(wire).not.toContain(secret)
    expect(wire).not.toContain('generation-2')
    expect(wire).toContain('agh.pin.id')
  } finally {
    await provider.dispose()
    await collector.close()
  }
})

it.each(['C:\\PRIVATE\\state\\config', '/outside/observer-witness/registry.json'])(
  'scrubs credentials and parent/child content taint after reading %s',
  async (privatePath) => {
    const collector = await memoryCollector()
    vi.stubEnv('AGH_TEST_OTLP_SECRET', 'synthetic-header-secret')
    vi.stubEnv('AGH_TEST_PROVIDER_API_KEY', 'synthetic-provider-secret')
    const provider = createObservability({
      enabled: true,
      endpoint: collector.endpoint,
      redaction: 'content',
      headers: { authorization: { secretRef: 'env:AGH_TEST_OTLP_SECRET' } },
    })
    const release = provider.bindSession('s', {
      workspace: '/public/workspace',
      privateRoots: ['/private/state', 'C:\\private\\state', '/outside/observer-witness'],
    })
    try {
      provider.observe(
        's',
        event(1, 'user/message', {
          content: {
            text: 'public text',
            password: 'hidden-password',
            echo: 'synthetic-header-secret',
            providerEcho: 'synthetic-provider-secret',
            prose: 'Bearer short-credential',
          },
        }),
      )
      provider.observe(
        's',
        event(2, 'tool/call', { name: 'test', toolUseId: 'safe', args: { text: 'public args' } }),
      )
      provider.observe('s', event(3, 'tool/result', { toolUseId: 'safe', content: 'public result' }))
      provider.child('s', 'child', 'start')
      const releaseChild = provider.bindSession('child')
      provider.observe(
        's',
        event(4, 'tool/call', {
          name: 'read',
          toolUseId: 'private',
          args: { path: privatePath },
        }),
      )
      provider.observe('s', event(5, 'tool/result', { toolUseId: 'private', content: 'private-file-body' }))
      provider.observe('s', event(6, 'assistant/message', { content: 'echo private-file-body' }))
      provider.observe('child', event(1, 'user/message', { content: 'child echo private-file-body' }))
      provider.child('s', 'child', 'end')
      releaseChild()
      release()
      await provider.dispose()
      const wire = JSON.stringify(collector.requests)
      expect(wire).toContain('public text')
      expect(wire).toContain('public args')
      expect(wire).toContain('public result')
      for (const value of [
        'hidden-password',
        'synthetic-header-secret',
        'synthetic-provider-secret',
        'short-credential',
        '/private/state',
        '/outside/observer-witness',
        'private-file-body',
      ])
        expect(wire).not.toContain(value)
    } finally {
      vi.unstubAllEnvs()
      await provider.dispose()
      await collector.close()
    }
  },
)

it('bounds in-flight delivery, retains retryable failures and flushes after recovery', async () => {
  const collector = await memoryCollector()
  collector.refuse(503)
  const transport = new OtlpTransport({
    enabled: true,
    endpoint: collector.endpoint,
    queueSize: 2,
    batchSize: 1,
    batchMs: 30000,
  })
  try {
    transport.add('logs', { body: { stringValue: 'first' } })
    const pending = transport.flush()
    transport.add('logs', { body: { stringValue: 'second' } })
    transport.add('logs', { body: { stringValue: 'overflow' } })
    expect(transport.health()).toMatchObject({ queued: 2, dropped: 1 })
    await pending
    expect(transport.health()).toMatchObject({ status: 'backoff', queued: 2, dropped: 1 })
    collector.refuse(200)
    const now = performance.now()
    vi.spyOn(performance, 'now').mockReturnValue(now + 2000)
    await transport.dispose()
    vi.restoreAllMocks()
    expect(transport.health()).toMatchObject({ status: 'closed', queued: 0, dropped: 1 })
    expect(collector.requests.filter((row) => JSON.stringify(row.body).includes('second'))).toHaveLength(1)
  } finally {
    vi.restoreAllMocks()
    await transport.dispose()
    await collector.close()
  }
})

it('preserves session watermarks while fencing a held batch on destination change', async () => {
  const collector = await memoryCollector()
  const nextCollector = await memoryCollector()
  const home = privateTempRoot('agh-otlp-upgrade-')
  await writeFile(
    join(home, 'observability.json'),
    JSON.stringify({ enabled: true, endpoint: collector.endpoint, redaction: 'content' }),
  )
  let resume!: () => void
  collector.hold(
    new Promise<void>((resolve) => {
      resume = resolve
    }),
  )
  const scopeFor = (endpoint: string) => ({
    scope: {
      signal: new AbortController().signal,
      destinationKey: observabilityDestinationKey({ enabled: true, endpoint }),
      authorizeSend: async () => {},
      beforeSend: () => true,
    },
  })
  const oldContext = scopeFor(collector.endpoint),
    nextContext = scopeFor(nextCollector.endpoint)
  const old = acquireObservability(home)
  const oldRelease = old.bindSession('s', { generation: 'generation-1', privateRoots: ['/private/state'] })
  old.observe('s', event(1, 'turn/start', { turn: 1 }), oldContext)
  old.observe('s', event(2, 'user/message', { content: 'old-approved-content' }), oldContext)
  const pending = old.flush()
  const next = acquireObservability(home, { endpoint: nextCollector.endpoint, redaction: 'metadata' })
  const nextRelease = next.bindSession('s', { generation: 'generation-2' })
  try {
    await old.dispose()
    next.observe('s', event(2, 'user/message', { content: 'old-approved-content' }), nextContext)
    next.observe('s', event(3, 'user/message', { content: 'old-scope-must-not-redirect' }), oldContext)
    next.observe('s', event(3, 'user/message', { content: 'new-private-content' }), nextContext)
    next.observe('s', event(4, 'turn/end', { reason: 'completed' }), nextContext)
    oldRelease()
    nextRelease()
    resume()
    await pending
    await next.dispose()
    expect(records(collector, 'Logs').length).toBeLessThanOrEqual(2)
    expect(records(nextCollector, 'Logs')).toHaveLength(2)
    expect(records(nextCollector, 'Spans').filter((row) => row.name === 'turn')).toHaveLength(0)
    const wire = JSON.stringify(nextCollector.requests)
    expect(wire).not.toContain('generation-1')
    for (const marker of [
      'old-approved-content',
      'old-scope-must-not-redirect',
      'new-private-content',
      'generation-2',
    ])
      expect(wire).not.toContain(marker)
  } finally {
    resume()
    await old.dispose()
    await next.dispose()
    await collector.close()
    await nextCollector.close()
    await rm(home, { recursive: true, force: true })
  }
})

it('counts partial rejection and discards queued records under the shutdown discard policy', async () => {
  const collector = await memoryCollector()
  collector.partial({ rejectedLogRecords: '1' })
  const transport = new OtlpTransport({
    enabled: true,
    endpoint: collector.endpoint,
    shutdownPolicy: 'discard',
  })
  try {
    const resource = { 'agh.generation.id': 'captured-generation' }
    transport.add('logs', { body: { stringValue: 'one' } }, resource)
    resource['agh.generation.id'] = 'later-generation'
    await transport.flush()
    expect(JSON.stringify(collector.requests)).toContain('captured-generation')
    expect(JSON.stringify(collector.requests)).not.toContain('later-generation')
    expect(transport.health()).toMatchObject({ status: 'rejected', dropped: 1 })
    transport.add('logs', { body: { stringValue: 'two' } })
    await transport.dispose()
    expect(transport.dropped).toBe(2)
    expect(collector.requests).toHaveLength(1)
  } finally {
    await transport.dispose()
    await collector.close()
  }
})

it.each([false, true])(
  'dispatches at 512 records or the oldest pending age after idle (size trigger=%s)',
  async (sizeTrigger) => {
    vi.useFakeTimers()
    const requests: Array<{ url: string; body: string }> = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({ url: String(url), body: String(init.body) })
      return Response.json({})
    })
    const transport = new OtlpTransport({ enabled: true, endpoint: 'http://collector.invalid' })
    try {
      await vi.advanceTimersByTimeAsync(12345)
      expect(requests).toHaveLength(0)
      for (let i = 0; i < 511; i++) transport.add('logs', { body: { stringValue: String(i) } })
      await vi.advanceTimersByTimeAsync(4999)
      expect(requests).toHaveLength(0)
      if (sizeTrigger) transport.add('logs', { body: { stringValue: '512' } })
      await vi.advanceTimersByTimeAsync(sizeTrigger ? 0 : 1)
      expect(requests).toHaveLength(1)
      const body = JSON.parse(requests[0]!.body)
      expect(body.resourceLogs[0].scopeLogs[0].logRecords).toHaveLength(sizeTrigger ? 512 : 511)
      await vi.advanceTimersByTimeAsync(10000)
      expect(requests).toHaveLength(1)
      expect(transport.health()).toMatchObject({ queued: 0, dropped: 0, failures: 0 })
    } finally {
      await transport.dispose()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  },
)

it('preserves one in-flight request, the 1024 record cap, and backoff despite dispatch thresholds', async () => {
  vi.useFakeTimers()
  let resume!: (response: Response) => void
  const requests: string[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    requests.push(String(init.body))
    if (requests.length === 1)
      return new Promise<Response>((resolve) => {
        resume = resolve
      })
    return Response.json({})
  })
  const transport = new OtlpTransport({
    enabled: true,
    endpoint: 'http://collector.invalid',
    shutdownPolicy: 'discard',
  })
  try {
    for (let i = 0; i < 512; i++) transport.add('logs', { body: { stringValue: String(i) } })
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 0; i < 513; i++) transport.add('logs', { body: { stringValue: String(i + 512) } })
    await vi.advanceTimersByTimeAsync(5000)
    expect(requests).toHaveLength(1)
    expect(transport.health()).toMatchObject({ queued: 1024, dropped: 1 })
    resume(new Response('{}', { status: 503 }))
    await transport.flush()
    expect(transport.health()).toMatchObject({ status: 'backoff', queued: 1024 })
    await transport.flush()
    await vi.advanceTimersByTimeAsync(0)
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(30000)
    expect(requests).toHaveLength(3)
    for (const request of requests)
      expect(JSON.parse(request).resourceLogs[0].scopeLogs[0].logRecords).toHaveLength(512)
    expect(transport.health()).toMatchObject({ queued: 0, dropped: 1 })
  } finally {
    await transport.dispose()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it.each([200, 503])(
  'keeps the exact 1 MiB reserved across invalidation until late status=%s settles',
  async (status) => {
    let resume!: (response: Response) => void
    const requests: Array<{ url: string; signal: AbortSignal }> = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({ url: String(url), signal: init.signal as AbortSignal })
      if (requests.length === 1)
        return new Promise<Response>((resolve) => {
          resume = resolve
        })
      return Response.json({})
    })
    const config = { enabled: true, endpoint: 'http://collector.invalid', shutdownPolicy: 'discard' as const }
    const transport = new OtlpTransport(config)
    try {
      // Each row includes its serialized value/resource plus the transport envelope allowance.
      const value = { body: { stringValue: '' } }
      const overhead = Buffer.byteLength(JSON.stringify([value, {}])) + 512
      value.body.stringValue = 'x'.repeat(1024 * 1024 - overhead)
      transport.add('logs', value)
      const pending = transport.flush()
      transport.add('logs', {})
      expect(transport.health()).toMatchObject({ queued: 1, dropped: 1 })
      transport.configure({ ...config, endpoint: 'http://next.invalid' })
      expect(requests[0]?.signal.aborted).toBe(true)
      expect(transport.health()).toMatchObject({ queued: 0, dropped: 2 })
      transport.add('logs', value)
      transport.add('logs', {})
      expect(transport.health()).toMatchObject({ queued: 0, dropped: 4 })
      // Repeated invalidation cannot release the held request or count its revoked row twice.
      transport.configure({ ...config, endpoint: 'http://latest.invalid' })
      transport.add('logs', {})
      expect(transport.health()).toMatchObject({ queued: 0, dropped: 5, failures: 0 })
      expect(requests).toHaveLength(1)
      resume(new Response('{}', { status }))
      await pending
      expect(transport.health()).toMatchObject({ queued: 0, dropped: 5, failures: 0, status: 'idle' })
      transport.add('logs', value)
      expect(transport.health()).toMatchObject({ queued: 1, dropped: 5 })
      await transport.flush()
      expect(requests).toHaveLength(2)
      expect(requests[1]?.url).toBe('http://latest.invalid/v1/logs')
      transport.add('logs', { body: { stringValue: value.body.stringValue + 'x' } })
      expect(transport.health()).toMatchObject({ queued: 0, dropped: 6, failures: 0, status: 'ok' })
    } finally {
      resume?.(Response.json({}))
      await transport.dispose()
      vi.unstubAllGlobals()
    }
  },
)

it('maps canonical observed usage with fixed GenAI attributes without inventing unavailable facts', () => {
  const map = mapGenAiAttributes
  expect(map).toBeTypeOf('function')
  const input: ObserverCallView = {
    effectId: 'private-effect',
    seq: 5,
    ordinal: 0,
    model: 'gpt-4.1',
    tokens: {
      input: { state: 'derived', value: 10, rule: 'input-exclusive-cache-v1' },
      output: { state: 'reported', value: 8 },
      cacheRead: { state: 'reported', value: 4 },
      cacheWrite: { state: 'reported', value: 2 },
      reasoning: { state: 'reported', value: 3 },
    },
    cost: {
      usdMicros: 12,
      credits: 0,
      unit: 'credits',
      source: 'gateway',
      creditSource: 'estimated',
      complete: true,
      creditsComplete: true,
    },
    timing: {
      firstPublicTextMs: null,
      callOrdinal: null,
      measurement: 'provider_entry_to_first_public_text',
      observation: 'unknown',
    },
  }
  const snapshot = structuredClone(input)
  expect(map(input)).toMatchObject({
    'gen_ai.request.model': 'gpt-4.1',
    'gen_ai.usage.input_tokens': 16,
    'gen_ai.usage.output_tokens': 8,
    'gen_ai.usage.cache_read.input_tokens': 4,
    'gen_ai.usage.cache_write.input_tokens': 2,
    'gen_ai.usage.reasoning.output_tokens': 3,
    'agh.tokens.complete': true,
    'agh.tokens.input.observation': 'derived',
    'agh.tokens.input.rule': 'input-exclusive-cache-v1',
    'agh.cost.usd_micros': 12,
    'agh.cost.credits': 0,
    'agh.cost.source': 'gateway',
    'agh.cost.credit_source': 'estimated',
  })
  expect(input).toEqual(snapshot)
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'] as const) {
    const mapped = map({ ...input, tokens: { ...input.tokens, [key]: { state: 'unknown', value: null } } })
    const attribute = {
      input: 'input_tokens',
      output: 'output_tokens',
      cacheRead: 'cache_read.input_tokens',
      cacheWrite: 'cache_write.input_tokens',
      reasoning: 'reasoning.output_tokens',
    }[key]
    expect(mapped).not.toHaveProperty(`gen_ai.usage.${attribute}`)
    expect(mapped['agh.tokens.complete']).toBe(false)
  }

  for (const label of ['customer-secret-model', 'gpt-4.1-customer-secret', 'gpt-4.1/customer-secret']) {
    const unknown = map({
      ...input,
      model: label,
      tokens: {
        ...input.tokens,
        cacheRead: { state: 'unknown', value: null },
        reasoning: { state: 'unsupported', value: null },
      },
      cost: { ...input.cost, usdMicros: null, complete: false },
    })
    expect(unknown).not.toHaveProperty('gen_ai.request.model')
    expect(unknown).not.toHaveProperty('gen_ai.provider.name')
    expect(unknown).not.toHaveProperty('gen_ai.operation.name')
    expect(unknown).not.toHaveProperty('gen_ai.usage.input_tokens')
    expect(unknown).not.toHaveProperty('gen_ai.usage.cache_read.input_tokens')
    expect(unknown).not.toHaveProperty('gen_ai.usage.reasoning.output_tokens')
    expect(unknown).not.toHaveProperty('agh.cost.usd_micros')
    expect(unknown).toMatchObject({
      'agh.tokens.complete': false,
      'agh.tokens.cacheRead.observation': 'unknown',
      'agh.tokens.reasoning.observation': 'unsupported',
    })
    expect(JSON.stringify(unknown)).not.toContain(label)
    expect(JSON.stringify(unknown)).not.toContain('private-effect')
  }
  expect(
    map({
      ...input,
      tokens: {
        ...input.tokens,
        input: { state: 'reported', value: 0 },
        cacheRead: { state: 'reported', value: 0 },
        cacheWrite: { state: 'reported', value: 0 },
      },
    }),
  ).toMatchObject({ 'gen_ai.usage.input_tokens': 0 })
})

it.each([
  ['disable', 200],
  ['disable', 503],
  ['destination', 200],
  ['destination', 503],
] as const)(
  'reserves revoked rows across %s changes without stale status=%s mutating the new generation',
  async (change, status) => {
    let finish!: (response: Response) => void
    const requests: Array<{ url: string; body: string; signal: AbortSignal }> = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({ url: String(url), body: String(init.body), signal: init.signal as AbortSignal })
      if (requests.length === 1)
        return new Promise<Response>((resolve) => {
          finish = resolve
        })
      return Response.json({})
    })
    const config = { enabled: true, endpoint: 'http://old.invalid', shutdownPolicy: 'discard' as const }
    const transport = new OtlpTransport(config)
    const metric = (start: string, end: string) => ({
      name: 'agh.synthetic',
      unit: '1',
      sum: { dataPoints: [{ attributes: [], startTimeUnixNano: start, timeUnixNano: end, asDouble: 1 }] },
    })
    try {
      for (let i = 0; i < 512; i++) transport.add('metrics', metric('1', '2'))
      const pending = transport.flush()
      transport.add('logs', { body: { stringValue: 'unsent-old-content' } })
      if (change === 'disable') {
        transport.configure({ ...config, enabled: false })
        transport.add('logs', { body: { stringValue: 'disabled-content' } })
        expect(transport.health()).toMatchObject({ queued: 0, dropped: 513 })
      }
      transport.configure({ ...config, endpoint: 'http://next.invalid' })
      expect(requests[0]?.signal.aborted).toBe(true)
      expect(transport.health()).toMatchObject({ queued: 0, dropped: 513 })
      // The 512 revoked in-flight rows still occupy half of the default 1024-row limit.
      for (let i = 0; i < 1024; i++) transport.add('metrics', metric('10', '11'))
      expect(transport.health()).toMatchObject({ queued: 512, dropped: 1025, failures: 0, status: 'idle' })
      expect(requests).toHaveLength(1)
      finish(new Response('{}', { status }))
      await pending
      expect(transport.health()).toMatchObject({ queued: 512, dropped: 1025, failures: 0, status: 'idle' })
      for (let i = 0; i < 512; i++) transport.add('logs', { body: { stringValue: 'after-settlement' } })
      expect(transport.health()).toMatchObject({ queued: 1024, dropped: 1025 })
      await transport.flush()
      expect(transport.health()).toMatchObject({ queued: 0, dropped: 1025, failures: 0, status: 'ok' })
      expect(requests).toHaveLength(3)
      expect(requests[2]?.url).toBe('http://next.invalid/v1/logs')
      expect(requests[1]?.url).toBe('http://next.invalid/v1/metrics')
      const body = JSON.parse(requests[1]?.body ?? '{}')
      expect(body.resourceMetrics[0].scopeMetrics[0].metrics[0].sum.dataPoints).toEqual([
        { attributes: [], startTimeUnixNano: '10', timeUnixNano: '11', asDouble: 512 },
      ])
      for (const request of requests) {
        expect(request.body).not.toContain('unsent-old-content')
        expect(request.body).not.toContain('disabled-content')
      }
    } finally {
      finish?.(Response.json({}))
      await transport.dispose()
      vi.unstubAllGlobals()
    }
  },
)

it.each([0, 1])(
  'retries after bounded jitter without letting new records bypass backoff (jitter=%s)',
  async (random) => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(random)
    const requests: string[] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      requests.push(String(init.body))
      return new Response('{}', { status: requests.length === 1 ? 503 : 200 })
    })
    const transport = new OtlpTransport({
      enabled: true,
      endpoint: 'http://collector.invalid',
      batchSize: 1,
      shutdownPolicy: 'discard',
    })
    try {
      transport.add('logs', { body: { stringValue: 'first' } })
      await vi.advanceTimersByTimeAsync(0)
      vi.setSystemTime(Date.now() - 3000)
      transport.add('logs', { body: { stringValue: 'second' } })
      await vi.advanceTimersByTimeAsync(999)
      expect(requests).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1 + random * 200)
      expect(requests).toHaveLength(3)
      expect(transport.health()).toMatchObject({ status: 'ok', queued: 0, dropped: 0, failures: 1 })
    } finally {
      await transport.dispose()
      vi.restoreAllMocks()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  },
)

it('keeps captured values bounded and splits incompatible signals and resources', async () => {
  const requests: Array<{ url: string; body: string }> = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    requests.push({ url: String(url), body: String(init.body) })
    return Response.json({})
  })
  const transport = new OtlpTransport({ enabled: true, endpoint: 'http://collector.invalid' })
  try {
    const value = { body: { stringValue: 'captured-value' } }
    transport.add('logs', value, { 'agh.generation.id': 'first' })
    value.body.stringValue = 'later-private-value'
    transport.add('logs', { body: { stringValue: 'next' } }, { 'agh.generation.id': 'second' })
    transport.add('traces', { spanId: 'span' })
    await transport.flush()
    expect(requests.map((request) => request.url)).toEqual([
      'http://collector.invalid/v1/logs',
      'http://collector.invalid/v1/logs',
      'http://collector.invalid/v1/traces',
    ])
    expect(requests[0]!.body).toContain('captured-value')
    expect(JSON.stringify(requests)).not.toContain('later-private-value')
  } finally {
    await transport.dispose()
    vi.unstubAllGlobals()
  }
})

it.each([
  ['logs', { rejectedLogRecords: '1' }, 1],
  ['logs', { rejectedLogRecords: false }, 2],
  ['logs', { rejectedLogRecords: null }, 2],
  ['logs', { rejectedLogRecords: '-1' }, 2],
  ['logs', { rejectedLogRecords: '0.5' }, 2],
  ['metrics', { rejectedDataPoints: '1' }, 2],
] as const)(
  'counts partial or uncertain %s refusal conservatively (%j)',
  async (signal, partialSuccess, dropped) => {
    vi.stubGlobal('fetch', async () => Response.json({ partialSuccess }))
    const transport = new OtlpTransport({ enabled: true, endpoint: 'http://collector.invalid' })
    try {
      const value =
        signal === 'metrics'
          ? {
              name: 'agh.synthetic',
              unit: '1',
              sum: {
                dataPoints: [{ attributes: [], startTimeUnixNano: '1', timeUnixNano: '2', asDouble: 1 }],
              },
            }
          : { body: { stringValue: 'synthetic' } }
      transport.add(signal, value)
      transport.add(signal, value)
      await transport.flush()
      expect(transport.health()).toMatchObject({ queued: 0, status: 'rejected', dropped, failures: 1 })
    } finally {
      await transport.dispose()
      vi.unstubAllGlobals()
    }
  },
)

it('honors an overridden dispatch threshold while limiting each compatible request to 512 rows', async () => {
  vi.useFakeTimers()
  const bodies: string[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body))
    return Response.json({})
  })
  const transport = new OtlpTransport({
    enabled: true,
    endpoint: 'http://collector.invalid',
    batchSize: 1024,
    shutdownPolicy: 'discard',
  })
  try {
    for (let i = 0; i < 1023; i++) transport.add('logs', { body: { stringValue: String(i) } })
    await vi.advanceTimersByTimeAsync(0)
    expect(bodies).toHaveLength(0)
    transport.add('logs', { body: { stringValue: 'last' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(bodies).toHaveLength(2)
    for (const body of bodies)
      expect(JSON.parse(body).resourceLogs[0].scopeLogs[0].logRecords).toHaveLength(512)
  } finally {
    await transport.dispose()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('preserves elapsed queue age when the wall clock moves back before dispatch', async () => {
  vi.useFakeTimers()
  const requests: string[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    requests.push(String(init.body))
    return Response.json({})
  })
  const transport = new OtlpTransport({
    enabled: true,
    endpoint: 'http://collector.invalid',
    shutdownPolicy: 'discard',
  })
  try {
    transport.add('logs', { body: { stringValue: 'pending' } })
    await vi.advanceTimersByTimeAsync(4000)
    vi.setSystemTime(Date.now() - 3000)
    await vi.advanceTimersByTimeAsync(999)
    expect(requests).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(requests).toHaveLength(1)
    expect(transport.health()).toMatchObject({ queued: 0, dropped: 0 })
  } finally {
    await transport.dispose()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('persists private destination-scoped identities and refuses unsafe seed files', async () => {
  const collector = await memoryCollector(),
    other = await memoryCollector()
  const home = privateTempRoot('agh-otlp-identity-')
  const snapshot = async (endpoint: string, ownerHome = home) => {
    const provider = createObservability({ enabled: true, endpoint }, { home: ownerHome })
    const release = provider.bindSession('private-session', {
      workspace: '/private/customer-workspace',
      pin: 'private-pin',
      generation: 'private-generation',
      version: '/secret/version-alias',
    })
    provider.observe('private-session', event(1, 'turn/start', { turn: 1 }))
    provider.observe('private-session', event(2, 'turn/end', { reason: 'completed' }))
    release()
    await provider.dispose()
    const target = endpoint === collector.endpoint ? collector : other
    return target.requests.flatMap((r) => (r.body.resourceSpans as any[]) ?? []).at(-1)?.resource
      .attributes as Array<{ key: string; value: { stringValue: string } }> | undefined
  }
  try {
    const first = await snapshot(collector.endpoint)
    expect(first).toBeDefined()
    expect(first?.find((row) => row.key === 'session.id')?.value.stringValue).not.toBe(
      createHash('sha256').update('private-session').digest('hex'),
    )
    expect(await snapshot(collector.endpoint)).toEqual(first)
    expect(await snapshot(other.endpoint)).not.toEqual(first)
    const payload = JSON.stringify([...collector.requests, ...other.requests])
    for (const value of [
      'private-session',
      '/private/customer-workspace',
      'private-pin',
      'private-generation',
      '/secret/version-alias',
    ])
      expect(payload).not.toContain(value)
    const seed = join(home, 'observability', 'identity.seed')
    expect(await readFile(seed, 'utf8')).toMatch(/^[0-9a-f]{64}\n$/)
    replaceWithOrdinaryFileSync(seed)
    const unsafe = createObservability({ enabled: true, endpoint: collector.endpoint }, { home })
    expect(() => unsafe.lifecycle('worker', 'start', undefined, 'private-worker')).not.toThrow()
    await unsafe.dispose()
    collector.requests.length = 0
    await snapshot(collector.endpoint)
    expect(collector.requests).toEqual([])
    await rm(seed)
    const outside = join(home, 'outside-seed')
    await writeFile(outside, 'a'.repeat(64) + '\n', { mode: 0o600 })
    await symlink(outside, seed)
    await snapshot(collector.endpoint)
    expect(collector.requests).toEqual([])
  } finally {
    await collector.close()
    await other.close()
    await rm(home, { recursive: true, force: true })
  }
})

it.each([
  'missing',
  'refused',
  'throwing',
  'async',
  'rejected-promise',
  'thenable',
  'destination',
  'gate-abort',
  'valid',
])('requires live production send authority immediately before dispatch (%s)', async (mode) => {
  const fetch = vi.fn(async () => Response.json({}))
  vi.stubGlobal('fetch', fetch)
  const execution = mockScopeExecution(fetch)
  const config = { enabled: true, endpoint: 'http://scope.invalid' }
  const transport = new OtlpTransport(config, { requireAuthorization: true })
  const gateController = new AbortController()
  const scope: ObservabilityExportScope = {
    signal: gateController.signal,
    destinationKey: mode === 'destination' ? 'wrong' : observabilityDestinationKey(config),
    authorizeSend: async () => {},
    beforeSend: (() => {
      if (mode === 'throwing') throw Error('revoked')
      if (mode === 'gate-abort') {
        gateController.abort()
        return true
      }
      if (mode === 'async') return Promise.resolve(true)
      if (mode === 'rejected-promise') return Promise.reject(Error('invalid async scope'))
      if (mode === 'thenable')
        return {
          // biome-ignore lint/suspicious/noThenProperty: an intentionally invalid owner gate must be refused.
          then: () => {},
        }
      return mode === 'valid'
    }) as () => boolean,
  }
  try {
    transport.add('logs', { body: { stringValue: 'scoped' } }, {}, mode === 'missing' ? undefined : { scope })
    await transport.flush()
    expect(fetch).toHaveBeenCalledTimes(mode === 'valid' ? 1 : 0)
    if (mode !== 'valid') expect(transport.health().dropped).toBe(1)
  } finally {
    await transport.dispose()
    execution.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('fences authorization await and retains revoked in-flight capacity until settlement', async () => {
  const config = { enabled: true, endpoint: 'http://scope.invalid', queueSize: 2 }
  let resumeAuth!: () => void, resumeRequest!: (response: Response) => void
  const fetch = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        resumeRequest = resolve
      }),
  )
  vi.stubGlobal('fetch', fetch)
  const execution = mockScopeExecution(fetch)
  const transport = new OtlpTransport(config, { requireAuthorization: true })
  const first = new AbortController()
  const scope: ObservabilityExportScope = {
    signal: first.signal,
    destinationKey: observabilityDestinationKey(config),
    beforeSend: () => true,
    authorizeSend: () =>
      new Promise<void>((resolve) => {
        resumeAuth = resolve
      }),
  }
  try {
    transport.add('logs', { body: { stringValue: 'old' } }, {}, { scope })
    const authorizing = transport.flush()
    first.abort()
    resumeAuth()
    await authorizing
    expect(fetch).not.toHaveBeenCalled()
    expect(transport.health().dropped).toBe(1)
    const active = new AbortController()
    const live = { ...scope, signal: active.signal, authorizeSend: async () => {} }
    transport.add('logs', { body: { stringValue: 'inflight' } }, {}, { scope: live })
    const pending = transport.flush()
    await Promise.resolve()
    await Promise.resolve()
    expect(fetch).toHaveBeenCalledTimes(1)
    active.abort()
    const next = { ...live, signal: new AbortController().signal }
    transport.add('logs', { body: { stringValue: 'next' } }, {}, { scope: next })
    transport.add('logs', { body: { stringValue: 'overflow' } }, {}, { scope: next })
    expect(transport.health()).toMatchObject({ queued: 1, dropped: 3 })
    resumeRequest(Response.json({}))
    await pending
    expect(transport.health()).toMatchObject({ queued: 1, dropped: 3 })
    const drained = transport.flush()
    await Promise.resolve()
    await Promise.resolve()
    resumeRequest(Response.json({}))
    await drained
    expect(transport.health().queued).toBe(0)
  } finally {
    resumeRequest?.(Response.json({}))
    await transport.dispose()
    execution.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('exports canonical replacement gauges and exact request-correlated accounting without raw usage', async () => {
  const collector = await memoryCollector()
  const provider = createObservability({ enabled: true, endpoint: collector.endpoint })
  const release = provider.bindSession('canonical-session')
  const ts = '2026-01-01T00:00:00.000Z'
  for (const row of [
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'step/start', { step: 1 }),
    event(3, 'request/header', { model: 'private-model' }),
    event(4, 'request/sent', {}),
    event(5, 'assistant/message', {}),
    event(6, 'cost/ledger', { tokens: { input: 999, output: 999 } }),
    event(7, 'step/end', {}),
    event(8, 'turn/end', { reason: 'completed' }),
  ])
    provider.observe('canonical-session', { ...row, ts })
  const batch = {
    cutId: 'a'.repeat(64),
    sourceCut: 8,
    turnStartSeq: 1,
    calls: [
      {
        id: 'b'.repeat(64),
        seq: 6,
        requestSeq: 4,
        stepStartSeq: 2,
        startedAt: ts,
        endedAt: ts,
        attributes: {
          'gen_ai.request.model': 'gpt-4.1',
          'gen_ai.usage.input_tokens': 16,
          'gen_ai.usage.output_tokens': 8,
          'gen_ai.usage.cache_read.input_tokens': 4,
          'gen_ai.usage.cache_write.input_tokens': 2,
          'gen_ai.usage.reasoning.output_tokens': 3,
          'agh.tokens.complete': true,
          'agh.cost.usd_micros': 12,
          'agh.cost.credits': 0.25,
          'agh.cost.source': 'gateway',
          'agh.cost.unit': 'credits',
        },
      },
    ],
  }
  try {
    expect(provider.observeCanonical).toBeTypeOf('function')
    provider.observeCanonical!('canonical-session', batch)
    provider.observeCanonical!('canonical-session', batch)
    provider.observeCanonical!('canonical-session', {
      ...batch,
      sourceCut: 9,
      calls: [
        {
          ...batch.calls[0]!,
          attributes: { ...batch.calls[0]!.attributes, 'gen_ai.usage.output_tokens': 10 },
        },
      ],
    })
    release()
    await provider.dispose()
    const payload = JSON.stringify(collector.requests)
    expect(payload).not.toContain('"doubleValue":999')
    expect(payload).not.toContain('"asDouble":999')
    const logs = records(collector, 'Logs') as any[]
    const accounting = logs.filter((row) => row.body?.stringValue === 'agh.accounting.call')
    expect(accounting).toHaveLength(2)
    expect(accounting[0]?.spanId).toBe(
      records(collector, 'Spans').find((row) => row.name === 'model')?.spanId,
    )
    expect(accounting[0]?.timeUnixNano).toBe(String(BigInt(Date.parse(ts)) * 1000000n))
    const metrics = collector.requests
      .flatMap((r) => (r.body.resourceMetrics as any[]) ?? [])
      .flatMap((r) => r.scopeMetrics.flatMap((scope: any) => scope.metrics))
    expect(
      metrics.find((row: any) => row.name === 'gen_ai.usage.input_tokens')?.gauge.dataPoints[0].asDouble,
    ).toBe(16)
    expect(
      metrics
        .filter((row: any) => row.name === 'gen_ai.usage.output_tokens')
        .flatMap((row: any) => row.gauge.dataPoints.map((point: any) => point.asDouble)),
    ).toEqual([8, 10])
    expect(payload).toContain('agh.tokens.complete')
    expect(metrics.find((row: any) => row.name === 'agh.cost.credits')?.gauge.dataPoints[0].asDouble).toBe(
      0.25,
    )
  } finally {
    await provider.dispose()
    await collector.close()
  }
})

it('prints reviewed builtin tool labels only for exact original versioned fingerprints', () => {
  const map = (observability as any).mapReviewedToolAttributes
  expect(map).toBeTypeOf('function')
  expect(
    map({
      definitionFingerprint: '1738f81e90cdc81c77fe4059ff939023ceb19f8828b060f0f856b6233d59e676',
      version: 'sha256',
    }),
  ).toEqual({ 'gen_ai.tool.name': 'read' })
  for (const proof of [
    { name: 'read' },
    { definitionFingerprint: 'a'.repeat(64), version: 'sha256' },
    {
      definitionFingerprint: '1738f81e90cdc81c77fe4059ff939023ceb19f8828b060f0f856b6233d59e676',
      version: 'future',
    },
  ])
    expect(map(proof)).toEqual({})
})

it('rechecks captured content permission after held owner authority while preserving metadata', async () => {
  const config = { enabled: true, endpoint: 'http://content-scope.invalid', redaction: 'content' as const }
  const requests: string[] = []
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    requests.push(String(init?.body))
    return Response.json({})
  })
  vi.stubGlobal('fetch', fetch)
  const execution = mockScopeExecution(fetch)
  let allowed = true,
    enter!: () => void,
    resume!: () => void
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const held = new Promise<void>((resolve) => {
    resume = resolve
  })
  const context = {
    scope: {
      signal: new AbortController().signal,
      destinationKey: observabilityDestinationKey(config),
      authorizeSend: async () => {
        enter()
        await held
      },
      beforeSend: () => true,
      contentAllowed: () => allowed,
    },
  }
  const provider = createObservability(config, { requireAuthorization: true })
  const release = provider.bindSession('s')
  try {
    provider.observe('s', event(1, 'user/message', { content: 'permission-revoked-before-send' }), context)
    const pending = provider.flush()
    await entered
    allowed = false
    resume()
    await pending
    expect(fetch).not.toHaveBeenCalled()
    provider.observe('s', event(2, 'user/message', { content: 'metadata-has-no-content' }), context)
    await provider.flush()
    expect(fetch).toHaveBeenCalled()
    const payload = JSON.stringify(requests)
    expect(payload).toContain('user/message')
    expect(payload).not.toContain('permission-revoked-before-send')
    expect(payload).not.toContain('metadata-has-no-content')
  } finally {
    resume()
    release()
    await provider.dispose()
    execution.mockRestore()
    vi.unstubAllGlobals()
  }
})

it.each(['present', 'evicted'] as const)(
  'emits stable late accounting replacements when the original random association is %s',
  (mode) => {
    const wire: Array<{ signal: string; value: unknown; resource: unknown }> = []
    const canonical = createCanonicalTelemetry({
      add(signal: string, value: unknown, resource: unknown) {
        wire.push({ signal, value, resource })
      },
      dropped: 0,
    } as unknown as OtlpTransport)
    canonical.remember('s', 4, {
      traceId: 'original-trace',
      spanId: 'original-span',
      resource: { 'session.id': 'original-session' },
    })
    if (mode === 'evicted')
      for (let i = 0; i < 1030; i++)
        canonical.remember('s', i + 10, { traceId: 'other-trace', spanId: `other-${i}` })
    const batch = {
      cutId: 'a'.repeat(64),
      sourceCut: 2000,
      turnStartSeq: 1,
      revision: {
        sourceSeq: 2000,
        changeDigest: 'd'.repeat(64),
        originalTurnId: 'c'.repeat(64),
        mode: 'replacement' as const,
      },
      calls: [
        {
          id: 'b'.repeat(64),
          seq: 6,
          requestSeq: 4,
          stepStartSeq: 2,
          startedAt: null,
          endedAt: '2026-01-01T00:00:00.000Z',
          attributes: { 'agh.cost.usd_micros': 12 },
        },
      ],
    }
    expect(canonical.observeRevision).toBeTypeOf('function')
    canonical.observeRevision('s', batch)
    canonical.observeRevision('s', batch)
    canonical.observeRevision('s', {
      ...batch,
      sourceCut: 2001,
      revision: { ...batch.revision, sourceSeq: 2001, changeDigest: 'e'.repeat(64) },
      calls: [{ ...batch.calls[0]!, attributes: { 'agh.cost.usd_micros': 15 } }],
    })
    canonical.observeRevision('s', batch)
    const logs = wire.filter((row) => row.signal === 'logs')
    expect(logs).toHaveLength(2)
    for (const row of logs) {
      expect(row.value).toMatchObject({
        body: { stringValue: 'agh.accounting.call' },
        attributes: expect.arrayContaining([
          { key: 'agh.call.id', value: { stringValue: 'b'.repeat(64) } },
          { key: 'agh.turn.id', value: { stringValue: 'c'.repeat(64) } },
        ]),
      })
      if (mode === 'evicted') {
        expect(row.value).not.toHaveProperty('traceId')
        expect(row.value).not.toHaveProperty('spanId')
        expect(row.resource).toBeUndefined()
      } else expect(row.value).toMatchObject({ traceId: 'original-trace', spanId: 'original-span' })
    }
    expect(wire.filter((row) => row.signal === 'metrics').map((row) => row.value)).toMatchObject(
      [12, 15].map((asDouble) => ({ gauge: { dataPoints: [{ asDouble }] } })),
    )
    expect(wire.some((row) => row.signal === 'traces')).toBe(false)
  },
)

it('seals scope capture without flushing and retains its slot through the original request drain', async () => {
  vi.useFakeTimers()
  const previous = deploymentFetch.execute
  let finish!: () => void
  const original = new Promise<void>((resolve) => {
    finish = resolve
  })
  const requests: string[] = []
  deploymentFetch.execute = (_input, init) => {
    requests.push(String(init?.body))
    return { result: Promise.resolve(Response.json({})), drained: original }
  }
  const config = { enabled: true, endpoint: 'http://scope.invalid', queueSize: 2 }
  const transport = new OtlpTransport(config, { requireAuthorization: true })
  const controller = new AbortController(),
    next = new AbortController()
  const scope = {
    signal: controller.signal,
    destinationKey: observabilityDestinationKey(config),
    authorizeSend: async () => {},
    beforeSend: () => true,
  }
  const nextScope = { ...scope, signal: next.signal }
  try {
    expect(transport.drainScope).toBeTypeOf('function')
    transport.add('logs', { body: { stringValue: 'original' } }, {}, { scope })
    const draining = transport.drainScope(scope)
    expect(transport.drainScope(scope)).toBe(draining)
    let done = false
    void draining.then(() => {
      done = true
    })
    transport.add('logs', { body: { stringValue: 'sealed' } }, {}, { scope })
    await vi.advanceTimersByTimeAsync(4999)
    expect(requests).toEqual([])
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(requests).toHaveLength(1)
    expect(done).toBe(false)
    controller.abort()
    transport.add('logs', { body: { stringValue: 'must-wait' } }, {}, { scope: nextScope })
    transport.add('logs', { body: { stringValue: 'cannot-borrow-held-slot' } }, {}, { scope: nextScope })
    expect(transport.health()).toMatchObject({ queued: 1, dropped: 3 })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(requests).toHaveLength(1)
    expect(done).toBe(false)
    finish()
    await draining
    expect(done).toBe(true)
    transport.add('logs', { body: { stringValue: 'after-drain' } }, {}, { scope: nextScope })
    expect(transport.health().queued).toBe(2)
  } finally {
    finish()
    next.abort()
    await transport.dispose()
    if (previous === undefined) delete deploymentFetch.execute
    else deploymentFetch.execute = previous
    vi.useRealTimers()
  }
})

it.each(['authorization', 'execution'] as const)(
  'closes without joining an unproved original %s, which keeps its slot and proofs',
  async (original) => {
    const previous = deploymentFetch.execute
    // Link loss and aborted or failed requests never prove their original drain in this process.
    const unproved = new Promise<never>(() => {})
    let executions = 0
    deploymentFetch.execute = (_input, init) => {
      executions++
      const result = new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      return { result, drained: unproved }
    }
    const config = { enabled: true, endpoint: 'http://scope.invalid', batchSize: 1 }
    const transport = new OtlpTransport(config, { requireAuthorization: true })
    const controller = new AbortController()
    let authorizations = 0
    const scope = {
      signal: controller.signal,
      destinationKey: observabilityDestinationKey(config),
      authorizeSend: () => {
        authorizations++
        return original === 'authorization' ? unproved : Promise.resolve()
      },
      beforeSend: () => true,
    }
    try {
      transport.add('logs', { body: { stringValue: 'original' } }, {}, { scope })
      void transport.flush()
      await vi.waitFor(() => expect(original === 'authorization' ? authorizations : executions).toBe(1))
      let scopeDrained = false,
        lifetimeDrained = false
      void transport.drainScope(scope).then(() => {
        scopeDrained = true
      })
      expect(transport.lifetimeDrained).toBeInstanceOf(Promise)
      void transport.lifetimeDrained?.then(() => {
        lifetimeDrained = true
      })
      // An owner fence aborts what it can; the original itself stays unproved.
      controller.abort()
      await transport.dispose()
      await setImmediate()
      expect(transport.health()).toMatchObject({ status: 'closed', queued: 0, dropped: 1 })
      expect(executions).toBe(original === 'authorization' ? 0 : 1)
      expect(scopeDrained).toBe(false)
      expect(lifetimeDrained).toBe(false)
    } finally {
      if (previous === undefined) delete deploymentFetch.execute
      else deploymentFetch.execute = previous
    }
  },
)

it('forwards the original scope and lifetime promises through every facade with the actual provider receiver', async () => {
  const home = await mkdtemp(join(tmpdir(), 'observer-facade-drain-'))
  const actual = createObservability({ enabled: false }, { requireAuthorization: true })
  const originalDispose = actual.dispose.bind(actual)
  let scopeDone!: () => void,
    lifetimeDone!: () => void,
    closed = false
  const scopeDrain = new Promise<void>((resolve) => {
      scopeDone = resolve
    }),
    lifetime = new Promise<void>((resolve) => {
      lifetimeDone = resolve
    })
  actual.drainScope = function (this: typeof actual) {
    if (this !== actual) throw Error('wrong original provider receiver')
    return scopeDrain
  }
  Object.defineProperty(actual, 'lifetimeDrained', { value: lifetime })
  actual.dispose = async () => {
    closed = true
  }
  const factory = vi.spyOn(providerModule, 'createObservability').mockReturnValue(actual)
  const first = acquireObservability(home),
    second = acquireObservability(home)
  const scope = {
    signal: new AbortController().signal,
    destinationKey: 'a'.repeat(64),
    beforeSend: () => true,
    authorizeSend: async () => {},
  }
  try {
    expect(first.drainScope?.(scope)).toBe(scopeDrain)
    expect(second.drainScope?.(scope)).toBe(scopeDrain)
    expect(first.lifetimeDrained).toBe(lifetime)
    expect(second.lifetimeDrained).toBe(lifetime)
    let drained = false
    void lifetime.then(() => {
      drained = true
    })
    await first.dispose()
    expect(closed).toBe(false)
    expect(drained).toBe(false)
    await second.dispose()
    expect(closed).toBe(true)
    expect(drained).toBe(false)
    scopeDone()
    lifetimeDone()
    await lifetime
    expect(drained).toBe(true)
  } finally {
    scopeDone()
    lifetimeDone()
    await first.dispose()
    await second.dispose()
    factory.mockRestore()
    await originalDispose()
    await rm(home, { recursive: true, force: true })
  }
})

it.each(['observed-change', 'observed-invalid'] as const)(
  'binds immediate configuration readiness to the exact live original provider and preserves identical-config scopes (%s)',
  async (transition) => {
    const { configureExporter, registerObservabilityFacade } = await import('../src/runtime.js')
    const configModule = await import('../src/config.js')
    const reads = vi.spyOn(configModule, 'readObservabilityConfig')
    vi.useFakeTimers()
    const home = await mkdtemp(join(tmpdir(), 'observer-config-binding-'))
    const first = acquireObservability(home),
      second = acquireObservability(home)
    const a = observability.validateObservability({ enabled: true, endpoint: 'http://first.invalid' })
    const b = observability.validateObservability({ enabled: true, endpoint: 'http://second.invalid' })
    const poll = async () => {
      const next = reads.mock.results.length
      await vi.advanceTimersByTimeAsync(1000)
      const original = reads.mock.results[next]
      if (original?.type !== 'return') throw Error('owning configuration poll did not start')
      // Join the actual filesystem read (including its finally); fake time only triggers polling.
      await original.value.catch(() => undefined)
    }
    try {
      expect(configureExporter(`${home}/absent`, a, first)).toBeUndefined()
      expect(configureExporter(home, a, { ...first })).toBeUndefined()
      const foreign = { ...first }
      registerObservabilityFacade({}, foreign, () => true)
      expect(configureExporter(home, a, foreign)).toBeUndefined()
      let live = true
      const serviceFacade = { ...first }
      registerObservabilityFacade(first, serviceFacade, () => live)
      const serviceBinding = configureExporter(home, a, serviceFacade)
      expect(serviceBinding?.current()).toBe(true)
      live = false
      expect(serviceBinding?.current()).toBe(false)
      expect(configureExporter(home, a, serviceFacade)).toBeUndefined()
      const binding = configureExporter(home, a, first)
      expect(binding?.current()).toBe(true)
      const same = configureExporter(home, { ...a }, second)
      expect(same?.current()).toBe(true)
      expect(binding?.current()).toBe(true)
      expect(configureExporter(home, b, first)?.current()).toBe(true)
      expect(binding?.current()).toBe(false)
      expect(same?.current()).toBe(false)
      const originalA = configureExporter(home, a, first)
      expect(originalA?.current()).toBe(true)
      if (transition === 'observed-change') {
        await writeFile(join(home, 'observability.json'), JSON.stringify(b), { mode: 0o600 })
        await poll()
        await vi.waitFor(() => expect(originalA?.current()).toBe(false))
        const observedB = configureExporter(home, b, first)
        expect(observedB?.current()).toBe(true)
        await writeFile(join(home, 'observability.json'), JSON.stringify(a), { mode: 0o600 })
        await poll()
        await vi.waitFor(() => expect(observedB?.current()).toBe(false))
      } else {
        await writeFile(join(home, 'observability.json'), '{invalid', { mode: 0o600 })
        await poll()
        await vi.waitFor(() => expect(originalA?.current()).toBe(false))
        expect(first.health?.().status).toBe('disabled')
        await writeFile(join(home, 'observability.json'), JSON.stringify(a), { mode: 0o600 })
        await poll()
        expect(first.health?.().status).toBe('idle')
      }
      expect(originalA?.current()).toBe(false)
      const renewed = configureExporter(home, a, first)
      expect(renewed?.current()).toBe(true)
      await poll()
      await poll()
      expect(renewed?.current()).toBe(true)
      await first.dispose()
      expect(configureExporter(home, a, first)).toBeUndefined()
    } finally {
      await first.dispose()
      await second.dispose()
      await second.lifetimeDrained
      vi.useRealTimers()
      reads.mockRestore()
      await rm(home, { recursive: true, force: true })
    }
  },
)

function exportScope(config: { enabled: boolean; endpoint: string }) {
  const controller = new AbortController()
  const scope: ObservabilityExportScope = {
    signal: controller.signal,
    destinationKey: observabilityDestinationKey(config),
    authorizeSend: vi.fn(async () => {}),
    beforeSend: vi.fn(() => true),
  }
  return { controller, scope }
}

it.each(['parent', 'child', 'reject', 'throw'] as const)(
  'holds both paired trace drains through original authorization settlement (%s)',
  async (mode) => {
    const config = {
      enabled: true,
      endpoint: 'http://pair.invalid',
      queueSize: 1,
      shutdownPolicy: 'discard' as const,
    }
    const transport = new OtlpTransport(config, { requireAuthorization: true })
    const parent = exportScope(config),
      child = exportScope(config)
    const scopes = [parent, child]
    const heldIndex = mode === 'parent' || mode === 'throw' ? 1 : 0
    let release!: () => void, enter!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    const signals: AbortSignal[] = []
    let cancelled: Promise<void> | undefined
    for (const [index, owner] of scopes.entries())
      owner.scope.authorizeSend = (signal) => {
        if (!cancelled)
          cancelled = signal.aborted
            ? Promise.resolve()
            : new Promise<void>((resolve) =>
                signal.addEventListener('abort', () => resolve(), { once: true }),
              )
        signals.push(signal)
        if (index === heldIndex) {
          enter()
          return held
        }
        if (mode === 'throw') throw Error('peer refused synchronously')
        if (mode === 'reject') return Promise.reject(Error('peer refused asynchronously'))
        return Promise.resolve()
      }
    const execution = vi.spyOn(deploymentFetch, 'execute').mockImplementation(() => {
      throw Error('refused pair must not dispatch')
    })
    let flushing: Promise<void> | undefined
    try {
      transport.addPairedTrace({ name: 'held authorization' }, {}, parent.scope, child.scope)
      let flushed = false
      flushing = transport.flush()
      void flushing.then(() => {
        flushed = true
      })
      await entered
      const done = [false, false]
      const drains = scopes.map((owner, index) =>
        transport.drainScope(owner.scope).then(() => {
          done[index] = true
        }),
      )
      if (mode === 'parent') parent.controller.abort()
      if (mode === 'child') child.controller.abort()
      if (!cancelled) throw Error('missing original authorization cancellation')
      await cancelled
      await setImmediate()
      expect(flushed).toBe(false)
      expect(signals).toHaveLength(2)
      expect(signals[0]).toBe(signals[1])
      expect(signals[0]?.aborted).toBe(true)
      expect(done).toEqual([false, false])
      const nextParent = exportScope(config),
        nextChild = exportScope(config)
      transport.addPairedTrace(
        { name: 'cannot borrow pending original' },
        {},
        nextParent.scope,
        nextChild.scope,
      )
      expect(transport.health().dropped).toBe(mode === 'parent' || mode === 'child' ? 2 : 1)
      expect(execution).not.toHaveBeenCalled()
      release()
      await flushing
      await Promise.all(drains)
      expect(done).toEqual([true, true])
      expect(transport.health()).toMatchObject({ queued: 0, dropped: 2 })
    } finally {
      release()
      parent.controller.abort()
      child.controller.abort()
      await flushing
      await transport.dispose()
      execution.mockRestore()
    }
  },
)

it.each(['parent', 'child'] as const)(
  'retains one paired trace reservation and both drains through original HTTP cleanup (%s)',
  async (revoked) => {
    const config = {
      enabled: true,
      endpoint: 'http://pair.invalid',
      queueSize: 2,
      shutdownPolicy: 'discard' as const,
    }
    const transport = new OtlpTransport(config, { requireAuthorization: true })
    const parent = exportScope(config),
      child = exportScope(config)
    const nextParent = exportScope(config),
      nextChild = exportScope(config)
    let release!: () => void, enter!: () => void
    const original = new Promise<void>((resolve) => {
      release = resolve
    })
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    let requestSignal: AbortSignal | undefined
    let bodyEOF!: () => void
    const bodyEnded = new Promise<void>((resolve) => {
      bodyEOF = resolve
    })
    const execution = vi.spyOn(deploymentFetch, 'execute').mockImplementation((_input, init) => {
      requestSignal = init?.signal ?? undefined
      enter()
      let sent = false
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (!sent) {
              sent = true
              controller.enqueue(new TextEncoder().encode('{}'))
            } else {
              controller.close()
              bodyEOF()
            }
          },
        },
        { highWaterMark: 0 },
      )
      return { result: Promise.resolve(new Response(body)), drained: original }
    })
    let flushing: Promise<void> | undefined
    try {
      const value = { name: 'one physical metadata record', marker: 'x'.repeat(600000) }
      transport.addPairedTrace(value, {}, parent.scope, child.scope)
      let flushed = false
      flushing = transport.flush()
      void flushing.then(() => {
        flushed = true
      })
      await entered
      const done = [false, false]
      const drains = [parent.scope, child.scope].map((scope, index) =>
        transport.drainScope(scope).then(() => {
          done[index] = true
        }),
      )
      await bodyEnded
      await setImmediate()
      expect(flushed).toBe(false)
      expect(done).toEqual([false, false])
      ;(revoked === 'parent' ? parent : child).controller.abort()
      await setImmediate()
      expect(flushed).toBe(false)
      expect(requestSignal?.aborted).toBe(true)
      transport.addPairedTrace(value, {}, nextParent.scope, nextChild.scope) // Retired original still owns its bytes.
      transport.addPairedTrace({ name: 'one free row' }, {}, nextParent.scope, nextChild.scope)
      transport.addPairedTrace({ name: 'no free row' }, {}, nextParent.scope, nextChild.scope)
      expect(transport.health()).toMatchObject({ queued: 1, dropped: 3 })
      expect(done).toEqual([false, false])
      expect(execution).toHaveBeenCalledTimes(1)
      release()
      await flushing
      await Promise.all(drains)
      expect(done).toEqual([true, true])
      expect(transport.health()).toMatchObject({ queued: 1, dropped: 3 })
      await transport.flush()
      expect(execution).toHaveBeenCalledTimes(2)
    } finally {
      release()
      parent.controller.abort()
      child.controller.abort()
      nextParent.controller.abort()
      nextChild.controller.abort()
      await flushing
      await transport.dispose()
      execution.mockRestore()
    }
  },
)

it('groups paired traces only by the same ordered original scope objects', async () => {
  const config = { enabled: true, endpoint: 'http://pair.invalid' }
  const transport = new OtlpTransport(config)
  const parent = exportScope(config),
    child = exportScope(config)
  const copiedChild = { ...child.scope }
  const bodies: string[][] = []
  const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    bodies.push(body.resourceSpans[0].scopeSpans[0].spans.map((span: { name: string }) => span.name))
    return Response.json({})
  })
  vi.stubGlobal('fetch', fetch)
  const execution = mockScopeExecution(fetch)
  try {
    transport.addPairedTrace({ name: 'one' }, {}, parent.scope, child.scope)
    transport.addPairedTrace({ name: 'two' }, {}, parent.scope, child.scope)
    transport.addPairedTrace({ name: 'different child object' }, {}, parent.scope, copiedChild)
    transport.addPairedTrace({ name: 'swapped' }, {}, child.scope, parent.scope)
    transport.add('traces', { name: 'single' }, {}, { scope: parent.scope })
    transport.add('traces', { name: 'unscoped' })
    const parentDrained = transport.drainScope(parent.scope)
    await transport.flush()
    await parentDrained
    expect(bodies).toEqual([
      ['one', 'two'],
      ['different child object'],
      ['swapped'],
      ['single'],
      ['unscoped'],
    ])
    expect(transport.health()).toMatchObject({ queued: 0, dropped: 0 })
    transport.add('traces', { name: 'peer stays open' }, {}, { scope: child.scope })
    expect(transport.health().queued).toBe(1) // Parent drained without sealing or retiring its peer.
    const childDrained = transport.drainScope(child.scope)
    await transport.flush()
    await childDrained
  } finally {
    await transport.dispose()
    execution.mockRestore()
    vi.unstubAllGlobals()
  }
})

it.each(['refuse', 'abort', 'async', 'throw'] as const)(
  'refuses a paired trace when the second final owner gate does not stay valid (%s)',
  async (mode) => {
    const config = { enabled: true, endpoint: 'http://pair.invalid' }
    const transport = new OtlpTransport(config, { requireAuthorization: true })
    const parent = exportScope(config),
      child = exportScope(config)
    child.scope.beforeSend = (() => {
      if (mode === 'throw') throw Error('late refusal')
      if (mode === 'abort') {
        parent.controller.abort()
        return true
      }
      if (mode === 'async') return Promise.reject(Error('invalid asynchronous owner gate'))
      return false
    }) as () => boolean
    const execution = vi.spyOn(deploymentFetch, 'execute').mockImplementation(() => {
      throw Error('must not dispatch')
    })
    try {
      transport.addPairedTrace({ name: 'late gate' }, {}, parent.scope, child.scope)
      await transport.flush()
      expect(parent.scope.authorizeSend).toHaveBeenCalledTimes(1)
      expect(child.scope.authorizeSend).toHaveBeenCalledTimes(1)
      expect(parent.scope.beforeSend).toHaveBeenCalledTimes(1)
      expect(execution).not.toHaveBeenCalled()
      expect(transport.health()).toMatchObject({ queued: 0, dropped: 1 })
    } finally {
      parent.controller.abort()
      child.controller.abort()
      await transport.dispose()
      execution.mockRestore()
    }
  },
)

it('reauthorizes both original scopes for each paired trace retry', async () => {
  vi.useFakeTimers()
  const config = { enabled: true, endpoint: 'http://pair.invalid', batchSize: 1 }
  const transport = new OtlpTransport(config, { requireAuthorization: true })
  const parent = exportScope(config),
    child = exportScope(config)
  let requests = 0
  const execution = vi.spyOn(deploymentFetch, 'execute').mockImplementation(() => {
    const result = Promise.resolve(new Response('{}', { status: ++requests === 1 ? 503 : 200 }))
    return { result, drained: result.then(() => {}) }
  })
  try {
    transport.addPairedTrace({ name: 'retry same pair' }, {}, parent.scope, child.scope)
    await transport.flush()
    expect(transport.health()).toMatchObject({ status: 'backoff', queued: 1 })
    expect(requests).toBe(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(requests).toBe(2)
    expect(parent.scope.authorizeSend).toHaveBeenCalledTimes(2)
    expect(child.scope.authorizeSend).toHaveBeenCalledTimes(2)
    expect(transport.health()).toMatchObject({ queued: 0, dropped: 0 })
  } finally {
    await transport.dispose()
    execution.mockRestore()
    vi.useRealTimers()
  }
})

it('refuses invalid or sealed paired trace dependencies without consuming a row', async () => {
  const config = { enabled: true, endpoint: 'http://pair.invalid', queueSize: 1 }
  const transport = new OtlpTransport(config, { requireAuthorization: true })
  const parent = exportScope(config),
    child = exportScope(config)
  const sealed = exportScope(config),
    aborted = exportScope(config)
  const foreign = exportScope({ enabled: true, endpoint: 'http://foreign.invalid' })
  const execution = mockScopeExecution(async () => Response.json({}))
  try {
    await transport.drainScope(sealed.scope)
    aborted.controller.abort()
    for (const [left, right] of [
      [parent.scope, parent.scope],
      [parent.scope, foreign.scope],
      [foreign.scope, parent.scope],
      [sealed.scope, parent.scope],
      [parent.scope, sealed.scope],
      [aborted.scope, parent.scope],
      [parent.scope, aborted.scope],
      [parent.scope, {} as ObservabilityExportScope],
    ] as const) {
      transport.addPairedTrace({ name: 'refused' }, {}, left, right)
    }
    expect(transport.health()).toMatchObject({ queued: 0, dropped: 8 })
    transport.addPairedTrace({ name: 'accepted' }, {}, parent.scope, child.scope)
    expect(transport.health().queued).toBe(1)
    await transport.flush()
    expect(transport.health()).toMatchObject({ queued: 0, dropped: 8 })
  } finally {
    await transport.dispose()
    execution.mockRestore()
  }
})

it.each(['disable', 'destination'] as const)(
  'settles sealed paired trace drains after configuration discards unsent rows (%s)',
  async (mode) => {
    const config = { enabled: true, endpoint: 'http://pair.invalid' }
    const transport = new OtlpTransport(config, { requireAuthorization: true })
    const parent = exportScope(config),
      child = exportScope(config)
    const execution = vi.spyOn(deploymentFetch, 'execute').mockImplementation(() => {
      throw Error('unsent row must not dispatch')
    })
    transport.addPairedTrace({ name: 'sealed before configuration clears' }, {}, parent.scope, child.scope)
    const done = [false, false]
    const drains = [parent.scope, child.scope].map((scope, index) =>
      transport.drainScope(scope).then(() => {
        done[index] = true
      }),
    )
    try {
      transport.configure(
        mode === 'disable' ? { ...config, enabled: false } : { ...config, endpoint: 'http://next.invalid' },
      )
      await setImmediate()
      expect(transport.health()).toMatchObject({ queued: 0, dropped: 1 })
      expect(done).toEqual([true, true])
      await Promise.all(drains)
      expect(execution).not.toHaveBeenCalled()
    } finally {
      parent.controller.abort()
      child.controller.abort()
      await transport.dispose()
      await Promise.all(drains)
      execution.mockRestore()
    }
  },
)
