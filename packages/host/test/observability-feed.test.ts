import { Context } from '@agnes/cordis'
import type { ProviderCatalogEntry } from '@agnes/extension-api'
import { createObservability, type ObservabilityProvider, observabilityKind } from '@agnes/observability'
import { memoryCollector } from '@agnes/observability/testkit'
import type { EventEnvelope } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { createExtensionServiceHost, type ServiceAdmission } from '../src/runtime/services/author-port.js'
import {
  deliverCommittedEvents,
  OBSERVABILITY_BINDING_OWNER,
  openObservabilityExporter,
  selectObservabilityProvider,
  startObservabilityFeed,
} from '../src/runtime/services/observability-feed.js'

const closed = 'E_PROVIDER_UNAVAILABLE: service binding is closed'
const admissionOwner = 'fixture/owner'

function envelope(type: string, data: Record<string, unknown>): EventEnvelope {
  return {
    id: '1',
    actor: { id: 'synthetic', org: 'synthetic', role: 'owner', deptPath: [], attrs: {} },
    origin: 'system',
    trust: 'trusted',
    seq: 1,
    ts: '2026-01-01T00:00:00.000Z',
    type,
    data,
  } as EventEnvelope
}

function catalogEntry(
  id: string,
  active: boolean,
  sourcePackage = '@agnes/base',
  kind = 'observability',
): ProviderCatalogEntry {
  return {
    id,
    version: '1.0.0',
    kind,
    sourcePackage,
    capabilities: [],
    restartRequired: true,
    scope: 'process',
    required: false,
    authority: 'open',
    pinned: false,
    active,
    selectedFor: active ? ['profile'] : [],
  }
}

