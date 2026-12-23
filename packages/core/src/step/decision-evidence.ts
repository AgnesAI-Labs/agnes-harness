import { CoreError } from '@agnes/core-common/types'
import type { DecisionSnapshot, DecisionSpec } from '@agnes/extension-api'
import type { DecisionSource } from './decisions.js'

type AnsweredDecision = DecisionSnapshot & {
  result: Extract<DecisionSnapshot['result'], { reason: 'answered' }>
}

export function failDecision(message: string): never {
  throw new CoreError('E_RELATION', `DECISION_${message}`, {
    reason: message.toLowerCase().replaceAll('_', '-'),
  })
}

export function clarificationWindow(
  spec: DecisionSpec,
  source: Pick<DecisionSource, 'owner' | 'sourcePackage'>,
): number | undefined {
  if (
    source.owner !== 'agnes/interaction' ||
    source.sourcePackage !== '@agnes/base' ||
    spec.purpose !== 'interaction.clarify'
  )
    return undefined
  const subject = spec.subject
  const ms = subject && typeof subject === 'object' && !Array.isArray(subject) ? subject.timeoutMs : undefined
  return typeof ms === 'number' && Number.isInteger(ms) && ms > 0 && ms <= 60000 ? ms : 60000
}

export function decisionDeadline(value: DecisionSnapshot): number {
  const request = value.request
  const ttl = request.expiresAt === null ? Infinity : Date.parse(request.expiresAt)
  const window = clarificationWindow(request.spec, request)
  // Old clarification rows stored the generic approval TTL. Preserve their original question deadline.
  return window === undefined ? ttl : Math.min(ttl, Date.parse(request.createdAt) + window)
}

export function assertConsumableDecision(
  value: DecisionSnapshot,
  clock: () => number,
): asserts value is AnsweredDecision {
  if (
    value.consumption ||
    value.invalidation ||
    clock() >= decisionDeadline(value) ||
    value.result?.reason !== 'answered'
  )
    failDecision('NOT_CONSUMABLE')
}
