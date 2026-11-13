import { Context } from '@agnes/cordis'
import type { ProviderCatalogEntry } from '@agnes/extension-api'
import { type ObservabilityProvider, observabilityKind } from '@agnes/observability'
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
import { normalizeObserverSource } from '../src/runtime/services/observer-source.js'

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
      home: '/private',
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
    provider.observe = () =>
      new Promise<void>((resolve) => {
        resolveDelivery = resolve
      }) as never
    const hanging = feed.deliver(
      's',
      [envelope('user/message', {})],
      { privateRoots: ['/private'], memory: false },
      canceled.signal,
    )
    await Promise.resolve()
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
