import { type FrozenPlan, ticketId } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import type { RequestBody } from '@agnes/protocol'
import { namespacedInvocationId } from '../../loop/scoped-side-call.js'
import type { SideCallEffectBinding } from '../../orchestrator/side-call-effect-port.js'
import { freezeContextHistory } from '../../request/context-history.js'
import { omitsEnvelope, wrapNoteData } from '../../request/envelope.js'
import { calibrationRouteFingerprint } from '../../step/calibrate.js'
import { resolvedModelRecord } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import { toolArgumentsDisabled } from '../../step/tool-argument-recovery.js'
import { admitSummaryWire } from './compaction-summary-request.js'
import { compactionSettingsFor, contextWindowFor } from './gate.js'
import { resolveModel, surfaceToolCalls } from './inference.js'
import { assertIssued, type Issued, measureMinimum } from './structured-compaction.js'

const digest = (value: unknown) => sha256Hex(canonicalJson(value))

/** Preserve the ticket's source prefix. The history, tool calls, room and surface for
 * the primary alternatives are frozen at the current authorized head. */
export async function liveProjection(s: SessionImpl, issued: Issued) {
  const { p, plan } = issued
  const surface = s.surface()
  const turn = s.turn
  const cut = s.lastSeq
  const history = await freezeContextHistory(s, cut)
  if (!history || history.authEpoch !== plan.ticket.authEpoch)
    throw new CoreError('E_ENVELOPE', 'compaction authority changed')
  const target = resolveModel(s, 'primary')
  const route = calibrationRouteFingerprint(s, target)
  const window = Math.min(
    contextWindowFor(s, target.route, target.model),
    resolvedModelRecord(s.d.provider, target)?.contextWindow ?? Infinity,
  )
  const { reserveTokens } = compactionSettingsFor(s, window)
  const catalog = () => {
    const { snapshot, disclosed } = s.operationContext()
    return digest([snapshot.hash, disclosed.filter((name) => !toolArgumentsDisabled(s, name))])
  }
  const tools = catalog()
  const check = () => {
    s.contextWriter.assertCurrent(plan.ticket)
    p.history.check()
    history.check()
    if (
      s.turn !== turn ||
      s.op()?.meta.triggerSeq !== p.trigger ||
      surface !== s.surface() ||
      calibrationRouteFingerprint(s, target) !== route ||
      catalog() !== tools
    )
      throw new CoreError('E_CAS', 'compaction tail or tools changed')
  }
  const calls = [...(await surfaceToolCalls(s, surface, cut))]
  check()
  return {
    check,
    issued: {
      ...issued,
      visible: Math.min(issued.visible, Math.max(1, Math.floor(reserveTokens * 0.8))),
      p: {
        ...p,
        surface,
        history,
        primary: undefined,
        room: window - reserveTokens,
        budget: { ...p.budget!, reserve: reserveTokens, calls },
      },
    },
  }
}

export type PhysicalAdmission = Readonly<{
  ticketId: string
  segment: number
  finalWireHash: string
  tailCut: number
  projectionProof: string
  inputTokens: number
  reservationTokens?: number
}>

const admitted = new WeakMap<
  PhysicalAdmission,
  {
    ticket: FrozenPlan['ticket']
    derivedHash: string
    check(): void
    attemptId?: string
  }
>()

// The side-call driver remints request metadata and frames conversational tool calls/results.
function matchesSegment(s: SessionImpl, source: RequestBody | undefined, wire: RequestBody) {
  if (!source) return false
  if (digest(wire) === digest(source)) return true
  const plain = omitsEnvelope(s.preset)
  const messages = source.messages.map((message, index) =>
    message.role === 'tool_result' || (message.role === 'assistant' && message.toolCalls?.length)
      ? {
          role: 'user',
          content: [
            { type: 'text', text: wrapNoteData(s.turn!.nonce, JSON.stringify(message), index, plain) },
          ],
        }
      : { role: message.role, content: message.content },
  )
  return (
    digest(wire) ===
    digest({
      kind: 'inference',
      sessionKey: s.key,
      slot: resolvedModelRecord(s.d.provider, source)?.slot ?? 'primary',
      route: source.route,
      model: source.model,
      contractId: source.contractId,
      derivedHash: wire.derivedHash,
      system: source.system,
      messages,
      tools: [],
      ...(source.sampling ? { sampling: source.sampling } : {}),
      timeoutMs: wire.timeoutMs,
    })
  )
}

