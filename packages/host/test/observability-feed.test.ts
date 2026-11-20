import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@agnes/cordis'
import { mandatoryObserverEvent } from '@agnes/error-sanitization/observer'
import type { ProviderCatalogEntry } from '@agnes/extension-api'
import { memoryPrivateEvent } from '@agnes/extension-api'
import {
  createObservability,
  type ObservabilityProvider,
  observabilityDestinationKey,
  observabilityKind,
} from '@agnes/observability'
import type { ObserverReadPort } from '@agnes/observability/contract'
import { createObserverCoordinator, filterObserverEvent } from '@agnes/observability/observer'
import { memoryCollector } from '@agnes/observability/testkit'
import type { EventEnvelope, ObserverCallView } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { createExtensionServiceHost, type ServiceAdmission } from '../src/runtime/services/author-port.js'
import {
  deliverCommittedEvents,
  OBSERVABILITY_BINDING_OWNER,
  openObservabilityExporter,
  selectObservabilityProvider,
  startObservabilityFeed,
} from '../src/runtime/services/observability-feed.js'
import { normalizeObserverSource } from '../src/runtime/services/observer-source.js'
import { privateTempRoot } from './fixtures/private-temp.js'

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
      [
        envelope('x/feedback/item', { text: 'private' }),
        envelope('x/observer/grant', { text: 'private' }),
        envelope('x/agnes/import/unmapped', { originalType: 'x/observer/receipt', raw: { text: 'private' } }),
        envelope('x/agnes/import/unmapped', { originalType: 'x/feedback/item', raw: { text: 'private' } }),
        raw,
        envelope('tool/call', { name: 'read' }),
      ],
      false,
      { workspace: '/work', privateRoots: ['/private'], memory: false },
    )
    expect(seen).toEqual([raw])
    seen.length = 0
    deliverCommittedEvents(
      (_key, event) => seen.push(event),
      'sess',
      [envelope('user/message', { text: 'secret', turn: 3 }), envelope('x/feedback/growth', { text: 'no' })],
      true,
      { workspace: '/work', privateRoots: ['/private'], memory: true },
    )
    expect(seen).toHaveLength(1)
    expect(seen[0]?.data).toMatchObject({ memoryContentOmitted: true, turn: 3 })
    expect(seen[0]?.data).not.toHaveProperty('text')
  })

  it('keeps append/run and child hooks independent of slow or throwing custom delivery', async () => {
    let appended!: () => void,
      resolveDelivery!: () => void,
      calls = 0
    const home = privateTempRoot('agh-feed-custom-')
    const callbacks = new Map<string, (...args: any[]) => void>()
    const run = async () => 'turn result'
    const session = {
      run,
      onAppended: (callback: () => void) => {
        appended = callback
        return () => {}
      },
    }
    const provider: ObservabilityProvider = {
      id: 'custom',
      version: '1.0.0',
      bindSession: () => () => {},
      observe: () => {
        calls++
        return new Promise<void>((resolve) => {
          resolveDelivery = resolve
        }) as never
      },
      child: () => {
        throw Error('must not run inline')
      },
      lifecycle: () => {},
      queueDepth: () => {},
      correlation: () => undefined,
      flush: async () => {},
      dispose: async () => {},
    }
    const feed = await startObservabilityFeed({
      kernel: {
        get: () => session,
        hooks: {
          on: (name: string, callback: (...args: any[]) => void) => {
            callbacks.set(name, callback)
            return () => {}
          },
        },
      } as never,
      providers: { catalog: () => [catalogEntry('custom', true)], select: () => {} } as never,
      host: { bindHost: async () => provider } as never,
      home,
      canonicalExport: async (_id, { sourceCut }) => ({
        cut: {
          streamId: 's',
          turnId: 'a'.repeat(64),
          turnStartSeq: 1,
          sourceCut,
          rulesDigest: 'b'.repeat(64),
        },
        projectionGeneration: 'g',
        sourceProof: { throughSeq: sourceCut, integrityDigest: 'c'.repeat(64) },
        destinationId: 'operator',
        page: { entries: [] },
        context: {
          scope: {
            signal: new AbortController().signal,
            destinationKey: 'd'.repeat(64),
            authorizeSend: async () => {},
            beforeSend: () => true,
          },
        },
      }),
      dataDir: '/private/data',
      profileDir: '/private/profile',
      profileHash: 'hash',
      notify: () => {},
    })
    feed.observeSession('s')
    appended()
    callbacks.get('subagent_start')?.({ childKey: 'c' }, { session: { key: 's' } })
    expect(calls).toBe(0)
    expect(session.run).toBe(run)
    const pending = feed.deliver(
      's',
      [envelope('user/message', { text: 'Bearer private-credential' })],
      { workspace: '/work', privateRoots: ['/private'], memory: false },
      new AbortController().signal,
    )
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(await session.run()).toBe('turn result')
    resolveDelivery()
    await pending
    provider.observe = () => {
      throw Error('custom failed')
    }
    await feed.deliver(
      's',
      [envelope('user/message', {})],
      { privateRoots: ['/private'], memory: false },
      new AbortController().signal,
    )
    const canceled = new AbortController()
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    provider.observe = () => undefined
    provider.observeCanonical = () =>
      new Promise<void>((resolve) => {
        entered()
        resolveDelivery = resolve
      }) as never
    const hanging = feed.deliver(
      's',
      [envelope('user/message', {})],
      { privateRoots: ['/private'], memory: false },
      canceled.signal,
    )
    await started
    canceled.abort(Error('canceled export'))
    await expect(hanging).rejects.toThrow('canceled export')
    await expect(
      feed.deliver(
        's',
        [envelope('user/message', {})],
        { privateRoots: ['/private'], memory: false },
        new AbortController().signal,
      ),
    ).rejects.toThrow('observerExporterBusy')
    resolveDelivery()
    feed.stop()
    await rm(home, { recursive: true, force: true })
  })

  it('refuses absent backend capability and missing privacy instead of falling back to another store', async () => {
    const signal = new AbortController().signal
    const unsupported = normalizeObserverSource(undefined, async () => ({
      privateRoots: ['/private'],
      memory: true,
    }))
    await expect(unsupported.list(undefined, 64, signal)).rejects.toThrow('observerSourceUnsupported')
    const source = normalizeObserverSource({ list: async () => ({ items: [] }) } as never, async () => {
      throw Error('privacy unavailable')
    })
    await expect(source.privacy('s', signal)).rejects.toThrow('privacy unavailable')
    const exclusive = normalizeObserverSource(
      {
        integrityAt: async () => 'a'.repeat(64),
        snapshot: async () => ({
          scan: async () => ({ rows: [], sourceBytes: 0, nextSeq: 1 }),
          integrityAt: async () => 'a'.repeat(64),
          close: async () => {},
        }),
      } as never,
      async () => ({ privateRoots: ['/private'], memory: false }),
    )
    const lease = await exclusive.snapshot!('s', 1, signal)
    let completed = false
    const waiting = exclusive.integrityAt('s', 1, signal).then((value) => {
      completed = true
      return value
    })
    await Promise.resolve()
    expect(completed).toBe(false)
    await lease.close()
    expect(await waiting).toBe('a'.repeat(64))
    const oversized = normalizeObserverSource(
      {
        scanBounded: async () => ({
          rows: Array.from({ length: 65 }, (_, i) => ({
            seq: i + 1,
            encoded: Buffer.from(JSON.stringify({ ...envelope('user/message', {}), seq: i + 1 })),
          })),
          sourceBytes: 0,
          nextSeq: 66,
        }),
      } as never,
      async () => ({ privateRoots: ['/private'], memory: false }),
    )
    await expect(
      oversized.scan(
        's',
        { fromSeq: 1, toSeq: 65, limit: 64, maxBytes: 1024 * 1024, maxEventBytes: 4 * 1024 * 1024 },
        signal,
      ),
    ).rejects.toThrow('observerSourceUnsupported')
    const seen: Readonly<EventEnvelope>[] = []
    deliverCommittedEvents(
      (_key, event) => seen.push(event),
      's',
      [envelope('user/message', { text: 'must not escape' })],
      false,
    )
    expect(seen).toEqual([])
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

it.each([false, true])(
  'composes the selected official exporter with canonical cuts/live scope (memory=%s)',
  async (memory) => {
    const home = privateTempRoot('agh-feed-canonical-')
    const collector = await memoryCollector()
    const config = { enabled: true, endpoint: collector.endpoint, redaction: 'content' as const }
    const provider = createObservability(config, { home, requireAuthorization: true })
    const selected: Readonly<EventEnvelope>[] = []
    const observe = provider.observe.bind(provider)
    provider.observe = (key, event, context) => {
      selected.push(event)
      observe(key, event, context)
    }
    const controller = new AbortController()
    const context = {
      scope: {
        signal: controller.signal,
        destinationKey: observabilityDestinationKey(config),
        authorizeSend: async () => {},
        beforeSend: () => true,
        contentAllowed: () => true,
      },
    }
    const call: ObserverCallView = {
      effectId: 'customer-private-effect',
      seq: 6,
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
    const ts = '2026-01-01T00:00:00.000Z'
    const rows = [
      ['turn/start', { turn: 1 }],
      ['step/start', { step: 1 }],
      ['request/header', { model: 'customer-private-model' }],
      [
        'request/sent',
        {
          model: {
            route: 'customer-private-route',
            id: 'customer-private-model',
            responseModel: 'customer-private-response',
          },
        },
      ],
      ['assistant/message', { content: 'public-output' }],
      [
        'cost/ledger',
        { model: 'customer-private-model', effectId: 'customer-private-effect', tokens: { input: 999 } },
      ],
      [
        'effect/intent',
        {
          effectId: 'tool-private-effect',
          kind: 'tool',
          replay: 'safe',
          tool: { name: 'customer_private_tool', toolUseId: 'customer-private-call' },
        },
      ],
      [
        'tool/call',
        {
          name: 'customer_private_tool',
          toolUseId: 'customer-private-call',
          args: {},
          definitionFingerprint: '1738f81e90cdc81c77fe4059ff939023ceb19f8828b060f0f856b6233d59e676',
        },
      ],
      ['tool/result', { toolUseId: 'customer-private-call', content: 'public-result' }],
      ['step/end', {}],
      ['turn/end', { reason: 'completed' }],
    ].map(
      ([type, data], i) =>
        ({
          ...envelope(type as string, data as Record<string, unknown>),
          origin: 'model',
          seq: i + 1,
          ts,
        }) as EventEnvelope,
    )
    const feed = await startObservabilityFeed({
      kernel: { get: () => undefined, hooks: { on: () => () => {} } } as never,
      providers: { catalog: () => [catalogEntry('agnes.otel', true)], select: () => {} } as never,
      host: { bindHost: async () => provider } as never,
      home,
      dataDir: join(home, 'data'),
      profileDir: join(home, 'profile'),
      profileHash: 'private-pin',
      canonicalExport: async (_id, { sourceCut }) => ({
        cut: {
          streamId: 'private-stream',
          turnId: 'a'.repeat(64),
          turnStartSeq: 1,
          sourceCut,
          rulesDigest: 'b'.repeat(64),
        },
        projectionGeneration: 'private-projection',
        sourceProof: { throughSeq: sourceCut, integrityDigest: 'c'.repeat(64) },
        destinationId: 'operator',
        context,
        ...(sourceCut === 8
          ? {
              toolProof: {
                callSeq: 8,
                definitionFingerprint: '1738f81e90cdc81c77fe4059ff939023ceb19f8828b060f0f856b6233d59e676',
                version: 'sha256' as const,
              },
            }
          : {}),
        page: {
          entries:
            sourceCut === 6 ? [{ call, requestSeq: 4, stepStartSeq: 2, startedAt: ts, endedAt: ts }] : [],
        },
      }),
    })
    try {
      const privacy = { workspace: '/work', privateRoots: [home], memory }
      const filtered = rows.map(
        (row) =>
          mandatoryObserverEvent(row, privacy, false, {
            private: () => false,
            structural: memoryPrivateEvent,
          })!.event,
      )
      expect((filtered[7]!.data as any).definitionFingerprint).toBe(memory ? undefined : '<redacted>')
      await feed.deliver('s', filtered.slice(0, 6), privacy, new AbortController().signal, { sourceCut: 6 })
      await provider.flush()
      await feed.deliver('s', filtered.slice(6), privacy, new AbortController().signal, { sourceCut: 11 })
      feed.stop()
      await provider.dispose()
      const payload = JSON.stringify(collector.requests)
      expect(payload).toContain('gen_ai.usage.input_tokens')
      if (memory) expect(payload).not.toContain('public-output')
      else expect(payload).toContain('public-output')
      expect(payload).toContain('gen_ai.tool.name')
      expect(payload).toContain('gpt-4.1')
      const selectedPayload = JSON.stringify(selected)
      for (const label of [
        'customer-private-model',
        'customer-private-route',
        'customer-private-response',
        'customer_private_tool',
        'customer-private-call',
        'tool-private-effect',
      ])
        expect(selectedPayload).not.toContain(label)
      expect(payload).not.toContain('"doubleValue":999')
      expect(payload).not.toContain('"asDouble":999')
      const spans = collector.requests
        .flatMap((r) => (r.body.resourceSpans as any[]) ?? [])
        .flatMap((r) => r.scopeSpans.flatMap((scope: any) => scope.spans))
      const session = spans.find((span: any) => span.name === 'session')
      expect(session.startTimeUnixNano).toBe('1767225600000000000')
      expect(session.endTimeUnixNano).toBe('1767225600000000000')
      for (const secret of [
        'customer-private-model',
        'customer-private-effect',
        'customer_private_tool',
        'customer-private-call',
        'private-stream',
        'private-projection',
        'private-pin',
      ])
        expect(payload).not.toContain(secret)
      const logs = collector.requests
        .flatMap((r) => (r.body.resourceLogs as any[]) ?? [])
        .flatMap((r) => r.scopeLogs.flatMap((scope: any) => scope.logRecords))
      const accounting = logs.find((row: any) => row.body.stringValue === 'agh.accounting.call')
      expect(accounting.attributes).toContainEqual({
        key: 'gen_ai.usage.input_tokens',
        value: { doubleValue: 16 },
      })
      expect(accounting.timeUnixNano).toBe('1767225600000000000')
      expect(accounting.attributes).toContainEqual({ key: 'agh.cost.usd_micros', value: { doubleValue: 12 } })
    } finally {
      feed.stop()
      await provider.dispose()
      await collector.close()
      await rm(home, { recursive: true, force: true })
    }
  },
)

it.each([
  'metadata-default',
  'content-denied',
  'content-throw',
  'content-async',
  'content-thenable',
  'content-rejection',
  'content-allowed',
  'raw-oversize',
  'redacted-oversize',
  'memory',
  'family',
  'revoked',
  'destination',
  'missing-reader',
  'missing-scope',
  'missing-send-hook',
  'scope-async',
  'scope-rejection',
  'scope-refused',
])('admits channel1 previews before every selected custom provider (%s)', async (mode) => {
  const home = privateTempRoot('agh-feed-preview-')
  const rows: EventEnvelope[] = [envelope('session/start', {})]
  const seen: Readonly<EventEnvelope>[] = [],
    local: Readonly<EventEnvelope>[] = []
  const privacy = { workspace: '/work', privateRoots: [home], memory: mode === 'memory' }
  const make = (type: string, data: Record<string, unknown>, seq: number): EventEnvelope => ({
    ...envelope(type, data),
    id: String(seq),
    seq,
    actor: {
      id: 'synthetic',
      org: 'local',
      role: 'owner',
      deptPath: ['actor-private-path'],
      attrs: { note: 'actor-private-payload' },
    },
  })
  if (mode === 'family')
    rows.push(
      make('tool/call', { toolUseId: 'prior', name: 'read', args: { path: join(home, 'private-file') } }, 2),
    )
  const controller = new AbortController()
  const destination = observabilityDestinationKey({ enabled: true, endpoint: 'http://custom.invalid' })
  let currentDestination = destination
  const scope = {
    signal: controller.signal,
    destinationKey: destination,
    authorizeSend: async () => {},
    beforeSend: (() => {
      if (mode === 'scope-async') return Promise.resolve(true)
      if (mode === 'scope-rejection') return Promise.reject(Error('invalid async capture authority'))
      return mode !== 'scope-refused' && !controller.signal.aborted && currentDestination === destination
    }) as () => boolean,
    ...(mode === 'metadata-default'
      ? {}
      : {
          contentAllowed: (() => {
            if (mode === 'content-throw') throw Error('content denied')
            if (mode === 'content-async') return Promise.resolve(true)
            if (mode === 'content-rejection') return Promise.reject(Error('invalid content hook'))
            if (mode === 'content-thenable')
              return {
                // biome-ignore lint/suspicious/noThenProperty: deliberate invalid local owner callback.
                then: () => {},
              }
            return (
              mode !== 'content-denied' && !controller.signal.aborted && currentDestination === destination
            )
          }) as () => boolean,
        }),
  }
  const custom: ObservabilityProvider = {
    id: 'custom',
    version: '1.0.0',
    bindSession: () => () => {},
    observe: (_key, event) => {
      seen.push(event)
    },
    child: () => {},
    lifecycle: () => {},
    queueDepth: () => {},
    correlation: () => undefined,
    flush: async () => {},
    dispose: async () => {},
  }
  const feed = await startObservabilityFeed({
    kernel: { get: () => undefined, hooks: { on: () => () => {} } } as never,
    providers: { catalog: () => [catalogEntry('custom', true)], select: () => {} } as never,
    host: { bindHost: async () => custom } as never,
    home,
    dataDir: join(home, 'data'),
    profileDir: join(home, 'profile'),
    profileHash: 'pin',
    ...(mode === 'missing-reader'
      ? {}
      : {
          canonicalExport: async (_id: string, { sourceCut }: { sourceCut: number }) =>
            ({
              cut: {
                streamId: 's',
                turnId: 'a'.repeat(64),
                turnStartSeq: mode === 'family' ? 3 : 2,
                sourceCut,
                rulesDigest: 'b'.repeat(64),
              },
              projectionGeneration: 'g',
              sourceProof: { throughSeq: sourceCut, integrityDigest: 'c'.repeat(64) },
              destinationId: 'operator',
              page: { entries: [] },
              context: {
                scope:
                  mode === 'missing-scope'
                    ? undefined
                    : mode === 'missing-send-hook'
                      ? { ...scope, beforeSend: undefined }
                      : scope,
              },
            }) as never,
        }),
  })
  const read: ObserverReadPort = {
    list: async () => ({ items: [{ sessionId: 's', lastSeq: rows.length }] }),
    scan: async (_id, query) => {
      const events = rows
        .filter((row) => row.seq >= query.fromSeq && row.seq <= query.toSeq)
        .slice(0, query.limit)
      return { events, sourceBytes: JSON.stringify(events).length, nextSeq: events.at(-1)!.seq + 1 }
    },
    integrityAt: async () => 'd'.repeat(64),
    privacy: async () => privacy,
  }
  const coordinator = createObserverCoordinator({
    read,
    yield: async () => {},
    authorizeExport: async () => {},
    onCommitted: async (batch) => {
      local.push(...batch.events)
    },
    onExport: async (batch, signal) =>
      feed.deliver(batch.sessionId, batch.events, batch.privacy, signal, { sourceCut: batch.toSeq }),
  })
  try {
    await coordinator.tick()
    if (mode === 'revoked') controller.abort()
    if (mode === 'destination') {
      currentDestination = observabilityDestinationKey({ enabled: true, endpoint: 'http://next.invalid' })
      controller.abort()
    }
    const extension =
      mode === 'raw-oversize'
        ? { retained: 'raw-retained-marker', password: 'x'.repeat(20000) }
        : mode === 'redacted-oversize'
          ? { retained: 'redacted-retained-marker', body: 'ordinary material '.repeat(300) }
          : { business: { prompt: 'ordinary-extension' } }
    for (const [type, data] of [
      ['turn/start', { turn: 1 }],
      ['user/message', { turn: 1, content: 'ordinary-user' }],
      ['assistant/message', { content: 'ordinary-assistant' }],
      ['tool/call', { name: 'custom', toolUseId: 'call', args: { query: 'ordinary-args' } }],
      ['tool/result', { toolUseId: 'call', content: 'ordinary-result' }],
      ['request/header', { model: 'custom', request: { prompt: 'ordinary-request' } }],
      ['x/demo/payload', extension],
      ['turn/end', { reason: 'completed' }],
    ] as const)
      rows.push(make(type, data, rows.length + 1))
    await coordinator.tick()
    const payload = JSON.stringify(seen)
    if (
      [
        'revoked',
        'destination',
        'missing-reader',
        'missing-scope',
        'missing-send-hook',
        'scope-async',
        'scope-rejection',
        'scope-refused',
      ].includes(mode)
    ) {
      expect(seen).toEqual([])
      expect(feed.health().dropped).toBeGreaterThan(0)
    } else {
      expect(seen.length).toBeGreaterThan(0)
      const content = ['content-allowed', 'raw-oversize', 'redacted-oversize'].includes(mode)
      if (content) {
        expect(payload).toContain('ordinary-user')
        if (mode === 'content-allowed')
          for (const text of [
            'ordinary-assistant',
            'ordinary-args',
            'ordinary-result',
            'ordinary-request',
            'ordinary-extension',
          ])
            expect(payload).toContain(text)
      } else
        for (const text of [
          'ordinary-user',
          'ordinary-assistant',
          'ordinary-args',
          'ordinary-result',
          'ordinary-request',
          'ordinary-extension',
        ])
          expect(payload).not.toContain(text)
      if (mode === 'raw-oversize') {
        expect(payload).not.toContain('raw-retained-marker')
        expect((local.find((row) => row.type === 'x/demo/payload')!.data as any).password).toHaveLength(20000)
        expect(
          JSON.stringify(
            filterObserverEvent(rows.find((row) => row.type === 'x/demo/payload')!, privacy, false)?.event,
          ),
        ).toContain('raw-retained-marker')
      }
      if (mode === 'redacted-oversize') expect(payload).not.toContain('redacted-retained-marker')
      expect(payload).not.toContain('actor-private-payload')
      expect(payload).not.toContain('actor-private-path')
    }
  } finally {
    await coordinator.dispose()
    feed.stop()
    await rm(home, { recursive: true, force: true })
  }
})

it.each([true, false])(
  'seals only after original delivery and forwards exact provider drain proof (available=%s)',
  async (available) => {
    const home = privateTempRoot('agh-feed-drain-')
    let deliver!: () => void, entered!: () => void, release!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const active = new Promise<void>((resolve) => {
      deliver = resolve
    })
    const originalDrain = new Promise<void>((resolve) => {
      release = resolve
    })
    const scope = {
      signal: new AbortController().signal,
      destinationKey: 'a'.repeat(64),
      beforeSend: () => true,
      authorizeSend: async () => {},
    }
    const finishes: (Promise<void> | undefined)[] = []
    let finished!: () => void
    const completion = new Promise<void>((resolve) => {
      finished = resolve
    })
    const provider: ObservabilityProvider = {
      id: 'custom',
      version: '1',
      bindSession: () => () => {},
      observe() {
        entered()
        return active as never
      },
      child() {},
      lifecycle() {},
      queueDepth() {},
      correlation: () => undefined,
      flush: async () => {},
      dispose: async () => {},
      ...(available
        ? {
            drainScope(this: ObservabilityProvider, value: unknown) {
              expect(this).toBe(provider)
              expect(value).toBe(scope)
              return originalDrain
            },
          }
        : {}),
    }
    const feed = await startObservabilityFeed({
      home,
      dataDir: home,
      profileDir: home,
      profileHash: 'pin',
      kernel: { get: () => undefined, hooks: { on: () => () => {} } } as never,
      providers: { catalog: () => [catalogEntry('custom', true)], select: () => {} } as never,
      host: { bindHost: async () => provider } as never,
      canonicalExport: async () => ({
        cut: {
          streamId: 's',
          turnId: 'b'.repeat(64),
          turnStartSeq: 1,
          sourceCut: 1,
          rulesDigest: 'c'.repeat(64),
        },
        projectionGeneration: 'g',
        sourceProof: { throughSeq: 2, integrityDigest: 'd'.repeat(64) },
        destinationId: 'operator',
        page: { entries: [] },
        context: { scope },
      }),
      finishCanonicalExport: (actual, drained) => {
        expect(actual).toBe(scope)
        finishes.push(drained)
        finished()
      },
    })
    const abort = new AbortController()
    try {
      const pending = feed.deliver(
        's',
        [envelope('user/message', {})],
        { privateRoots: ['/private'], memory: false },
        abort.signal,
      )
      await started
      abort.abort(Error('stop'))
      await expect(pending).rejects.toThrow('stop')
      expect(finishes).toEqual([])
      deliver()
      await completion
      expect(finishes).toEqual([available ? originalDrain : undefined])
    } finally {
      deliver()
      release()
      feed.stop()
      await rm(home, { recursive: true, force: true })
    }
  },
)

it.each(['completion', 'invalidation', 'uncaptured final page'])(
  'keeps one live scope across partial cuts and seals on authenticated %s',
  async (mode) => {
    const home = privateTempRoot('agh-feed-live-scope-')
    const scopeAbort = new AbortController()
    const scope = {
      signal: scopeAbort.signal,
      destinationKey: 'a'.repeat(64),
      beforeSend: () => true,
      authorizeSend: async () => {},
    }
    const observed: unknown[] = [],
      finished: unknown[] = []
    const original = new Promise<void>(() => {})
    const provider: ObservabilityProvider = {
      id: 'custom',
      version: '1',
      bindSession: () => () => {},
      observe: (_id, _event, context) => {
        observed.push(context?.scope)
      },
      child() {},
      lifecycle() {},
      queueDepth() {},
      correlation: () => undefined,
      flush: async () => {},
      dispose: async () => {},
      drainScope: () => original,
    }
    const feed = await startObservabilityFeed({
      home,
      dataDir: home,
      profileDir: home,
      profileHash: 'pin',
      kernel: { get: () => undefined, hooks: { on: () => () => {} } } as never,
      providers: { catalog: () => [catalogEntry('custom', true)], select: () => {} } as never,
      host: { bindHost: async () => provider } as never,
      canonicalExport: async (_id, { sourceCut }) => ({
        cut: {
          streamId: 's',
          turnId: 'b'.repeat(64),
          turnStartSeq: 1,
          sourceCut,
          rulesDigest: 'c'.repeat(64),
        },
        projectionGeneration: 'g',
        sourceProof: { throughSeq: 3, integrityDigest: 'd'.repeat(64) },
        destinationId: 'operator',
        page: { entries: [] },
        context: { scope },
        ...(sourceCut === 3 ? { completion: 'turn-end' as const } : {}),
      }),
      finishCanonicalExport: (_scope, proof) => {
        finished.push(proof)
      },
    })
    try {
      const privacy = { privateRoots: ['/private'], memory: false }
      if (mode === 'uncaptured final page') {
        // N-2: a final page this feed never captured (a private event here) still ends its scope, with
        // a settled proof: no provider ever received that scope.
        await feed.deliver(
          's',
          [{ ...envelope('x/feedback/rating', {}), seq: 3 }],
          privacy,
          new AbortController().signal,
        )
        expect(observed).toEqual([])
        expect(finished).toHaveLength(1)
        expect(finished[0]).not.toBe(original)
        await expect(finished[0]).resolves.toBeUndefined()
        return
      }
      await feed.deliver(
        's',
        [{ ...envelope('turn/start', { turn: 1, trigger: 'user' }), seq: 1 }],
        privacy,
        new AbortController().signal,
      )
      await feed.deliver(
        's',
        [{ ...envelope('assistant/message', { text: 'safe' }), seq: 2 }],
        privacy,
        new AbortController().signal,
      )
      expect(observed).toEqual([scope, scope])
      expect(finished).toEqual([])
      if (mode === 'invalidation') {
        scopeAbort.abort()
        await Promise.resolve()
        expect(finished).toEqual([original])
        return
      }
      await feed.deliver(
        's',
        [{ ...envelope('turn/end', { turn: 1 }), seq: 3 }],
        privacy,
        new AbortController().signal,
      )
      expect(observed).toEqual([scope, scope, scope])
      expect(finished).toEqual([original])
    } finally {
      feed.stop()
      await rm(home, { recursive: true, force: true })
    }
  },
)

it.each([
  'complete',
  'clone',
  'unbound',
  'repeated',
  'refused',
  'failed-callback',
  'auth-denied',
  'auth-held',
  'native-denied',
  'registration-removed',
  'invalidated before capture',
] as const)(
  'streams every authenticated indexed page and holds logical finish behind the original eighteenth callback (%s)',
  async (mode) => {
    const { writeFile } = await import('node:fs/promises')
    const { acquireObservability, observabilityConfig } = await import('@agnes/observability')
    const { jcs, sha256Hex } = await import('@agnes/protocol')
    const home = privateTempRoot('agh-feed-long-page-')
    await writeFile(
      join(home, 'observability.json'),
      JSON.stringify({ enabled: true, endpoint: 'http://collector.invalid' }),
      { mode: 0o600 },
    )
    const config = observabilityConfig({}, { ...process.env, AGH_HOME: home }),
      destination = observabilityDestinationKey(config)
    const controller = new AbortController(),
      native = new AbortController(),
      hash = 'a'.repeat(64)
    const descriptor = {
      sessionId: 's',
      logicalTurnId: sha256Hex(jcs([hash, 2])),
      grantActorDigest: hash,
      policyNamespaceId: hash,
      destinationKey: destination,
      configurationDigest: sha256Hex(jcs(config)),
      contentDigest: sha256Hex(jcs({ redaction: config.redaction ?? 'metadata' })),
      sourceBinding: hash,
      privacyDigest: hash,
      routeGeneration: 1,
      projectionGeneration: 'g',
      captureEpoch: 1,
      grant: {
        channel: 'otlp' as const,
        destinationId: destination,
        streamId: hash,
        epoch: 1,
        policyRevision: 1,
        rulesDigest: hash,
        grantCut: 1,
        rulesEventSeq: 1,
        continuityId: hash,
      },
    }
    let guard: { current(): unknown } | undefined,
      last!: () => void,
      releaseLast!: () => void,
      releaseDrain!: () => void,
      authEntered!: () => void,
      releaseAuth!: () => void
    const entered = new Promise<void>((resolve) => {
        last = resolve
      }),
      held = new Promise<void>((resolve) => {
        releaseLast = resolve
      })
    const authorizing = new Promise<void>((resolve) => {
        authEntered = resolve
      }),
      heldAuth = new Promise<void>((resolve) => {
        releaseAuth = resolve
      })
    const originalDrain = new Promise<void>((resolve) => {
      releaseDrain = resolve
    })
    const scope = Object.freeze({
      signal: controller.signal,
      destinationKey: destination,
      beforeSend: () => guard?.current() === true,
      authorizeSend: async () => {
        if (mode === 'auth-denied') throw Error('actual owner denied SPI')
        if (mode === 'auth-held') {
          authEntered()
          await heldAuth
        }
      },
    })
    const exportScope = mode === 'clone' ? Object.freeze({ ...scope }) : scope
    const observed: number[] = [],
      finished: unknown[] = [],
      selectedSPI: string[] = []
    let nativeCurrent = true
    const provider = acquireObservability(home)
    const bindSession = provider.bindSession.bind(provider)
    provider.bindSession = (...args) => {
      const release = bindSession(...args)
      // This selected callback runs after the feed's earlier context check and before delivery.
      if (mode === 'native-denied') nativeCurrent = false
      if (mode === 'registration-removed') native.abort()
      return release
    }
    provider.observe = () => {
      selectedSPI.push('observe')
    }
    provider.observeCanonical = async (_id, batch) => {
      selectedSPI.push('canonical')
      observed.push(batch.calls[0]!.attributes['gen_ai.usage.output_tokens'] as number)
      if (observed.length === 18 && ['complete', 'failed-callback'].includes(mode)) {
        last()
        await held
        if (mode === 'failed-callback') throw Error('original SPI callback failed')
      }
    }
    provider.drainScope = (actual) => {
      expect(actual).toBe(exportScope)
      return originalDrain
    }
    const feed = await startObservabilityFeed({
      home,
      dataDir: home,
      profileDir: home,
      profileHash: 'pin',
      kernel: { get: () => undefined, hooks: { on: () => () => {} } } as never,
      providers: { catalog: () => [catalogEntry('agnes.otel', true)], select: () => {} } as never,
      host: { bindHost: async () => provider } as never,
      // Component native-source/physical ports only; actual installation is separately exercised
      // by the owning daemon/Worker/Host e2e, not established by these synthetic current callbacks.
      sourceCurrent: {
        bind: () => ({ signal: native.signal, current: () => nativeCurrent, release() {} }),
      } as never,
      policyCurrent: { bind: () => ({ signal: native.signal, current: () => true }) } as never,
      canonicalExport: async (_id, { cursor }) => {
        const ordinal = cursor ? Number(cursor) : 0
        if (mode === 'refused' && ordinal === 1) return
        return {
          sourceSeq: 40,
          cut: {
            streamId: hash,
            turnId: descriptor.logicalTurnId,
            turnStartSeq: 2,
            sourceCut: 40,
            rulesDigest: hash,
          },
          projectionGeneration: 'g',
          sourceProof: { throughSeq: 40, integrityDigest: hash },
          destinationId: destination,
          completion: 'turn-end',
          context: { scope: exportScope },
          page: {
            entries: [
              {
                call: {
                  effectId: `effect-${ordinal}`,
                  seq: ordinal + 3,
                  ordinal,
                  model: 'gpt-4.1',
                  tokens: {
                    input: { state: 'unknown', value: null },
                    output: { state: 'reported', value: ordinal },
                    cacheRead: { state: 'unknown', value: null },
                    cacheWrite: { state: 'unknown', value: null },
                    reasoning: { state: 'unknown', value: null },
                  },
                  cost: {
                    usdMicros: 0,
                    credits: 0,
                    unit: 'credits',
                    source: 'unknown',
                    creditSource: 'unknown',
                    complete: false,
                    creditsComplete: false,
                  },
                  timing: {
                    firstPublicTextMs: null,
                    callOrdinal: null,
                    measurement: 'provider_entry_to_first_public_text',
                    observation: 'unknown',
                  },
                },
                requestSeq: null,
                stepStartSeq: null,
                startedAt: null,
                endedAt: null,
              },
            ],
            ...(ordinal < 17 ? { cursor: mode === 'repeated' ? '1' : String(ordinal + 1) } : {}),
          },
        }
      },
      finishCanonicalExport: (_scope, proof) => {
        finished.push(proof)
      },
    })
    const { createObserverBackend } = await import('../src/runtime/services/observer-backend.js')
    const { sessionHostRoutes } = await import('../src/runtime/lifecycle/session-host-routes.js')
    const backend = createObserverBackend({
      kernel: { get: () => undefined } as never,
      home,
      dataDir: home,
      profileDir: home,
      signal: new AbortController().signal,
      prepareLocalOtlp: feed.prepareLocal,
      deliver: async () => {},
    })
    const actualHost = { observerBackend: backend.command }
    const routed = sessionHostRoutes(
      () => actualHost as never,
      () => actualHost as never,
      () => actualHost as never,
    ).observerBackend!
    let delivering: Promise<void> | undefined
    try {
      guard =
        mode === 'unbound'
          ? { current: () => true }
          : (
              (await routed('s', 'otlp.prepare.local', descriptor, controller.signal, scope)) as {
                guard: { current(): unknown }
              }
            ).guard
      if (mode === 'invalidated before capture') {
        // N-2: an installed scope invalidated before this feed captured it had no provider work: it
        // finishes at once with a settled proof instead of waiting for a drain that never comes.
        controller.abort()
        expect(finished).toHaveLength(1)
        expect(finished[0]).not.toBe(originalDrain)
        await expect(finished[0]).resolves.toBeUndefined()
        expect(selectedSPI).toEqual([])
        return
      }
      delivering = feed.deliver(
        's',
        [{ ...envelope('turn/end', { reason: 'completed', lastAssistantSeq: null }), seq: 40 }],
        { privateRoots: ['/synthetic-private'], memory: false },
        new AbortController().signal,
      )
      if (mode === 'native-denied' || mode === 'registration-removed') {
        await expect(delivering).rejects.toThrow()
        expect(selectedSPI).toEqual([])
        expect(observed).toEqual([])
        expect(finished).toEqual([])
        return
      }
      if (mode === 'auth-denied') {
        await expect(delivering).rejects.toThrow('actual owner denied SPI')
        expect(observed).toEqual([])
        expect(finished).toEqual([])
        return
      }
      if (mode === 'auth-held') {
        expect(
          await Promise.race([authorizing.then(() => 'auth-held'), delivering.then(() => 'finished')]),
        ).toBe('auth-held')
        expect(observed).toEqual([])
        controller.abort()
        expect(finished).toEqual([])
        releaseAuth()
        await expect(delivering).rejects.toThrow()
        expect(observed).toEqual([])
        expect(finished).toEqual([originalDrain])
        return
      }
      if (['clone', 'unbound', 'repeated', 'refused'].includes(mode)) {
        await expect(delivering).rejects.toThrow(/observerCanonicalPage/)
        expect(observed.length).toBeLessThan(18)
        expect(finished).toEqual([])
        return
      }
      expect(await Promise.race([entered.then(() => 'last-held'), delivering.then(() => 'finished')])).toBe(
        'last-held',
      )
      expect(observed).toEqual(Array.from({ length: 18 }, (_, index) => index))
      expect(finished).toEqual([])
      releaseLast()
      if (mode === 'failed-callback') {
        await expect(delivering).rejects.toThrow('original SPI callback failed')
        expect(finished).toEqual([])
      } else {
        await delivering
        expect(finished).toEqual([originalDrain])
      }
    } finally {
      releaseLast()
      releaseDrain()
      await delivering?.catch(() => {})
      feed.stop()
      await provider.dispose()
      await provider.lifetimeDrained
      await rm(home, { recursive: true, force: true })
    }
  },
)

it.each(['child', 'root', 'fork'] as const)(
  'E1 binds a session with the verified child descriptor parent only for a child scope (%s)',
  async (mode) => {
    const { writeFile } = await import('node:fs/promises')
    const { acquireObservability, observabilityConfig } = await import('@agnes/observability')
    const { jcs, sha256Hex } = await import('@agnes/protocol')
    const home = privateTempRoot('agh-feed-parent-')
    await writeFile(
      join(home, 'observability.json'),
      JSON.stringify({ enabled: true, endpoint: 'http://collector.invalid' }),
      { mode: 0o600 },
    )
    const config = observabilityConfig({}, { ...process.env, AGH_HOME: home }),
      destination = observabilityDestinationKey(config),
      hash = 'a'.repeat(64),
      id = mode === 'root' ? 's' : 'p/c'
    const descriptor = {
      sessionId: id,
      logicalTurnId: sha256Hex(jcs([hash, 2])),
      grantActorDigest: hash,
      policyNamespaceId: hash,
      destinationKey: destination,
      configurationDigest: sha256Hex(jcs(config)),
      contentDigest: sha256Hex(jcs({ redaction: config.redaction ?? 'metadata' })),
      sourceBinding: hash,
      privacyDigest: hash,
      routeGeneration: 1,
      projectionGeneration: 'g',
      captureEpoch: 1,
      grant: {
        channel: 'otlp' as const,
        destinationId: destination,
        streamId: hash,
        epoch: 1,
        policyRevision: 1,
        rulesDigest: hash,
        grantCut: 1,
        rulesEventSeq: 1,
        continuityId: hash,
      },
      ...(mode === 'child' ? { child: { parentSessionId: 'p', childIncarnation: 'b'.repeat(64) } } : {}),
    }
    const controller = new AbortController()
    let guard: { current(): unknown } | undefined
    const scope = Object.freeze({
      signal: controller.signal,
      destinationKey: destination,
      beforeSend: () => guard?.current() === true,
      authorizeSend: async () => {},
    })
    const provider = acquireObservability(home)
    const binds: unknown[] = []
    const bindSession = provider.bindSession.bind(provider)
    provider.bindSession = (key, context) => {
      binds.push([key, context])
      return bindSession(key, context)
    }
    provider.observe = () => {}
    provider.observeCanonical = async () => {}
    provider.drainScope = () => Promise.resolve()
    // An ordinary fork has a parent in its own log, but no child scope: the kernel is never asked.
    const kernel = {
      get: () => (mode === 'fork' ? { d: { log: { parent: { key: 'p', boundarySeq: 3 } } } } : undefined),
      hooks: { on: () => () => {} },
    }
    const feed = await startObservabilityFeed({
      home,
      dataDir: home,
      profileDir: home,
      profileHash: 'pin',
      kernel: kernel as never,
      providers: { catalog: () => [catalogEntry('agnes.otel', true)], select: () => {} } as never,
      host: { bindHost: async () => provider } as never,
      sourceCurrent: {
        bind: () => ({ signal: controller.signal, current: () => true, release() {} }),
      } as never,
      policyCurrent: { bind: () => ({ signal: controller.signal, current: () => true }) } as never,
      canonicalExport: async () => ({
        sourceSeq: 40,
        cut: {
          streamId: hash,
          turnId: descriptor.logicalTurnId,
          turnStartSeq: 2,
          sourceCut: 40,
          rulesDigest: hash,
        },
        projectionGeneration: 'g',
        sourceProof: { throughSeq: 40, integrityDigest: hash },
        destinationId: destination,
        completion: 'turn-end',
        context: { scope },
        page: { entries: [] },
      }),
      finishCanonicalExport: () => {},
    })
    const { createObserverBackend } = await import('../src/runtime/services/observer-backend.js')
    const backend = createObserverBackend({
      kernel: { get: () => undefined } as never,
      home,
      dataDir: home,
      profileDir: home,
      signal: new AbortController().signal,
      prepareLocalOtlp: feed.prepareLocal,
      // The live-child check of a child scope (A6) is the Host's own reader; here it admits the target.
      child: { target: async () => ({}) } as never,
      deliver: async () => {},
    })
    try {
      guard = (
        (await backend.command(id, 'otlp.prepare.local', descriptor, controller.signal, scope)) as {
          guard: { current(): unknown }
        }
      ).guard
      await feed
        .deliver(
          id,
          [{ ...envelope('turn/end', { reason: 'completed', lastAssistantSeq: null }), seq: 40 }],
          { privateRoots: ['/synthetic-private'], memory: false },
          new AbortController().signal,
        )
        .catch(() => undefined)
      expect(binds).toHaveLength(1)
      const [key, context] = binds[0] as [string, { parentSessionKey?: string }]
      expect(key).toBe(id)
      if (mode === 'child') expect(context.parentSessionKey).toBe('p')
      else expect(context).not.toHaveProperty('parentSessionKey')
    } finally {
      feed.stop()
      await provider.dispose()
      await provider.lifetimeDrained
      await rm(home, { recursive: true, force: true })
    }
  },
)
