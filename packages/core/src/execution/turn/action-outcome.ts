import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { Event, EventInput } from '@agnes/core-common/types'
import type { ActionDispatch, ToolContext, ToolResult } from '@agnes/extension-api'
import type { ContextHistory } from '../../request/context-history.js'
import { usesLayeredAssembly } from '../../request/context-layers.js'
import type { SessionImpl } from '../../step/session.js'
import { literal, type Mandate, object } from './action-intent.js'
import type { PlannedCall } from './tools.js'
export type Status = 'refused' | 'ready' | 'unverified' | 'unattested' | 'unknown' | 'verified'
/** Only the Host-selected physical adapter receives the one-attempt capability. */
export async function executeWithReceipt(
  s: SessionImpl,
  history: ContextHistory,
  call: PlannedCall,
  effectId: string,
  attempt: number,
  approved: string,
  ctx: ToolContext,
  authorize: () => Promise<() => void>,
  guard: (effectId: string, args: unknown) => void,
) {
  const def = s.turn!.snapshot.byName.get(call.name)!
  const args = JSON.parse(approved)
  const check = await authorize()
  check()
  guard(effectId, args)
  ctx.signal.throwIfAborted()
  const roles = def.source.action
  let dispatched = false
  let active = true
  let proof: { digest: string; matched: boolean } | undefined
  const capability: ActionDispatch = Object.freeze({
    effectId,
    authEpoch: history.authEpoch,
    argsDigest: sha256Hex(approved),
    async beforeSend(physical: unknown) {
      const live = await authorize()
      return () => {
        live()
        ctx.signal.throwIfAborted()
        if (!active || dispatched) throw new Error('Physical action permit expired')
        guard(effectId, physical)
        dispatched = true
      }
    },
    received(value: unknown) {
      if (!active || !dispatched || proof || !object(value)) return
      const mapping = roles?.receipt
      proof = {
        digest: sha256Hex(canonicalJson(value)),
        matched:
          !!mapping?.state &&
          value[mapping.state.field] === mapping.state.equals &&
          value[mapping.target] === args[roles!.target] &&
          value[mapping.body] === args[roles!.body],
      }
    },
  })
  try {
    const raw = await def.execute(
      JSON.parse(approved),
      roles?.physicalReceiver ? { ...ctx, actionDispatch: capability } : ctx,
    )
    return observeActionResult(s, history, call, effectId, attempt, raw, proof)
  } finally {
    active = false
  }
}

/** Capture the receiver's structured result before any result presentation hook can replace it.
 * A crash between this observation and settlement still leaves the action unverified. */
export async function observeActionResult(
  s: SessionImpl,
  history: ContextHistory | undefined,
  call: PlannedCall,
  effectId: string,
  attempt: number,
  raw: ToolResult,
  physical?: { digest: string; matched: boolean },
) {
  if (!usesLayeredAssembly(s) || !history) return raw
  const defs = s.turn?.snapshot.byName
  if (
    !defs?.get(call.name)?.source.action &&
    call.name !== 'tool_describe' &&
    ![...(defs?.values() ?? [])].some((t) => t.source.action?.readSource?.tool === call.name)
  )
    return raw
  await s.d.log.append(
    [
      s.ev(
        'x/core/action-receipt',
        {
          receiver: physical ? 'physical-adapter' : 'registered-tool',
          ...(physical ? { physical } : {}),
          attempt,
          effectId,
          toolUseId: call.toolUseId,
          definitionFingerprint: call.definitionFingerprint,
          ok: raw.isError !== true && !Object.hasOwn(raw, 'deferred'),
          contentDigest: sha256Hex(canonicalJson(raw.content)),
          structuredDigest: raw.structured === undefined ? null : sha256Hex(canonicalJson(raw.structured)),
        },
        { ignorable: true, sourceEventSeqs: [call.argsSeq] },
      ),
    ],
    { commitCheck: history.check },
  )
  return raw
}