export async function admitPhysical(s: SessionImpl, issued: Issued, wire: RequestBody) {
  assertIssued(issued)
  const live = await liveProjection(s, issued)
  const stamp = calibrationRouteFingerprint(s, wire)
  const finalWireHash = digest(wire)
  const reading = await measureMinimum(s, live.issued, issued.minimumId!)
  if (
    stamp !== issued.minimumOutput?.routeFingerprint ||
    live.issued.minimumOutput?.modelSnapshot !== issued.minimumOutput.modelSnapshot ||
    reading.routeFingerprint !== issued.p.primary?.routeStamp
  )
    throw new CoreError('E_BUDGET', 'frozen compaction routes changed before physical admission')
  const measurement = await admitSummaryWire(s, live.issued, wire)
  if (!matchesSegment(s, issued.segmentWire, wire))
    throw new CoreError('E_ENVELOPE', 'physical request differs from issued summary sources')
  const check = () => {
    live.check()
    reading.check()
    if (calibrationRouteFingerprint(s, wire) !== stamp || digest(wire) !== finalWireHash)
      throw new CoreError('E_CAS', 'physical summary wire or route changed')
  }
  check()
  const proof = Object.freeze({
    ticketId: ticketId(issued.plan.ticket),
    segment: 0,
    finalWireHash,
    tailCut: live.issued.p.history.cut,
    projectionProof: digest([
      reading.stamp,
      reading.surfaceStamp,
      reading.modelSnapshot,
      reading.before,
      reading.tokens,
      reading.room,
    ]),
    ...measurement,
  })
  return issuePhysicalAdmission(issued.plan.ticket, wire, proof, check)
}

/** Internal issuer shared by summary producers after measuring their final request. */
export function issuePhysicalAdmission(
  ticket: FrozenPlan['ticket'],
  wire: RequestBody,
  proof: PhysicalAdmission,
  check: () => void,
) {
  admitted.set(proof, { ticket, derivedHash: wire.derivedHash, check })
  return proof
}

export function physicalPermit(
  proof: PhysicalAdmission | undefined,
  wire: RequestBody,
  binding: SideCallEffectBinding,
) {
  const state = proof && admitted.get(proof)
  if (
    !proof ||
    !state ||
    state.attemptId ||
    state.ticket.logicalId !== binding.compaction?.logicalId ||
    state.ticket.session !== binding.sessionKey ||
    state.ticket.lane !== binding.lane ||
    binding.requestDerivedHash !== state.derivedHash ||
    binding.effectId !== 'side:' + namespacedInvocationId('core:compaction', proof.ticketId + ':0') ||
    binding.compaction.segment !== proof.segment ||
    proof.finalWireHash !== digest(wire)
  )
    throw new CoreError('E_BUDGET', 'missing physical compaction admission')
  state.check()
  return Object.assign(
    (attemptId: string) => {
      state.check()
      if (state.attemptId || proof.finalWireHash !== digest(wire))
        throw new CoreError('E_BUDGET', 'physical compaction admission already used or changed')
      state.attemptId = attemptId
      return state.check
    },
    { check: state.check },
  )
}

export function matchesPhysical(
  proof: PhysicalAdmission,
  plan: FrozenPlan,
  derivedHash: string,
  attemptId: string,
) {
  const state = admitted.get(proof)
  return state?.ticket === plan.ticket && state.derivedHash === derivedHash && state.attemptId === attemptId
}
