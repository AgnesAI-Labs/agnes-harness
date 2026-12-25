import { randomUUID } from 'node:crypto'
import type { Connection, Lease, MethodCall } from '@agnes/cua-contract'
import { readsPixels } from './capabilities.js'
import { verifySend } from './policy.js'
import {
  type ActionOptions,
  type CuaOperation,
  operationKind,
  stateResultText,
  validateActionResult,
} from './protocol.js'
import { nativeWrites, trackWrite } from './receipts.js'
import {
  type Commit,
  check,
  isCatalog,
  type Pending,
  permitted,
  type RecheckStage,
  type Reviewed,
  type RuntimePorts,
  type SchemaPorts,
} from './review.js'
import type { createObservations } from './targets.js'

const recovery = {
  STALE_TARGET: 'reobserve',
  STALE_REVIEW: 'review',
  PERMISSION_REQUIRED: 'request_access',
  RESOURCE_BUSY: 'wait_user',
  DESKTOP_QUEUE_TIMEOUT: 'wait_user',
  USER_BUSY: 'wait_user',
  AMBIGUOUS: 'handoff',
  WINDOW_NOT_EXPOSED: 'reobserve',
  CONTROL_LOST: 'handoff',
  SENSITIVE: 'handoff',
  LOGIN_REQUIRED: 'handoff',
  UNVERIFIED: 'handoff',
  CLEANUP_FAILED: 'handoff',
  UNKNOWN_OUTCOME: 'verify',
  PARTIAL: 'verify',
  READBACK_FAILED: 'verify',
  VERIFY_REQUIRED: 'verify',
  BLOCKED: 'stop',
  DENIED: 'stop',
  CANCELLED: 'stop',
  INVALID_REQUEST: 'stop',
  INVALID_RESULT: 'stop',
  NOT_RUNNING: 'stop',
  UNAVAILABLE: 'stop',
  ACCESS_CANCELLED: 'stop',
  INPUT_ISOLATED: 'stop',
  NATIVE_UNAVAILABLE: 'stop',
  APP_NOT_RUNNING: 'stop',
  SESSION_LOCKED: 'stop',
  DESKTOP_UNAVAILABLE: 'stop',
  UNSUPPORTED: 'stop',
  TIMEOUT: 'stop',
} as const

type Failure = keyof typeof recovery
export class MethodError extends Error {
  constructor(
    readonly code: Failure,
    readonly next: (typeof recovery)[Failure] = recovery[code],
  ) {
    super(code)
  }
}

export function failure(error: unknown, signal: AbortSignal): MethodError {
  if (error instanceof MethodError) return error
  const message = error instanceof Error ? error.message : undefined
  if (message === 'CLEANUP_FAILED') return new MethodError(message)
  if (signal.aborted) return new MethodError('CANCELLED')
  return new MethodError(message && Object.hasOwn(recovery, message) ? (message as Failure) : 'UNAVAILABLE')
}

async function park({ call, op, ready, facts }: Pending, ports: RuntimePorts, signal: AbortSignal) {
  check(op.method === 'handoff' && facts.identity)
  const { actor, profile, session, lane, generation } = call
  const { handoffId } = await ports.park(
    call,
    {
      id: randomUUID(),
      owner: { actor, profile, session, lane, generation },
      operationId: ready.operationId,
      appIdentity: facts.identity,
      targetDigest: facts.targetDigest,
      continuationRef: randomUUID(),
      reason: op.params.reason,
      expiresAt: new Date(Date.now() + 900000).toISOString(),
      cancelEpoch: call.cancelEpoch,
      revision: 1,
      state: 'waiting_for_user',
    },
    signal,
  )
  return { handoffId, state: 'waiting_for_user' }
}

