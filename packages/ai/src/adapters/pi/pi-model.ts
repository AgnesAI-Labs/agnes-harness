import type { ModelRecord, RouteDecl } from '@agnes/protocol'
import type { Api, Model } from '@earendil-works/pi-ai'
import { wireCompat } from './request-output.js'

/** The declared record, in the shape the wire library reads it. */
export function toPiModel(
  decl: RouteDecl,
  record: ModelRecord,
  headers: Record<string, string> = {},
): Model<Api> {
  const declaredThinkingMap = record.thinkingLevelMap as Record<string, string> | undefined
  // Once a catalogue publishes an explicit map, absence is unsupported rather than "let the wire
  // library guess". pi uses null for that distinction while the protocol's public map exposes only
  // usable string values, so restore the closed negative entries at this private boundary.
  const thinkingLevelMap = declaredThinkingMap
    ? Object.fromEntries(
        ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((level) => [
          level,
          Object.hasOwn(declaredThinkingMap, level) ? declaredThinkingMap[level] : null,
        ]),
      )
    : undefined
  const compat = wireCompat(decl.api, record)
  return {
    id: record.id,
    name: record.name,
    api: decl.api as Api,
    provider: decl.route,
    baseUrl: decl.baseUrl,
    reasoning: record.reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: record.input,
    ...(record.inputLimits ? { inputLimits: structuredClone(record.inputLimits) } : {}),
    cost: { ...record.cost },
    contextWindow: record.contextWindow,
    maxTokens: record.maxTokens,
    ...(record.samplingParams ? { samplingParams: record.samplingParams as Record<string, unknown> } : {}),
    // Per-request headers win over the ones the catalogue declared: the caller knows about this
    // request, the catalogue only about the route.
    headers: { ...(record.headers ?? {}), ...headers },
    ...(compat ? { compat: compat as never } : {}),
  }
}