describe('observability feed', () => {
  it('drops feedback, redacts memory sessions, and swallows exporter failures', () => {
    const seen: EventEnvelope[] = []
    const raw = envelope('user/message', { text: 'secret', turn: 3 })
    deliverCommittedEvents(
      (_key, event) => {
        if (event.type === 'tool/call') throw new Error('exporter failed')
        seen.push(event)
      },
      'sess',
      [envelope('x/feedback/item', { text: 'private' }), raw, envelope('tool/call', { name: 'read' })],
      false,
    )
    expect(seen).toEqual([raw])
    seen.length = 0
    deliverCommittedEvents(
      (_key, event) => seen.push(event),
      'sess',
      [envelope('user/message', { text: 'secret', turn: 3 }), envelope('x/feedback/growth', { text: 'no' })],
      true,
    )
    expect(seen).toHaveLength(1)
    expect(seen[0]?.data).toMatchObject({ memoryContentOmitted: true, turn: 3 })
    expect(seen[0]?.data).not.toHaveProperty('text')
  })

  it('keeps the active exporter, otherwise the sole candidate', () => {
    expect(selectObservabilityProvider([catalogEntry('base', false), catalogEntry('other', true)])?.id).toBe(
      'other',
    )
    expect(
      selectObservabilityProvider([
        catalogEntry('loop', true, '@agnes/base', 'loop'),
        catalogEntry('only', false),
      ])?.id,
    ).toBe('only')
    expect(
      selectObservabilityProvider([catalogEntry('base', false), catalogEntry('other', false)]),
    ).toBeUndefined()
  })

  it('admits the selected package and refuses other callers', async () => {
    const opened: string[] = []
    let disposed = 0
    const root = new Context()
    const host = createExtensionServiceHost({
      providers: () => root.providers,
      readAdmission: () => ({
        token: {},
        owner: admissionOwner,
        active: true,
        signal: new AbortController().signal,
        session: {
          key: 'sess',
          lane: 'main',
          closingOrClosed: false,
          lastSeq: 1,
          d: { cwd: '/work' },
        } as ServiceAdmission['session'],
      }),
    })
    host.install(root, observabilityKind, { ports: [], audience: 'host' })
    const register = (id: string, sourcePackage: string) => {
      const provider: ObservabilityProvider = {
        id,
        version: '1.0.0',
        bindSession: () => () => undefined,
        observe: () => undefined,
        child: () => undefined,
        lifecycle: () => undefined,
        queueDepth: () => undefined,
        correlation: () => undefined,
        flush: async () => undefined,
        dispose: async () => {
          disposed += 1
        },
      }
      root.providers.registerHost(observabilityKind, sourcePackage, {
        id,
        version: '1.0.0',
        open: () => {
          opened.push(id)
          return provider
        },
      })
    }
    register('base', '@agnes/base')
    register('other', '@other/pkg')
    host.attachBinder(root.providers)
    const signal = new AbortController()
    try {
      const none = await openObservabilityExporter({
        providers: root.providers,
        host,
        home: '/tmp/agh-home',
        signal: signal.signal,
      })
      expect(none).toBeUndefined()
      expect(opened).toEqual([])
      root.providers.select('observability', { provider: 'other', version: '1.0.0' }, 'profile')
      const admitted = await openObservabilityExporter({
        providers: root.providers,
        host,
        home: '/tmp/agh-home',
        signal: signal.signal,
      })
      expect(admitted?.id).toBe('other')
      expect(opened).toEqual(['other'])
      const missing = await host
        .bindHost(observabilityKind, {
          owner: admissionOwner,
          packageId: '@missing/pkg',
          processKey: '/tmp/agh-home',
          signal: new AbortController().signal,
          live: () => ({ owner: admissionOwner, active: true }),
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        )
      expect(missing).toMatchObject({ message: closed })
      expect((missing as Error).message).not.toContain(admissionOwner)
      expect((missing as Error).message).not.toContain(OBSERVABILITY_BINDING_OWNER)
      expect(opened).toEqual(['other'])
      let callbackError: unknown
      try {
        root.providers.bindOwn(observabilityKind)
      } catch (error) {
        callbackError = error
      }
      expect(callbackError).toMatchObject({ message: closed })
      expect((callbackError as Error).message).not.toContain(admissionOwner)
      expect((callbackError as Error).message).not.toContain(OBSERVABILITY_BINDING_OWNER)
      expect(opened).toEqual(['other'])
      const base = await host.bindHost(observabilityKind, {
        owner: OBSERVABILITY_BINDING_OWNER,
        packageId: '@agnes/base',
        processKey: '/tmp/agh-home',
        signal: new AbortController().signal,
        live: () => ({ owner: OBSERVABILITY_BINDING_OWNER, active: true }),
      })
      expect(base.id).toBe('base')
      expect(opened).toEqual(['other', 'base'])
      signal.abort()
      expect(() => admitted?.observe('sess', envelope('user/message', {}))).toThrow(closed)
      expect(disposed).toBe(0)
    } finally {
      await root.fiber.dispose()
    }
  })
})

it('exports committed child usage once across fork replay and closes unmatched tools at shutdown', async () => {
  const collector = await memoryCollector()
  const provider = createObservability({
    enabled: true,
    endpoint: collector.endpoint,
    metricsSessionResource: true,
    redaction: 'content',
  })
  const listeners = new Map<string, (events: EventEnvelope[]) => void>()
  let priorEffects = new Set<string>()
  const feed = await startObservabilityFeed({
    home: '/synthetic/home',
    profileDir: '/synthetic/profile',
    dataDir: '/synthetic/data',
    profileHash: 'fixture',
    providers: {
      catalog: () => [
        {
          id: provider.id,
          version: provider.version,
          active: true,
          kind: 'observability',
          sourcePackage: '@agnes/observability',
        },
      ],
      select() {},
    },
    host: { bindHost: async () => provider },
    kernel: {
      hooks: { on: () => () => {} },
      get: (key: string) => ({
        workspaceRoot: '/synthetic/work',
        get state() {
          return { budgetEffects: priorEffects }
        },
        lastSeq: key === 'reopened' ? 19 : 1,
        d: { log: { parent: key === 'child' ? { key: 'parent', boundarySeq: 3 } : undefined } },
        run: async () => {},
        onAppended(listener: (events: EventEnvelope[]) => void) {
          listeners.set(key, listener)
          return () => listeners.delete(key)
        },
      }),
    },
  } as unknown as Parameters<typeof startObservabilityFeed>[0])
  const emit = (key: string, seq: number, type: string, data: unknown) =>
    listeners.get(key)!([{ seq, type, data, ts: new Date().toISOString() } as EventEnvelope])
  try {
    const release = feed.observeSession('parent')
    emit('parent', 2, 'user/message', { content: 'initial visible body' })
    const resumed = feed.observeSession('reopened')
    emit('reopened', 20, 'assistant/message', { content: 'private history derivative' })
    resumed()
    const parent = provider.correlation('parent')!
    release()
    feed.observeSession('child')
    const cost = {
      effectId: 'model-a',
      purpose: 'inference',
      tokens: { input: 2, output: 3, cacheRead: 7, cacheWrite: 0, reasoning: 1 },
      credits: 0.3,
      creditSource: 'gateway',
      billing: { usdMicros: 4 },
      timing: { firstOutputMs: 5, providerCallMs: 10 },
    }
    emit('child', 2, 'cost/ledger', { ...cost, effectId: 'inherited' })
    emit('child', 4, 'session/start', { parent: { key: 'parent', boundarySeq: 3 } })
    expect(provider.correlation('child')?.traceId).toBe(parent.traceId)
    emit('child', 6, 'cost/ledger', cost)
    emit('child', 5, 'cost/ledger', {
      ...cost,
      effectId: 'refund',
      adjustment: { of: 6, delta: -0.1, usdMicrosDelta: -2 },
    })
    emit('child', 7, 'cost/ledger', cost)
    // A cold binding restores budget effects from the ledger, beyond any exporter's recent-ID window.
    priorEffects = new Set(['model-a', ...Array.from({ length: 4097 }, (_, i) => 'durable-' + i)])
    const detachRestored = feed.observeSession('restored-budget')
    emit('restored-budget', 5000, 'cost/ledger', cost)
    detachRestored()
    emit('child', 8, 'tool/call', { toolUseId: 'pending', args: {}, name: 'shell' })
    feed.stop?.()
    await provider.dispose()
    const wire = JSON.stringify(collector.requests)
    expect(wire).toContain('initial visible body')
    expect(wire).not.toContain('private history derivative')
    const metrics = collector.requests.flatMap((request) =>
      (
        (request.body.resourceMetrics as Array<{
          scopeMetrics: Array<{
            metrics: Array<{
              name: string
              sum?: { isMonotonic: boolean; dataPoints: Array<{ asDouble: number }> }
            }>
          }>
        }>) ?? []
      ).flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics)),
    )
    const sum = (name: string) =>
      metrics
        .filter((m) => m.name === name)
        .flatMap((m) => m.sum!.dataPoints)
        .reduce((v, p) => v + p.asDouble, 0)
    expect(sum('agh.tokens.input')).toBe(2)
    expect(sum('agh.tokens.cache_read')).toBe(7)
    expect(sum('agh.cost.adjustment_credits_micros')).toBe(-100000)
    expect(metrics.find((m) => m.name === 'agh.cost.adjustment_usd_micros')?.sum?.isMonotonic).toBe(false)
    expect(sum('agh.tool.invocations')).toBe(1)
    expect(sum('agh.tool.calls')).toBe(1)
    expect(metrics.map((m) => m.name)).toEqual(
      expect.arrayContaining(['agh.model.ttft', 'agh.model.duration']),
    )
  } finally {
    feed.stop?.()
    await provider.dispose()
    await collector.close()
  }
})