export async function dispatch(
  reviewed: Reviewed,
  commit: Commit,
  connection: Connection | undefined,
  bindings: SchemaPorts | RuntimePorts,
  signal: AbortSignal,
  open: () => Promise<Lease>,
  recheck: (stage?: RecheckStage) => Promise<void>,
  hot: boolean,
  observations: ReturnType<typeof createObservations>,
) {
  const { call, op, ready } = reviewed
  const { operationId } = ready
  check(
    commit.attempt === 1 &&
      commit.permit &&
      commit.intentSeq &&
      commit.effectId &&
      commit.actionId &&
      commit.subjectRevision === ready.subjectRevision &&
      commit.cancelEpoch === call.cancelEpoch &&
      commit.generation === call.generation &&
      commit.operationId === operationId &&
      (ready.kind !== 'write' || ready.approval === 'covered' || commit.decisionId),
  )
  await bindings.verifyCommit(call, commit, signal)
  signal.throwIfAborted()
  if ('schema' in reviewed) {
    await recheck()
    signal.throwIfAborted()
    return validateActionResult<'getActionSchema'>(reviewed.op, reviewed.schema.value)
  }
  check(connection && 'resolveTarget' in bindings, 'UNSUPPORTED')
  const p = reviewed
  const conn = connection
  const ports = bindings
  const { grantRevision } = p
  if (isCatalog(op) || op.method === 'handoff' || !hot) await recheck()
  if (isCatalog(op)) {
    if (p.device.summary === null) {
      check(op.method === 'getCapabilities' && !p.facts.identity && ports.discovery, 'UNSUPPORTED')
      const summary = validateActionResult<'getCapabilities'>(op, ports.discovery(call, signal))
      await recheck('scope')
      signal.throwIfAborted()
      check(summary.platform === p.facts.platform && summary.methods.includes(op.method), 'UNSUPPORTED')
      return summary
    }
    const value = op.method === 'getCapabilities' ? p.device.summary : await ports.catalog(call, op, signal)
    await permitted(p, ports, signal)
    return validateActionResult(op, value)
  }
  if (op.method === 'handoff') {
    const value = await park(p, ports, signal)
    await permitted(p, ports, signal)
    return validateActionResult(op, value)
  }

  // A wait or continuation cannot refer to an observation on a cold lease.
  if (op.method === 'wait' || (op.method === 'getState' && 'cursor' in op.params)) check(hot, 'STALE_TARGET')
  const lease = await open()
  check(
    p.device.status?.kind === 'execution' &&
      lease.connection === p.device.status.connection &&
      lease.connection === conn.peer?.connection &&
      lease.epoch === call.cancelEpoch,
    'CONTROL_LOST',
  )
  // Acquiring a lease can wait. Check Host authority before platform preparation,
  // reserving the live device and subject checks for history and the one send.
  const history = ready.kind === 'write' && ready.subject.risk === 'ordinary' && !!ports.record
  if (history) await recheck()
  else if (ports.around) await recheck('scope')
  signal.throwIfAborted()
  check(conn.peer && !conn.peer.closed.aborted, 'CONTROL_LOST')
  const record = async (phase: 'before' | 'after') => {
    try {
      signal.throwIfAborted()
      await ports.record?.(call, operationId, phase, signal)
    } catch {
      // Optional Host history must never trigger another dispatch.
    }
  }
  if (history) await record('before')
  const trace = ready.kind === 'write' ? trackWrite(lease, operationId) : undefined
  function settle(reason?: MethodError) {
    if (!trace) return reason
    const result = trace.finish(
      reason?.code === 'CLEANUP_FAILED' ||
        !!conn.peer?.inputIsolation?.aborted ||
        !!conn.peer?.closed.aborted,
    )
    try {
      ports.recordReceipt?.(call, result, reason?.code)
    } catch {
      // A retired owner cannot clear a pending write or replace the native outcome.
    }
    if (!reason) return
    // Keep native identities on the private invocation only. A scoped observer
    // cannot supply the receipt or change its binding by throwing its own error.
    const error = new MethodError(reason.code, reason.next)
    return Object.defineProperty(error, 'details', {
      value: Object.freeze({ ...result, actionId: commit.actionId, effectId: commit.effectId }),
    })
  }
  let active = true
  let consumed = false
  let started = false
  let nativeFailure: MethodError | undefined
  let receipt: Awaited<ReturnType<typeof dispatchMethod>> | undefined
  let commitObservation: ReturnType<typeof observations>
  async function send(destination?: 'sample', stateBytes?: number) {
    check(active && !consumed)
    consumed = true
    // A platform may await local approval, recording or feedback. Check the
    // original scope again here and never let a retained callback send later.
    await recheck('send')
    check(active)
    commitObservation = observations(lease, p)
    const menuPaste = op.method === 'paste' && p.facts.way === 'background'
    if (menuPaste)
      check(
        !destination && ready.kind === 'write' && ready.approval === 'human_once' && p.facts.allowClipboard,
        'BLOCKED',
      )
    started = true
    receipt = await dispatchMethod(
      conn,
      lease,
      op,
      {
        toolUseId: call.toolUseId,
        grantRevision,
        cancelEpoch: call.cancelEpoch,
        operationId,
        permit: commit.permit,
        ...(destination ? { destination } : {}),
        ...(stateBytes === undefined ? {} : { stateBytes }),
        ...(menuPaste && { menuPaste: true as const }),
        ...(op.method === 'mouseMove' &&
          !destination &&
          p.facts.semanticHover && { semanticHover: true as const }),
        ...(op.method === 'performAction' &&
          !destination &&
          ready.kind === 'write' &&
          ready.subject.actionBinding && {
            actionRef: ready.subject.actionBinding.actionRef,
            schemaRevision: ready.subject.actionBinding.schemaRevision,
          }),
        ...(op.method === 'show' &&
        !('windowId' in op.params) &&
        p.facts.allowReopen === true &&
        p.facts.existingWindowOnly === false &&
        p.ready.kind === 'write' &&
        p.ready.approval === 'human_once'
          ? { allowReopen: true as const }
          : {}),
      },
      signal,
      'options' in p.device && p.device.options.platform !== 'linux'
        ? { ...p.device.options, platform: p.device.options.platform }
        : undefined,
      trace,
    ).catch((error) => {
      nativeFailure = failure(error, signal)
      throw nativeFailure
    })
    // A scoped wrapper can publish pixels or window references before returning.
    if (ports.around && ready.kind === 'read') await permitted(p, ports, signal)
    return ports.around && ready.kind === 'write' ? structuredClone(receipt) : receipt
  }
  try {
    // Reject invalid holds before the plugin reserves an unresolved write.
    // The native client rechecks and reserves atomically after all awaits.
    if (trace) nativeWrites.get(lease)?.check(lease, op, grantRevision)
    if (ports.around) await ports.around(call, op, operationId, signal, send)
    else await send()
    check(receipt !== undefined, 'INVALID_RESULT')
  } catch (error) {
    let reason = failure(error, signal)
    if (trace && started && reason.code !== 'CLEANUP_FAILED') {
      // A scoped observer cannot turn an unacknowledged write into a refusal.
      if (nativeFailure) reason = nativeFailure
      else if (!receipt || !('dispatched' in receipt)) {
        trace.sending()
        reason = new MethodError('UNKNOWN_OUTCOME')
      } else if (receipt.dispatched) reason = new MethodError('READBACK_FAILED')
    }
    throw settle(reason)
  } finally {
    active = false
  }
  const result = receipt
  try {
    if (readsPixels(op)) await recheck('send')
    else await permitted(p, ports, signal)
    if (ready.kind === 'write') {
      const { subject } = ready
      if (subject.risk === 'outward' && 'dispatched' in result && result.dispatched) {
        const evidence = await ports.verifySubmission?.(call, subject.evidence, operationId, signal)
        await permitted(p, ports, signal)
        const outcome = evidence ? verifySend(evidence) : 'uncertain'
        trace?.verified(outcome)
        if (outcome !== 'confirmed') throw new MethodError('VERIFY_REQUIRED')
      }
      if (history) {
        await record('after')
        await permitted(p, ports, signal)
      }
    }
    commitObservation?.(result)
    settle()
    return result
  } catch (error) {
    let err = failure(error, signal)
    if (trace && err.code !== 'CLEANUP_FAILED')
      err =
        err.code === 'INVALID_RESULT'
          ? new MethodError('UNKNOWN_OUTCOME')
          : new MethodError(err.code, 'verify')
    throw settle(err)
  }
}

