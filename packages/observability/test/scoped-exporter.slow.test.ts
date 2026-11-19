import type { EventEnvelope } from '@agnes/protocol'
import { expect, it } from 'vitest'
import type { ObservabilityCanonicalBatch, ObservabilityExportScope } from '../src/contract.js'
import { createObservabilityIdentity, observabilityDestinationKey } from '../src/index.js'
import { createObservability } from '../src/provider.js'
import { memoryCollector } from '../testkit/index.js'

type Attribute = { key: string; value: { stringValue?: string; doubleValue?: number } }
type Log = { body: { stringValue: string }; attributes: Attribute[]; traceId?: string; spanId?: string }
type Resource = { attributes: Attribute[] }
type Wire = { resource: Resource; scopeLogs?: { logRecords: Log[] }[]; scopeSpans?: { spans: unknown[] }[] }
const resources = (collector: Awaited<ReturnType<typeof memoryCollector>>, signal: 'Logs' | 'Spans') =>
  collector.requests.flatMap((request) => (request.body[`resource${signal}`] ?? []) as Wire[])
const attribute = (attributes: Attribute[], key: string) => attributes.find((row) => row.key === key)?.value

it('reclaims more than 512 completed official scopes and exports stable late accounting after 1024 associations', async () => {
  const collector = await memoryCollector()
  const config = { enabled: true, endpoint: collector.endpoint, batchSize: 1 }
  const provider = createObservability(config, { requireAuthorization: true })
  const identity = createObservabilityIdentity(),
    destination = observabilityDestinationKey(config)
  const callId = identity(destination, 'call', 'original-call'),
    turnId = identity(destination, 'turn', 'original-turn')
  const ts = '2026-11-15T00:00:00.000Z'
  const scope = (): ObservabilityExportScope => ({
    signal: new AbortController().signal,
    destinationKey: destination,
    beforeSend: () => true,
    authorizeSend: async () => {},
  })
  const original: ObservabilityCanonicalBatch = {
    cutId: 'a'.repeat(64),
    sourceCut: 3,
    turnStartSeq: 1,
    calls: [
      {
        id: callId,
        seq: 2,
        requestSeq: 2,
        stepStartSeq: null,
        startedAt: ts,
        endedAt: ts,
        attributes: { 'gen_ai.usage.output_tokens': 8 },
      },
    ],
  }
  const release = provider.bindSession('s', { pin: 'original-resource' })
  const row = (seq: number, type: string, data: unknown): EventEnvelope =>
    ({ seq, type, data, ts }) as EventEnvelope
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  try {
    const execute = async () => {
      // This is the official provider/transport lifetime contract. Source qualification is exercised
      // separately by the default-owner e2e; these locally trusted scopes never claim source proof.
      for (let index = 0; index < 514; index++) {
        if (stopped) throw Error('owned scoped-exporter deadline')
        const current = scope(),
          context = { scope: current },
          seq = index * 3 + 1
        provider.observe('s', row(seq, 'turn/start', { turn: index + 1 }), context)
        provider.observe('s', row(seq + 1, 'request/sent', {}), context)
        if (index === 0) provider.observeCanonical!('s', original, context)
        provider.observe('s', row(seq + 2, 'turn/end', { reason: 'completed' }), context)
        const originalDrain = provider.drainScope!(current)
        expect(provider.drainScope!(current)).toBe(originalDrain)
        await originalDrain
        expect(provider.health!().queued).toBe(0)
        expect(provider.health!().failures).toBe(0)
      }
      const before = resources(collector, 'Spans').flatMap((resource) =>
        resource.scopeSpans!.flatMap((scope) => scope.spans),
      ).length
      expect(before).toBe(1028)
      for (const [index, value] of [15, 21].entries()) {
        if (stopped) throw Error('owned scoped-exporter deadline')
        const current = scope(),
          sourceSeq = 1600 + index
        const batch = {
          ...original,
          cutId: String(index + 1).repeat(64),
          sourceCut: sourceSeq,
          revision: {
            sourceSeq,
            changeDigest: 'b'.repeat(64),
            originalTurnId: turnId,
            mode: 'replacement' as const,
          },
          calls: [{ ...original.calls[0]!, attributes: { 'gen_ai.usage.output_tokens': value } }],
        }
        provider.observeCanonicalRevision!('s', batch, { scope: current })
        provider.observeCanonicalRevision!('s', batch, { scope: current })
        await provider.drainScope!(current)
      }
      expect(
        resources(collector, 'Spans').flatMap((resource) =>
          resource.scopeSpans!.flatMap((scope) => scope.spans),
        ),
      ).toHaveLength(before)
      const accounting = resources(collector, 'Logs').flatMap((resource) =>
        resource.scopeLogs!.flatMap((scope) =>
          scope.logRecords
            .filter((log) => log.body.stringValue === 'agh.accounting.call')
            .map((log) => ({ log, resource: resource.resource })),
        ),
      )
      expect(accounting).toHaveLength(3)
      expect(accounting[0]!.log.traceId).toMatch(/^[a-f0-9]{32}$/)
      expect(accounting[0]!.log.spanId).toMatch(/^[a-f0-9]{16}$/)
      for (const { log, resource } of accounting.slice(1)) {
        expect(log).not.toHaveProperty('traceId')
        expect(log).not.toHaveProperty('spanId')
        expect(attribute(log.attributes, 'agh.call.id')?.stringValue).toBe(callId)
        expect(attribute(log.attributes, 'agh.turn.id')?.stringValue).toBe(turnId)
        expect(resource.attributes.some((row) => ['session.id', 'agh.pin.id'].includes(row.key))).toBe(false)
      }
      const values = collector.requests
        .flatMap(
          (request) =>
            (request.body.resourceMetrics ?? []) as Array<{
              scopeMetrics: Array<{
                metrics: Array<{ name: string; gauge?: { dataPoints: Array<{ asDouble: number }> } }>
              }>
            }>,
        )
        .flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics))
        .filter((metric) => metric.name === 'gen_ai.usage.output_tokens')
        .flatMap((metric) => metric.gauge!.dataPoints.map((point) => point.asDouble))
      expect(values).toEqual([8, 15, 21])
    }
    // About 3,000 one-row requests in 514 drains, each drain started by a zero-delay timer. Windows
    // wakes such a timer only on its ~15.6 ms system tick, so a run Linux finishes in 5 s needs ~20 s.
    await Promise.race([
      execute(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          stopped = true
          reject(Error('owned scoped-exporter deadline'))
        }, 60_000)
      }),
    ])
  } finally {
    stopped = true
    clearTimeout(timer)
    release()
    await provider.dispose()
    await provider.lifetimeDrained
    await collector.close()
  }
}, 90_000)
