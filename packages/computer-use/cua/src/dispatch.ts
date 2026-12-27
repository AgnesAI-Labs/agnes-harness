import { randomUUID } from 'node:crypto'
import type { Connection, Lease, MethodCall, Failure as NativeFailure } from '@agnes/cua-contract'
import { readsPixels } from './capabilities.js'
import { isInputRelease } from './interaction.js'
import { verifySend } from './policy.js'
import {
  type ActionOptions,
  type CuaOperation,
  operationKind,
  stateResultText,
  validateActionResult,
} from './protocol.js'
import { axCodes, nativeWrites, refusalFor } from './receipts.js'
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
  CAPTURE_LIMIT: 'wait_user',
  CAPTURE_ENUMERATION_FAILED: 'stop',
  CAPTURE_FAILED: 'stop',
  ENCODE_FAILED: 'stop',
  IMAGE_VALIDATION_FAILED: 'stop',
  IMAGE_DELIVERY_FAILED: 'stop',
  DESKTOP_QUEUE_TIMEOUT: 'wait_user',
  USER_BUSY: 'wait_user',
  AMBIGUOUS: 'handoff',
  WINDOW_NOT_EXPOSED: 'reobserve',
  WINDOW_UNAVAILABLE: 'reobserve',
  WINDOW_CHANGED: 'reobserve',
  STALE_SNAPSHOT: 'reobserve',
  BACKGROUND_RESTORE_UNAVAILABLE: 'wait_user',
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
  EXPIRED_PLAN: 'review',
  DESKTOP_UPDATE_REQUIRED: 'stop',
  DESKTOP_UNAVAILABLE: 'stop',
  UNSUPPORTED: 'stop',
  TIMEOUT: 'stop',
} as const satisfies Record<NativeFailure, string> & Record<string, string>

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

type WriteIds = Pick<Commit, 'actionId' | 'effectId'>