export function bindSettlementAttempt(rows: EventInput[], effectId: string, attempt: number) {
  const dispatch = rows.find((r) => r.type === 'x/core/tool-dispatch')
  if (dispatch && object(dispatch.data)) dispatch.data = { ...dispatch.data, effectId, attempt }
}

export function receiverForDispatch(raw: Event, dispatch?: Event) {
  if (
    dispatch?.type !== 'x/core/tool-dispatch' ||
    dispatch.origin !== 'system' ||
    dispatch.trust !== 'trusted'
  )
    return false
  const sent = dispatch.data
  const proof = raw.data
  return (
    object(proof) &&
    object(sent) &&
    sent.phase === 'responded' &&
    (sent.attempt === 1 || sent.attempt === 2) &&
    proof.attempt === sent.attempt &&
    proof.effectId === sent.effectId &&
    proof.toolUseId === sent.toolUseId &&
    raw.sourceEventSeqs?.[0] === dispatch.sourceEventSeqs?.[0]
  )
}

function originalReceipt(
  row: Event,
  effectId: string,
  toolUseId: string,
  argsSeq: number,
  fingerprint: string,
  structured: unknown,
) {
  const d = row.data
  return (
    row.type === 'x/core/action-receipt' &&
    row.origin === 'system' &&
    row.trust === 'trusted' &&
    row.sourceEventSeqs?.length === 1 &&
    row.sourceEventSeqs[0] === argsSeq &&
    object(d) &&
    d.receiver === 'registered-tool' &&
    (d.attempt === 1 || d.attempt === 2) &&
    d.ok === true &&
    d.effectId === effectId &&
    d.toolUseId === toolUseId &&
    d.definitionFingerprint === fingerprint &&
    d.structuredDigest === sha256Hex(canonicalJson(structured))
  )
}

function passedVerifier(rows: readonly Event[], effectId: string, toolUseId: string) {
  const settlement = rows.find(
    (r) =>
      r.type === 'effect/settled' &&
      r.origin === 'system' &&
      r.trust === 'trusted' &&
      object(r.data) &&
      r.data.effectId === effectId &&
      r.data.outcome === 'ok',
  )
  const signal = settlement && rows.find((r) => r.seq === settlement.seq + 1)
  return (
    signal?.type === 'verifier/signal' &&
    signal.origin === 'system' &&
    signal.trust === 'trusted' &&
    object(signal.data) &&
    signal.data.scope === 'tool' &&
    signal.data.toolUseId === toolUseId &&
    signal.data.verdict === 'pass'
  )
}

/** A selected read is evidence only after the registered read-only tool returned the
 * complete named resource and its physical effect settled successfully in this view. */
