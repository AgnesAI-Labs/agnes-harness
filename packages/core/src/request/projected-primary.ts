import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import type { RequestBody } from '@agnes/protocol'
import type { SessionImpl, TurnMemory } from '../step/session.js'
import type { DeriveOutput } from './derive.js'
import { toProviderRequest } from './to-provider.js'

const expected = new WeakMap<TurnMemory, { step: number; trigger: number; stamp: string }>()

// The replacement gets its real ledger seq at append. Compare all model-facing fields.
export function projectionStamp({ derivedHash: _hash, traceContext: _trace, ...body }: RequestBody) {
  return sha256Hex(canonicalJson(body))
}

export function expectProjectedPrimary(s: SessionImpl, stamp: string) {
  const op = s.op()
  if (s.turn && op) expected.set(s.turn, { step: op.step, trigger: op.meta.triggerSeq, stamp })
}

export function verifyProjectedPrimary(s: SessionImpl, out: DeriveOutput) {
  const basis = s.turn && expected.get(s.turn)
  if (!basis) return
  const op = s.op()
  if (!op || op.step !== basis.step || op.meta.triggerSeq !== basis.trigger) return
  const wire = toProviderRequest(out.request, { sessionKey: s.key, derivedHash: out.header.derived_hash })
  if (projectionStamp(wire) !== basis.stamp)
    throw new CoreError('E_BUDGET', 'primary request changed after compaction projection')
}