// Both the runtime reviewer and an already admitted desktop row cross this
// boundary. There is no second transport attempt after handing off a write.
export async function dispatchMethod(
  conn: Connection,
  lease: Lease,
  op: CuaOperation,
  proof: Omit<MethodCall, 'request'>,
  signal: AbortSignal,
  options?: ActionOptions,
  trace?: ReturnType<typeof trackWrite>,
) {
  signal.throwIfAborted()
  check(lease.epoch === proof.cancelEpoch && proof.permit && proof.operationId && proof.toolUseId)
  if (proof.stateBytes !== undefined)
    check(
      op.method === 'getState' &&
        options?.platform === 'darwin' &&
        proof.destination === undefined &&
        Number.isSafeInteger(proof.stateBytes) &&
        proof.stateBytes > 0 &&
        proof.stateBytes <= 1_048_576,
      'INVALID_REQUEST',
    )
  const peer = conn.peer
  if (peer) check(!peer.closed.aborted && peer.connection === lease.connection, 'CONTROL_LOST')
  const write = operationKind(op.method) === 'write'
  if (write) check(!peer?.inputIsolation?.aborted, 'CLEANUP_FAILED')
  const call = Object.freeze({ ...proof, request: JSON.stringify(op) })
  const native = trace && nativeWrites.get(lease)
  if (native) {
    check(!native.active, 'RESOURCE_BUSY')
    native.active = {
      call,
      sending: trace.sending,
      cleanupFailed: trace.cleanupFailed,
      axReturned: trace.axReturned,
    }
  } else {
    // An opaque provider has no observable boundary beyond entering operate.
    trace?.sending()
  }
  try {
    const raw = await conn.operate(lease, call, signal, options)
    signal.throwIfAborted()
    check(!peer?.closed.aborted, 'CONTROL_LOST')
    const result = validateActionResult(op, raw, options)
    if (proof.semanticHover)
      check(
        'hoverRoute' in result && result.hoverRoute === 'accessibility' && !result.systemPointerMoved,
        'INVALID_RESULT',
      )
    // The transport bounds the raw reply. Before granting any cursor or
    // reference, also verify the exact escaped text delivered to the model.
    if (proof.stateBytes !== undefined) stateResultText(result, proof.stateBytes)
    if ('dispatched' in result) trace?.acknowledged(result.dispatched)
    return result
  } catch (error) {
    const cause = trace?.axFailure ?? error
    trace?.rejected(cause)
    const refusal = failure(cause, signal)
    if (
      write &&
      ['CONTROL_LOST', 'UNAVAILABLE', 'INVALID_RESULT', 'TIMEOUT', 'CANCELLED'].includes(refusal.code)
    )
      throw new MethodError('UNKNOWN_OUTCOME')
    throw refusal
  } finally {
    if (native) delete native.active
  }
}
