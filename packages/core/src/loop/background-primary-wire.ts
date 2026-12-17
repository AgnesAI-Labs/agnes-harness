import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import type { RequestBody } from '@agnes/protocol'
import { resolveModel } from '../execution/turn/inference.js'
import type { ContextHistory } from '../request/context-history.js'
import { bindWire } from '../request/context-send.js'
import type { DeriveOutput } from '../request/derive.js'
import { fundedOutputLimit } from '../request/model-limits.js'
import { attemptProviderCount, calibrationFingerprint, type ProviderCountAttempt } from '../step/calibrate.js'
import { contextConfigHash } from '../step/context-writer.js'
import { observeAdmittedInput } from '../step/inbox.js'
import type { SessionImpl } from '../step/session.js'
import { sessionIdentity } from './scope.js'

export type PrimaryProjection = { wire: RequestBody; history: ContextHistory; check?(): void }
type Measurement = {
  check(wire: RequestBody, notes?: DeriveOutput['notes']): void
  history: ContextHistory
  fits: boolean
  attempt?: ProviderCountAttempt | undefined
}
const measured = new WeakMap<object, Measurement>()

export async function measurePrimaryWire(
  s: SessionImpl,
  { wire, history, check: checkProjection }: PrimaryProjection,
  window: number,
  reserve: number,
  physicalWindow = window,
) {
  measured.delete(sessionIdentity(s))
  checkProjection?.()
  const filter = s.toolFilter
  const hash = sha256Hex(canonicalJson(wire))
  const config = contextConfigHash(s)
  const tail = s.surface()
  const stamp = s.admittedInputStamp
  const revision = s.contextAbortRevision
  const signal = s.ac.signal
  const route = () =>
    canonicalJson([
      s.d.provider.describeRoute?.(wire.route, wire.model) ?? null,
      s.d.provider.models().find((m) => m.id === wire.model && m.route === wire.route) ?? null,
    ])
  const primary = resolveModel(s, 'primary')
  const trigger = s.op()?.meta.triggerSeq
  const target = route()
  const check = (actual: RequestBody, notes: DeriveOutput['notes'] = []) => {
    const latest = s.surface()
    const sameTail =
      latest === tail ||
      (latest.length >= tail.length &&
        tail.every((node, i) => latest[i]?.event.id === node.event.id && latest[i]?.seq === node.seq) &&
        latest.slice(tail.length).every(({ event }, i) => {
          const note = notes[i]
          return (
            note?.type === event.type &&
            note.trust === event.trust &&
            note.origin === event.origin &&
            canonicalJson(note.data) === canonicalJson(event.data)
          )
        }))
    signal.throwIfAborted()
    history.check()
    if (
      actual.kind !== 'inference' ||
      actual.slot !== 'primary' ||
      actual.model !== primary.model ||
      actual.route !== primary.route ||
      s.op()?.meta.triggerSeq !== trigger ||
      actual.sessionKey !== s.key ||
      history.consumer !== s.envelopeCache ||
      history.incarnation !== s.d.log.contextIdentity?.incarnation ||
      history.lane !== s.lane ||
      history.session !== s.key ||
      tail.some((node) => node.seq > history.cut) ||
      filter !== s.toolFilter ||
      config !== contextConfigHash(s) ||
      !sameTail ||
      s.admittedInputStamp !== stamp ||
      s.contextAbortRevision !== revision ||
      route() !== target ||
      sha256Hex(canonicalJson(actual)) !== hash
    )
      throw new CoreError('E_CAS', 'primary wire changed after compaction measurement')
  }
  check(wire)
  bindWire(wire, history, () => check(wire))
  const completed = [...s.state.completedTurns.values()].some((t) => t.lane === s.lane)
  const controller = new AbortController()
  const stop = () => controller.abort()
  const off = observeAdmittedInput(s, stop)
  const cancel = s.onCancelled(stop)
  const counting = AbortSignal.any([signal, controller.signal])
  let input: number
  let attempt: ProviderCountAttempt | undefined
  try {
    if (completed) attempt = await attemptProviderCount(s, wire, 0, counting, false)
    check(wire)
    if (attempt?.kind === 'counted') {
      if (attempt.count.tokens <= 0) throw new CoreError('E_ENVELOPE', 'invalid strict primary count')
      input = attempt.count.tokens
    } else if (attempt?.kind === 'unavailable' && attempt.reason === 'failed') {
      throw new CoreError('E_ENVELOPE', 'invalid strict primary count')
    } else {
      const bound = s.d.provider.localBounds?.(wire)?.inputTokens
      input = bound !== undefined && Number.isSafeInteger(bound) && bound > 0 ? bound : Infinity
    }
  } finally {
    off()
    cancel()
    controller.abort()
  }
  const model = s.d.provider.models().find((m) => m.id === wire.model && m.route === wire.route)
  const output = fundedOutputLimit(s.d.provider, wire, model?.maxTokens)
  const fits =
    model !== undefined &&
    Number.isSafeInteger(model.contextWindow) &&
    Number.isSafeInteger(model.maxTokens) &&
    output !== undefined &&
    Number.isSafeInteger(output) &&
    output > 0 &&
    output <= model.maxTokens &&
    input <= Math.min(model.contextWindow, physicalWindow) - output &&
    Number.isSafeInteger(window) &&
    Number.isSafeInteger(reserve) &&
    reserve >= 0 &&
    input <= window - reserve
  measured.set(sessionIdentity(s), { check, history, fits, attempt })
  return { input, window, reserve, fits }
}

/** Install the very same check at the final physical send, after the actual request is minted. */
export function bindStrictPrimaryWire(s: SessionImpl, actual: RequestBody, notes?: DeriveOutput['notes']) {
  const measurement = measured.get(sessionIdentity(s))
  if (!measurement || !measurement.fits) throw new CoreError('E_BUDGET', 'strict primary admission required')
  const check = () => {
    if (measured.get(sessionIdentity(s)) !== measurement)
      throw new CoreError('E_CAS', 'primary measurement superseded')
    measurement.check(actual, notes)
  }
  check()
  bindWire(actual, measurement.history, check)
}

export function measuredPrimaryCount(s: SessionImpl, wire: RequestBody) {
  const attempt = measured.get(sessionIdentity(s))?.attempt
  if (attempt?.kind === 'counted' && attempt.wireStamp === calibrationFingerprint(s, wire)) return attempt
}
