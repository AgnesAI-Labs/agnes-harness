import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memoryPrivateEvent } from '@agnes/extension-api'
import { type EventEnvelope, httpRpcError, normalizeRpcError, rpcError } from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { observabilityConfig } from '../src/config.js'
import { exportContent } from '../src/content.js'
import { DIAGNOSTIC_JOURNAL_LIMIT, installDiagnosticJournal, readDiagnosticJournal } from '../src/journal.js'
import { createObservability } from '../src/provider.js'
import { acquireObservability } from '../src/runtime.js'
import { OtlpTransport } from '../src/transport.js'
import { memoryCollector } from '../testkit/index.js'

afterEach(() => vi.unstubAllGlobals())

it('requires explicit opt-in and refuses invalid enabled settings without leaking configuration', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agh-observability-'))
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  try {
    const config = observabilityConfig(
      {},
      { AGH_HOME: home, OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' },
    )
    expect(config).toMatchObject({ enabled: false, batchSize: 512, batchMs: 5000 })
    expect(observabilityConfig({ queueSize: 2, batchMs: 20 }, { AGH_HOME: home })).toMatchObject({
      batchSize: 2,
      batchMs: 20,
    })
    const provider = createObservability(config)
    provider.bindSession('synthetic')()
    provider.lifecycle('daemon', 'start')
    provider.queueDepth(2)
    await provider.flush()
    await provider.dispose()
    expect(fetch).not.toHaveBeenCalled()
    for (const explicit of [
      { enabled: true },
      { enabled: true, endpoint: 'https://user:synthetic-password@example.invalid' },
      { enabled: true, endpoint: 'file:///synthetic' },
      { enabled: true, endpoint: 'http://localhost', timeoutMs: -1 },
      {
        enabled: true,
        endpoint: 'http://localhost',
        headers: { authorization: { secretRef: 'synthetic\r\nsecret' } },
      },
    ])
      expect(() => observabilityConfig(explicit, { AGH_HOME: home })).toThrow()
    await writeFile(
      join(home, 'observability.json'),
      JSON.stringify({ enabled: true, endpoint: 'http://localhost:4318' }),
    )
    expect(observabilityConfig({}, { AGH_HOME: home }).enabled).toBe(true)
    expect(observabilityConfig({}, { AGH_HOME: home, OTEL_SDK_DISABLED: 'true' }).enabled).toBe(false)
    const production = acquireObservability(home)
    production.observe('synthetic', {
      seq: 1,
      id: 'synthetic',
      actor: { id: 'synthetic', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      origin: 'system',
      trust: 'trusted',
      type: 'turn/start',
      data: { turn: 1 },
      ts: new Date().toISOString(),
    } as EventEnvelope)
    await production.flush()
    expect(fetch).not.toHaveBeenCalled()
    expect(production.health?.().dropped).toBeGreaterThan(0)
    await production.dispose()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it.each([false, true])(
  'exports accurate safe facts and lifecycle spans (memory privacy=%s)',
  async (memoryPrivate) => {
    const collector = await memoryCollector()
    const provider = createObservability({
      enabled: true,
      endpoint: collector.endpoint,
      redaction: 'content',
    })
    const release = provider.bindSession('synthetic-session')
    let seq = 0
    const event = (type: EventEnvelope['type'], data: EventEnvelope['data']): void =>
      provider.observe(
        'synthetic-session',
        (memoryPrivate ? memoryPrivateEvent : (event: EventEnvelope) => event)({
          id: String(seq + 1),
          actor: { id: 'synthetic', org: 'synthetic', role: 'owner', deptPath: [], attrs: {} },
          origin: 'system',
          trust: 'trusted',
          seq: ++seq,
          ts: new Date().toISOString(),
          type,
          data,
        } as EventEnvelope),
      )
    try {
      event('turn/start', { turn: 1 })
      event('user/message', { content: { text: 'explicitly shared', authorization: 'synthetic-credential' } })
      event('request/header', { model: 'synthetic-model' })
      event('assistant/message', { content: 'explicitly shared response' })
      event('tool/call', { name: 'synthetic-tool', toolUseId: 'call' })
      event('tool/result', { toolUseId: 'call', isError: true, content: { apiKey: 'synthetic-key' } })
      event('cost/ledger', { tokens: { input: 3, output: 2 } })
      event('cost/ledger', { tokens: { input: 4, output: 1 } })
      event('turn/end', { reason: 'error' })
      event('turn/start', { turn: 2 })
      event('turn/end', { reason: 'aborted' })
      event('x/feedback/item', { note: 'LOCAL_FEEDBACK_ONLY', actor: 'LOCAL_FEEDBACK_ACTOR' })
      event('x/feedback/growth', { candidateId: 'LOCAL_FEEDBACK_CANDIDATE' })
      event('x/observer/identity', { streamId: 'LOCAL_OBSERVER_ONLY' })
      provider.lifecycle('daemon', 'start')
      provider.lifecycle('worker', 'start', undefined, 'worker')
      provider.lifecycle('worker', 'restart', undefined, 'worker')
      provider.queueDepth(2)
      release()
      await provider.dispose()
      const payload = JSON.stringify(collector.requests)
      if (memoryPrivate) expect(payload).not.toContain('explicitly shared')
      else expect(payload).toContain('explicitly shared')
      for (const secret of [
        'LOCAL_FEEDBACK_ONLY',
        'LOCAL_OBSERVER_ONLY',
        'LOCAL_FEEDBACK_ACTOR',
        'LOCAL_FEEDBACK_CANDIDATE',
        'x/feedback/',
        'synthetic-credential',
        'synthetic-key',
        'synthetic-session',
        'synthetic-tool',
        'synthetic-model',
      ])
        expect(payload).not.toContain(secret)
      const spans = collector.requests
        .filter((r) => r.path === '/v1/traces')
        .flatMap((r) =>
          (
            r.body.resourceSpans as Array<{
              scopeSpans: Array<{ spans: Array<{ name: string; status: { code: number } }> }>
            }>
          ).flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)),
        )
      expect(spans.find((row) => row.name === 'tool')?.status.code).toBe(2)
      expect(spans.filter((row) => row.name === 'turn').map((row) => row.status.code)).toEqual([2, 2])
      expect(spans.map((row) => row.name)).toEqual(
        expect.arrayContaining(['daemon', 'worker', 'worker.restart']),
      )
      const metrics = collector.requests
        .filter((r) => r.path === '/v1/metrics')
        .flatMap((r) =>
          (
            r.body.resourceMetrics as Array<{
              scopeMetrics: Array<{
                metrics: Array<{ name: string; sum?: { dataPoints: Array<{ asDouble: number }> } }>
              }>
            }>
          ).flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics)),
        )
      expect(metrics.map((row) => row.name)).toEqual(
        expect.arrayContaining([
          'agh.turn.duration',
          'agh.tool.duration',
          'agh.tool.calls',
          'agh.tool.errors',
          'agh.worker.restarts',
          'agh.queue.depth',
        ]),
      )
      expect(metrics.some((row) => row.name === 'agh.tokens.input' || row.name === 'agh.tokens.output')).toBe(
        false,
      )
    } finally {
      await provider.dispose()
      await collector.close()
    }
  },
)

