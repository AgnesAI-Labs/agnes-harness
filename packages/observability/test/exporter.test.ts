import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EventEnvelope, ObserverCallView } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { mapGenAiAttributes } from '../src/index.js'
import { createObservability } from '../src/provider.js'
import { acquireObservability } from '../src/runtime.js'
import { OtlpTransport } from '../src/transport.js'
import { memoryCollector } from '../testkit/index.js'

const event = (seq: number, type: string, data = {}): EventEnvelope =>
  ({ seq, type, data, ts: new Date().toISOString() }) as EventEnvelope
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
    expect(wire).toContain('generation-2')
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
  const home = await mkdtemp(join(tmpdir(), 'agh-otlp-upgrade-'))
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
  const old = acquireObservability(home)
  const oldRelease = old.bindSession('s', { generation: 'generation-1', privateRoots: ['/private/state'] })
  old.observe('s', event(1, 'turn/start', { turn: 1 }))
  old.observe('s', event(2, 'user/message', { content: 'old-approved-content' }))
  const pending = old.flush()
  const next = acquireObservability(home, { endpoint: nextCollector.endpoint, redaction: 'metadata' })
  const nextRelease = next.bindSession('s', { generation: 'generation-2' })
  try {
    await old.dispose()
    next.observe('s', event(2, 'user/message', { content: 'old-approved-content' }))
    next.observe('s', event(3, 'user/message', { content: 'new-private-content' }))
    next.observe('s', event(4, 'turn/end', { reason: 'completed' }))
    oldRelease()
    nextRelease()
    resume()
    await pending
    await next.dispose()
    expect(records(collector, 'Logs').length).toBeLessThanOrEqual(2)
    expect(records(nextCollector, 'Logs')).toHaveLength(2)
    expect(records(nextCollector, 'Spans').filter((row) => row.name === 'turn')).toHaveLength(1)
    const wire = JSON.stringify(nextCollector.requests)
    expect(wire).toContain('generation-1')
    for (const marker of ['old-approved-content', 'new-private-content', 'generation-2'])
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
