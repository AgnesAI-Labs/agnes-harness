import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { RequestBody } from '@agnes/protocol'
import { compactionSettingsFor, contextWindowFor } from '../execution/turn/gate.js'
import {
  attemptProviderCount,
  calibrationFingerprint,
  calibrationRouteFingerprint,
  type ProviderCountAttempt,
} from '../step/calibrate.js'
import { resolvedModelRecord } from '../step/model-tools.js'
import type { SessionImpl, TurnMemory } from '../step/session.js'
import type { ContextHistory } from './context-history.js'
import { preparedHistory } from './context-send.js'
import type { DeriveOutput } from './derive.js'
import { checkRequestBytes, fundedOutputLimit, inputBound } from './model-limits.js'

const expected = new WeakMap<
  TurnMemory,
  { step: number; trigger: number; useOutputLimitOnly: boolean; answeredAt?: number | null }
>()

// The replacement gets its real ledger seq at append. Compare all model-facing fields.
export function projectionStamp({ derivedHash: _hash, ...body }: RequestBody) {
  return sha256Hex(canonicalJson(body))
}

export function projectionSurfaceStamp(surface: readonly SurfaceNode[], replaceSeq?: number) {
  return sha256Hex(
    canonicalJson(surface.map((n) => (n.seq === replaceSeq ? ['replace', n.masked] : [n.seq, n.event.id]))),
  )
}

export function requirePrimaryRecount(s: SessionImpl, useOutputLimitOnly = false) {
  const op = s.op()
  if (s.turn && op) expected.set(s.turn, { step: op.step, trigger: op.meta.triggerSeq, useOutputLimitOnly })
}

/** Only the step whose original wire was retained can consume the recount. */
export function primaryRecount(s: SessionImpl) {
  const op = s.op()
  const basis = s.turn && expected.get(s.turn)
  return basis && op?.step === basis.step && op.meta.triggerSeq === basis.trigger ? basis : undefined
}

/** Only the immediate closing checkpoint of a settled, recounted primary can use this receipt. */
export function answeredRetainedPrimary(s: SessionImpl) {
  const reply = s.turn && expected.get(s.turn)?.answeredAt
  return reply != null && reply === s.opSeq() && !s.turn?.ledgerFailed
}

export function pendingReplacement(history?: ContextHistory) {
  if (!history?.summaries.size) return
  let pending: { seq: number; row: NonNullable<ReturnType<typeof history.summaries.get>> } | undefined
  for (const [seq, row] of history.summaries) pending = { seq, row }
  if (!pending) return
  for (const { event } of history.rows.values()) {
    if (
      event.seq <= pending.seq ||
      event.type !== 'request/sent' ||
      event.origin !== 'system' ||
      event.trust !== 'trusted'
    )
      continue
    const intentSeq = event.sourceEventSeqs?.[1]
    const intent = intentSeq && intentSeq > pending.seq ? history.rows.get(intentSeq)?.event : undefined
    const data = intent?.data as { kind?: string; slot?: string } | undefined
    if (
      intent?.type === 'effect/intent' &&
      intent.origin === 'system' &&
      intent.trust === 'trusted' &&
      data?.kind === 'inference' &&
      data.slot === 'primary'
    )
      return
  }
  return pending
}

/** Run after every remint. Check the exact final wire again, including after reopen, and
 * keep the resulting route/window binding on the wire until its physical send gate. */
export async function verifyProjectedPrimary(
  s: SessionImpl,
  wire: RequestBody,
  prepared: DeriveOutput,
  prior?: ProviderCountAttempt,
  hostImageTokens?: (wire: RequestBody) => number | undefined,
) {
  if (wire.slot !== 'primary') return
  const op = s.op()
  const original = primaryRecount(s)
  const history = preparedHistory(prepared)
  const pins = s.d.log.contextIdentity?.metadata.contextPipeline
  if (pins && pins.summary !== 'legacy' && !history)
    throw new CoreError('E_BUDGET', 'structured primary request lacks an authorized preparation')
  if (history && s.surface().some((n) => n.kind === 'summary' && n.seq > history.cut))
    throw new CoreError('E_BUDGET', 'replacement committed after primary preparation')
  const pending = pendingReplacement(history)
  if (!original && !pending && (!pins || pins.summary === 'legacy')) return
  const fail = (): never => {
    throw new CoreError('E_BUDGET', 'final primary request lacks a valid compaction window proof')
  }
  const proof = pending?.row.primaryProjection
  const route = calibrationRouteFingerprint(s, wire)
  const generation = s.d.surface.replaceGeneration
  const record = resolvedModelRecord(s.d.provider, wire)
  const output = fundedOutputLimit(s.d.provider, wire, record?.maxTokens)
  if (
    !record ||
    !Number.isSafeInteger(record.contextWindow) ||
    !output ||
    !Number.isSafeInteger(output) ||
    output <= 0 ||
    output > record.maxTokens
  )
    return fail()
  checkRequestBytes(s.d.provider, wire, record)
  const stamp = projectionStamp(wire)
  const surface = s.surface()
  const committedNote = (n: (typeof surface)[number], i: number) => {
    const note = prepared.notes[i]
    return (
      note?.type === n.event.type &&
      note.origin === n.event.origin &&
      note.trust === n.event.trust &&
      canonicalJson(note.data) === canonicalJson(n.event.data)
    )
  }
  if ((pending || original) && history && !surface.filter((n) => n.seq > history.cut).every(committedNote))
    return fail()
  const sameBasis =
    proof &&
    proof.trigger === op?.meta.triggerSeq &&
    proof.step === op?.step &&
    proof.routeFingerprint === route &&
    proof.wireStamp === stamp &&
    proof.surfaceStamp === projectionSurfaceStamp(surface, pending?.seq)
  const capacity = () => Math.min(contextWindowFor(s, wire.route, wire.model), record.contextWindow)
  const room = () => {
    const window = capacity()
    if (!Number.isSafeInteger(window) || window <= 0) return fail()
    return (
      window -
      (pending || (original && !original.useOutputLimitOnly)
        ? Math.max(output, proof?.reserve ?? 0, compactionSettingsFor(s, window).reserveTokens)
        : output)
    )
  }
  const count =
    prior?.kind === 'counted' &&
    prior.count.boundHash === wire.derivedHash &&
    prior.wireStamp === calibrationFingerprint(s, wire)
      ? prior
      : await attemptProviderCount(s, wire, 0, s.ac.signal, false)
  const tokens =
    inputBound(s.d.provider, wire, count.kind === 'counted' ? count.count.tokens : undefined) ??
    (!pending && !original ? hostImageTokens?.(wire) : undefined)
  if (
    tokens === undefined ||
    ((original || pending) &&
      (count.kind !== 'counted' || count.count.tokens <= 0 || !count.count.modelSnapshot)) ||
    (proof && (count.kind !== 'counted' || proof.modelSnapshot !== count.count.modelSnapshot)) ||
    (sameBasis && (proof.input !== tokens || proof.output !== output))
  )
    return fail()
  const check = () => {
    const latest = s.surface()
    if (
      (pending || original) &&
      latest !== surface &&
      (latest.length < surface.length || !latest.slice(surface.length).every(committedNote))
    )
      fail()
    if (
      s.d.surface.replaceGeneration !== generation ||
      calibrationRouteFingerprint(s, wire) !== route ||
      s.op()?.meta.triggerSeq !== op?.meta.triggerSeq ||
      tokens > room()
    )
      fail()
  }
  check()
  return { check, window: { input: tokens, limit: capacity() - output } }
}