it("E1 labels every record of a child bound with parentSessionKey with its parent's hashed session id, never a raw id", async () => {
  const collector = await memoryCollector()
  const provider = createObservability({ enabled: true, endpoint: collector.endpoint })
  const releases = [
    provider.bindSession('parent-session'),
    provider.bindSession('parent-session/child', { parentSessionKey: 'parent-session' }),
  ]
  let seq = 0
  const event = (key: string, type: EventEnvelope['type'], data: EventEnvelope['data']) =>
    provider.observe(key, {
      id: String(++seq),
      actor: { id: 'synthetic', org: 'synthetic', role: 'owner', deptPath: [], attrs: {} },
      origin: 'system',
      trust: 'trusted',
      seq,
      ts: new Date().toISOString(),
      type,
      data,
    } as EventEnvelope)
  try {
    for (const key of ['parent-session', 'parent-session/child']) {
      event(key, 'turn/start', { turn: 1 })
      event(key, 'tool/call', { name: 'synthetic-tool', toolUseId: 'call' })
      event(key, 'tool/result', { toolUseId: 'call' })
      event(key, 'turn/end', { reason: 'completed' })
    }
    for (const release of releases) release()
    await provider.dispose()
    const payload = JSON.stringify(collector.requests)
    expect(payload).not.toContain('parent-session')
    type Resource = { resource?: { attributes?: { key: string; value: { stringValue?: string } }[] } }
    const resources = collector.requests
      .filter((r) => r.path === '/v1/traces')
      .flatMap((r) => r.body.resourceSpans as Resource[])
      .map((value) =>
        Object.fromEntries((value.resource?.attributes ?? []).map((row) => [row.key, row.value.stringValue])),
      )
      .filter((attributes) => attributes['session.id'])
    const ids = [...new Set(resources.map((attributes) => attributes['session.id']))]
    expect(ids).toHaveLength(2)
    const child = resources.filter((attributes) => attributes['session.parent_id'])
    const parent = resources.filter((attributes) => !attributes['session.parent_id'])
    expect(child.length).toBeGreaterThan(0)
    expect(parent.length).toBeGreaterThan(0)
    // The child's fixed parent attribute equals the parent's own exported session id.
    for (const attributes of child) expect(attributes['session.parent_id']).toBe(parent[0]!['session.id'])
    expect(new Set(child.map((attributes) => attributes['session.id'])).size).toBe(1)
  } finally {
    await provider.dispose()
    await collector.close()
  }
})