// Only reviewed failures cross the Host boundary. Never copy properties from
// a provider exception or a scoped observer into the correlated facts.
function writeError(
  reason: MethodError,
  lease: Lease,
  operationId: string,
  ids: WriteIds | undefined,
  dispatched: boolean | undefined,
  result?: object,
) {
  const error = new MethodError(reason.code, reason.next)
  if (ids) {
    const { connection, epoch } = lease
    const { actionId, effectId } = ids
    Object.defineProperty(error, 'details', {
      value: Object.freeze({
        connection,
        operationId,
        epoch,
        actionId,
        effectId,
        ...(dispatched === undefined ? {} : { dispatched }),
      }),
    })
  }
  const axCode = result && axCodes.get(result)
  if (axCode !== undefined) axCodes.set(error, axCode)
  return error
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

type ExecutionHooks = {
  open(): Promise<Lease>
  recheck(stage?: RecheckStage): Promise<void>
  hot: boolean
  observations: ReturnType<typeof createObservations>
}

// The commit phase of the action template. Only native operations acquire
// a lease. All routes consume the same reviewed proof before publishing data.
export async function dispatch(
  reviewed: Reviewed,
  commit: Commit,
  connection: Connection | undefined,
  bindings: SchemaPorts | RuntimePorts,
  signal: AbortSignal,
  hooks: ExecutionHooks,
) {
  const { recheck, hot } = hooks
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
  const ports = bindings
  const catalog = isCatalog(op)
  if (catalog || ready.kind === 'handoff' || !hot) await recheck()
  if (catalog || ready.kind === 'handoff') {
    if (catalog && p.device.summary === null) {
      check(op.method === 'getCapabilities' && !p.facts.identity && ports.discovery, 'UNSUPPORTED')
      const summary = validateActionResult<'getCapabilities'>(op, ports.discovery(call, signal))
      await recheck('scope')
      signal.throwIfAborted()
      check(summary.platform === p.facts.platform && summary.methods.includes(op.method), 'UNSUPPORTED')
      return summary
    }
    const value = !catalog
      ? await park(p, ports, signal)
      : op.method === 'getCapabilities'
        ? p.device.summary
        : await ports.catalog(call, op, signal)
    await permitted(p, ports, signal)
    return validateActionResult(op, value)
  }
  return executeNative(p, commit, connection, ports, signal, hooks)
}

async function executeNative(
  p: Pending,
  commit: Commit,
  conn: Connection,
  ports: RuntimePorts,
  signal: AbortSignal,
  { open, hot, recheck, observations }: ExecutionHooks,
) {
  const { call, op, ready, grantRevision } = p
  const { operationId } = ready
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
  const write = ready.kind === 'write'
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
    const fieldWrite = p.facts.fieldWrite
    if (fieldWrite)
      check(
        !destination &&
          p.facts.platform === 'darwin' &&
          p.facts.way === 'focus' &&
          ready.kind === 'write' &&
          ready.approval === 'human_once' &&
          op.method === 'pressKey' &&
          !p.facts.deniedEffects?.includes('outward'),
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
        ...(fieldWrite && { fieldWrite }),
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
          ? {
              allowReopen: true as const,
              ...(p.facts.platform === 'darwin' &&
                p.facts.way === 'focus' &&
                p.facts.allowActivation === true && { reopenFocus: true as const }),
            }
          : {}),
      },
      signal,
      'options' in p.device && p.device.options.platform !== 'linux'
        ? { ...p.device.options, platform: p.device.options.platform }
        : undefined,
      write ? commit : undefined,
    ).catch((error) => {
      nativeFailure = failure(error, signal)
      // The observer must not mutate or impersonate the private failure.
      throw new MethodError(nativeFailure.code, nativeFailure.next)
    })
    // A scoped wrapper can publish pixels or window references before returning.
    if (ports.around && ready.kind === 'read') await permitted(p, ports, signal)
    return ports.around && ready.kind === 'write' ? structuredClone(receipt) : receipt
  }
  try {
    // Reject invalid holds before the plugin reserves an unresolved write.
    // The native client rechecks and reserves atomically after all awaits.
    if (write) {
      const inputs = nativeWrites.get(lease)
      if (
        isInputRelease(op) &&
        p.device.status?.kind === 'execution' &&
        !p.device.status.capabilities.features.includes('heldInput')
      )
        check(inputs, 'DENIED')
      inputs?.check(lease, op, grantRevision)
    }
    if (ports.around) await ports.around(call, op, operationId, signal, send)
    else await send()
    check(receipt !== undefined, 'INVALID_RESULT')
  } catch (error) {
    let reason = failure(error, signal)
    if (!write) throw reason
    if (nativeFailure) {
      if (reason.code !== 'CLEANUP_FAILED' || nativeFailure.code === 'CLEANUP_FAILED') throw nativeFailure
      // A later cleanup failure changes the stop reason, never the authenticated send boundary.
      const rejected = new MethodError('CLEANUP_FAILED')
      const facts = Object.getOwnPropertyDescriptor(nativeFailure, 'details')
      if (facts) Object.defineProperty(rejected, 'details', facts)
      const axCode = axCodes.get(nativeFailure)
      if (axCode !== undefined) axCodes.set(rejected, axCode)
      throw rejected
    }
    if (started && reason.code !== 'CLEANUP_FAILED') {
      if (!receipt || !('dispatched' in receipt)) reason = new MethodError('UNKNOWN_OUTCOME')
      else if (receipt.dispatched) reason = new MethodError('READBACK_FAILED')
    }
    const dispatched = receipt && 'dispatched' in receipt ? receipt.dispatched : undefined
    throw writeError(reason, lease, operationId, commit, started ? dispatched : false, receipt)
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
        if (outcome !== 'confirmed') throw new MethodError('VERIFY_REQUIRED')
      }
      if (history) {
        await record('after')
        await permitted(p, ports, signal)
      }
    }
    commitObservation?.(result)
    return result
  } catch (error) {
    let err = failure(error, signal)
    if (!write) throw err
    if (err.code !== 'CLEANUP_FAILED')
      err =
        err.code === 'INVALID_RESULT'
          ? new MethodError('UNKNOWN_OUTCOME')
          : new MethodError(err.code, 'verify')
    throw writeError(
      err,
      lease,
      operationId,
      commit,
      'dispatched' in result ? result.dispatched : undefined,
      result,
    )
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
  ids?: WriteIds,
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
  const native = write ? nativeWrites.get(lease) : undefined
  if (native) {
    check(!native.active, 'RESOURCE_BUSY')
    // Only the authenticated client observes the actual send boundary.
    native.active = { call, dispatched: undefined }
  }
  try {
    const raw = await conn.operate(lease, call, signal, options)
    if (native?.active?.failure) throw native.active.failure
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
    // A provider may retain its reply. Snapshot writes before any later await.
    const snapshot = write ? structuredClone(result) : result
    if (native?.active) {
      if ('dispatched' in result) check(result.dispatched === native.active.dispatched, 'INVALID_RESULT')
      if (native.active.axCode !== undefined) axCodes.set(snapshot, native.active.axCode)
    }
    return snapshot
  } catch (error) {
    const pending = native?.active
    const cause = pending?.failure ?? error
    let reason = failure(cause, signal)
    if (!write) throw reason
    const refusal = refusalFor(pending?.failure, lease, proof.operationId)
    // Only an authenticated reply can distinguish a native timeout from
    // a lost receipt. Neither authorizes a retry after a possible dispatch.
    if (refusal && pending?.dispatched !== false && reason.code !== 'CLEANUP_FAILED')
      reason = new MethodError(refusal.code, 'verify')
    else if (['CONTROL_LOST', 'UNAVAILABLE', 'INVALID_RESULT', 'TIMEOUT', 'CANCELLED'].includes(reason.code))
      reason = new MethodError('UNKNOWN_OUTCOME')
    const rejected = writeError(reason, lease, proof.operationId, ids, pending?.dispatched)
    const detail = refusal?.detail
    if (detail) Object.defineProperty(rejected, 'detail', { value: detail })
    if (pending?.axCode !== undefined) axCodes.set(rejected, pending.axCode)
    throw rejected
  } finally {
    if (native) delete native.active
  }
}
