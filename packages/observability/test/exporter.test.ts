import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EventEnvelope } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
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

it('scrubs credential fields, referenced secrets and private roots even with content opt-in', async () => {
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
    privateRoots: ['/private/state', 'C:\\private\\state'],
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
        args: { path: 'C:\\PRIVATE\\state\\config' },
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
      'private-file-body',
    ])
      expect(wire).not.toContain(value)
  } finally {
    vi.unstubAllEnvs()
    await provider.dispose()
    await collector.close()
  }
})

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
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 200)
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

it('keeps a held batch and session watermark through a generation lease switch', async () => {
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
    expect(records(collector, 'Logs')).toHaveLength(2)
    expect(JSON.stringify(collector.requests)).toContain('old-approved-content')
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

it('aggregates pending metric series, exposes eviction and isolates malformed records', async () => {
  const collector = await memoryCollector()
  const transport = new OtlpTransport({ enabled: true, endpoint: collector.endpoint, batchSize: 512 })
  const point = (name: string, amount: number) => ({
    name,
    unit: '1',
    sum: {
      isMonotonic: true,
      aggregationTemporality: 1,
      dataPoints: [{ attributes: [], startTimeUnixNano: '1', timeUnixNano: '2', asDouble: amount }],
    },
  })
  try {
    for (let i = 0; i < 4097; i++) transport.add('metrics', point('metric-' + i, 1))
    transport.add('metrics', point('metric-4096', 2))
    transport.add('logs', { circular: 2n })
    expect(transport.health()).toMatchObject({ seriesDropped: 1, dropped: 1 })
    await transport.flush()
    const payload = JSON.stringify(collector.requests)
    expect(payload).toContain('agh.observability.series_dropped')
    expect(payload).toContain('"asDouble":3')
    expect(payload).not.toContain('"name":"metric-0"')
  } finally {
    await transport.dispose()
    await collector.close()
  }
})

it('withholds content for a late child and unmatched result and counts a reordered tool once', async () => {
  const collector = await memoryCollector()
  const provider = createObservability({
    enabled: true,
    endpoint: collector.endpoint,
    redaction: 'content',
    metricsSessionResource: true,
    batchSize: 1024,
  })
  try {
    const parent = provider.bindSession('s', { privateRoots: ['/private/test'] })
    provider.observe(
      's',
      event(1, 'tool/call', { name: 'read', toolUseId: 'p', args: { path: '/private/test/f' } }),
    )
    parent()
    for (let index = 0; index < 513; index++) provider.bindSession(String(index))()
    const child = provider.bindSession('late', {
      parentSessionKey: 's',
      forkBoundarySeq: 10,
      generation: 'late-child',
    })
    provider.observe('late', event(11, 'user/message', { content: 'late private body' }))
    provider.observe(
      'late',
      event(12, 'cost/ledger', { effectId: 'inherited', adjustment: { of: 9, delta: -1 } }),
    )
    child()
    const standalone = provider.bindSession('reordered', {
      privateRoots: ['/private/test'],
      generation: 'reordered',
    })
    provider.observe('reordered', event(1, 'turn/start', { turn: 1 }))
    provider.observe(
      'reordered',
      event(3, 'tool/result', { toolUseId: 'r', content: 'unmatched private body' }),
    )
    provider.observe(
      'reordered',
      event(6, 'assistant/message', { content: [{ type: 'text', text: 'derivative private summary' }] }),
    )
    provider.observe(
      'reordered',
      event(2, 'tool/call', { toolUseId: 'r', name: 'read', args: { path: '/private/test/f' } }),
    )
    provider.observe('reordered', event(4, 'tool/call', { toolUseId: 'err', name: 'test' }))
    provider.observe('reordered', event(7, 'turn/end', { reason: 'completed' }))
    provider.observe('reordered', event(5, 'tool/result', { toolUseId: 'err', isError: true }))
    standalone()
    await provider.dispose()
    const wire = JSON.stringify(collector.requests)
    for (const value of [
      'derivative private summary',
      'late private body',
      'unmatched private body',
      'agh.cost.adjustment_credits_micros',
    ])
      expect(wire).not.toContain(value)
    const owned = collector.requests
      .filter((r) => r.path === '/v1/metrics' && JSON.stringify(r.body).includes('reordered'))
      .map((r) => JSON.stringify(r.body))
      .join('')
    for (const name of ['agh.turn.duration', 'agh.tool.duration', 'agh.tool.errors', 'agh.tool.calls'])
      expect(owned).toContain(name)
    expect(owned).not.toContain('aborted')
  } finally {
    await provider.dispose()
    await collector.close()
  }
})
it('schedules a waiting metric before a log backlog drains', async () => {
  const collector = await memoryCollector()
  const transport = new OtlpTransport({ enabled: true, endpoint: collector.endpoint, batchSize: 1 })
  try {
    for (let i = 0; i < 8; i++) transport.add('logs', { body: { stringValue: 'next' } })
    transport.add('metrics', {
      name: 'fixture',
      sum: { dataPoints: [{ attributes: [], asDouble: 1, timeUnixNano: '2', startTimeUnixNano: '1' }] },
    })
    await transport.flush()
    expect(collector.requests.findIndex((r) => r.path === '/v1/metrics')).toBe(1)
  } finally {
    await transport.dispose()
    await collector.close()
  }
})

it('only exports bodies from admitted bindings with complete history', async () => {
  const collector = await memoryCollector()
  const provider = createObservability({
    enabled: true,
    endpoint: collector.endpoint,
    redaction: 'content',
    batchSize: 1024,
  })
  try {
    const holders = Array.from({ length: 512 }, (_, i) => provider.bindSession('holder' + i))
    const overflow = provider.bindSession('overflow', { privateRoots: ['/private/blocked'] })
    holders.pop()!()
    provider.observe(
      'overflow',
      event(1, 'assistant/message', { content: [{ type: 'text', text: 'overflow-body-marker' }] }),
    )
    overflow()
    holders.pop()!()
    const release = provider.bindSession('reopened', { incompleteHistory: true })
    provider.observe(
      'reopened',
      event(24, 'assistant/message', { content: [{ type: 'text', text: 'reopened-body-marker' }] }),
    )
    release()
    for (const finish of holders) finish()
    await provider.dispose()
    const payload = JSON.stringify(collector.requests)
    expect(payload).not.toContain('overflow-body-marker')
    expect(payload).not.toContain('reopened-body-marker')
  } finally {
    await provider.dispose()
    await collector.close()
  }
})

it('retains only numeric memory-private corrections and rounds opposite half-microcredits symmetrically', async () => {
  const { memoryPrivateEvent } = await import('@agnes/extension-api')
  const { recordCostMetrics } = await import('../src/cost-metrics.js')
  const adjustment = memoryPrivateEvent(
    event(2, 'cost/ledger', {
      adjustment: { of: 1, delta: -0.0000005, usdMicrosDelta: -4, reason: 'private billing prose' },
    }),
  )
  expect(adjustment.data).toMatchObject({ adjustment: { of: 1, delta: -0.0000005, usdMicrosDelta: -4 } })
  expect(JSON.stringify(adjustment)).not.toContain('private billing prose')
  const values: number[] = []
  const collect = (name: string, value: number) => {
    if (name.endsWith('credits_micros')) values.push(value)
  }
  recordCostMetrics({ purpose: 'inference', tokens: {}, credits: 0.0000005 } as never, 'main', collect)
  recordCostMetrics(adjustment.data as never, 'main', collect)
  expect(values).toEqual([1, -1])
})