it.each(['redaction', 'destination'] as const)(
  'E1 keeps every bind-time resource attribute when configure() rebuilds the session roots (%s change)',
  async (change) => {
    const first = await memoryCollector(),
      second = await memoryCollector()
    const provider = createObservability({ enabled: true, endpoint: first.endpoint })
    const releases = [
      provider.bindSession('parent-session', { version: '1.2.3', workspace: '/synthetic-workspace' }),
      provider.bindSession('parent-session/child', {
        parentSessionKey: 'parent-session',
        version: '1.2.3',
        workspace: '/synthetic-workspace',
      }),
    ]
    let seq = 0
    const event = (key: string, type: EventEnvelope['type'], data: EventEnvelope['data']) =>
      provider.observe(key, {
        id: String(++seq),
        actor: { id: 'synthetic', org: 'synthetic', role: 'owner', deptPath: [], attrs: {} },
        origin: 'system',
        trust: 'trusted',
        seq,
        ts: new Date().toISOString(),
        type,
        data,
      } as EventEnvelope)
    try {
      provider.configure(
        change === 'redaction'
          ? { enabled: true, endpoint: first.endpoint, redaction: 'content' }
          : { enabled: true, endpoint: second.endpoint },
      )
      for (const key of ['parent-session', 'parent-session/child']) {
        event(key, 'turn/start', { turn: 1 })
        event(key, 'turn/end', { reason: 'completed' })
      }
      for (const release of releases) release()
      await provider.dispose()
      const collector = change === 'redaction' ? first : second
      expect(JSON.stringify(collector.requests)).not.toContain('parent-session')
      type Resource = { resource?: { attributes?: { key: string; value: { stringValue?: string } }[] } }
      const resources = collector.requests
        .filter((r) => r.path === '/v1/traces')
        .flatMap((r) => r.body.resourceSpans as Resource[])
        .map((value) =>
          Object.fromEntries(
            (value.resource?.attributes ?? []).map((row) => [row.key, row.value.stringValue]),
          ),
        )
        .filter((attributes) => attributes['session.id'])
      const child = resources.filter((attributes) => attributes['session.parent_id'])
      const parent = resources.filter((attributes) => !attributes['session.parent_id'])
      expect(child.length).toBeGreaterThan(0)
      expect(parent.length).toBeGreaterThan(0)
      // The parent id still equals the parent's session id under the new destination salt.
      for (const attributes of child) expect(attributes['session.parent_id']).toBe(parent[0]!['session.id'])
      for (const attributes of [...child, ...parent]) {
        expect(attributes['service.version']).toBe('1.2.3')
        expect(attributes['agh.workspace.id']).toMatch(/^[a-f0-9]{64}$/)
      }
    } finally {
      await provider.dispose()
      await first.close()
      await second.close()
    }
  },
)

