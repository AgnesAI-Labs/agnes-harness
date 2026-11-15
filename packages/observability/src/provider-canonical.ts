import type { ObservabilityCanonicalBatch, ObservabilityObservationContext } from './contract.js'
import { isPublicGenAiModel } from './genai.js'
import type { OtlpTransport, Resource } from './transport.js'

type Association = { traceId: string; spanId: string; resource?: Resource }
const wireAttributes = (values: Record<string, string | number | boolean>) =>
  Object.entries(values).map(([key, value]) => ({
    key,
    value:
      typeof value === 'number'
        ? { doubleValue: value }
        : typeof value === 'boolean'
          ? { boolValue: value }
          : { stringValue: value },
  }))
const numeric = new Set([
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.output_tokens',
  'gen_ai.usage.cache_read.input_tokens',
  'gen_ai.usage.cache_write.input_tokens',
  'gen_ai.usage.reasoning.output_tokens',
  'agh.cost.usd_micros',
  'agh.cost.credits',
])
const safeAttributes = (input: ObservabilityCanonicalBatch['calls'][number]['attributes']) => {
  const result: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(input).slice(0, 64)) {
    if (
      numeric.has(key) &&
      typeof value === 'number' &&
      (key === 'agh.cost.credits' ? Number.isFinite(value) : Number.isSafeInteger(value)) &&
      value >= 0
    )
      result[key] = value
    if (
      (key === 'agh.tokens.complete' || key === 'agh.cost.complete' || key === 'agh.cost.credits_complete') &&
      typeof value === 'boolean'
    )
      result[key] = value
    if (key === 'gen_ai.request.model' && typeof value === 'string' && isPublicGenAiModel(value))
      result[key] = value
    if (
      /^agh\.tokens\.(input|output|cacheRead|cacheWrite|reasoning)\.observation$/.test(key) &&
      ['reported', 'derived', 'unknown', 'unsupported'].includes(String(value))
    )
      result[key] = value
    if (
      /^agh\.tokens\.(input|output|cacheRead|cacheWrite|reasoning)\.rule$/.test(key) &&
      ['sum-v1', 'input-exclusive-cache-v1'].includes(String(value))
    )
      result[key] = value
    if (
      (key === 'agh.cost.source' || key === 'agh.cost.credit_source') &&
      ['gateway', 'estimated', 'unknown'].includes(String(value))
    )
      result[key] = value
    if (key === 'agh.cost.unit' && value === 'credits') result[key] = value
  }
  return result
}

/** Bounded structural associations and current-cut replay fences; never folds accounting. */
export function createCanonicalTelemetry(transport: OtlpTransport) {
  const associations = new Map<string, Association>()
  const cuts = new Map<string, { cut: number; ids: Set<string> }>()
  let identities = 0
  const remember = (key: string, seq: number, span: Association) => {
    const id = `${key}:${seq}`
    if (!associations.has(id) && associations.size >= 1024) {
      associations.delete(associations.keys().next().value!)
      transport.dropped++
    }
    associations.set(id, {
      traceId: span.traceId,
      spanId: span.spanId,
      ...(span.resource ? { resource: span.resource } : {}),
    })
  }
  const observe = (
    key: string,
    batch: ObservabilityCanonicalBatch,
    context?: ObservabilityObservationContext,
    replacement = false,
  ) => {
    if (
      !/^[0-9a-f]{64}$/.test(batch.cutId) ||
      !Number.isSafeInteger(batch.sourceCut) ||
      !Number.isSafeInteger(batch.turnStartSeq) ||
      batch.calls.length > 64
    ) {
      transport.dropped++
      return
    }
    let previous = cuts.get(key)
    if (previous && batch.sourceCut < previous.cut) return
    if (!previous || batch.sourceCut > previous.cut) {
      if (!previous && cuts.size >= 512) {
        transport.dropped++
        return
      }
      identities -= previous?.ids.size ?? 0
      previous = { cut: batch.sourceCut, ids: new Set() }
      cuts.set(key, previous)
    }
    for (const call of batch.calls) {
      if (!/^[0-9a-f]{64}$/.test(call.id) || !Number.isSafeInteger(call.seq) || call.seq > batch.sourceCut) {
        transport.dropped++
        continue
      }
      if (previous.ids.has(call.id)) continue
      if (identities >= 1024) {
        transport.dropped++
        continue
      }
      previous.ids.add(call.id)
      identities++
      const span =
        (call.requestSeq === null ? undefined : associations.get(`${key}:${call.requestSeq}`)) ??
        associations.get(`${key}:${batch.turnStartSeq}`)
      if (!span && !replacement) {
        transport.dropped++
        continue
      }
      const values = safeAttributes(call.attributes)
      const tags = {
        'agh.call.id': call.id,
        ...(replacement ? { 'agh.turn.id': batch.revision!.originalTurnId } : {}),
      }
      const ms = call.endedAt === null ? NaN : Date.parse(call.endedAt)
      const time = Number.isFinite(ms) ? String(BigInt(Math.max(0, Math.floor(ms))) * 1_000_000n) : undefined
      transport.add(
        'logs',
        {
          ...(time ? { timeUnixNano: time } : {}),
          severityNumber: 9,
          ...(span ? { traceId: span.traceId, spanId: span.spanId } : {}),
          body: { stringValue: 'agh.accounting.call' },
          attributes: wireAttributes({
            ...values,
            ...tags,
            'agh.accounting.cut': batch.cutId,
            'agh.accounting.source_cut': batch.sourceCut,
          }),
        },
        span?.resource,
        context,
      )
      if (!time) continue
      for (const [name, value] of Object.entries(values)) {
        if (typeof value !== 'number' || !numeric.has(name)) continue
        transport.add(
          'metrics',
          {
            name,
            unit:
              name === 'agh.cost.usd_micros'
                ? 'usd_micros'
                : name === 'agh.cost.credits'
                  ? 'credits'
                  : '{token}',
            gauge: {
              dataPoints: [{ timeUnixNano: time, attributes: wireAttributes(tags), asDouble: value }],
            },
          },
          span?.resource,
          context,
        )
      }
    }
  }
  return {
    remember,
    clear() {
      associations.clear()
      cuts.clear()
      identities = 0
    },
    observe,
    observeRevision(
      key: string,
      batch: ObservabilityCanonicalBatch,
      context?: ObservabilityObservationContext,
    ) {
      const revision = batch.revision
      if (
        !revision ||
        Object.keys(revision).sort().join() !== 'changeDigest,mode,originalTurnId,sourceSeq' ||
        revision.mode !== 'replacement' ||
        !Number.isSafeInteger(revision.sourceSeq) ||
        revision.sourceSeq < 1 ||
        revision.sourceSeq !== batch.sourceCut ||
        !/^[a-f0-9]{64}$/.test(revision.changeDigest) ||
        !/^[a-f0-9]{64}$/.test(revision.originalTurnId)
      ) {
        transport.dropped++
        return
      }
      observe(key, batch, context, true)
    },
  }
}
