import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import type { RequestBody } from '@agnes/protocol'
import { resolveModel } from '../execution/turn/inference.js'
import type { ContextHistory } from '../request/context-history.js'
import { bindWire } from '../request/context-send.js'
import { contextConfigHash } from '../step/context-writer.js'
import type { SessionImpl } from '../step/session.js'
import { sessionIdentity } from './scope.js'

export type PrimaryProjection = { wire: RequestBody; history: ContextHistory }
type Measurement = { check(wire: RequestBody): void; history: ContextHistory; fits: boolean }
const measured = new WeakMap<object, Measurement>()

export async function measurePrimaryWire(
  s: SessionImpl,
  { wire, history }: PrimaryProjection,
  window: number,
  reserve: number,
) {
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
  const check = (actual: RequestBody) => {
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
      config !== contextConfigHash(s) ||
      s.surface() !== tail ||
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
  const count = completed ? await s.d.provider.count?.(wire, { signal }) : undefined
  check(wire)
  let input: number
  if (count && count.source !== 'unsupported') {
    if (count.boundHash !== wire.derivedHash || !Number.isSafeInteger(count.tokens) || count.tokens < 0)
      throw new CoreError('E_ENVELOPE', 'invalid strict primary count')
    input = count.tokens
  } else {
    if (
      wire.payload !== undefined ||
      wire.messages.some((m) => m.content.some((b) => b.type !== 'text' && b.type !== 'thinking'))
    )
      throw new CoreError('E_BUDGET', 'primary media has no verified input bound')
    input = new TextEncoder().encode(
      JSON.stringify({ system: wire.system, tools: wire.tools, messages: wire.messages }),
    ).byteLength
  }
  measured.set(sessionIdentity(s), { check, history, fits: input <= window - reserve })
  return { input, window, reserve }
}

/** Install the very same check at the final physical send, after the actual request is minted. */
export function bindStrictPrimaryWire(s: SessionImpl, actual: RequestBody) {
  const measurement = measured.get(sessionIdentity(s))
  if (!measurement || !measurement.fits) throw new CoreError('E_BUDGET', 'strict primary admission required')
  const check = () => measurement.check(actual)
  check()
  bindWire(actual, measurement.history, check)
}