it('bounds delivery and accepts collector refusal without failing the caller', async () => {
  const fetch = vi.fn(async () => new Response('{}', { status: 400 }))
  vi.stubGlobal('fetch', fetch)
  const transport = new OtlpTransport({
    enabled: true,
    endpoint: 'http://collector.invalid',
    batchSize: 1024,
  })
  for (let i = 0; i < 1030; i++) transport.add('traces', { spanId: String(i) })
  await transport.dispose()
  expect(transport.dropped).toBe(1030)
  expect(transport.failures).toBe(2)
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('persists diagnostic ids and projects untrusted history without messages or credentials', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agh-diagnostic-journal-'))
  const stop = installDiagnosticJournal(home)
  const retain = installDiagnosticJournal(home)
  try {
    stop()
    stop()
    const error = normalizeRpcError(rpcError('INTERNAL_ERROR', { detail: 'synthetic-private-secret' }))
    retain()
    const records = readDiagnosticJournal(home, 1, error.data!.diagnosticId)
    expect(records).toHaveLength(1)
    expect(records[0]?.diagnosticId).toBe(error.data!.diagnosticId)
    expect(JSON.stringify(records)).not.toContain('synthetic-private-secret')
    await writeFile(
      join(home, 'diagnostics', 'errors.jsonl'),
      JSON.stringify({
        ...records[0],
        diagnosticId: '11111111-1111-1111-1111-111111111111',
        message: 'synthetic-private-secret',
      }) + '\ninvalid\n',
    )
    const historical = readDiagnosticJournal(home, 1, '11111111-1111-1111-1111-111111111111')
    expect(historical).toHaveLength(1)
    expect(JSON.stringify(historical)).not.toContain('synthetic-private-secret')
    const recent = { ...historical[0], diagnosticId: '22222222-2222-2222-2222-222222222222' }
    await writeFile(
      join(home, 'diagnostics', 'errors.jsonl'),
      JSON.stringify(historical[0]) +
        '\n' +
        (' '.repeat(2049) + '\n').repeat(8) +
        JSON.stringify(recent) +
        '\n',
    )
    // An ID lookup scans the same window as the list, not just the last record's share of it.
    expect(readDiagnosticJournal(home, 1, historical[0]!.diagnosticId)).toEqual([historical[0]])
    expect(readDiagnosticJournal(home, 1, recent.diagnosticId)).toEqual([recent])
    // The window stays bounded: a record older than the retained window is not found.
    await writeFile(
      join(home, 'diagnostics', 'errors.jsonl'),
      JSON.stringify(historical[0]) +
        '\n' +
        (' '.repeat(2049) + '\n').repeat(Math.ceil((DIAGNOSTIC_JOURNAL_LIMIT * 4096) / 2050)) +
        JSON.stringify(recent) +
        '\n',
    )
    expect(readDiagnosticJournal(home, DIAGNOSTIC_JOURNAL_LIMIT, historical[0]!.diagnosticId)).toEqual([])
    expect(readDiagnosticJournal(home, DIAGNOSTIC_JOURNAL_LIMIT, recent.diagnosticId)).toEqual([recent])
  } finally {
    retain()
    stop()
    await rm(home, { recursive: true, force: true })
  }
})

it('journals the admin 502 cause under the returned id and still reads records without one', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agh-diagnostic-journal-'))
  const stop = installDiagnosticJournal(home)
  try {
    const failed = httpRpcError(502, 'E_ADMIN_BACKEND', 'E_ADMIN_BACKEND:backend-disconnected')
    const plain = httpRpcError(502, 'E_ADMIN_BACKEND')
    const forged = httpRpcError(502, 'E_ADMIN_BACKEND', 'E_ADMIN_BACKEND:/srv/private/key sk-live-abc')
    expect(failed.data).not.toHaveProperty('cause')
    const [row] = readDiagnosticJournal(home, 1, failed.data!.diagnosticId)
    expect(row).toMatchObject({
      code: -32603,
      name: 'INTERNAL_ERROR',
      cause: 'E_ADMIN_BACKEND:backend-disconnected',
    })
    expect(readDiagnosticJournal(home, 1, plain.data!.diagnosticId)[0]).not.toHaveProperty('cause')
    expect(readDiagnosticJournal(home, 1, forged.data!.diagnosticId)[0]).not.toHaveProperty('cause')
    // A hand-edited journal line cannot smuggle free text through the cause field either.
    await writeFile(
      join(home, 'diagnostics', 'errors.jsonl'),
      `${JSON.stringify({ ...row, diagnosticId: '33333333-3333-3333-3333-333333333333', cause: 'E_ADMIN_BACKEND:/srv/private' })}\n${JSON.stringify({ ...row, diagnosticId: '44444444-4444-4444-4444-444444444444' })}\n`,
    )
    expect(readDiagnosticJournal(home, 1, '33333333-3333-3333-3333-333333333333')[0]).not.toHaveProperty(
      'cause',
    )
    expect(readDiagnosticJournal(home, 1, '44444444-4444-4444-4444-444444444444')[0]?.cause).toBe(
      'E_ADMIN_BACKEND:backend-disconnected',
    )
  } finally {
    stop()
    await rm(home, { recursive: true, force: true })
  }
})

it('keeps whole content within the raw/redacted limits and supports bounded depth and nodes', () => {
  const config = { enabled: true, endpoint: 'http://collector.invalid' }
  expect(exportContent({ password: 'x'.repeat(16369) }, config, {})).toBe('{"password":"<redacted>"}')
  expect(exportContent({ password: 'x'.repeat(16370) }, config, {})).toBe('<omitted>')
  expect(exportContent('x'.repeat(4094), config, {})).toHaveLength(4096)
  expect(exportContent('x'.repeat(4095), config, {})).toBe('<omitted>')
  let nested: unknown = 'public'
  for (let depth = 0; depth < 64; depth++) nested = { x: nested }
  expect(exportContent(nested, config, {})).not.toBe('<omitted>')
  expect(exportContent({ x: nested }, config, {})).toBe('<omitted>')
  expect(
    exportContent(
      Array.from({ length: 257 }, () => ''),
      config,
      {},
    ),
  ).not.toBe('<omitted>')
})