export function resolveReadSource(s: SessionImpl, rows: readonly Event[], mandate: Mandate) {
  const roles = mandate.tool?.source.action
  const source = roles?.readSource
  if (!roles || !source || !mandate.readResource) return
  const read = s.turn?.snapshot.byName.get(source.tool)
  if (!read?.meta.isReadOnly) return
  let selectedUse: string | undefined
  const calls = new Map<string, number>()
  const effects = new Map<string, string>()
  const results = new Map<string, string>()
  const originals = new Map<string, Event>()
  for (const row of rows) {
    const d = row.data
    if (row.seq <= mandate.event.seq || !object(d)) continue
    if (
      row.type === 'tool/call' &&
      row.origin === 'model' &&
      row.trust === 'trusted' &&
      d.name === read.name &&
      d.definitionFingerprint === read.definitionFingerprint &&
      object(d.resolvedPolicy) &&
      d.resolvedPolicy.isReadOnly === true &&
      object(d.args) &&
      d.args[source.argument] === mandate.readResource &&
      typeof d.toolUseId === 'string'
    ) {
      selectedUse = d.toolUseId
      calls.set(d.toolUseId, row.seq)
      delete mandate.fields[roles.body]
    }
    if (
      row.type === 'effect/intent' &&
      row.origin === 'system' &&
      row.trust === 'trusted' &&
      d.kind === 'tool' &&
      object(d.tool) &&
      d.tool.name === read.name &&
      typeof d.tool.toolUseId === 'string' &&
      typeof d.argsSeq === 'number' &&
      calls.get(d.tool.toolUseId) === d.argsSeq &&
      typeof d.effectId === 'string'
    )
      effects.set(d.effectId, d.tool.toolUseId)
    if (row.type === 'x/core/action-receipt' && typeof d.toolUseId === 'string')
      originals.set(d.toolUseId, row)
    if (
      row.type === 'tool/result' &&
      row.origin === 'tool:' + read.name &&
      typeof d.toolUseId === 'string' &&
      d.isError === false &&
      calls.has(d.toolUseId) &&
      row.sourceEventSeqs?.includes(calls.get(d.toolUseId)!) &&
      object(d.structured) &&
      d.structured[source.resource] === mandate.readResource &&
      d.structured[source.complete] === true &&
      literal(d.structured[source.body])
    ) {
      const retention = s.d.log.contextToolRetention(s.lane, row.id, row.seq)
      if (
        retention &&
        (retention.decision === 'unavailable' ||
          (!retention.spanComplete &&
            (retention.stamp.policy.volatility === 'transient' ||
              retention.stamp.policy.rereadCost === 'unavailable')))
      )
        continue
      const original = originals.get(d.toolUseId)
      const id = original && (original.data as { effectId: string }).effectId
      if (
        original &&
        id &&
        effects.get(id) === d.toolUseId &&
        receiverForDispatch(
          original,
          rows.find((r) => r.seq === row.seq - 1),
        ) &&
        originalReceipt(
          original,
          id,
          d.toolUseId,
          calls.get(d.toolUseId)!,
          read.definitionFingerprint,
          d.structured,
        )
      )
        results.set(d.toolUseId, d.structured[source.body] as string)
    }
    if (
      row.type === 'effect/settled' &&
      row.origin === 'system' &&
      row.trust === 'trusted' &&
      d.outcome === 'ok' &&
      typeof d.effectId === 'string' &&
      effects.has(d.effectId)
    ) {
      const value = results.get(effects.get(d.effectId)!)
      if (
        value !== undefined &&
        selectedUse &&
        selectedUse === effects.get(d.effectId) &&
        passedVerifier(rows, d.effectId, selectedUse)
      )
        mandate.fields[roles.body] = value
    }
  }
}

