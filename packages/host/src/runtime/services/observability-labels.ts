import type {
  ObservabilityAttributes,
  ObservabilityCanonicalBatch,
  ObservabilityObservationContext,
} from '@agnes/observability/contract'
import type { EventEnvelope, ObserverCallView } from '@agnes/protocol'
import type { ObserverCanonicalExportPage } from './observer-assembly.js'

type Identity = (destinationKey: string, kind: string, value: string) => string
type ToolMapper = (proof: {
  definitionFingerprint?: string
  version?: string
}) => Readonly<Record<string, string>>
/** Only closed-over owner pages can supply scope; event JSON never supplies this context. */
export function exporterEvent(
  event: Readonly<EventEnvelope>,
  context: ObservabilityObservationContext | undefined,
  identity: Identity | undefined,
  proof: ObserverCanonicalExportPage['toolProof'],
  mapReviewedToolAttributes: ToolMapper,
): { event: Readonly<EventEnvelope>; context?: ObservabilityObservationContext } {
  const data =
    event.data && typeof event.data === 'object' && !Array.isArray(event.data)
      ? ({ ...event.data } as Record<string, unknown>)
      : {}
  let safeContext = context ? ({ scope: context.scope } as ObservabilityObservationContext) : undefined
  if (event.type === 'tool/call') {
    const mapped =
      proof?.callSeq === event.seq && proof.version === 'sha256' ? mapReviewedToolAttributes(proof) : {}
    if (context && mapped['gen_ai.tool.name'])
      safeContext = {
        scope: context.scope,
        toolAttributes: { 'gen_ai.tool.name': mapped['gen_ai.tool.name'] },
      }
    delete data.name
  }
  delete data.definitionFingerprint
  if (['request/header', 'request/sent', 'cost/ledger'].includes(event.type)) delete data.model
  const opaque = (kind: string, value: string) =>
    context && identity ? identity(context.scope.destinationKey, kind, value) : '<omitted>'
  for (const field of ['toolUseId', 'effectId', 'parentEffectId', 'requestId']) {
    if (typeof data[field] === 'string')
      data[field] = opaque(
        field === 'toolUseId' ? 'call' : field === 'requestId' ? 'request' : 'effect',
        data[field],
      )
  }
  if (
    event.type === 'effect/intent' &&
    data.tool &&
    typeof data.tool === 'object' &&
    !Array.isArray(data.tool)
  ) {
    const tool = { ...data.tool } as Record<string, unknown>
    delete tool.name
    if (typeof tool.toolUseId === 'string') tool.toolUseId = opaque('call', tool.toolUseId)
    data.tool = tool
  }
  return { event: { ...event, data } as EventEnvelope, ...(safeContext ? { context: safeContext } : {}) }
}

export function canonicalExporterBatch(
  page: ObserverCanonicalExportPage,
  identity: Identity,
  mapGenAiAttributes: (call: Readonly<ObserverCallView>) => ObservabilityAttributes,
): ObservabilityCanonicalBatch {
  const hash = (kind: string, value: string) => identity(page.context.scope.destinationKey, kind, value)
  return {
    cutId: hash('cut', JSON.stringify([page.cut, page.projectionGeneration])),
    sourceCut: page.cut.sourceCut,
    turnStartSeq: page.cut.turnStartSeq,
    ...(page.revision
      ? { revision: { ...page.revision, originalTurnId: hash('turn', page.cut.turnId) } }
      : {}),
    calls: page.page.entries.map((entry) => ({
      id: hash('effect', entry.call.effectId),
      seq: entry.call.seq,
      requestSeq: entry.requestSeq,
      stepStartSeq: entry.stepStartSeq,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      attributes: mapGenAiAttributes(entry.call),
    })),
  }
}

/** A source-verified page still needs actual local owner methods, never JSON-shaped authority. */
export function liveObservabilityContext(value: unknown): value is ObservabilityObservationContext {
  if (!value || typeof value !== 'object') return false
  try {
    const scope = (value as Partial<ObservabilityObservationContext>).scope
    return Boolean(
      scope &&
        scope.signal instanceof AbortSignal &&
        !scope.signal.aborted &&
        typeof scope.destinationKey === 'string' &&
        /^[0-9a-f]{64}$/.test(scope.destinationKey) &&
        typeof scope.authorizeSend === 'function' &&
        typeof scope.beforeSend === 'function',
    )
  } catch {
    return false
  }
}

/** Producer capture also requires the current strictly synchronous owner fence. */
export function captureObservabilityContext(value: unknown): value is ObservabilityObservationContext {
  if (!liveObservabilityContext(value)) return false
  const destination = value.scope.destinationKey
  try {
    const result: unknown = value.scope.beforeSend()
    if (result instanceof Promise) void result.catch(() => undefined)
    return result === true && liveObservabilityContext(value) && value.scope.destinationKey === destination
  } catch {
    return false
  }
}