export function effectStatus(
  rows: readonly Event[],
  mandate: Mandate,
  sourceDigest: string | null,
  ownEffect?: string,
): Status {
  const tool = mandate.tool
  const roles = tool?.source.action
  if (!tool || !roles) return 'ready'
  const calls = new Map<number, Event>()
  const intents = new Map<string, Event>()
  const receipts = new Map<string, Event>()
  const responded = new Map<string, number>()
  const uncertain = new Set<string>()
  const notSent = new Map<string, number>()
  const settled = new Map<string, string>()
  for (const row of rows) {
    if (row.seq <= mandate.event.seq || !object(row.data)) continue
    const d = row.data
    if (row.type === 'tool/call' && row.trust === 'trusted' && row.origin === 'model' && d.name === tool.name)
      calls.set(row.seq, row)
    if (
      row.type === 'effect/intent' &&
      row.origin === 'system' &&
      row.trust === 'trusted' &&
      d.kind === 'tool' &&
      object(d.tool) &&
      d.tool.name === tool.name &&
      typeof d.effectId === 'string' &&
      typeof d.argsSeq === 'number' &&
      calls.has(d.argsSeq)
    )
      if (d.effectId !== ownEffect) intents.set(d.effectId, row)
    if (
      row.type === 'tool/result' &&
      (row.origin === 'tool:' + tool.name ||
        (row.origin === 'system' && row.trust === 'trusted' && d.isError === true)) &&
      typeof d.toolUseId === 'string'
    )
      receipts.set(d.toolUseId, row)
    if (
      row.type === 'x/core/tool-dispatch' &&
      row.trust === 'trusted' &&
      row.origin === 'system' &&
      d.phase === 'may_have_sent' &&
      typeof d.toolUseId === 'string'
    )
      uncertain.add(d.toolUseId)
    if (
      row.type === 'x/core/tool-dispatch' &&
      row.origin === 'system' &&
      row.trust === 'trusted' &&
      (d.phase === 'responded' || d.phase === 'not_sent') &&
      typeof d.toolUseId === 'string' &&
      row.sourceEventSeqs?.length === 1
    )
      (d.phase === 'not_sent' ? notSent : responded).set(d.toolUseId, row.sourceEventSeqs[0]!)
    if (
      row.type === 'effect/settled' &&
      row.trust === 'trusted' &&
      row.origin === 'system' &&
      typeof d.effectId === 'string' &&
      typeof d.outcome === 'string'
    )
      settled.set(d.effectId, d.outcome)
  }
  for (const [id, intent] of intents) {
    const {
      argsSeq,
      tool: { toolUseId },
    } = intent.data as { argsSeq: number; tool: { toolUseId: string } }
    if (
      notSent.get(toolUseId) === argsSeq &&
      receipts.get(toolUseId)?.sourceEventSeqs?.includes(argsSeq) &&
      ['error', 'aborted'].includes(settled.get(id) ?? '') &&
      !responded.has(toolUseId) &&
      !uncertain.has(toolUseId)
    )
      intents.delete(id)
  }
  if (!intents.size) {
    for (const receipt of receipts.values())
      if (
        receipt.sourceEventSeqs?.some((seq) => calls.has(seq)) &&
        object(receipt.data) &&
        receipt.data.code === 'APPROVAL_REJECTED'
      )
        return 'refused'
    return 'ready'
  }
  if (intents.size !== 1) return 'unknown'
  const [effectId, intent] = [...intents][0]!
  const d = intent.data as { argsSeq: number; tool: { toolUseId: string } }
  const call = calls.get(d.argsSeq)!.data as {
    args: Record<string, unknown>
    toolUseId: string
    definitionFingerprint?: string
  }
  const result = receipts.get(d.tool.toolUseId)
  const receipt = result?.data as
    | { isError?: boolean; dispatchPhase?: string; structured?: unknown }
    | undefined
  if (
    settled.get(effectId) !== 'ok' ||
    !result?.sourceEventSeqs?.includes(d.argsSeq) ||
    receipt?.isError ||
    responded.get(call.toolUseId) !== d.argsSeq ||
    call.toolUseId !== d.tool.toolUseId
  )
    return 'unknown'
  if (
    call.definitionFingerprint !== tool.definitionFingerprint ||
    !sourceDigest ||
    !literal(call.args?.[roles.body]) ||
    sha256Hex(call.args[roles.body] as string) !== sourceDigest ||
    call.args[roles.target] !== mandate.fields[roles.target]
  )
    return 'unverified'
  const dispatch = rows.find((r) => r.seq === result.seq - 1)
  const fromReceiver = rows.find(
    (r) =>
      r.type === 'x/core/action-receipt' &&
      r.origin === 'system' &&
      r.trust === 'trusted' &&
      r.sourceEventSeqs?.[0] === d.argsSeq &&
      object(r.data) &&
      r.data.effectId === effectId &&
      r.data.toolUseId === call.toolUseId &&
      r.data.receiver === 'physical-adapter' &&
      receiverForDispatch(r, dispatch),
  )
  if (!fromReceiver) return 'unattested'
  const data = fromReceiver.data
  if (
    !object(data) ||
    !object(data.physical) ||
    data.ok !== true ||
    data.definitionFingerprint !== tool.definitionFingerprint ||
    !passedVerifier(rows, effectId, call.toolUseId) ||
    data.physical.matched !== true ||
    (receipt?.structured !== undefined &&
      sha256Hex(canonicalJson(receipt.structured)) !== data.physical.digest)
  )
    return 'unverified'
  return 'verified'
}
